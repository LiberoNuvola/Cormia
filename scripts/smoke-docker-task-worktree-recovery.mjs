/**
 * Real Docker crash/restart qualification for C-06.
 *
 * Process A starts an intentionally long-running test using Cormia's real
 * Docker runner and is force-killed after the container is observed running.
 * Process B reopens the durable journal, verifies/terminates any still-owned
 * Docker CLI, reconciles the actual container and verifies cleanup. The task
 * outcome must remain blocked because the test never produced a terminal result.
 */
import { spawn, execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { createDockerTaskExecutionJournal } from "../runtime/core/docker-task-execution-journal.mjs";
import {
  createDockerTaskExecutionRecoveryAdapter,
  createDockerTaskWorktreeTestRunner
} from "../runtime/reference-worker/task-worktree-test-operation-adapter.mjs";

const execFile = promisify(execFileCallback);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const IMAGE_PATTERN = /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/;
const TIMEOUT_MS = 90000;
const PROJECT_REF = process.env.CORMIA_DOCKER_SMOKE_PROJECT_REF ?? "project:c06-crash-" + randomUUID();
const TASK_REF = process.env.CORMIA_DOCKER_SMOKE_TASK_REF ?? "task:c06-crash-" + randomUUID();
const MANIFEST_DIGEST = "sha256:" + "d".repeat(64);
const PLAN_REF = "plan:c06-real-docker-crash";
const PLAN_DIGEST = "sha256:" + "e".repeat(64);
const STEP_REF = "step:workspace-test";
const TEST_FILE = "c06-crash-fixture.test.mjs";

async function docker(args, timeout = 10000) {
  return execFile("docker", ["--context", "default", ...args], {
    encoding: "utf8", timeout, maxBuffer: 65536, shell: false, windowsHide: true
  });
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function waitForClose(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Child process did not exit.")), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function workerMode() {
  const image = process.env.CORMIA_DOCKER_TEST_IMAGE;
  const workspaceRoot = process.env.CORMIA_DOCKER_SMOKE_WORKSPACE;
  const journalPath = process.env.CORMIA_DOCKER_SMOKE_JOURNAL;
  if (!IMAGE_PATTERN.test(image ?? "") || !workspaceRoot || !journalPath) {
    throw new Error("Worker mode needs a digest-pinned image, workspace and journal.");
  }
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const runner = createDockerTaskWorktreeTestRunner({ executionJournal: journal });
  await runner.run({
    profile: {
      executionProfileId: "c06-real-docker-crash-node22-v1",
      runner: "node-test",
      imageDigest: image,
      testFiles: [TEST_FILE],
      maxRuntimeMs: 600000,
      memoryMiB: 512,
      cpus: 1,
      pidsLimit: 64,
      tmpfsMiB: 64,
      maxOutputBytes: 65536
    },
    workspace: { rootPath: workspaceRoot },
    projectRef: PROJECT_REF,
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    attempt: 1,
    planRef: PLAN_REF,
    planDigest: PLAN_DIGEST,
    stepRef: STEP_REF,
    assertResourceActive() { return true; }
  });
  throw new Error("The deliberate crash fixture unexpectedly completed.");
}

async function recoveryMode() {
  const journalPath = process.env.CORMIA_DOCKER_SMOKE_JOURNAL;
  if (!journalPath) throw new Error("Recovery mode needs the journal path.");
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const recovery = createDockerTaskExecutionRecoveryAdapter({ executionJournal: journal });
  const result = await recovery.reconcileTaskExecutions({ taskRef: TASK_REF, attempt: 1 });
  if (result.reconciledCount !== 1 || result.results.length !== 1 ||
      result.results[0].quiescent !== true ||
      result.results[0].outcomeKnown !== false ||
      result.results[0].classification !== "blocked") {
    throw new Error("Recovery did not preserve the unknown test result: " + JSON.stringify(result));
  }
  const pending = await journal.listPending({ taskRef: TASK_REF, attempt: 1 });
  if (pending.length !== 0) throw new Error("Docker recovery did not close the verified lifecycle.");
  process.stdout.write(JSON.stringify({
    projectRef: result.projectRef,
    taskRef: result.taskRef,
    attempt: result.attempt,
    reconciledCount: result.reconciledCount,
    classification: result.results[0].classification,
    reasonCode: result.results[0].reasonCode
  }) + "\n");
}

async function mainMode() {
  const image = process.env.CORMIA_DOCKER_TEST_IMAGE;
  if (!IMAGE_PATTERN.test(image ?? "")) {
    throw new Error("CORMIA_DOCKER_TEST_IMAGE must be a preloaded repository@sha256:digest.");
  }
  await docker(["info"]);
  await docker(["image", "inspect", image]);

  const workspaceRoot = await mkdtemp(path.join(process.cwd(), ".cormia-c06-crash-workspace-"));
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-c06-crash-state-"));
  const journalPath = path.join(stateRoot, "docker-executions.ndjson");
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  let worker;
  let recoveryProcess;
  let cleanupSafe = false;
  try {
    await writeFile(path.join(workspaceRoot, TEST_FILE), [
      'import test from "node:test";',
      'test("remains active until the host worker is killed", async () => {',
      "  await new Promise(resolve => setTimeout(resolve, 600000));",
      "});"
    ].join("\n"), "utf8");

    const environment = {
      ...process.env,
      CORMIA_DOCKER_TEST_IMAGE: image,
      CORMIA_DOCKER_SMOKE_WORKSPACE: workspaceRoot,
      CORMIA_DOCKER_SMOKE_JOURNAL: journalPath,
      CORMIA_DOCKER_SMOKE_PROJECT_REF: PROJECT_REF,
      CORMIA_DOCKER_SMOKE_TASK_REF: TASK_REF
    };
    worker = spawn(process.execPath, [SCRIPT_PATH, "--worker"], {
      cwd: process.cwd(), env: environment, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let workerError = "";
    worker.stdout.resume();
    worker.stderr.setEncoding("utf8");
    worker.stderr.on("data", chunk => { workerError += chunk; });

    const deadline = Date.now() + TIMEOUT_MS;
    let observedExecution = null;
    let running = false;
    while (Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error("Worker exited before a running container was observed: " + workerError);
      }
      const snapshot = await journal.read();
      observedExecution = snapshot.executions.find(item =>
        item.intent.taskRef === TASK_REF && item.intent.attempt === 1
      ) ?? null;
      if (observedExecution?.cliStarted) {
        try {
          const stateResult = await docker([
            "inspect", "--type", "container", "--format", "{{json .State}}",
            observedExecution.intent.containerName
          ], 5000);
          const state = JSON.parse(stateResult.stdout.trim());
          if (state.Running === true && state.Status === "running") {
            running = true;
            break;
          }
        } catch {
          // Container creation/start may still be in flight.
        }
      }
      await delay(250);
    }
    if (!running || !observedExecution?.cliStarted) {
      throw new Error("Timed out before seeing a running container and durable CLI receipt.");
    }

    // Kill only the worker process. Its Docker CLI child is intentionally left
    // alone so the independent recovery process must discover it by identity.
    if (process.platform === "win32") {
      await execFile("taskkill.exe", ["/F", "/PID", String(worker.pid)], {
        encoding: "utf8", timeout: 10000, shell: false, windowsHide: true
      });
    } else {
      process.kill(worker.pid, "SIGKILL");
    }
    const workerExit = await waitForClose(worker, 10000);
    worker = null;

    recoveryProcess = spawn(process.execPath, [SCRIPT_PATH, "--recover"], {
      cwd: process.cwd(), env: environment, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let recoveryOutput = "";
    let recoveryError = "";
    recoveryProcess.stdout.setEncoding("utf8");
    recoveryProcess.stderr.setEncoding("utf8");
    recoveryProcess.stdout.on("data", chunk => { recoveryOutput += chunk; });
    recoveryProcess.stderr.on("data", chunk => { recoveryError += chunk; });
    const recoveryExit = await waitForClose(recoveryProcess, 30000);
    if (recoveryExit.code !== 0) {
      throw new Error("Second-process Docker recovery failed: " + recoveryError + recoveryOutput);
    }
    recoveryProcess = null;

    const executionRef = observedExecution.intent.executionRef;
    const remaining = await docker([
      "ps", "--all", "--quiet", "--no-trunc",
      "--filter", "label=cormia.execution-ref=" + executionRef
    ]);
    if (remaining.stdout.trim() !== "") {
      throw new Error("A container carrying the crashed execution label remains after recovery.");
    }
    const record = JSON.parse(recoveryOutput.trim().split(/\r?\n/).filter(Boolean).at(-1));
    if (record.classification !== "blocked" || record.reconciledCount !== 1) {
      throw new Error("Recovery incorrectly inferred a successful task: " + JSON.stringify(record));
    }
    console.log("[C-06 real Docker crash/restart] PASS", JSON.stringify({
      image, crashedWorkerPid: workerExit.code ?? workerExit.signal, executionRef, recovery: record
    }));
    cleanupSafe = (await journal.listPending()).length === 0;
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      try {
        if (process.platform === "win32") {
          await execFile("taskkill.exe", ["/F", "/PID", String(worker.pid)], {
            encoding: "utf8", timeout: 5000, shell: false, windowsHide: true
          });
        } else process.kill(worker.pid, "SIGKILL");
      } catch {}
      await waitForClose(worker, 5000).catch(() => {});
    }
    if (recoveryProcess && recoveryProcess.exitCode === null && recoveryProcess.signalCode === null) {
      try { recoveryProcess.kill(); } catch {}
      await waitForClose(recoveryProcess, 5000).catch(() => {});
    }
    if (!cleanupSafe) cleanupSafe = (await journal.listPending().catch(() => [null])).length === 0;
    if (cleanupSafe) {
      await rm(workspaceRoot, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true, force: true });
    } else {
      console.error("[C-06 real Docker crash/restart] unresolved state preserved:", workspaceRoot, stateRoot);
    }
  }
}

if (process.argv[2] === "--worker") {
  workerMode().catch(error => {
    console.error("[C-06 worker] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
} else if (process.argv[2] === "--recover") {
  recoveryMode().catch(error => {
    console.error("[C-06 recovery] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
} else {
  mainMode().catch(error => {
    console.error("[C-06 real Docker crash/restart] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
}
