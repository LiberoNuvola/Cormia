import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, realpath, symlink, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { createDockerTaskExecutionJournal } from "../core/docker-task-execution-journal.mjs";
import { createDockerDaemonIdentity } from "../core/docker-daemon-identity.mjs";
import {
  createDockerTaskWorktreeTestRunner,
  createDockerTaskExecutionRecoveryAdapter,
  createTaskWorktreeTestOperationAdapter
} from "./task-worktree-test-operation-adapter.mjs";

const IMAGE = "ghcr.io/cormia/node-test@sha256:" + "a".repeat(64);
const TEST_DOCKER_ENDPOINT = process.platform === "win32"
  ? "npipe:////./pipe/docker_engine"
  : "unix:///var/run/docker.sock";

function testDaemonInfo(overrides = {}) {
  return {
    ID: "daemon:cormia-test-fixture",
    Name: "cormia-test-daemon",
    DockerRootDir: process.platform === "win32" ? "C:\\ProgramData\\docker" : "/var/lib/docker",
    OperatingSystem: process.platform === "win32" ? "Microsoft Windows Server 2022" : "Docker Engine",
    OSType: process.platform === "win32" ? "windows" : "linux",
    Architecture: "x86_64",
    ...overrides
  };
}

const TEST_DAEMON_INFO = Object.freeze(testDaemonInfo());
const TEST_DAEMON_IDENTITY = createDockerDaemonIdentity({
  endpoint: TEST_DOCKER_ENDPOINT,
  info: TEST_DAEMON_INFO
});

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

async function rewriteIntentAsLegacyWithoutDaemonIdentity(journal) {
  const [line] = (await readFile(journal.journalPath, "utf8")).trim().split("\n");
  const event = JSON.parse(line);
  delete event.daemonIdentity;
  delete event.recordDigest;
  event.recordDigest = "sha256:" + createHash("sha256").update(stableJson(event)).digest("hex");
  await writeFile(journal.journalPath, JSON.stringify(event) + "\n", "utf8");
}

const PROFILE = Object.freeze({
  executionProfileId: "node-core-tests-v1",
  runner: "node-test",
  imageDigest: IMAGE,
  testFiles: ["runtime/core/example.test.mjs"],
  maxRuntimeMs: 10_000,
  memoryMiB: 512,
  cpus: 1,
  pidsLimit: 64,
  tmpfsMiB: 64,
  maxOutputBytes: 16_384
});

async function temporaryWorkspace() {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), "cormia-test-worktree-"));
  const file = path.join(rootPath, "runtime", "core", "example.test.mjs");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "import test from 'node:test'; test('ok', () => {});\n", "utf8");
  return { rootPath, file };
}

function makeFakeExecutionJournal(projectRef = "project:docker-test") {
  const records = [];
  const append = (eventType, command) => {
    records.push({ eventType, ...command });
    return { appended: true };
  };
  return Object.freeze({
    contractVersion: "cormia.docker-task-execution-journal/0.1",
    projectRef,
    records,
    async recordIntent(command) { return append("execution_intended", command); },
    async recordStartRequested(command) { return append("docker_cli_start_requested", command); },
    async recordCliStarted(command) { return append("docker_cli_started", command); },
    async recordTerminal(command) { return append("execution_terminal", command); },
    async recordReconciliation(command) { return append("execution_reconciled", command); },
    async recordContainerRemoved(command) { return append("container_removed", command); }
  });
}

function dockerRunContext(workspace, projectRef = "project:docker-test") {
  return {
    profile: PROFILE,
    workspace: { rootPath: workspace.rootPath },
    projectRef,
    taskRef: "task:docker-test",
    manifestDigest: "sha256:" + "b".repeat(64),
    attempt: 1,
    planRef: "plan:docker-test",
    planDigest: "sha256:" + "c".repeat(64),
    stepRef: "step:workspace-test",
    assertResourceActive() { return true; }
  };
}

function createFakeDockerProcessPort({
  host = TEST_DOCKER_ENDPOINT,
  contextHosts = {},
  daemonInfo = TEST_DAEMON_INFO,
  imageAvailable = true,
  runBehavior = "success"
} = {}) {
  const calls = [];
  let container = null;
  const processPort = {
    async execFile(executable, args, options) {
      calls.push({ kind: "execFile", executable, args: [...args], options });
      if (args[0] === "context" && args[1] === "inspect") {
        return { stdout: JSON.stringify(contextHosts[args[2]] ?? host), stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "info") {
        return { stdout: JSON.stringify(daemonInfo), stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "image" && args[3] === "inspect") {
        if (!imageAvailable) throw new Error("image is not preloaded");
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "inspect") {
        if (!container) throw new Error("container not found");
        return { stdout: JSON.stringify(container), stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "stop") {
        if (!container) throw new Error("container not found");
        container.State.Running = false;
        container.State.Status = "exited";
        container.State.ExitCode = 137;
        return { stdout: container.Name.slice(1), stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "rm") {
        if (!container) throw new Error("container not found");
        const removedName = container.Name.slice(1);
        container = null;
        return { stdout: removedName, stderr: "" };
      }
      if (args[0] === "--context" && args[2] === "ps") {
        const labelFilter = args.find(value => value.startsWith("label=cormia.execution-ref="));
        const executionRef = labelFilter?.slice("label=cormia.execution-ref=".length);
        if (!container || container.Config.Labels["cormia.execution-ref"] !== executionRef) {
          return { stdout: "", stderr: "" };
        }
        return { stdout: container.Id, stderr: "" };
      }
      throw new Error("unexpected fake Docker command: " + args.join(" "));
    },
    spawn(executable, args, options) {
      calls.push({ kind: "spawn", executable, args: [...args], options });
      const nameIndex = args.indexOf("--name");
      const labels = {};
      for (let index = 0; index < args.length - 1; index += 1) {
        if (args[index] === "--label") {
          const [key, ...valueParts] = args[index + 1].split("=");
          labels[key] = valueParts.join("=");
        }
      }
      const containerName = args[nameIndex + 1];
      container = {
        Id: "e".repeat(64),
        Name: "/" + containerName,
        Config: { Labels: labels },
        State: { Running: true, Status: "running", ExitCode: 0 }
      };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 5678;
      child.closed = false;
      child.kill = signal => {
        if (!child.closed) {
          child.closed = true;
          setImmediate(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("close", null, signal);
          });
        }
        return true;
      };
      if (runBehavior === "success") {
        setImmediate(() => {
          if (child.closed) return;
          child.stdout.write(JSON.stringify(args));
          child.stdout.end();
          child.stderr.end();
          container.State.Running = false;
          container.State.Status = "exited";
          container.State.ExitCode = 0;
          child.closed = true;
          child.emit("close", 0, null);
        });
      }
      return child;
    }
  };
  return { processPort, calls, get container() { return container; } };
}

function explicitTestProcessLifecycle() {
  return Object.freeze({
    async terminateDockerCliProcess() {
      return Object.freeze({
        status: "already_exited",
        reasonCode: "TEST_PROCESS_EXIT_ASSUMED_BY_EXPLICIT_FIXTURE"
      });
    }
  });
}

const RECOVERY_PROJECT = "project:docker-recovery";
const RECOVERY_TASK = "task:docker-recovery:1";
const RECOVERY_MANIFEST = "sha256:" + "d".repeat(64);
const RECOVERY_PLAN = "plan:docker-recovery";
const RECOVERY_PLAN_DIGEST = "sha256:" + "e".repeat(64);
const RECOVERY_STEP = "step:workspace-test";
const RECOVERY_EXECUTION = "execution:docker-recovery:1";
const RECOVERY_CONTAINER_ID = "f".repeat(64);
const RECOVERY_CONTAINER_NAME = "cormia-test-12345678-1234-4234-8234-123456789abc";
const RECOVERY_IMAGE = "ghcr.io/cormia/node-test@sha256:" + "a".repeat(64);

async function makeDurableRecoveryJournal() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-docker-recovery-"));
  const journal = createDockerTaskExecutionJournal({
    journalPath: path.join(directory, "docker-executions.ndjson"),
    projectRef: RECOVERY_PROJECT,
    clock: () => new Date("2026-12-30T00:00:00.000Z")
  });
  const identity = {
    executionRef: RECOVERY_EXECUTION,
    taskRef: RECOVERY_TASK,
    manifestDigest: RECOVERY_MANIFEST,
    attempt: 1,
    planRef: RECOVERY_PLAN,
    planDigest: RECOVERY_PLAN_DIGEST,
    stepRef: RECOVERY_STEP,
    containerName: RECOVERY_CONTAINER_NAME,
    imageDigest: RECOVERY_IMAGE,
    daemonIdentity: TEST_DAEMON_IDENTITY
  };
  return {
    directory,
    journal,
    identity,
    async markStartAttempted() {
      await journal.recordIntent(identity);
      await journal.recordStartRequested({
        executionRef: RECOVERY_EXECUTION,
        actorRef: "actor:test",
        reasonCode: "start_requested"
      });
      await journal.recordCliStarted({
        executionRef: RECOVERY_EXECUTION,
        dockerCliPid: 9876,
        actorRef: "actor:test",
        reasonCode: "cli_process_observed"
      });
    },
    async cleanup() { await rm(directory, { recursive: true, force: true }); }
  };
}

function createFakeRecoveryProcessPort({
  containerPresent = true,
  status = "running",
  labelOverride = {},
  faults = {},
  host = TEST_DOCKER_ENDPOINT,
  contextHosts = {},
  daemonInfo = TEST_DAEMON_INFO
} = {}) {
  const calls = [];
  const faultQueues = new Map(Object.entries(faults).map(([command, sequence]) => [
    command, [...sequence]
  ]));
  const takeFault = command => faultQueues.get(command)?.shift() ?? null;
  let container = containerPresent ? {
    Id: RECOVERY_CONTAINER_ID,
    Name: "/" + RECOVERY_CONTAINER_NAME,
    Config: {
      Labels: {
        "cormia.execution-ref": RECOVERY_EXECUTION,
        "cormia.project-ref": RECOVERY_PROJECT,
        "cormia.task-ref": RECOVERY_TASK,
        "cormia.manifest-digest": RECOVERY_MANIFEST,
        "cormia.attempt": "1",
        "cormia.plan-ref": RECOVERY_PLAN,
        "cormia.plan-digest": RECOVERY_PLAN_DIGEST,
        "cormia.step-ref": RECOVERY_STEP,
        "cormia.image-digest": RECOVERY_IMAGE,
        ...labelOverride
      }
    },
    State: {
      Running: status === "running",
      Status: status,
      ExitCode: status === "exited" ? 137 : 0
    }
  } : null;
  const processPort = {
    async execFile(executable, args, options) {
      calls.push({ executable, args: [...args], options });
      const command = args[0] === "context" && args[1] === "inspect"
        ? "context"
        : args[2];
      const fault = takeFault(command);
      if (fault === "before") throw new Error("injected Docker " + command + " failure");
      if (command === "context") {
        return { stdout: JSON.stringify(contextHosts[args[2]] ?? host), stderr: "" };
      }
      if (command === "info") {
        return { stdout: JSON.stringify(daemonInfo), stderr: "" };
      }
      if (command === "ps") {
        const result = { stdout: container ? container.Id : "", stderr: "" };
        if (fault === "after") throw new Error("injected Docker ps response loss");
        return result;
      }
      if (command === "inspect") {
        if (!container) throw new Error("not found");
        const result = { stdout: JSON.stringify(container), stderr: "" };
        if (fault === "after") throw new Error("injected Docker inspect response loss");
        return result;
      }
      if (command === "stop") {
        if (!container) throw new Error("not found");
        container.State.Running = false;
        container.State.Status = "exited";
        container.State.ExitCode = 137;
        if (fault === "after") throw new Error("injected Docker stop response loss after exit");
        return { stdout: container.Id, stderr: "" };
      }
      if (command === "rm") {
        if (!container) throw new Error("not found");
        container = null;
        if (fault === "after") throw new Error("injected Docker rm response loss after removal");
        return { stdout: RECOVERY_CONTAINER_ID, stderr: "" };
      }
      throw new Error("unexpected recovery Docker command: " + args.join(" "));
    }
  };
  return { processPort, calls, get container() { return container; } };
}

test("test adapter accepts only a host-registered execution profile", () => {
  const adapter = createTaskWorktreeTestOperationAdapter({
    worktreeManager: {
      projectRef: "project:test",
      projectRootRelativePath: ".",
      async resolveTaskWorkspace() { throw new Error("not reached"); },
      async withTaskPathLock() { throw new Error("not reached"); }
    },
    executionProfiles: [PROFILE],
    testRunner: { async run() { throw new Error("not reached"); } }
  });

  assert.deepEqual(adapter.validateInput(
    { executionProfileId: PROFILE.executionProfileId },
    {
      phase: "PLAN",
      taskRef: "task:test",
      operation: "workspace.test",
      executionProfileId: PROFILE.executionProfileId
    }
  ), { executionProfileId: PROFILE.executionProfileId });

  assert.throws(() => adapter.validateInput(
    { executionProfileId: "model-selected-command" },
    {
      phase: "PLAN",
      taskRef: "task:test",
      operation: "workspace.test",
      executionProfileId: "model-selected-command"
    }
  ), error => error.code === "TEST_PROFILE_NOT_HOST_AUTHORIZED");
});

test("test adapter requires a broker-provided active resource lease", async () => {
  const adapter = createTaskWorktreeTestOperationAdapter({
    worktreeManager: {
      projectRef: "project:test",
      projectRootRelativePath: ".",
      async resolveTaskWorkspace({ taskRef }) {
        return { projectRef: "project:test", taskRef, state: "ready", rootPath: "/tmp/task", projectRootPath: "/tmp/task", projectRootRelativePath: "." };
      },
      async withTaskPathLock({ run, taskRef }) {
        return run(await this.resolveTaskWorkspace({ taskRef }));
      }
    },
    executionProfiles: [PROFILE],
    testRunner: { async run() { throw new Error("must not execute"); } }
  });

  await assert.rejects(adapter.execute({
    taskRef: "task:test",
    manifestDigest: "sha256:" + "b".repeat(64),
    operation: "workspace.test",
    input: { executionProfileId: PROFILE.executionProfileId },
    authorization: { allowed: true, operation: "workspace.test" },
    resourceLease: null,
    assertResourceActive: () => true
  }), error => error.code === "TEST_EXECUTE_CONTEXT_INVALID");
});

test("test adapter mounts the project subroot and holds the G2 operation lease for the full run", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cormia-test-project-scope-"));
  const projectRootPath = path.join(base, "packages", "project-a");
  await mkdir(path.join(projectRootPath, "runtime", "core"), { recursive: true });
  await writeFile(path.join(projectRootPath, PROFILE.testFiles[0]), "test file", "utf8");
  const workspace = {
    projectRef: "project:test",
    taskRef: "task:test",
    state: "ready",
    rootPath: base,
    projectRootPath,
    projectRootRelativePath: "packages/project-a"
  };
  let invocation;
  let leaseHeld = false;
  const adapter = createTaskWorktreeTestOperationAdapter({
    worktreeManager: {
      projectRef: "project:test",
      projectRootRelativePath: "packages/project-a",
      async resolveTaskWorkspace({ taskRef }) {
        assert.equal(taskRef, "task:test");
        return workspace;
      },
      async withTaskPathLock({ taskRef, relativePath, run }) {
        assert.equal(taskRef, "task:test");
        assert.equal(relativePath, PROFILE.testFiles[0]);
        leaseHeld = true;
        try { return await run(workspace); }
        finally { leaseHeld = false; }
      }
    },
    executionProfiles: [PROFILE],
    testRunner: {
      async run(input) {
        invocation = input;
        assert.equal(leaseHeld, true);
        assert.equal(input.workspace.rootPath, await realpath(projectRootPath));
        assert.equal(input.workspace.rootPath === workspace.rootPath, false);
        input.assertResourceActive();
        return {
          runner: "docker-node-test",
          imageDigest: PROFILE.imageDigest,
          testFiles: [...PROFILE.testFiles],
          passed: true,
          exitCode: 0,
          signal: null,
          durationMs: 17,
          stdout: "ok",
          stderr: ""
        };
      }
    }
  });

  let leaseChecks = 0;
  const result = await adapter.execute({
    taskRef: "task:test",
    manifestDigest: "sha256:" + "b".repeat(64),
    operation: "workspace.test",
    input: { executionProfileId: PROFILE.executionProfileId },
    authorization: { allowed: true, operation: "workspace.test" },
    resourceLease: { leaseState: "active" },
    attempt: 2,
    planRef: "plan:adapter-forwarding",
    planDigest: "sha256:" + "c".repeat(64),
    stepRef: "step:workspace-test",
    assertResourceActive() { leaseChecks += 1; return true; }
  });

  assert.equal(result.passed, true);
  assert.equal(result.executionProfileId, PROFILE.executionProfileId);
  assert.notEqual(invocation.workspace, workspace);
  assert.equal(invocation.workspace.rootPath, await realpath(projectRootPath));
  assert.equal(leaseHeld, false);
  assert.deepEqual(invocation.profile, PROFILE);
  assert.equal(invocation.projectRef, "project:test");
  assert.equal(invocation.taskRef, "task:test");
  assert.equal(invocation.attempt, 2);
  assert.equal(invocation.planRef, "plan:adapter-forwarding");
  assert.equal(invocation.planDigest, "sha256:" + "c".repeat(64));
  assert.equal(invocation.stepRef, "step:workspace-test");
  assert.ok(leaseChecks >= 2);
  await rm(base, { recursive: true, force: true });
});

test("Docker runner uses a fixed no-network sandbox and host-pinned test files", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort();
  try {
    const journal = makeFakeExecutionJournal();
    const runner = createDockerTaskWorktreeTestRunner({
      processPort: fake.processPort,
      executionJournal: journal
    });
    const result = await runner.run(dockerRunContext(workspace));
    assert.equal(result.passed, true);
    assert.deepEqual(journal.records[0].daemonIdentity, TEST_DAEMON_IDENTITY);
    assert.ok(fake.calls.some(call =>
      call.kind === "execFile" && call.args[0] === "--context" && call.args[2] === "info"
    ), "runner captures selected daemon metadata before creating the execution intent");
    const spawnCall = fake.calls.find(call => call.kind === "spawn");
    assert.ok(spawnCall);
    const args = spawnCall.args;
    assert.deepEqual(args.slice(0, 4), ["--context", "default", "run", "--pull=never"]);
    assert.ok(args.includes("--network"));
    assert.ok(args.includes("none"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--cap-drop"));
    assert.ok(args.includes("ALL"));
    assert.ok(args.includes("--security-opt"));
    assert.ok(args.includes("no-new-privileges"));
    assert.ok(args.includes("--memory"));
    assert.ok(args.includes("--memory-swap"));
    assert.ok(args.includes("--user"));
    const userIndex = args.indexOf("--user");
    assert.match(args[userIndex + 1], /^[1-9][0-9]*:[1-9][0-9]*$/);
    assert.ok(args.includes("--cpus"));
    assert.ok(args.includes("--pids-limit"));
    assert.ok(args.includes("--name"));
    assert.equal(args.includes("--rm"), false);
    assert.ok(args.includes("--label"));
    assert.ok(args.some(value => value.startsWith("cormia.execution-ref=")));
    assert.ok(args.includes(IMAGE));
    assert.deepEqual(args.slice(-3), ["node", "--test", PROFILE.testFiles[0]]);
    assert.equal(args.includes("sh"), false);
    assert.equal(args.includes("-c"), false);
    assert.equal(fake.container, null, "container is explicitly removed after terminal observation");
    assert.deepEqual(journal.records.map(record => record.eventType), [
      "execution_intended", "docker_cli_start_requested", "docker_cli_started",
      "execution_terminal", "container_removed"
    ]);
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});

test("Docker runner rejects missing files before process launch", async () => {
  const workspace = await temporaryWorkspace();
  await rm(workspace.file);
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      dockerExecutable: "must-not-launch",
      executionJournal: makeFakeExecutionJournal()
    });
    await assert.rejects(runner.run(dockerRunContext(workspace)),
      error => error.code === "TEST_PROFILE_FILE_MISSING");
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});

test("Docker runner rejects file symlink escapes before process launch", async t => {
  const workspace = await temporaryWorkspace();
  const outside = path.join(path.dirname(workspace.rootPath), "outside.test.mjs");
  await writeFile(outside, "export {};", "utf8");
  await rm(workspace.file);
  try {
    try {
      await symlink(outside, workspace.file);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit file symbolic-link creation");
        return;
      }
      throw error;
    }
    const runner = createDockerTaskWorktreeTestRunner({
      dockerExecutable: "must-not-launch",
      executionJournal: makeFakeExecutionJournal()
    });
    await assert.rejects(runner.run(dockerRunContext(workspace)),
      error => error.code === "TEST_PROFILE_SYMLINK_DENIED");
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test("Docker runner terminates when the task resource lease is revoked", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort({ runBehavior: "hold" });
  let checks = 0;
  try {
    const journal = makeFakeExecutionJournal();
    const runner = createDockerTaskWorktreeTestRunner({
      stopGraceMs: 100,
      processPort: fake.processPort,
      executionJournal: journal
    });
    await assert.rejects(runner.run({
      ...dockerRunContext(workspace),
      profile: { ...PROFILE, maxRuntimeMs: 8_000 },
      assertResourceActive() {
        checks += 1;
        if (checks >= 4) throw new Error("revoked");
        return true;
      }
    }), error => error.code === "TEST_RESOURCE_LEASE_LOST");
    assert.ok(fake.calls.some(call => call.kind === "spawn"));
    assert.ok(fake.calls.some(call => call.kind === "execFile" && call.args[2] === "stop"),
      "lease loss stops the Docker container itself, not only the Docker CLI child");
    assert.equal(fake.container, null);
    assert.deepEqual(journal.records.map(record => record.eventType), [
      "execution_intended", "docker_cli_start_requested", "docker_cli_started",
      "execution_terminal", "container_removed"
    ]);
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});



test("Docker runner rejects detached mode before launching Docker", () => {
  const fake = createFakeDockerProcessPort();
  assert.throws(() => createDockerTaskWorktreeTestRunner({
    detached: true,
    processPort: fake.processPort,
    executionJournal: makeFakeExecutionJournal()
  }), /detached mode is reserved/);
  assert.deepEqual(fake.calls, []);
});

test("Docker runner validates the selected context, not a local default context", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort({
    contextHosts: {
      default: TEST_DOCKER_ENDPOINT,
      remote: "tcp://192.0.2.44:2376"
    }
  });
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      dockerContext: "remote",
      processPort: fake.processPort,
      executionJournal: makeFakeExecutionJournal()
    });
    await assert.rejects(runner.run(dockerRunContext(workspace)),
      error => error.code === "DOCKER_CONTEXT_NOT_LOCAL");
    assert.ok(fake.calls.some(call =>
      call.args[0] === "context" && call.args[2] === "remote"
    ));
    assert.equal(fake.calls.some(call => call.args[2] === "image"), false);
    assert.equal(fake.calls.some(call => call.kind === "spawn"), false);
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});

test("Docker runner refuses a remote Docker context", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort({ host: "tcp://192.0.2.10:2376" });
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      processPort: fake.processPort,
      executionJournal: makeFakeExecutionJournal()
    });
    await assert.rejects(runner.run(dockerRunContext(workspace)),
      error => error.code === "DOCKER_CONTEXT_NOT_LOCAL");
    assert.equal(fake.calls.some(call => call.kind === "spawn"), false);
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});

test("Docker runner refuses to pull a missing image", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort({ imageAvailable: false });
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      processPort: fake.processPort,
      executionJournal: makeFakeExecutionJournal()
    });
    await assert.rejects(runner.run(dockerRunContext(workspace)),
      error => error.code === "TEST_IMAGE_NOT_PRELOADED");
    assert.equal(fake.calls.some(call => call.kind === "spawn"), false);
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});


test("Docker recovery does not require a daemon when the journal has no pending container executions", async () => {
  const h = await makeDurableRecoveryJournal();
  const calls = [];
  try {
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: {
        async execFile(executable, args) {
          calls.push(args);
          throw new Error("Docker daemon must not be queried for an empty execution journal.");
        }
      },
      processLifecycle: {
        async terminateDockerCliProcess() {
          return { status: "already_exited", reasonCode: "TEST_PROCESS_EXIT_ASSUMED_BY_EXPLICIT_FIXTURE" };
        }
      },
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    assert.equal(result.projectRef, RECOVERY_PROJECT);
    assert.equal(result.reconciledCount, 0);
    assert.deepEqual(result.results, []);
    assert.deepEqual(calls, []);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery cleans a terminal container without re-probing the already exited CLI", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "exited" });
  let processChecks = 0;
  try {
    await h.markStartAttempted();
    await h.journal.recordTerminal({
      executionRef: RECOVERY_EXECUTION,
      containerId: RECOVERY_CONTAINER_ID,
      containerStatus: "exited",
      exitCode: 137,
      signal: null,
      terminalReason: null,
      actorRef: "actor:runner",
      reasonCode: "runner_recorded_terminal_close"
    });
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      executionJournal: h.journal,
      processLifecycle: {
        async terminateDockerCliProcess() {
          processChecks += 1;
          return {
            status: "blocked",
            reasonCode: "DOCKER_CLI_PROCESS_HELPER_UNAVAILABLE"
          };
        }
      }
    });

    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(processChecks, 0,
      "the durable terminal receipt already proves the spawned CLI emitted close");
    assert.equal(result.reconciledCount, 1);
    assert.equal(result.results[0].quiescent, true);
    assert.equal(result.results[0].outcomeKnown, true);
    assert.equal(result.results[0].classification, "terminal_result_recorded");
    assert.ok(fake.calls.some(call => call.args[2] === "rm"));
    assert.equal(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery stays blocked when stop fails and the container remains running, then resumes after restart", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running", faults: { stop: ["before"] } });
  let processChecks = 0;
  const processLifecycle = {
    async terminateDockerCliProcess() {
      processChecks += 1;
      return { status: "terminated", reasonCode: "DOCKER_CLI_PROCESS_TERMINATED" };
    }
  };
  try {
    await h.markStartAttempted();
    const first = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const blocked = await first.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(blocked.results[0].quiescent, false);
    assert.equal(blocked.results[0].classification, "blocked");
    assert.equal(blocked.results[0].reasonCode, "DOCKER_CONTAINER_STOP_NOT_CONFIRMED");
    assert.equal(fake.container.State.Running, true);
    const afterFailure = await h.journal.listPending();
    assert.ok(afterFailure[0].cliReconciled);
    assert.equal(afterFailure[0].reconciled, null);
    assert.equal(afterFailure[0].removed, null);

    const restarted = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const resumed = await restarted.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(processChecks, 1, "durable CLI-exit evidence survives the restart");
    assert.equal(resumed.results[0].quiescent, true);
    assert.equal(resumed.results[0].outcomeKnown, false);
    assert.equal(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery trusts re-inspection, not a lost stop response, when stop actually exited the container", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running", faults: { stop: ["after"] } });
  let processChecks = 0;
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      executionJournal: h.journal,
      processLifecycle: {
        async terminateDockerCliProcess() {
          processChecks += 1;
          return { status: "terminated", reasonCode: "DOCKER_CLI_PROCESS_TERMINATED" };
        }
      },
      stopGraceMs: 100
    });

    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    const pending = await h.journal.listPending();

    assert.equal(processChecks, 1);
    assert.equal(result.results[0].quiescent, true);
    assert.equal(result.results[0].reasonCode, "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT");
    assert.equal(fake.container, null);
    assert.equal(pending.length, 0);
    assert.ok(fake.calls.filter(call => call.args[2] === "inspect").length >= 2,
      "the adapter inspects again after the stop command reports an error");
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery resumes after a transient inspect failure without re-probing a durably reconciled CLI", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running", faults: { inspect: ["before"] } });
  let processChecks = 0;
  const processLifecycle = {
    async terminateDockerCliProcess() {
      processChecks += 1;
      return { status: "terminated", reasonCode: "DOCKER_CLI_PROCESS_TERMINATED" };
    }
  };
  try {
    await h.markStartAttempted();
    const first = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    await assert.rejects(
      first.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_INSPECT_FAILED"
    );

    const afterInspectFailure = await h.journal.listPending();
    assert.ok(afterInspectFailure[0].cliReconciled,
      "the CLI exit receipt is durable before container inspection");
    assert.equal(afterInspectFailure[0].reconciled, null);
    assert.equal(fake.container.State.Running, true);

    const restarted = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const resumed = await restarted.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(processChecks, 1, "restart must reuse the durable CLI-exit receipt");
    assert.equal(resumed.results[0].quiescent, true);
    assert.equal(resumed.results[0].outcomeKnown, false);
    assert.equal(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery resumes cleanup after rm fails before removing the container", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running", faults: { rm: ["before"] } });
  let processChecks = 0;
  const processLifecycle = {
    async terminateDockerCliProcess() {
      processChecks += 1;
      return { status: "terminated", reasonCode: "DOCKER_CLI_PROCESS_TERMINATED" };
    }
  };
  try {
    await h.markStartAttempted();
    const first = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    await assert.rejects(
      first.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_CONTAINER_CLEANUP_UNVERIFIED"
    );

    const afterRemoveFailure = await h.journal.listPending();
    assert.equal(afterRemoveFailure[0].quiescent, true);
    assert.ok(afterRemoveFailure[0].reconciled);
    assert.equal(afterRemoveFailure[0].removed, null);
    assert.notEqual(fake.container, null);

    const restarted = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const resumed = await restarted.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(processChecks, 1);
    assert.equal(resumed.results[0].quiescent, true);
    assert.equal(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery repairs the lost rm acknowledgement after a daemon query failure and restart", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({
    status: "running",
    faults: { rm: ["after"], ps: ["pass", "before"] }
  });
  let processChecks = 0;
  const processLifecycle = {
    async terminateDockerCliProcess() {
      processChecks += 1;
      return { status: "terminated", reasonCode: "DOCKER_CLI_PROCESS_TERMINATED" };
    }
  };
  try {
    await h.markStartAttempted();
    const first = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    await assert.rejects(
      first.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_DAEMON_UNAVAILABLE"
    );

    const afterLostAcknowledgement = await h.journal.listPending();
    assert.equal(afterLostAcknowledgement[0].quiescent, true);
    assert.ok(afterLostAcknowledgement[0].reconciled);
    assert.equal(afterLostAcknowledgement[0].removed, null);
    assert.equal(fake.container, null,
      "the fake daemon applied rm even though the client lost its response");

    const restarted = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle,
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const resumed = await restarted.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(processChecks, 1);
    assert.equal(resumed.results[0].quiescent, true);
    assert.equal(resumed.results[0].outcomeKnown, false);
    assert.equal((await h.journal.listPending()).length, 0,
      "restart records container_removed only after absence is observed");
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery stops an orphan container, verifies exit, and records blocked unknown outcome", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running" });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal,
      stopGraceMs: 100
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(result.projectRef, RECOVERY_PROJECT);
    assert.equal(result.reconciledCount, 1);
    assert.equal(result.results[0].quiescent, true);
    assert.equal(result.results[0].outcomeKnown, false);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT");
    assert.ok(fake.calls.some(call => call.args[2] === "stop"));
    assert.ok(fake.calls.some(call => call.args[2] === "rm"));
    assert.equal(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery does not classify an absent container as safe after a start request", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ containerPresent: false });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(result.reconciledCount, 0);
    assert.equal(result.results[0].quiescent, false);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_CONTAINER_ABSENT_DURING_UNCERTAIN_START");
    assert.equal((await h.journal.listPending()).length, 1);
    assert.equal(fake.calls.some(call => call.args[2] === "stop"), false);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery blocks a start request that has no durable CLI process receipt", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "created" });
  try {
    await h.journal.recordIntent(h.identity);
    await h.journal.recordStartRequested({
      executionRef: RECOVERY_EXECUTION,
      actorRef: "actor:test",
      reasonCode: "start_requested_without_process_receipt"
    });
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(result.reconciledCount, 0);
    assert.equal(result.results[0].quiescent, false);
    assert.equal(result.results[0].outcomeKnown, false);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_CLI_PROCESS_RECEIPT_MISSING");
    assert.equal(fake.calls.some(call => call.args[2] === "ps"), false);
    assert.equal(fake.calls.some(call => call.args[2] === "stop"), false);
    assert.equal(fake.calls.some(call => call.args[2] === "rm"), false);
    assert.notEqual(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery removes a created container only after the recorded CLI process is verified gone", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "created" });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    assert.equal(result.reconciledCount, 1);
    assert.equal(result.results[0].quiescent, true);
    assert.equal(result.results[0].outcomeKnown, false);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(
      result.results[0].reasonCode,
      "DOCKER_CREATED_CONTAINER_CLEANED_BUT_START_OUTCOME_UNPROVEN"
    );
    assert.equal(fake.container, null);
    assert.equal(fake.calls.some(call => call.args[2] === "rm"), true);
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery rejects a selected remote context even when default is local", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({
    contextHosts: {
      default: TEST_DOCKER_ENDPOINT,
      remote: "tcp://192.0.2.45:2376"
    }
  });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      dockerContext: "remote",
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal
    });
    await assert.rejects(
      recovery.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_REMOTE_CONTEXT_DENIED"
    );
    assert.equal(fake.calls.length, 1, "only selected context metadata may be read");
    assert.equal(fake.calls.some(call => ["ps", "inspect", "stop", "rm"].includes(call.args[2])), false);
    assert.notEqual(fake.container, null);
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery blocks a changed daemon identity before lifecycle or container actions", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({
    daemonInfo: testDaemonInfo({ ID: "daemon:cormia-replaced-engine" })
  });
  let lifecycleCalls = 0;
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: {
        async terminateDockerCliProcess() {
          lifecycleCalls += 1;
          return { status: "already_exited", reasonCode: "TEST_ALREADY_EXITED" };
        }
      },
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    assert.equal(result.reconciledCount, 0);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_RECOVERY_DAEMON_IDENTITY_MISMATCH");
    assert.equal(lifecycleCalls, 0);
    assert.equal(fake.calls.some(call => ["ps", "inspect", "stop", "rm"].includes(call.args[2])), false);
    assert.equal(fake.container.State.Running, true);
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("legacy pending Docker executions without daemon identity remain blocked during recovery", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort();
  let lifecycleCalls = 0;
  try {
    await h.journal.recordIntent(h.identity);
    await rewriteIntentAsLegacyWithoutDaemonIdentity(h.journal);
    await h.journal.recordStartRequested({
      executionRef: RECOVERY_EXECUTION,
      actorRef: "actor:test",
      reasonCode: "legacy_start_requested"
    });
    await h.journal.recordCliStarted({
      executionRef: RECOVERY_EXECUTION,
      dockerCliPid: 9876,
      actorRef: "actor:test",
      reasonCode: "legacy_cli_started"
    });
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: {
        async terminateDockerCliProcess() {
          lifecycleCalls += 1;
          return { status: "already_exited", reasonCode: "TEST_ALREADY_EXITED" };
        }
      },
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    assert.equal(result.reconciledCount, 0);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_RECOVERY_DAEMON_IDENTITY_MISSING");
    assert.equal(lifecycleCalls, 0);
    assert.equal(fake.calls.some(call => ["ps", "inspect", "stop", "rm"].includes(call.args[2])), false);
    const pending = await h.journal.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].intent.daemonIdentity, undefined);
    assert.equal(pending[0].cliReconciled, null);
    assert.equal(fake.container.State.Running, true);
  } finally {
    await h.cleanup();
  }
});

test("recovery blocks when a local context name is retargeted to another local endpoint", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({
    host: process.platform === "win32"
      ? "npipe:////./pipe/cormia-other-docker-engine"
      : "unix:///var/run/other-docker.sock",
    daemonInfo: TEST_DAEMON_INFO
  });
  let lifecycleCalls = 0;
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      dockerContext: "default",
      processPort: fake.processPort,
      processLifecycle: {
        async terminateDockerCliProcess() {
          lifecycleCalls += 1;
          return { status: "already_exited", reasonCode: "TEST_ALREADY_EXITED" };
        }
      },
      executionJournal: h.journal
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_RECOVERY_DAEMON_IDENTITY_MISMATCH");
    assert.equal(lifecycleCalls, 0);
    assert.equal(fake.calls.some(call => ["ps", "inspect", "stop", "rm"].includes(call.args[2])), false);
    assert.equal(fake.container.State.Running, true);
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("injected Docker transport without an explicit lifecycle verifier cannot reconcile process exit", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort();
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      executionJournal: h.journal
    });
    await assert.rejects(
      recovery.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_PROCESS_LIFECYCLE_REQUIRED"
    );
    assert.deepEqual(fake.calls, [], "must not inspect the daemon or persist a synthetic exit receipt");
    const pending = await h.journal.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].cliReconciled, null);
    assert.equal(fake.container.State.Running, true);
  } finally {
    await h.cleanup();
  }
});

test("Docker recovery refuses to stop a container whose task/plan labels do not match the journal", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({
    status: "running",
    labelOverride: { "cormia.task-ref": "task:another-task" }
  });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      processLifecycle: explicitTestProcessLifecycle(),
      executionJournal: h.journal
    });
    await assert.rejects(
      recovery.reconcileTaskExecutions({ taskRef: RECOVERY_TASK, attempt: 1 }),
      error => error.code === "DOCKER_RECOVERY_CONTAINER_IDENTITY_MISMATCH"
    );
    assert.equal(fake.container.State.Running, true);
    assert.equal((await h.journal.listPending()).length, 1);
    assert.equal(fake.calls.some(call => call.args[2] === "stop"), false);
  } finally {
    await h.cleanup();
  }
});


test("Docker recovery does not touch containers when the recorded CLI process cannot be verified", async () => {
  const h = await makeDurableRecoveryJournal();
  const fake = createFakeRecoveryProcessPort({ status: "running" });
  try {
    await h.markStartAttempted();
    const recovery = createDockerTaskExecutionRecoveryAdapter({
      processPort: fake.processPort,
      executionJournal: h.journal,
      processLifecycle: {
        async terminateDockerCliProcess() {
          return {
            status: "blocked",
            reasonCode: "DOCKER_CLI_PROCESS_IDENTITY_MISMATCH"
          };
        }
      }
    });
    const result = await recovery.reconcileTaskExecutions({
      taskRef: RECOVERY_TASK,
      attempt: 1
    });

    assert.equal(result.reconciledCount, 0);
    assert.equal(result.results[0].quiescent, false);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].reasonCode, "DOCKER_CLI_PROCESS_IDENTITY_MISMATCH");
    assert.equal(fake.calls.some(call => call.args[2] === "ps"), false);
    assert.equal(fake.calls.some(call => call.args[2] === "stop"), false);
    assert.equal(fake.calls.some(call => call.args[2] === "rm"), false);
    assert.equal(fake.container.State.Running, true);
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});


test("Docker runner refuses to spawn when the resource lease is revoked during the start-request journal write", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort();
  const baseJournal = makeFakeExecutionJournal();
  let leaseActive = true;
  const journal = Object.freeze({
    contractVersion: baseJournal.contractVersion,
    projectRef: baseJournal.projectRef,
    records: baseJournal.records,
    recordIntent: command => baseJournal.recordIntent(command),
    async recordStartRequested(command) {
      const result = await baseJournal.recordStartRequested(command);
      leaseActive = false;
      return result;
    },
    recordCliStarted: command => baseJournal.recordCliStarted(command),
    recordTerminal: command => baseJournal.recordTerminal(command),
    recordReconciliation: command => baseJournal.recordReconciliation(command),
    recordContainerRemoved: command => baseJournal.recordContainerRemoved(command)
  });

  try {
    const runner = createDockerTaskWorktreeTestRunner({
      processPort: fake.processPort,
      executionJournal: journal
    });
    await assert.rejects(
      runner.run({
        ...dockerRunContext(workspace),
        assertResourceActive() {
          if (!leaseActive) throw new Error("resource lease revoked during journal persistence");
          return true;
        }
      }),
      error => error.code === "TEST_RESOURCE_LEASE_LOST"
    );

    assert.equal(fake.calls.some(call => call.kind === "spawn"), false,
      "the Docker CLI must not be spawned after lease loss");
    assert.deepEqual(journal.records.map(record => record.eventType), [
      "execution_intended",
      "docker_cli_start_requested",
      "execution_reconciled",
      "container_removed"
    ]);
    assert.equal(journal.records[2].resolution, "spawn_failed");
    assert.equal(journal.records[3].removalStatus, "already_absent");
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});


test("Docker runner durably closes the journal after synchronous spawn failure", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort();
  const journal = makeFakeExecutionJournal();
  const processPort = Object.freeze({
    execFile: fake.processPort.execFile,
    spawn() {
      throw new Error("simulated synchronous spawn failure");
    }
  });
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      processPort,
      executionJournal: journal
    });
    await assert.rejects(
      runner.run(dockerRunContext(workspace)),
      error => error.code === "DOCKER_RUNNER_START_FAILED"
    );
    assert.deepEqual(journal.records.map(record => record.eventType), [
      "execution_intended",
      "docker_cli_start_requested",
      "execution_reconciled",
      "container_removed"
    ]);
    assert.equal(journal.records[2].resolution, "spawn_failed");
    assert.equal(journal.records[2].containerId, null);
    assert.equal(journal.records[3].removalStatus, "already_absent");
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});

test("Docker runner durably closes the journal when asynchronous spawn returns no PID", async () => {
  const workspace = await temporaryWorkspace();
  const fake = createFakeDockerProcessPort();
  const journal = makeFakeExecutionJournal();
  const processPort = Object.freeze({
    execFile: fake.processPort.execFile,
    spawn() {
      return Object.freeze({
        pid: undefined,
        on() { return this; }
      });
    }
  });
  try {
    const runner = createDockerTaskWorktreeTestRunner({
      processPort,
      executionJournal: journal
    });
    await assert.rejects(
      runner.run(dockerRunContext(workspace)),
      error => error.code === "DOCKER_RUNNER_START_FAILED"
    );
    assert.deepEqual(journal.records.map(record => record.eventType), [
      "execution_intended",
      "docker_cli_start_requested",
      "execution_reconciled",
      "container_removed"
    ]);
    assert.equal(journal.records[2].resolution, "spawn_failed");
    assert.equal(journal.records[2].containerId, null);
    assert.equal(journal.records[3].removalStatus, "already_absent");
  } finally {
    await rm(workspace.rootPath, { recursive: true, force: true });
  }
});
