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
import { createServer, request as httpRequest } from "node:http";
import { promisify } from "node:util";
import { mkdtemp, mkdir, open, rename, unlink, writeFile, readFile, appendFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { createDockerTaskExecutionJournal } from "../runtime/core/docker-task-execution-journal.mjs";
import { createProjectTaskStore } from "../runtime/core/project-task-store.mjs";
import { createLocalProjectApplicationComposition } from "../runtime/host/local-project-application-composition.mjs";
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
const FAULT_CONTEXT = "cormia-c06-fault";

async function writeAtomicJsonMarker(markerPath, value) {
  const tempPath = markerPath + "." + process.pid + "." + randomUUID() + ".tmp";
  let handle;
  let published = false;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(JSON.stringify(value), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, markerPath);
    published = true;
  } finally {
    await handle?.close().catch(() => {});
    if (!published) await unlink(tempPath).catch(() => {});
  }
}

async function docker(args, timeout = 10000) {
  return execFile("docker", ["--context", "default", ...args], {
    encoding: "utf8", timeout, maxBuffer: 65536, shell: false, windowsHide: true
  });
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function waitForClose(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Child process did not exit.")), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function readJsonFileOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function waitForJsonFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await readJsonFileOrNull(filePath);
    if (value !== null) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for Docker API fault proxy event: " + filePath);
}

/**
 * A temporary, single-process HTTP proxy for the real local Docker Engine.
 * It withholds exactly one successful container-start acknowledgement until
 * the caller is crashed, then returns one deliberately stale empty container
 * list to the first recovery pass. All other API traffic is forwarded.
 */
function createDockerApiFaultProxy({
  socketPath,
  upstreamSocket,
  startAcceptedPath,
  visibilityHiddenPath,
  tracePath
}) {
  let withheldStart = false;
  let hiddenFirstList = false;
  const activeSockets = new Set();
  let traceQueue = Promise.resolve();
  function trace(event) {
    traceQueue = traceQueue.then(() =>
      appendFile(tracePath, JSON.stringify({
        at: new Date().toISOString(),
        ...event
      }) + "\n", "utf8")
    ).catch(() => {});
  }

  const server = createServer((request, response) => {
    trace({
      phase: "request",
      method: request.method,
      url: request.url,
      upgrade: request.headers.upgrade ?? null,
      connection: request.headers.connection ?? null
    });
    let parsed;
    try {
      parsed = new URL(request.url ?? "/", "http://docker.local");
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }

    // Docker CLI's foreground "run" registers ContainerWait before it
    // issues ContainerStart. This deterministic harness answers only that
    // preparatory wait locally so the start-acknowledgement boundary can be
    // isolated. The response is never used as the task/test result; foreground
    // attach remains open and all lifecycle mutations reach the real Engine.
    const apiPathSegments = parsed.pathname.split("/").filter(Boolean);
    if (request.method === "POST" &&
        apiPathSegments.at(-1) === "wait" &&
        apiPathSegments.at(-3) === "containers") {
      request.resume();
      const waitBody = Buffer.from(JSON.stringify({ StatusCode: 0 }), "utf8");
      trace({
        phase: "pre_start_wait_answered",
        method: request.method,
        url: request.url,
        statusCode: 200,
        response: { StatusCode: 0 }
      });
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(waitBody.length),
        "cache-control": "no-store"
      });
      response.end(waitBody);
      return;
    }

    if (request.method === "GET" &&
        parsed.pathname.endsWith("/containers/json") &&
        !hiddenFirstList) {
      let labels = [];
      try {
        const filters = JSON.parse(parsed.searchParams.get("filters") ?? "{}");
        if (Array.isArray(filters.label)) {
          labels = filters.label;
        } else if (filters.label && typeof filters.label === "object") {
          labels = Object.keys(filters.label);
        }
      } catch {
        labels = [];
      }
      if (labels.some(label =>
        typeof label === "string" && label.startsWith("cormia.execution-ref=")
      )) {
        hiddenFirstList = true;
        request.resume();
        response.writeHead(200, {
          "content-type": "application/json",
          "content-length": "2",
          "cache-control": "no-store"
        });
        response.end("[]");
        void writeAtomicJsonMarker(visibilityHiddenPath, {
          method: request.method,
          path: request.url,
          injectedAt: new Date().toISOString(),
          result: []
        }).catch(error => {
          trace({ phase: "visibility_marker_write_failed", message: error.message });
        });
        return;
      }
    }

    const upstreamRequest = httpRequest({
      socketPath: upstreamSocket,
      method: request.method,
      path: request.url,
      headers: request.headers,
      agent: false
    });

    upstreamRequest.on("response", upstreamResponse => {
      const isStartRequest = request.method === "POST" &&
        /\/containers\/[^/]+\/start$/.test(parsed.pathname);
      trace({
        phase: "upstream_response",
        method: request.method,
        url: request.url,
        statusCode: upstreamResponse.statusCode,
        statusMessage: upstreamResponse.statusMessage
      });
      if (isStartRequest && upstreamResponse.statusCode === 204 && !withheldStart) {
        withheldStart = true;
        upstreamResponse.resume();
        void writeAtomicJsonMarker(startAcceptedPath, {
          method: request.method,
          path: request.url,
          statusCode: upstreamResponse.statusCode,
          receivedAt: new Date().toISOString(),
          responseWithheld: true
        }).catch(error => {
          trace({ phase: "start_acknowledgement_marker_write_failed", message: error.message });
        });
        // Intentionally do not send the 204 to the Docker CLI. The host worker
        // is killed after this durable marker; recovery terminates that exact
        // orphan CLI process and queries the real Engine again.
        return;
      }
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });

    upstreamRequest.on("error", error => {
      trace({
        phase: "upstream_error",
        method: request.method,
        url: request.url,
        message: error.message,
        code: error.code ?? null
      });
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain" });
        response.end("Docker API fault proxy upstream error: " + error.message);
      } else {
        response.destroy(error);
      }
    });
    request.pipe(upstreamRequest);
  });

  server.on("connection", socket => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  // Docker CLI attaches through Docker's HTTP Upgrade/hijack response.
  // Use Node's HTTP upgrade client so the 101 handshake is parsed and relayed
  // before the bidirectional raw stream is connected.
  server.on("upgrade", (request, clientSocket, head) => {
    trace({
      phase: "upgrade",
      method: request.method,
      url: request.url,
      upgrade: request.headers.upgrade ?? null
    });
    activeSockets.add(clientSocket);
    const upstreamRequest = httpRequest({
      socketPath: upstreamSocket,
      method: request.method,
      path: request.url,
      headers: request.headers,
      agent: false
    });

    function forwardUpgradeHeaders(upstreamResponse) {
      const headers = [];
      for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
        headers.push(
          upstreamResponse.rawHeaders[index] + ": " +
          upstreamResponse.rawHeaders[index + 1]
        );
      }
      clientSocket.write(
        "HTTP/" + upstreamResponse.httpVersion + " " +
        upstreamResponse.statusCode + " " + upstreamResponse.statusMessage +
        "\r\n" + headers.join("\r\n") + "\r\n\r\n"
      );
    }

    upstreamRequest.on("upgrade", (upstreamResponse, upstreamSocketStream, upstreamHead) => {
      trace({
        phase: "upstream_upgrade",
        method: request.method,
        url: request.url,
        statusCode: upstreamResponse.statusCode,
        statusMessage: upstreamResponse.statusMessage
      });
      activeSockets.add(upstreamSocketStream);
      upstreamSocketStream.once("close", () => activeSockets.delete(upstreamSocketStream));
      forwardUpgradeHeaders(upstreamResponse);
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
      if (head.length > 0) upstreamSocketStream.write(head);
      clientSocket.pipe(upstreamSocketStream);
      upstreamSocketStream.pipe(clientSocket);
      clientSocket.on("error", () => upstreamSocketStream.destroy());
    });

    upstreamRequest.on("response", upstreamResponse => {
      trace({
        phase: "upstream_upgrade_rejected",
        method: request.method,
        url: request.url,
        statusCode: upstreamResponse.statusCode,
        statusMessage: upstreamResponse.statusMessage
      });
      forwardUpgradeHeaders(upstreamResponse);
      upstreamResponse.pipe(clientSocket);
    });

    upstreamRequest.on("error", error => {
      trace({
        phase: "upstream_upgrade_error",
        method: request.method,
        url: request.url,
        code: error.code ?? null,
        message: error.message
      });
      if (!clientSocket.destroyed) {
        clientSocket.end(
          "HTTP/1.1 502 Bad Gateway\r\n" +
          "Connection: close\r\n" +
          "Content-Length: 0\r\n\r\n"
        );
      }
    });

    upstreamRequest.end();
  });

  return Object.freeze({
    async listen() {
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(socketPath);
      });
    },
    async flush() {
      await traceQueue;
    },
    async close() {
      const closed = new Promise(resolve => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
      server.closeAllConnections?.();
      for (const socket of activeSockets) socket.destroy();
      await Promise.race([closed, delay(5_000)]);
      server.unref();
      await rm(socketPath, { force: true });
      await traceQueue;
    }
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
  const runner = createDockerTaskWorktreeTestRunner({
    executionJournal: journal,
    dockerContext: process.env.CORMIA_DOCKER_FAULT_CONTEXT ?? "default",
    // Foreground CLI remains alive while the test container executes. The
    // smoke kills this worker only after proving the container is running;
    // signal proxy is disabled so that recovery must stop the daemon-side effect.
    sigProxy: false
  });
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
  const taskStorePath = process.env.CORMIA_DOCKER_SMOKE_TASK_STORE;
  const supervisorLockPath = process.env.CORMIA_DOCKER_SMOKE_SUPERVISOR_LOCK;
  if (!journalPath || !taskStorePath || !supervisorLockPath) {
    throw new Error("Recovery mode needs the Docker journal, Task Store and Supervisor lock paths.");
  }
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const dockerRecovery = createDockerTaskExecutionRecoveryAdapter({
    executionJournal: journal,
    dockerContext: process.env.CORMIA_DOCKER_FAULT_CONTEXT ?? "default"
  });
  const taskStore = createProjectTaskStore({
    journalPath: taskStorePath,
    projectRef: PROJECT_REF
  });
  const runtime = Object.freeze({
    contractVersion: "cormia.project-runtime/0.1",
    projectRef: PROJECT_REF,
    async preparePlan() { throw new Error("An interrupted task must not be replanned during startup recovery."); },
    async executePlan() { throw new Error("An interrupted task must not be replayed during startup recovery."); },
    getPlanStatus() { return null; },
    discardPreparedPlan() {
      return { discarded: false, reason: "TEST_RUNTIME_DOES_NOT_PREPARE_PLANS" };
    },
    async retirePlan() { return { retired: true }; }
  });
  const application = createLocalProjectApplicationComposition({
    projectRuntimes: [{
      projectRef: PROJECT_REF,
      runtime,
      dockerExecutionRecovery: dockerRecovery
    }],
    // Deliberately omit dockerExecutionRecovery from projectStores. The outer
    // composition must bind the host-only recovery port by projectRef.
    projectStores: [{ projectRef: PROJECT_REF, taskStore }],
    taskRoutingProvider: {
      async resolveVerifiedTaskRoute() { return null; }
    },
    supervisorLockPath,
    modelTaskExecutionRouter: {
      async executeTask() {
        throw new Error("Supervisor must not schedule an interrupted task after recovery.");
      }
    },
    supervisorOptions: { maxGlobalConcurrency: 1 }
  });

  try {
    const expectDelayedVisibility = process.argv[3] === "--expect-delayed-visibility";
    let started;
    try {
      started = await application.supervisor.start();
    } catch (error) {
      const expectedFailure = expectDelayedVisibility &&
        error?.code === "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED" &&
        String(error.message).includes("PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT");
      if (!expectedFailure) throw error;

      const snapshot = await taskStore.read();
      const interruptedTask = snapshot.tasks.find(item => item.taskRef === TASK_REF);
      const pending = await journal.listPending({ taskRef: TASK_REF, attempt: 1 });
      const stateRoot = path.dirname(journalPath);
      const hiddenList = await waitForJsonFile(
        path.join(stateRoot, "docker-first-list-hidden.json"), 5_000
      );
      if (!interruptedTask ||
          interruptedTask.state !== "running" ||
          interruptedTask.attempt !== 1 ||
          pending.length !== 1 ||
          !pending[0].cliReconciled ||
          pending[0].reconciled !== null ||
          pending[0].removed !== null) {
        throw new Error("Fail-closed Supervisor startup did not preserve the unresolved Docker attempt: " +
          JSON.stringify({ interruptedTask, pending }));
      }

      process.stdout.write(JSON.stringify({
        projectRef: PROJECT_REF,
        taskRef: TASK_REF,
        attempt: interruptedTask.attempt,
        taskState: interruptedTask.state,
        scheduledAfterRecovery: 0,
        classification: "blocked",
        reasonCode: "DOCKER_CONTAINER_ABSENT_DURING_UNCERTAIN_START",
        supervisorStartFailure: error.code,
        failureReasonCode: "PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT",
        cliReconciled: true,
        pendingCount: pending.length,
        injectedVisibility: hiddenList.result
      }) + "\n");
      return;
    }

    const snapshot = await taskStore.read();
    const recoveredTask = snapshot.tasks.find(item => item.taskRef === TASK_REF);
    const dockerResult = started.recovered[0]?.dockerExecutionRecovery?.[0];
    const dockerOutcome = dockerResult?.results?.[0];
    if (!recoveredTask ||
        recoveredTask.state !== "recovery_required" ||
        recoveredTask.attempt !== 1 ||
        !dockerResult ||
        dockerResult.results.length !== 1 ||
        dockerOutcome?.outcomeKnown !== false ||
        dockerOutcome?.classification !== "blocked" ||
        (expectDelayedVisibility
          ? dockerOutcome.quiescent !== false ||
            dockerOutcome.reasonCode !== "DOCKER_CONTAINER_ABSENT_DURING_UNCERTAIN_START"
          : dockerOutcome.quiescent !== true)) {
      const stateRoot = path.dirname(journalPath);
      const proxyTrace = await readFile(path.join(stateRoot, "docker-api-proxy-trace.ndjson"), "utf8")
        .catch(() => "");
      const hiddenList = await readJsonFileOrNull(path.join(stateRoot, "docker-first-list-hidden.json"));
      throw new Error("Supervisor did not preserve the interrupted task as recovery_required: " +
        JSON.stringify({
          recoveredTask,
          dockerResult,
          expectDelayedVisibility,
          hiddenList,
          proxyTrace: proxyTrace.split(/\r?\n/).filter(Boolean).slice(-40)
        }));
    }
    const cycle = await application.supervisor.runCycle();
    if (cycle.scheduledCount !== 0) {
      throw new Error("Supervisor scheduled an interrupted Docker task after recovery.");
    }
    const pending = await journal.listPending({ taskRef: TASK_REF, attempt: 1 });
    if (pending.length !== (expectDelayedVisibility ? 1 : 0)) {
      throw new Error("Supervisor Docker recovery closed or retained the wrong lifecycle state: " +
        JSON.stringify({ pending: pending.length, expectDelayedVisibility }));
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
  const image = process.env.CORMIA_DOCKER_TEST_IMAGE;
  if (!IMAGE_PATTERN.test(image ?? "")) {
    throw new Error("CORMIA_DOCKER_TEST_IMAGE must be a preloaded repository@sha256:digest.");
  }
  await docker(["info"]);
  await docker(["image", "inspect", image]);
  const contextResult = await docker([
    "context", "inspect", "default", "--format", "{{json .Endpoints.docker.Host}}"
  ]);
  const contextHost = JSON.parse(contextResult.stdout.trim());
  if (typeof contextHost !== "string" || !contextHost.startsWith("unix://")) {
    throw new Error("The real Docker fault-injection smoke requires the local Unix socket context.");
  }
  const upstreamSocket = contextHost.slice("unix://".length);

  const workspaceRoot = await mkdtemp(path.join(process.cwd(), ".cormia-c06-crash-workspace-"));
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-c06-crash-state-"));
  const journalPath = path.join(stateRoot, "docker-executions.ndjson");
  const taskStorePath = path.join(stateRoot, "project-tasks.ndjson");
  const supervisorLockPath = path.join(stateRoot, "supervisor.lock");
  const dockerConfigPath = path.join(stateRoot, "docker-config");
  const proxySocket = path.join(stateRoot, "docker-api-proxy.sock");
  const startAcceptedPath = path.join(stateRoot, "docker-start-ack-withheld.json");
  const visibilityHiddenPath = path.join(stateRoot, "docker-first-list-hidden.json");
  const proxyTracePath = path.join(stateRoot, "docker-api-proxy-trace.ndjson");
  const journal = createDockerTaskExecutionJournal({ journalPath, projectRef: PROJECT_REF });
  const taskStore = createProjectTaskStore({ journalPath: taskStorePath, projectRef: PROJECT_REF });
  await taskStore.enqueue({
    expectedRevision: 0,
    actorRef: "actor:c06-real-docker-smoke",
    reasonCode: "c06_crash_qualification_task_enqueued",
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    goal: "Run an intentionally long Docker-backed test and recover without inferring completion.",
    sourceRef: "source:c06-real-docker-smoke",
    maxAttempts: 2,
    dependsOn: []
  });
  await taskStore.claim({
    expectedRevision: 1,
    actorRef: "actor:c06-real-docker-smoke",
    reasonCode: "c06_crash_qualification_task_claimed",
    taskRef: TASK_REF,
    workerRef: "worker:c06-crash-before-host-restart"
  });
  let worker;
  let recoveryProcess;
  let faultProxy;
  let observedExecution = null;
  let cleanupSafe = false;
  try {
    await mkdir(dockerConfigPath, { recursive: true });
    faultProxy = createDockerApiFaultProxy({
      socketPath: proxySocket,
      upstreamSocket,
      startAcceptedPath,
      visibilityHiddenPath,
      tracePath: proxyTracePath
    });
    await faultProxy.listen();
    await execFile("docker", [
      "--config", dockerConfigPath,
      "context", "create",
      "--docker", "host=unix://" + proxySocket,
      FAULT_CONTEXT
    ], {
      encoding: "utf8", timeout: 10000, maxBuffer: 16384,
      shell: false, windowsHide: true
    });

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
      CORMIA_DOCKER_SMOKE_TASK_STORE: taskStorePath,
      CORMIA_DOCKER_SMOKE_SUPERVISOR_LOCK: supervisorLockPath,
      CORMIA_DOCKER_SMOKE_PROJECT_REF: PROJECT_REF,
      CORMIA_DOCKER_SMOKE_TASK_REF: TASK_REF,
      DOCKER_CONFIG: dockerConfigPath,
      CORMIA_DOCKER_FAULT_CONTEXT: FAULT_CONTEXT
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
    let running = false;
    let startAcknowledgement = null;
    while (Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error("Worker exited before the Docker Engine accepted start: " + workerError);
      }
      const snapshot = await journal.read();
      observedExecution = snapshot.executions.find(item =>
        item.intent.taskRef === TASK_REF && item.intent.attempt === 1
      ) ?? null;
      if (observedExecution?.cliStarted) {
        startAcknowledgement = await readJsonFileOrNull(startAcceptedPath);
        if (startAcknowledgement?.statusCode === 204) {
          try {
            // This query bypasses the fault proxy and verifies the actual
            // engine state after the proxy has withheld the CLI's start ACK.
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
            // The real Engine may need a short interval to expose Running.
          }
        }
      }
      await delay(100);
    }
    if (!running || !observedExecution?.cliStarted ||
        startAcknowledgement?.statusCode !== 204 ||
        startAcknowledgement.responseWithheld !== true) {
      await faultProxy.flush();
      const trace = await readFile(proxyTracePath, "utf8").catch(() => "");
      const startMarker = await readJsonFileOrNull(startAcceptedPath);
      throw new Error("Timed out before proving a real Engine start ACK was withheld from Docker CLI: " +
        JSON.stringify({ startMarker, proxyTrace: trace.split(/\r?\n/).filter(Boolean).slice(-40) }));
    }
    await faultProxy.flush();
    const proxyEvents = (await readFile(proxyTracePath, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const preStartWaitCount = proxyEvents.filter(event =>
      event.phase === "pre_start_wait_answered"
    ).length;
    if (preStartWaitCount !== 1) {
      throw new Error("Foreground crash fixture did not isolate exactly one preparatory ContainerWait: " +
        JSON.stringify({ preStartWaitCount }));
    }

    // Kill only the worker process. Its Docker CLI child is intentionally left
    // alone so the independent recovery process must discover it by identity.
    const workerPid = worker.pid;
    if (process.platform === "win32") {
      await execFile("taskkill.exe", ["/F", "/PID", String(worker.pid)], {
        encoding: "utf8", timeout: 10000, shell: false, windowsHide: true
      });
    } else {
      process.kill(worker.pid, "SIGKILL");
    }
    const workerExit = await waitForClose(worker, 10000);
    worker = null;

    const executionRef = observedExecution.intent.executionRef;
    recoveryProcess = spawn(process.execPath, [SCRIPT_PATH, "--recover", "--expect-delayed-visibility"], {
      cwd: process.cwd(), env: environment, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let firstRecoveryOutput = "";
    let firstRecoveryError = "";
    recoveryProcess.stdout.setEncoding("utf8");
    recoveryProcess.stderr.setEncoding("utf8");
    recoveryProcess.stdout.on("data", chunk => { firstRecoveryOutput += chunk; });
    recoveryProcess.stderr.on("data", chunk => { firstRecoveryError += chunk; });
    const firstRecoveryExit = await waitForClose(recoveryProcess, 30000);
    if (firstRecoveryExit.code !== 0) {
      throw new Error("First delayed-visibility recovery pass failed: " +
        firstRecoveryError + firstRecoveryOutput);
    }
    recoveryProcess = null;
    const firstRecovery = JSON.parse(
      firstRecoveryOutput.trim().split(/\r?\n/).filter(Boolean).at(-1)
    );
    if (firstRecovery.classification !== "blocked" ||
        firstRecovery.reasonCode !== "DOCKER_CONTAINER_ABSENT_DURING_UNCERTAIN_START" ||
        firstRecovery.taskState !== "running" ||
        firstRecovery.supervisorStartFailure !== "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED" ||
        firstRecovery.failureReasonCode !== "PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT" ||
        firstRecovery.cliReconciled !== true ||
        firstRecovery.pendingCount !== 1 ||
        firstRecovery.scheduledAfterRecovery !== 0) {
      throw new Error("First recovery pass treated the injected stale list as proof of absence: " +
        JSON.stringify(firstRecovery));
    }
    const hiddenListEvent = await waitForJsonFile(visibilityHiddenPath, 5000);
    const stillPresent = await docker([
      "ps", "--all", "--quiet", "--no-trunc",
      "--filter", "label=cormia.execution-ref=" + executionRef
    ]);
    if (stillPresent.stdout.trim().split(/\r?\n/).filter(Boolean).length !== 1) {
      throw new Error("The real Docker Engine no longer reports the execution after the injected stale list.");
    }

    // A second independent process simulates another host restart after the
    // daemon's resource listing has become visible again.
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

    const remaining = await docker([
      "ps", "--all", "--quiet", "--no-trunc",
      "--filter", "label=cormia.execution-ref=" + executionRef
    ]);
    if (remaining.stdout.trim() !== "") {
      throw new Error("A container carrying the crashed execution label remains after recovery.");
    }
    const record = JSON.parse(recoveryOutput.trim().split(/\r?\n/).filter(Boolean).at(-1));
    if (record.classification !== "blocked" ||
        record.reconciledCount !== 1 ||
        record.taskState !== "recovery_required" ||
        record.scheduledAfterRecovery !== 0) {
      throw new Error("Second Supervisor recovery inferred completion or rescheduled the interrupted task: " +
        JSON.stringify(record));
    }
    const taskSnapshot = await taskStore.read();
    const recoveredTask = taskSnapshot.tasks.find(item => item.taskRef === TASK_REF);
    if (!recoveredTask || recoveredTask.state !== "recovery_required" || recoveredTask.attempt !== 1) {
      throw new Error("Task Store did not persist recovery_required for the interrupted attempt.");
    }
    console.log("[C-06 real Docker API fault-injection + Supervisor restart] PASS", JSON.stringify({
      image,
      workerPid,
      workerExit: { code: workerExit.code, signal: workerExit.signal },
      dockerCliPid: observedExecution.cliStarted.dockerCliPid,
      executionRef,
      daemonStartAcknowledgement: startAcknowledgement,
      firstRecovery,
      injectedVisibilityDelay: hiddenListEvent,
      secondRecovery: record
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
    if (!cleanupSafe && observedExecution?.cliStarted) {
      const previousDockerConfig = process.env.DOCKER_CONFIG;
      process.env.DOCKER_CONFIG = dockerConfigPath;
      try {
        const recovery = createDockerTaskExecutionRecoveryAdapter({
          executionJournal: journal,
          dockerContext: FAULT_CONTEXT,
          stopGraceMs: 2_000
        });
        // Failure-path cleanup is still proof-gated and scoped to this one
        // execution label. A second pass handles the intentionally stale
        // first list response if the daemon accepted the start request.
        await recovery.reconcileTaskExecutions({ taskRef: TASK_REF, attempt: 1 });
        if ((await journal.listPending({ taskRef: TASK_REF, attempt: 1 })).length > 0) {
          await recovery.reconcileTaskExecutions({ taskRef: TASK_REF, attempt: 1 });
        }
      } catch (error) {
        console.error("[C-06 failure cleanup] blocked:", error.code ?? error.name, error.message);
      } finally {
        if (previousDockerConfig === undefined) delete process.env.DOCKER_CONFIG;
        else process.env.DOCKER_CONFIG = previousDockerConfig;
      }
    }
    if (!cleanupSafe) cleanupSafe = (await journal.listPending().catch(() => [null])).length === 0;
    if (faultProxy) await faultProxy.close().catch(() => {});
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
    const message = "[C-06 real Docker crash/restart] FAILED: " +
      (error.code ?? error.name) + " " + error.message + "\\n";
    process.stderr.write(message, () => process.exit(1));
  });
}
