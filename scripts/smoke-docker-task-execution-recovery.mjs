/**
 * Real-Docker crash/restart qualification for Cormia's production workspace.test runner.
 *
 * A child process invokes createDockerTaskWorktreeTestRunner against an already
 * running Docker daemon. The parent observes the exact labelled container and
 * its durable CLI PID in the journal, then SIGKILLs the Cormia runner process.
 * A fresh process reopens the journal and must stop, inspect and remove the
 * orphan container before the task can be considered safe to recover.
 *
 * No test result is fabricated: the interrupted execution remains blocked even
 * after Docker quiescence and cleanup have been independently confirmed.
 */
import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDockerTaskExecutionJournal } from "../runtime/core/docker-task-execution-journal.mjs";
import {
  createDockerTaskExecutionRecoveryAdapter,
  createDockerTaskWorktreeTestRunner
} from "../runtime/reference-worker/task-worktree-test-operation-adapter.mjs";

const execFile = promisify(execFileCallback);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const IMAGE_PATTERN = /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/;
const SMOKE_MODE = process.argv[2] ?? "parent";
const HANGING_TEST_SOURCE = [
  'import test from "node:test";',
  "",
  'test("intentionally remains active until the host interrupts the runner", async () => {',
  "  await new Promise(() => {",
  "    setInterval(() => {}, 1000);",
  "  });",
  "});",
  ""
].join("\n");

function requiredEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(name + " is required.");
  }
  return value;
}

function readRunnerContext() {
  const raw = requiredEnv("CORMIA_DOCKER_RUNNER_CONTEXT");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Docker runner smoke context is invalid.");
  }
  return value;
}

function createJournal() {
  return createDockerTaskExecutionJournal({
    journalPath: requiredEnv("CORMIA_DOCKER_RECOVERY_JOURNAL"),
    projectRef: requiredEnv("CORMIA_DOCKER_RECOVERY_PROJECT")
  });
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function startProductionRunner() {
  const context = readRunnerContext();
  const journal = createJournal();
  const imageDigest = requiredEnv("CORMIA_DOCKER_TEST_IMAGE");
  const runner = createDockerTaskWorktreeTestRunner({ executionJournal: journal });
  const profile = Object.freeze({
    executionProfileId: "node22-real-crash-recovery-smoke-v1",
    runner: "node-test",
    imageDigest,
    testFiles: ["runner-hold.test.mjs"],
    maxRuntimeMs: 180_000,
    memoryMiB: 256,
    cpus: 0.25,
    pidsLimit: 32,
    tmpfsMiB: 16,
    maxOutputBytes: 16_384
  });

  // This call is intentionally never allowed to return: the parent kills this
  // Cormia process after it observes the exact running container and CLI PID.
  await runner.run({
    profile,
    workspace: { rootPath: context.workspaceRoot },
    projectRef: context.projectRef,
    taskRef: context.taskRef,
    manifestDigest: context.manifestDigest,
    attempt: context.attempt,
    planRef: context.planRef,
    planDigest: context.planDigest,
    stepRef: context.stepRef,
    assertResourceActive() { return true; }
  });
  throw new Error("The intentionally long-running Docker test unexpectedly completed.");
}

async function recoverInFreshProcess() {
  const context = readRunnerContext();
  const journal = createJournal();
  const recovery = createDockerTaskExecutionRecoveryAdapter({
    executionJournal: journal,
    stopGraceMs: 1_000
  });
  const result = await recovery.reconcileTaskExecutions({
    taskRef: context.taskRef,
    attempt: context.attempt
  });
  process.stdout.write(JSON.stringify(result) + "\n");
}

async function dockerContainersForTask(taskRef, attempt) {
  const listed = await execFile("docker", [
    "--context", "default",
    "ps", "--all", "--quiet", "--no-trunc",
    "--filter", "label=cormia.task-ref=" + taskRef,
    "--filter", "label=cormia.attempt=" + String(attempt)
  ], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 16_384,
    windowsHide: true,
    shell: false
  });
  return listed.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
}

async function dockerContainerInspect(containerId) {
  const result = await execFile("docker", [
    "--context", "default", "inspect", "--type", "container",
    "--format", "{{json .}}", containerId
  ], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 65_536,
    windowsHide: true,
    shell: false
  });
  return JSON.parse(result.stdout.trim());
}

async function dockerCliIsExecuting(pid) {
  try {
    const result = await execFile("ps", ["-p", String(pid), "-o", "comm=,stat="], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 4_096,
      windowsHide: true,
      shell: false
    });
    const [command, state] = result.stdout.trim().split(/\s+/);
    return command === "docker" && typeof state === "string" && !state.startsWith("Z");
  } catch {
    return false;
  }
}

async function waitForDockerCliExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await dockerCliIsExecuting(pid))) return true;
    await delay(100);
  }
  return !(await dockerCliIsExecuting(pid));
}

async function parent() {
  const imageDigest = requiredEnv("CORMIA_DOCKER_TEST_IMAGE");
  assert.ok(IMAGE_PATTERN.test(imageDigest),
    "image must be an immutable repository@sha256 reference");

  // A daemon must already be running. This qualification never starts Docker.
  const daemon = await execFile("docker", [
    "--context", "default", "version", "--format", "{{.Server.Version}}"
  ], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 16_384,
    windowsHide: true,
    shell: false
  });

  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-docker-recovery-smoke-"));
  const workspaceRoot = path.join(stateRoot, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  await chmod(workspaceRoot, 0o777);
  await writeFile(path.join(workspaceRoot, "runner-hold.test.mjs"), HANGING_TEST_SOURCE, "utf8");

  const projectRef = "project:cormia-real-docker-recovery:" + randomUUID();
  const taskRef = "task:cormia-real-docker-recovery:" + randomUUID();
  const manifestDigest = digest("manifest:" + taskRef);
  const planRef = "plan:cormia-real-docker-recovery:" + randomUUID();
  const planDigest = digest("plan:" + planRef);
  const context = {
    projectRef,
    taskRef,
    manifestDigest,
    attempt: 1,
    planRef,
    planDigest,
    stepRef: "step:workspace-test",
    workspaceRoot
  };
  const journalPath = path.join(stateRoot, "docker-executions.ndjson");
  const env = {
    ...process.env,
    CORMIA_DOCKER_RUNNER_CONTEXT: JSON.stringify(context),
    CORMIA_DOCKER_RECOVERY_JOURNAL: journalPath,
    CORMIA_DOCKER_RECOVERY_PROJECT: projectRef,
    CORMIA_DOCKER_TEST_IMAGE: imageDigest
  };
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef });
  let runnerProcess;
  let runnerClosePromise;
  let cleanupSafe = false;
  let executionRef = null;

  try {
    runnerProcess = spawn(process.execPath, [SCRIPT_PATH, "--start-runner"], {
      cwd: process.cwd(),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env
    });
    let runnerStdout = "";
    let runnerStderr = "";
    runnerProcess.stdout.setEncoding("utf8");
    runnerProcess.stderr.setEncoding("utf8");
    runnerProcess.stdout.on("data", chunk => { runnerStdout += chunk; });
    runnerProcess.stderr.on("data", chunk => { runnerStderr += chunk; });
    let runnerSpawnError = null;
    runnerProcess.once("error", error => { runnerSpawnError = error; });
    runnerClosePromise = new Promise(resolve => {
      runnerProcess.once("close", (code, signal) => resolve({ code, signal }));
    });

    const deadline = Date.now() + 30_000;
    let pending = [];
    let container = null;
    let containerId = null;
    while (Date.now() < deadline) {
      if (runnerSpawnError) throw runnerSpawnError;
      try {
        pending = await journal.listPending({ taskRef, attempt: 1 });
      } catch (error) {
        if (error?.code !== "DOCKER_EXECUTION_JOURNAL_LOCKED") throw error;
        await delay(50);
        continue;
      }
      if (pending.length === 1 && pending[0].cliStarted) {
        executionRef = pending[0].intent.executionRef;
        const ids = await dockerContainersForTask(taskRef, 1);
        if (ids.length === 1) {
          const candidate = await dockerContainerInspect(ids[0]);
          if (candidate.Id === ids[0] &&
              candidate.State?.Running === true &&
              candidate.State?.Status === "running" &&
              candidate.Config?.Labels?.["cormia.execution-ref"] === executionRef &&
              candidate.Config?.Labels?.["cormia.project-ref"] === projectRef &&
              candidate.Config?.Labels?.["cormia.plan-digest"] === planDigest) {
            containerId = ids[0];
            container = candidate;
            break;
          }
        }
      }
      const closeState = await Promise.race([
        runnerClosePromise.then(value => ({ closed: true, value })),
        delay(150).then(() => ({ closed: false }))
      ]);
      if (closeState.closed) {
        throw new Error(
          "Cormia runner exited before a running container was observed: " +
          JSON.stringify({ close: closeState.value, stdout: runnerStdout, stderr: runnerStderr })
        );
      }
    }

    assert.equal(pending.length, 1,
      "the production runner must durably record one Docker execution intent");
    assert.ok(pending[0].cliStarted,
      "the real Docker CLI process PID must be durably recorded");
    assert.ok(containerId, "a real labelled container must be running before the crash");
    assert.equal(container.State.Running, true);
    assert.equal(container.State.Status, "running");

    // Let the test process and attached Docker CLI settle before killing the
    // Cormia worker, so the assertion proves that a live daemon container
    // survives the host worker crash rather than merely observing startup.
    await delay(500);
    const immediatelyBeforeCrash = await dockerContainerInspect(containerId);
    assert.equal(immediatelyBeforeCrash.State?.Running, true);
    const dockerCliPid = pending[0].cliStarted.dockerCliPid;
    runnerProcess.kill("SIGKILL");
    const crashed = await runnerClosePromise;
    assert.equal(crashed.signal, "SIGKILL",
      "the Cormia runner process must be hard-killed while Docker is running");
    const immediatelyAfterCrash = await dockerContainerInspect(containerId);
    assert.equal(immediatelyAfterCrash.State?.Running, true,
      "the container must remain running after the Cormia worker is killed");

    const recover = spawnSync(process.execPath, [SCRIPT_PATH, "--recover"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env,
      timeout: 30_000,
      maxBuffer: 1_048_576,
      windowsHide: true
    });
    if (recover.error) throw recover.error;
    assert.equal(recover.status, 0,
      "fresh recovery process must finish: " + recover.stderr);
    const recoveryResult = JSON.parse(recover.stdout.trim());
    assert.equal(recoveryResult.projectRef, projectRef);
    assert.equal(recoveryResult.taskRef, taskRef);
    assert.equal(recoveryResult.attempt, 1);
    assert.equal(recoveryResult.reconciledCount, 1);
    assert.equal(recoveryResult.results.length, 1);
    assert.equal(recoveryResult.results[0].executionRef, executionRef);
    assert.equal(recoveryResult.results[0].quiescent, true);
    assert.equal(recoveryResult.results[0].outcomeKnown, false);
    assert.equal(recoveryResult.results[0].classification, "blocked");
    assert.equal(
      recoveryResult.results[0].reasonCode,
      "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT"
    );

    const snapshot = await journal.read();
    assert.equal(snapshot.executions.length, 1);
    assert.equal(snapshot.executions[0].state, "closed");
    assert.equal(snapshot.executions[0].terminal, null,
      "recovery must not invent a test exit result");
    assert.equal(snapshot.executions[0].intent.executionRef, executionRef);

    // Recovery first verifies and terminates the orphaned attached Docker CLI.
    // With Docker's default signal proxy, that SIGTERM may already stop the
    // container before recovery inspects it. Depending on that ordering,
    // recovery either stops a still-running container or observes it exited.
    const cliReconciled = snapshot.executions[0].cliReconciled;
    assert.ok(cliReconciled,
      "the Docker CLI process-exit reconciliation must be durable");
    assert.equal(cliReconciled.dockerCliPid, dockerCliPid);
    assert.ok(["terminated", "already_exited", "pid_reused"].includes(
      cliReconciled.processStatus
    ), "the recorded Docker CLI identity must no longer be active");

    assert.ok([
      "stopped_after_cli_exit",
      "already_exited_after_cli_exit"
    ].includes(snapshot.executions[0].reconciled.resolution),
    "recovery must record the observed post-CLI container-exit path");
    assert.equal(snapshot.executions[0].reconciled.containerStatus, "exited");
    assert.equal(snapshot.executions[0].reconciled.containerId, containerId);
    assert.equal(snapshot.executions[0].removed.containerId, containerId);
    assert.equal((await journal.listPending({ taskRef })).length, 0);
    assert.deepEqual(await dockerContainersForTask(taskRef, 1), []);

    const dockerCliExited = await waitForDockerCliExit(dockerCliPid);
    assert.equal(dockerCliExited, true,
      "the attached Docker CLI child must exit after its container is stopped");

    cleanupSafe = true;
    console.log("[Cormia real Docker crash recovery] PASS", JSON.stringify({
      engine: daemon.stdout.trim(),
      imageDigest,
      crashedRunnerSignal: crashed.signal,
      dockerCliPid,
      dockerCliExited,
      containerId,
      recovery: recoveryResult.results[0],
      journalRevision: snapshot.revision,
      journalState: snapshot.executions[0].state,
      terminalResultFabricated: false,
      containerRemoved: true
    }));
  } finally {
    if (runnerProcess && runnerProcess.exitCode === null &&
        runnerProcess.signalCode === null) {
      runnerProcess.kill("SIGKILL");
      await runnerClosePromise;
    }
    if (cleanupSafe) {
      await rm(stateRoot, { recursive: true, force: true });
    } else {
      console.error(
        "[Cormia real Docker crash recovery] unresolved lifecycle; preserving journal and workspace:",
        stateRoot,
        executionRef
      );
    }
  }
}

function digest(value) {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
}

async function main() {
  if (SMOKE_MODE === "--start-runner") return startProductionRunner();
  if (SMOKE_MODE === "--recover") return recoverInFreshProcess();
  return parent();
}

main().catch(error => {
  console.error("[Cormia real Docker crash recovery] FAILED:", error.code ?? error.name, error.message);
  process.exitCode = 1;
});
