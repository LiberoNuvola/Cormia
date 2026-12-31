/**
 * Native Windows Docker Engine lifecycle qualification.
 *
 * The Windows Server 2022 GitHub-hosted runner uses Windows containers, so
 * this smoke uses a digest-pinned Windows Nano Server image rather than the
 * Linux Node image used by the Ubuntu TaskWorktreeTestRunner smoke.
 *
 * Worker A starts a real Windows container using the Cormia label contract.
 * Worker A is force-killed while docker.exe remains attached to the container.
 * Process B reopens the durable Docker journal and Task Store, then performs
 * startup recovery through the real outer Supervisor composition.
 *
 * This qualifies the Windows Docker Engine + CLI process recovery boundary.
 * It does not claim that the Linux-only Docker node-test sandbox is portable
 * to Windows containers.
 */
import { spawn, execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { createDockerTaskExecutionJournal } from "../runtime/core/docker-task-execution-journal.mjs";
import { createDockerDaemonIdentity } from "../runtime/core/docker-daemon-identity.mjs";
import { createProjectTaskStore } from "../runtime/core/project-task-store.mjs";
import { createLocalProjectApplicationComposition } from "../runtime/host/local-project-application-composition.mjs";
import { createDockerTaskExecutionRecoveryAdapter } from "../runtime/reference-worker/task-worktree-test-operation-adapter.mjs";

const execFile = promisify(execFileCallback);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const IMAGE_PATTERN = /^mcr\.microsoft\.com\/windows\/nanoserver@sha256:[a-f0-9]{64}$/;
const TIMEOUT_MS = 120_000;
const PROJECT_REF = process.env.CORMIA_DOCKER_WINDOWS_PROJECT_REF ??
  "project:c06-windows-host-" + randomUUID();
const TASK_REF = process.env.CORMIA_DOCKER_WINDOWS_TASK_REF ??
  "task:c06-windows-host-" + randomUUID();
const MANIFEST_DIGEST = "sha256:" + "d".repeat(64);
const PLAN_REF = "plan:c06-windows-host-recovery";
const PLAN_DIGEST = "sha256:" + "e".repeat(64);
const STEP_REF = "step:windows-container-lifecycle";

async function docker(args, timeout = 20_000) {
  return execFile("docker", ["--context", "default", ...args], {
    encoding: "utf8",
    timeout,
    maxBuffer: 65_536,
    shell: false,
    windowsHide: true
  });
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForClose(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Windows smoke child process did not exit.")), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function workerMode() {
  const image = process.env.CORMIA_DOCKER_WINDOWS_IMAGE;
  const journalPath = process.env.CORMIA_DOCKER_WINDOWS_JOURNAL;
  if (!IMAGE_PATTERN.test(image ?? "") || !journalPath) {
    throw new Error("Windows worker mode needs a digest-pinned Nano Server image and journal.");
  }
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const contextResult = await docker([
    "context", "inspect", "default", "--format", "{{json .Endpoints.docker.Host}}"
  ]);
  const infoResult = await docker(["info", "--format", "{{json .}}"]);
  const daemonIdentity = createDockerDaemonIdentity({
    endpoint: JSON.parse(contextResult.stdout.trim()),
    info: JSON.parse(infoResult.stdout.trim())
  });
  const executionRef = randomUUID();
  const containerName = "cormia-test-" + executionRef;
  const expectedLabels = Object.freeze({
    "cormia.execution-ref": executionRef,
    "cormia.project-ref": PROJECT_REF,
    "cormia.task-ref": TASK_REF,
    "cormia.manifest-digest": MANIFEST_DIGEST,
    "cormia.attempt": "1",
    "cormia.plan-ref": PLAN_REF,
    "cormia.plan-digest": PLAN_DIGEST,
    "cormia.step-ref": STEP_REF,
    "cormia.image-digest": image
  });

  await journal.recordIntent({
    executionRef,
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    attempt: 1,
    planRef: PLAN_REF,
    planDigest: PLAN_DIGEST,
    stepRef: STEP_REF,
    containerName,
    imageDigest: image,
    daemonIdentity,
    actorRef: "actor:c06-windows-docker-smoke",
    reasonCode: "windows_docker_execution_intended"
  });
  await journal.recordStartRequested({
    executionRef,
    actorRef: "actor:c06-windows-docker-smoke",
    reasonCode: "windows_docker_cli_start_requested"
  });

  const args = [
    "--context", "default",
    "run", "--pull=never",
    "--name", containerName,
    ...Object.entries(expectedLabels).flatMap(([key, value]) => ["--label", key + "=" + value]),
    // Windows Engine uses the native HNS/NAT networking model. This
    // qualification container exposes no ports and runs only a loopback ping.
    "--network", "nat",
    "--memory", "512m",
    image,
    "cmd.exe", "/S", "/C", "ping -t 127.0.0.1"
  ];
  const child = spawn("docker", args, {
    cwd: process.cwd(),
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"]
  });
  child.once("error", error => {
    process.stderr.write("[C-06 Windows worker] docker spawn failed: " + error.message + "\n");
  });
  if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
    throw new Error("Windows Docker CLI did not expose a process identity.");
  }
  await journal.recordCliStarted({
    executionRef,
    dockerCliPid: child.pid,
    actorRef: "actor:c06-windows-docker-smoke",
    reasonCode: "windows_docker_cli_process_observed"
  });

  // Keep the worker process alive while docker.exe remains attached. The
  // parent smoke process deliberately kills this Node process only, not its
  // child, so the second process must find and reconcile the orphaned CLI.
  await new Promise((resolve, reject) => {
    child.once("close", (code, signal) => {
      reject(new Error("Docker CLI exited before the host worker crash: " +
        JSON.stringify({ code, signal })));
    });
    child.once("error", reject);
  });
}

async function recoveryMode() {
  const journalPath = process.env.CORMIA_DOCKER_WINDOWS_JOURNAL;
  const taskStorePath = process.env.CORMIA_DOCKER_WINDOWS_TASK_STORE;
  const supervisorLockPath = process.env.CORMIA_DOCKER_WINDOWS_SUPERVISOR_LOCK;
  if (!journalPath || !taskStorePath || !supervisorLockPath) {
    throw new Error("Windows recovery mode needs journal, Task Store and Supervisor lock paths.");
  }
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const dockerRecovery = createDockerTaskExecutionRecoveryAdapter({
    executionJournal: journal,
    stopGraceMs: 10_000
  });
  const taskStore = createProjectTaskStore({
    journalPath: taskStorePath,
    projectRef: PROJECT_REF
  });
  const runtime = Object.freeze({
    contractVersion: "cormia.project-runtime/0.1",
    projectRef: PROJECT_REF,
    async preparePlan() { throw new Error("An interrupted task must not be replanned."); },
    async executePlan() { throw new Error("An interrupted task must not be replayed."); },
    getPlanStatus() { return null; },
    discardPreparedPlan() {
      return { discarded: false, reason: "FIXTURE_HAS_NO_PREPARED_PLAN" };
    },
    async retirePlan() { return { retired: true }; }
  });
  const application = createLocalProjectApplicationComposition({
    projectRuntimes: [{
      projectRef: PROJECT_REF,
      runtime,
      dockerExecutionRecovery: dockerRecovery
    }],
    projectStores: [{ projectRef: PROJECT_REF, taskStore }],
    taskRoutingProvider: {
      async resolveVerifiedTaskRoute() { return null; }
    },
    supervisorLockPath,
    modelTaskExecutionRouter: {
      async executeTask() {
        throw new Error("Supervisor must not schedule an interrupted Windows Docker task.");
      }
    },
    supervisorOptions: { maxGlobalConcurrency: 1 }
  });

  try {
    const started = await application.supervisor.start();
    const snapshot = await taskStore.read();
    const recoveredTask = snapshot.tasks.find(item => item.taskRef === TASK_REF);
    const dockerResult = started.recovered[0]?.dockerExecutionRecovery?.[0];
    if (!recoveredTask ||
        recoveredTask.state !== "recovery_required" ||
        recoveredTask.attempt !== 1 ||
        !dockerResult ||
        dockerResult.results.length !== 1 ||
        dockerResult.results[0].quiescent !== true ||
        dockerResult.results[0].outcomeKnown !== false ||
        dockerResult.results[0].classification !== "blocked") {
      throw new Error("Windows Supervisor recovery did not preserve the unknown task result: " +
        JSON.stringify({ recoveredTask, dockerResult }));
    }
    const cycle = await application.supervisor.runCycle();
    if (cycle.scheduledCount !== 0) {
      throw new Error("Windows Supervisor rescheduled the interrupted Docker task.");
    }
    const pending = await journal.listPending({ taskRef: TASK_REF, attempt: 1 });
    if (pending.length !== 0) {
      throw new Error("Windows Docker recovery did not close the verified container lifecycle.");
    }
    process.stdout.write(JSON.stringify({
      projectRef: PROJECT_REF,
      taskRef: TASK_REF,
      attempt: recoveredTask.attempt,
      taskState: recoveredTask.state,
      scheduledAfterRecovery: cycle.scheduledCount,
      reconciledCount: dockerResult.reconciledCount,
      classification: dockerResult.results[0].classification,
      reasonCode: dockerResult.results[0].reasonCode
    }) + "\n");
  } finally {
    await application.supervisor.stop().catch(() => {});
  }
}

async function mainMode() {
  const image = process.env.CORMIA_DOCKER_WINDOWS_IMAGE;
  if (!IMAGE_PATTERN.test(image ?? "")) {
    throw new Error("CORMIA_DOCKER_WINDOWS_IMAGE must be a preloaded nanoserver@sha256:digest.");
  }
  await docker(["info"]);
  await docker(["image", "inspect", image]);

  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-c06-windows-host-"));
  const journalPath = path.join(stateRoot, "docker-executions.ndjson");
  const taskStorePath = path.join(stateRoot, "project-tasks.ndjson");
  const supervisorLockPath = path.join(stateRoot, "supervisor.lock");
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const taskStore = createProjectTaskStore({ journalPath: taskStorePath, projectRef: PROJECT_REF });
  await taskStore.enqueue({
    expectedRevision: 0,
    actorRef: "actor:c06-windows-docker-smoke",
    reasonCode: "windows_docker_smoke_task_enqueued",
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    goal: "Qualify native Windows Docker process and container recovery.",
    sourceRef: "source:c06-windows-docker-smoke",
    maxAttempts: 2,
    dependsOn: []
  });
  await taskStore.claim({
    expectedRevision: 1,
    actorRef: "actor:c06-windows-docker-smoke",
    reasonCode: "windows_docker_smoke_task_claimed",
    taskRef: TASK_REF,
    workerRef: "worker:c06-windows-docker-before-restart"
  });

  const environment = {
    ...process.env,
    CORMIA_DOCKER_WINDOWS_IMAGE: image,
    CORMIA_DOCKER_WINDOWS_JOURNAL: journalPath,
    CORMIA_DOCKER_WINDOWS_TASK_STORE: taskStorePath,
    CORMIA_DOCKER_WINDOWS_SUPERVISOR_LOCK: supervisorLockPath,
    CORMIA_DOCKER_WINDOWS_PROJECT_REF: PROJECT_REF,
    CORMIA_DOCKER_WINDOWS_TASK_REF: TASK_REF
  };
  let worker;
  let recoveryProcess;
  let cleanupSafe = false;
  try {
    worker = spawn(process.execPath, [SCRIPT_PATH, "--worker"], {
      cwd: process.cwd(),
      env: environment,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"]
    });
    let workerError = "";
    worker.stderr.setEncoding("utf8");
    worker.stderr.on("data", chunk => { workerError += chunk; });

    const deadline = Date.now() + TIMEOUT_MS;
    let observedExecution = null;
    let running = false;
    while (Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error("Windows Docker worker exited before container became running: " + workerError);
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
          ], 10_000);
          const state = JSON.parse(stateResult.stdout.trim());
          if (state.Running === true && state.Status === "running") {
            running = true;
            break;
          }
        } catch {
          // Container create/start is still in flight.
        }
      }
      await delay(500);
    }
    if (!running || !observedExecution?.cliStarted) {
      throw new Error("Timed out before seeing a running native Windows container and CLI receipt.");
    }

    // Intentionally terminate only the Node worker; do not use taskkill /T.
    const workerPid = worker.pid;
    await execFile("taskkill.exe", ["/F", "/PID", String(workerPid)], {
      encoding: "utf8",
      timeout: 10_000,
      shell: false,
      windowsHide: true
    });
    const workerExit = await waitForClose(worker, 10_000);
    worker = null;

    recoveryProcess = spawn(process.execPath, [SCRIPT_PATH, "--recover"], {
      cwd: process.cwd(),
      env: environment,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let recoveryOutput = "";
    let recoveryError = "";
    recoveryProcess.stdout.setEncoding("utf8");
    recoveryProcess.stderr.setEncoding("utf8");
    recoveryProcess.stdout.on("data", chunk => { recoveryOutput += chunk; });
    recoveryProcess.stderr.on("data", chunk => { recoveryError += chunk; });
    const recoveryExit = await waitForClose(recoveryProcess, 90_000);
    if (recoveryExit.code !== 0) {
      throw new Error("Windows Supervisor Docker recovery failed: " + recoveryError + recoveryOutput);
    }
    recoveryProcess = null;

    const executionRef = observedExecution.intent.executionRef;
    const remaining = await docker([
      "ps", "--all", "--quiet", "--no-trunc",
      "--filter", "label=cormia.execution-ref=" + executionRef
    ]);
    if (remaining.stdout.trim() !== "") {
      throw new Error("A native Windows container with the crashed execution label remains.");
    }
    const record = JSON.parse(recoveryOutput.trim().split(/\r?\n/).filter(Boolean).at(-1));
    if (record.classification !== "blocked" ||
        record.reconciledCount !== 1 ||
        record.taskState !== "recovery_required" ||
        record.scheduledAfterRecovery !== 0) {
      throw new Error("Windows Supervisor recovery inferred completion or rescheduled the task: " +
        JSON.stringify(record));
    }
    const finalTask = (await taskStore.read()).tasks.find(item => item.taskRef === TASK_REF);
    if (!finalTask || finalTask.state !== "recovery_required" || finalTask.attempt !== 1) {
      throw new Error("Windows Task Store did not persist recovery_required for attempt 1.");
    }
    console.log("[C-06 Windows Docker + Supervisor crash/restart] PASS", JSON.stringify({
      image,
      workerPid,
      workerExit: { code: workerExit.code, signal: workerExit.signal },
      dockerCliPid: observedExecution.cliStarted.dockerCliPid,
      executionRef,
      recovery: record
    }));
    cleanupSafe = (await journal.listPending()).length === 0;
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      try {
        await execFile("taskkill.exe", ["/F", "/PID", String(worker.pid)], {
          encoding: "utf8",
          timeout: 5_000,
          shell: false,
          windowsHide: true
        });
      } catch {}
      await waitForClose(worker, 5_000).catch(() => {});
    }
    if (recoveryProcess && recoveryProcess.exitCode === null && recoveryProcess.signalCode === null) {
      try { recoveryProcess.kill(); } catch {}
      await waitForClose(recoveryProcess, 5_000).catch(() => {});
    }
    if (!cleanupSafe) cleanupSafe = (await journal.listPending().catch(() => [null])).length === 0;
    if (cleanupSafe) {
      await rm(stateRoot, { recursive: true, force: true });
    } else {
      console.error("[C-06 Windows Docker + Supervisor] unresolved state preserved:", stateRoot);
    }
  }
}

if (process.argv[2] === "--worker") {
  workerMode().catch(error => {
    console.error("[C-06 Windows worker] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
} else if (process.argv[2] === "--recover") {
  recoveryMode().catch(error => {
    console.error("[C-06 Windows recovery] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
} else {
  mainMode().catch(error => {
    console.error("[C-06 Windows Docker + Supervisor crash/restart] FAILED:", error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
}
