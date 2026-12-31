/**
 * Host-pinned, task-worktree-scoped Node test execution.
 *
 * The model may request only a host-registered executionProfileId. It cannot
 * provide a command, image, argument list, environment variable, mount or path.
 * The Docker runner uses a digest-pinned image, no network, read-only container
 * root, dropped capabilities, bounded resources and one task-worktree mount.
 *
 * This adapter must be registered behind the Project Runtime Capability Broker.
 * workspace.test always requires a live task-bound Resource Lease.
 */

import { execFile as execFileCallback, spawn } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { terminateDockerCliProcess } from "../host/docker-cli-process-lifecycle.mjs";
import {
  createDockerDaemonIdentity,
  sameDockerDaemonIdentity
} from "../core/docker-daemon-identity.mjs";

const execFile = promisify(execFileCallback);
const IMAGE_DIGEST = /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/;
const MAX_OUTPUT_BYTES = 1_048_576;

export class TaskWorktreeTestError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "TaskWorktreeTestError";
    this.code = code;
  }
}

function isText(value, max = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= max &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function exactDataObject(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function normalizeRelativePath(value) {
  if (!isText(value, 512) || value.includes("\0") || value.includes("\\")) {
    throw new TaskWorktreeTestError("TEST_PROFILE_PATH_INVALID");
  }
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    throw new TaskWorktreeTestError("TEST_PROFILE_ABSOLUTE_PATH_DENIED");
  }
  const segments = value.split("/");
  if (segments.some(segment =>
    segment === "" || segment === "." || segment === ".." ||
    /[<>:"|?*\x00-\x1f]/.test(segment) ||
    segment.endsWith(".") || segment.endsWith(" ")
  )) {
    throw new TaskWorktreeTestError("TEST_PROFILE_PATH_NON_CANONICAL");
  }
  return segments.join("/");
}

function validateProfile(profile) {
  if (!exactDataObject(profile, [
    "executionProfileId", "runner", "imageDigest", "testFiles",
    "maxRuntimeMs", "memoryMiB", "cpus", "pidsLimit",
    "tmpfsMiB", "maxOutputBytes"
  ]) ||
      !isText(profile.executionProfileId, 128) ||
      profile.runner !== "node-test" ||
      typeof profile.imageDigest !== "string" ||
      !IMAGE_DIGEST.test(profile.imageDigest) ||
      !Array.isArray(profile.testFiles) ||
      profile.testFiles.length < 1 ||
      profile.testFiles.length > 128 ||
      !Number.isSafeInteger(profile.maxRuntimeMs) ||
      profile.maxRuntimeMs < 1_000 || profile.maxRuntimeMs > 600_000 ||
      !Number.isSafeInteger(profile.memoryMiB) ||
      profile.memoryMiB < 256 || profile.memoryMiB > 8_192 ||
      typeof profile.cpus !== "number" ||
      !Number.isFinite(profile.cpus) || profile.cpus < 0.25 || profile.cpus > 8 ||
      !Number.isSafeInteger(profile.pidsLimit) ||
      profile.pidsLimit < 32 || profile.pidsLimit > 512 ||
      !Number.isSafeInteger(profile.tmpfsMiB) ||
      profile.tmpfsMiB < 16 || profile.tmpfsMiB > 1_024 ||
      !Number.isSafeInteger(profile.maxOutputBytes) ||
      profile.maxOutputBytes < 4_096 || profile.maxOutputBytes > MAX_OUTPUT_BYTES) {
    throw new TypeError("Host test execution profile is invalid.");
  }
  const files = profile.testFiles.map(normalizeRelativePath);
  if (new Set(files).size !== files.length) {
    throw new TypeError("Host test profile contains duplicate paths.");
  }
  return Object.freeze({
    ...profile,
    testFiles: Object.freeze(files)
  });
}

async function readLocalDockerDaemonIdentity({
  executeFile,
  dockerExecutable,
  dockerContext,
  errorPrefix
}) {
  let endpoint;
  try {
    const contextResult = await executeFile(dockerExecutable, [
      "context", "inspect", dockerContext, "--format", "{{json .Endpoints.docker.Host}}"
    ], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16_384,
      windowsHide: true,
      shell: false
    });
    endpoint = JSON.parse(contextResult.stdout.trim());
  } catch {
    throw new TaskWorktreeTestError(errorPrefix + "_LOCAL_CONTEXT_UNAVAILABLE");
  }

  const localEndpoint = process.platform === "win32"
    ? typeof endpoint === "string" && endpoint.startsWith("npipe://")
    : typeof endpoint === "string" && endpoint.startsWith("unix://");
  if (!localEndpoint) {
    throw new TaskWorktreeTestError(
      errorPrefix === "DOCKER"
        ? "DOCKER_CONTEXT_NOT_LOCAL"
        : errorPrefix + "_REMOTE_CONTEXT_DENIED"
    );
  }

  let info;
  try {
    const infoResult = await executeFile(dockerExecutable, [
      "--context", dockerContext, "info", "--format", "{{json .}}"
    ], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 65_536,
      windowsHide: true,
      shell: false
    });
    info = JSON.parse(infoResult.stdout.trim());
  } catch {
    throw new TaskWorktreeTestError(errorPrefix + "_DAEMON_IDENTITY_UNAVAILABLE");
  }

  try {
    return createDockerDaemonIdentity({ endpoint, info });
  } catch {
    throw new TaskWorktreeTestError(errorPrefix + "_DAEMON_IDENTITY_INVALID");
  }
}

function normalizeCanonicalPath(value) {
  let normalized = path.win32.normalize(value);
  if (normalized.startsWith("\\\\?\\UNC\\")) {
    normalized = "\\\\" + normalized.slice(8);
  } else if (normalized.startsWith("\\\\?\\")) {
    normalized = normalized.slice(4);
  }
  return normalized.toLowerCase();
}

function sameCanonicalPath(left, right) {
  if (process.platform !== "win32") {
    return path.resolve(left) === path.resolve(right);
  }
  return normalizeCanonicalPath(left) === normalizeCanonicalPath(right);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative);
}

async function verifyTestFiles(workspace, files) {
  if (!workspace || !isText(workspace.rootPath, 4_096) || !path.isAbsolute(workspace.rootPath)) {
    throw new TaskWorktreeTestError("TEST_WORKSPACE_INVALID");
  }
  const rootStat = await lstat(workspace.rootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new TaskWorktreeTestError("TEST_WORKSPACE_ROOT_UNSAFE");
  }
  // Use the resolved root for all subsequent inspection and mounting. Windows
  // may expose the same directory through DOS, 8.3, or extended-length paths;
  // string equality is not a filesystem identity check.
  const root = await realpath(workspace.rootPath);
  for (const relativePath of files) {
    const segments = relativePath.split("/");
    let current = root;
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      let stat;
      try {
        stat = await lstat(current);
      } catch {
        throw new TaskWorktreeTestError("TEST_PROFILE_FILE_MISSING");
      }
      if (stat.isSymbolicLink()) {
        throw new TaskWorktreeTestError("TEST_PROFILE_SYMLINK_DENIED");
      }
      if (index < segments.length - 1 && !stat.isDirectory()) {
        throw new TaskWorktreeTestError("TEST_PROFILE_PARENT_NOT_DIRECTORY");
      }
      if (index === segments.length - 1 && !stat.isFile()) {
        throw new TaskWorktreeTestError("TEST_PROFILE_TARGET_NOT_REGULAR_FILE");
      }
    }
    const canonical = await realpath(current);
    if (!isWithin(root, canonical)) {
      throw new TaskWorktreeTestError("TEST_PROFILE_PATH_ESCAPE");
    }
  }
  return root;
}

function boundedAppend(current, chunk, maximum) {
  const next = current + chunk.toString("utf8");
  if (Buffer.byteLength(next, "utf8") > maximum) {
    throw new TaskWorktreeTestError("TEST_OUTPUT_LIMIT_EXCEEDED");
  }
  return next;
}

/**
 * Executes one immutable host profile through Docker. The only command sent
 * inside the container is Node's built-in test runner with host-pinned files.
 */
export function createDockerTaskWorktreeTestRunner({
  dockerExecutable = "docker",
  dockerContext = "default",
  detached = false,
  sigProxy = true,
  stopGraceMs = 2_000,
  processPort,
  executionJournal
} = {}) {
  if (!isText(dockerExecutable, 2_048) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(dockerContext) ||
      detached !== false ||
      typeof sigProxy !== "boolean" ||
      !Number.isSafeInteger(stopGraceMs) || stopGraceMs < 100 || stopGraceMs > 10_000) {
    throw new TypeError("Docker runner host configuration is invalid; detached mode is reserved for the dedicated crash qualification harness.");
  }
  if (!executionJournal ||
      executionJournal.contractVersion !== "cormia.docker-task-execution-journal/0.1" ||
      !isText(executionJournal.projectRef, 512) ||
      typeof executionJournal.recordIntent !== "function" ||
      typeof executionJournal.recordStartRequested !== "function" ||
      typeof executionJournal.recordCliStarted !== "function" ||
      typeof executionJournal.recordTerminal !== "function" ||
      typeof executionJournal.recordReconciliation !== "function" ||
      typeof executionJournal.recordContainerRemoved !== "function") {
    throw new TypeError("A project-bound durable Docker task execution journal is required.");
  }

  // This is a host-only dependency seam for deterministic tests. The model
  // cannot supply or select a process port through a task plan or profile.
  const hostProcessPort = processPort === undefined
    ? Object.freeze({ execFile, spawn })
    : processPort;
  if (!exactDataObject(hostProcessPort, ["execFile", "spawn"]) ||
      typeof hostProcessPort.execFile !== "function" ||
      typeof hostProcessPort.spawn !== "function") {
    throw new TypeError("Docker runner host process port is invalid.");
  }
  const executeFile = hostProcessPort.execFile;
  const spawnProcess = hostProcessPort.spawn;

  async function inspectContainer(containerName, expectedLabels) {
    let result;
    try {
      result = await executeFile(dockerExecutable, [
        "--context", dockerContext,
        "inspect", "--type", "container", "--format", "{{json .}}",
        containerName
      ], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 65_536,
        windowsHide: true,
        shell: false
      });
    } catch {
      throw new TaskWorktreeTestError("DOCKER_EXECUTION_STATE_UNVERIFIED");
    }
    let container;
    try {
      container = JSON.parse(result.stdout.trim());
      if (Array.isArray(container)) container = container[0];
    } catch {
      throw new TaskWorktreeTestError("DOCKER_EXECUTION_INSPECT_INVALID");
    }
    if (!container || !/^[a-f0-9]{64}$/.test(container.Id ?? "") ||
        container.Name !== "/" + containerName ||
        !container.Config || !container.Config.Labels ||
        !container.State || typeof container.State.Running !== "boolean" ||
        !["created", "running", "exited"].includes(container.State.Status) ||
        !Number.isSafeInteger(container.State.ExitCode)) {
      throw new TaskWorktreeTestError("DOCKER_EXECUTION_INSPECT_INVALID");
    }
    for (const [label, expected] of Object.entries(expectedLabels)) {
      if (container.Config.Labels[label] !== expected) {
        throw new TaskWorktreeTestError("DOCKER_EXECUTION_IDENTITY_MISMATCH");
      }
    }
    return container;
  }

  async function listExecutionContainers(executionRef) {
    const result = await executeFile(dockerExecutable, [
      "--context", dockerContext, "ps", "--all", "--quiet", "--no-trunc",
      "--filter", "label=cormia.execution-ref=" + executionRef
    ], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16_384,
      windowsHide: true,
      shell: false
    });
    return result.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  }

  async function run({
    profile,
    workspace,
    projectRef,
    taskRef,
    manifestDigest,
    attempt,
    planRef,
    planDigest,
    stepRef,
    assertResourceActive
  } = {}) {
    const validated = validateProfile(profile);
    if (projectRef !== executionJournal.projectRef ||
        !isText(taskRef, 256) ||
        !/^sha256:[a-f0-9]{64}$/.test(manifestDigest ?? "") ||
        !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 20 ||
        !isText(planRef, 256) ||
        !/^sha256:[a-f0-9]{64}$/.test(planDigest ?? "") ||
        !isText(stepRef, 128) ||
        typeof assertResourceActive !== "function") {
      throw new TaskWorktreeTestError("DOCKER_EXECUTION_IDENTITY_REQUIRED");
    }
    const assertLease = () => {
      try {
        assertResourceActive();
      } catch {
        throw new TaskWorktreeTestError("TEST_RESOURCE_LEASE_LOST");
      }
    };
    assertLease();
    const root = await verifyTestFiles(workspace, validated.testFiles);
    const daemonIdentity = await readLocalDockerDaemonIdentity({
      executeFile,
      dockerExecutable,
      dockerContext,
      errorPrefix: "DOCKER"
    });
    try {
      await executeFile(dockerExecutable, [
        "--context", dockerContext, "image", "inspect", validated.imageDigest
      ], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 65_536,
        windowsHide: true,
        shell: false
      });
    } catch {
      throw new TaskWorktreeTestError("TEST_IMAGE_NOT_PRELOADED");
    }
    if (root.includes(",")) {
      throw new TaskWorktreeTestError("DOCKER_MOUNT_PATH_UNSUPPORTED");
    }

    assertLease();
    const executionRef = randomUUID();
    const containerName = "cormia-test-" + executionRef;
    const expectedLabels = Object.freeze({
      "cormia.execution-ref": executionRef,
      "cormia.project-ref": projectRef,
      "cormia.task-ref": taskRef,
      "cormia.manifest-digest": manifestDigest,
      "cormia.attempt": String(attempt),
      "cormia.plan-ref": planRef,
      "cormia.plan-digest": planDigest,
      "cormia.step-ref": stepRef,
      "cormia.image-digest": validated.imageDigest
    });

    await executionJournal.recordIntent({
      executionRef,
      taskRef,
      manifestDigest,
      attempt,
      planRef,
      planDigest,
      stepRef,
      containerName,
      imageDigest: validated.imageDigest,
      daemonIdentity,
      actorRef: "actor:cormia-docker-runner",
      reasonCode: "docker_execution_intended_before_process_launch"
    });

    const args = [
      "--context", dockerContext,
      "run", ...(detached ? ["--detach"] : []),
      ...(sigProxy ? [] : ["--sig-proxy=false"]),
      "--pull=never",
      "--name", containerName,
      ...Object.entries(expectedLabels).flatMap(([key, value]) => ["--label", key + "=" + value]),
      "--network", "none",
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--pids-limit", String(validated.pidsLimit),
      "--memory", validated.memoryMiB + "m",
      "--memory-swap", validated.memoryMiB + "m",
      "--cpus", String(validated.cpus),
      "--user",
      (typeof process.getuid === "function" && process.getuid() > 0 &&
        typeof process.getgid === "function" && process.getgid() > 0)
        ? String(process.getuid()) + ":" + String(process.getgid())
        : "1000:1000",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=" + validated.tmpfsMiB + "m",
      "--mount", "type=bind,source=" + root + ",target=/workspace",
      "--workdir", "/workspace",
      validated.imageDigest,
      "node", "--test",
      ...validated.testFiles
    ];

    await executionJournal.recordStartRequested({
      executionRef,
      actorRef: "actor:cormia-docker-runner",
      reasonCode: "docker_cli_start_requested_before_spawn"
    });

    // Journal writes yield to the event loop. Recheck the lease after those
    // writes and immediately before spawn so a revocation during persistence
    // cannot launch a Docker container under an expired authorization.
    try {
      assertLease();
    } catch (error) {
      // The spawn call has not happened yet, so this process can durably
      // distinguish a denied launch from an ambiguous interrupted start.
      try {
        await executionJournal.recordReconciliation({
          executionRef,
          containerId: null,
          containerStatus: "created",
          resolution: "spawn_failed",
          evidenceRef: "evidence:docker-cli-spawn-denied:" + executionRef,
          actorRef: "actor:cormia-docker-runner",
          reasonCode: "docker_cli_spawn_denied_resource_lease_lost"
        });
        await executionJournal.recordContainerRemoved({
          executionRef,
          containerId: null,
          removalStatus: "already_absent",
          actorRef: "actor:cormia-docker-runner",
          reasonCode: "docker_container_never_spawned"
        });
      } catch {
        throw new TaskWorktreeTestError("DOCKER_EXECUTION_JOURNAL_UPDATE_FAILED");
      }
      throw error;
    }

    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      let child;
      let stdout = "";
      let stderr = "";
      let terminalReason = null;
      let closed = false;
      let finalized = false;
      let timeoutHandle;
      let leaseHandle;
      let killHandle;
      let cliStartedPromise = Promise.resolve();
      let cliStartReceiptError = null;

      const recordKnownNotLaunched = async reasonCode => {
        try {
          await executionJournal.recordReconciliation({
            executionRef,
            containerId: null,
            containerStatus: "created",
            resolution: "spawn_failed",
            evidenceRef: "evidence:docker-cli-spawn-failed:" + executionRef,
            actorRef: "actor:cormia-docker-runner",
            reasonCode
          });
          await executionJournal.recordContainerRemoved({
            executionRef,
            containerId: null,
            removalStatus: "already_absent",
            actorRef: "actor:cormia-docker-runner",
            reasonCode: "docker_container_absence_after_spawn_failure"
          });
        } catch {
          throw new TaskWorktreeTestError("DOCKER_EXECUTION_JOURNAL_UPDATE_FAILED");
        }
      };

      const terminate = reason => {
        if (closed || terminalReason) return;
        terminalReason = reason;
        try { child?.kill("SIGTERM"); } catch {}
        killHandle = setTimeout(() => {
          if (!closed) {
            try { child?.kill("SIGKILL"); } catch {}
          }
        }, stopGraceMs);
      };

      const finalize = async (exitCode, signal) => {
        if (finalized) return;
        finalized = true;
        clearTimeout(timeoutHandle);
        clearInterval(leaseHandle);
        clearTimeout(killHandle);

        await cliStartedPromise;

        let container;
        try {
          container = await inspectContainer(containerName, expectedLabels);
          if (container.State.Running) {
            try {
              await executeFile(dockerExecutable, [
                "--context", dockerContext, "stop",
                "--time", String(Math.max(1, Math.ceil(stopGraceMs / 1_000))),
                containerName
              ], {
                encoding: "utf8",
                timeout: stopGraceMs + 5_000,
                maxBuffer: 16_384,
                windowsHide: true,
                shell: false
              });
            } catch {
              // A stop error is not proof of termination. Re-inspection below
              // decides whether the container is actually quiescent.
            }
            container = await inspectContainer(containerName, expectedLabels);
          }
          if (container.State.Running || container.State.Status !== "exited") {
            throw new TaskWorktreeTestError("DOCKER_CONTAINER_NOT_QUIESCENT");
          }
        } catch (error) {
          reject(error instanceof TaskWorktreeTestError
            ? error
            : new TaskWorktreeTestError("DOCKER_EXECUTION_STATE_UNVERIFIED"));
          return;
        }

        try {
          if (cliStartReceiptError === null) {
            await executionJournal.recordTerminal({
              executionRef,
              containerId: container.Id,
              containerStatus: "exited",
              exitCode: container.State.ExitCode,
              signal: signal ?? null,
              terminalReason,
              actorRef: "actor:cormia-docker-runner",
              reasonCode: "docker_container_exit_independently_inspected"
            });
          } else {
            await executionJournal.recordReconciliation({
              executionRef,
              containerId: container.Id,
              containerStatus: "exited",
              resolution: "stopped_after_crash",
              evidenceRef: "evidence:docker-execution-reconciled:" + executionRef,
              actorRef: "actor:cormia-docker-runner",
              reasonCode: "docker_container_stopped_without_cli_receipt"
            });
          }

          let removalStatus = "removed";
          try {
            await executeFile(dockerExecutable, [
              "--context", dockerContext, "rm", containerName
            ], {
              encoding: "utf8",
              timeout: 5_000,
              maxBuffer: 16_384,
              windowsHide: true,
              shell: false
            });
          } catch {
            const remaining = await listExecutionContainers(executionRef);
            if (remaining.length !== 0) {
              throw new TaskWorktreeTestError("DOCKER_CONTAINER_CLEANUP_UNVERIFIED");
            }
            removalStatus = "already_absent";
          }
          await executionJournal.recordContainerRemoved({
            executionRef,
            containerId: container.Id,
            removalStatus,
            actorRef: "actor:cormia-docker-runner",
            reasonCode: "docker_container_removal_confirmed"
          });
        } catch (error) {
          reject(error instanceof TaskWorktreeTestError
            ? error
            : new TaskWorktreeTestError("DOCKER_EXECUTION_JOURNAL_UPDATE_FAILED"));
          return;
        }

        if (terminalReason) {
          reject(new TaskWorktreeTestError(terminalReason));
          return;
        }
        if (!Number.isInteger(exitCode) || exitCode !== container.State.ExitCode) {
          reject(new TaskWorktreeTestError("DOCKER_RUNNER_EXIT_STATUS_MISMATCH"));
          return;
        }
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        resolve(Object.freeze({
          runner: "docker-node-test",
          imageDigest: validated.imageDigest,
          testFiles: validated.testFiles,
          passed: container.State.ExitCode === 0,
          exitCode: container.State.ExitCode,
          signal: signal ?? null,
          durationMs,
          stdout,
          stderr
        }));
      };

      try {
        child = spawnProcess(dockerExecutable, args, {
          cwd: root,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch {
        void recordKnownNotLaunched("docker_cli_spawn_failed_synchronously")
          .then(() => reject(new TaskWorktreeTestError("DOCKER_RUNNER_START_FAILED")))
          .catch(reject);
        return;
      }

      // Node leaves ChildProcess.pid undefined when the OS could not create
      // the child. In that case no Docker CLI or container can exist: close
      // the already-durable start request before rejecting the operation.
      if (child?.pid === undefined) {
        child?.on?.("error", () => {});
        void recordKnownNotLaunched("docker_cli_spawn_failed_asynchronously")
          .then(() => reject(new TaskWorktreeTestError("DOCKER_RUNNER_START_FAILED")))
          .catch(reject);
        return;
      }
      if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
        // A non-null but invalid PID is not proof that no process was created.
        // Leave the journal pending for host recovery rather than guessing.
        reject(new TaskWorktreeTestError("DOCKER_CLI_PROCESS_ID_INVALID"));
        return;
      }

      // Attach stream and close listeners immediately. The durable start-request
      // already exists before spawn; a crash before this PID receipt still leaves
      // enough identity to inspect the Docker label and stop an orphan.
      cliStartedPromise = executionJournal.recordCliStarted({
        executionRef,
        dockerCliPid: child.pid,
        actorRef: "actor:cormia-docker-runner",
        reasonCode: "docker_cli_process_observed"
      }).catch(error => {
        cliStartReceiptError = error;
      });

      child.stdout.on("data", chunk => {
        try {
          stdout = boundedAppend(stdout, chunk, validated.maxOutputBytes);
        } catch (error) {
          terminate(error.code);
        }
      });
      child.stderr.on("data", chunk => {
        try {
          stderr = boundedAppend(stderr, chunk, validated.maxOutputBytes);
        } catch (error) {
          terminate(error.code);
        }
      });
      child.on("error", () => terminate("DOCKER_RUNNER_START_FAILED"));

      timeoutHandle = setTimeout(() => terminate("TEST_RUNTIME_LIMIT_EXCEEDED"), validated.maxRuntimeMs);
      leaseHandle = setInterval(() => {
        try {
          assertLease();
        } catch {
          terminate("TEST_RESOURCE_LEASE_LOST");
        }
      }, 200);

      child.on("close", (exitCode, signal) => {
        closed = true;
        void finalize(exitCode, signal);
      });
    });
  }

  return Object.freeze({ run, executionJournal });
}

/**
 * Host-only recovery adapter for durable Docker test executions.
 *
 * It stops only containers carrying the exact execution-ref label and verifies
 * their project/task/attempt/plan labels before acting. An absent container
 * after a start request remains indeterminate: absence is not treated as proof
 * that a detached Docker CLI could not still complete its request.
 */
export function createDockerTaskExecutionRecoveryAdapter({
  dockerExecutable = "docker",
  dockerContext = "default",
  stopGraceMs = 2_000,
  processPort,
  processLifecycle,
  executionJournal
} = {}) {
  if (!isText(dockerExecutable, 2_048) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(dockerContext) ||
      !Number.isSafeInteger(stopGraceMs) || stopGraceMs < 100 || stopGraceMs > 10_000) {
    throw new TypeError("Docker execution recovery host configuration is invalid.");
  }
  if (!executionJournal ||
      executionJournal.contractVersion !== "cormia.docker-task-execution-journal/0.1" ||
      !isText(executionJournal.projectRef, 512) ||
      typeof executionJournal.listPending !== "function" ||
      typeof executionJournal.recordCliReconciled !== "function" ||
      typeof executionJournal.recordReconciliation !== "function" ||
      typeof executionJournal.recordContainerRemoved !== "function") {
    throw new TypeError("A project-bound Docker execution journal is required for recovery.");
  }
  const hostProcessPort = processPort === undefined
    ? Object.freeze({ execFile })
    : processPort;
  if (!exactDataObject(hostProcessPort, ["execFile"]) ||
      typeof hostProcessPort.execFile !== "function") {
    throw new TypeError("Docker execution recovery process port is invalid.");
  }
  const executeFile = hostProcessPort.execFile;
  // A custom Docker transport does not establish process exit. Callers that
  // inject the transport must also inject an explicit lifecycle verifier.
  const processLifecyclePort = processLifecycle === undefined
    ? processPort === undefined
      ? Object.freeze({ terminateDockerCliProcess })
      : null
    : processLifecycle;
  if (processLifecyclePort !== null &&
      (!exactDataObject(processLifecyclePort, ["terminateDockerCliProcess"]) ||
       typeof processLifecyclePort.terminateDockerCliProcess !== "function")) {
    throw new TypeError("Docker CLI process lifecycle port is invalid.");
  }

  async function inspectRecoveryDaemonIdentity() {
    return readLocalDockerDaemonIdentity({
      executeFile,
      dockerExecutable,
      dockerContext,
      errorPrefix: "DOCKER_RECOVERY"
    });
  }

  async function listByExecution(executionRef) {
    let result;
    try {
      result = await executeFile(dockerExecutable, [
        "--context", dockerContext, "ps", "--all", "--quiet", "--no-trunc",
        "--filter", "label=cormia.execution-ref=" + executionRef
      ], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 16_384,
        windowsHide: true,
        shell: false
      });
    } catch {
      throw new TaskWorktreeTestError("DOCKER_RECOVERY_DAEMON_UNAVAILABLE");
    }
    return result.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  }

  async function inspectContainer(containerId, execution) {
    let result;
    try {
      result = await executeFile(dockerExecutable, [
        "--context", dockerContext, "inspect", "--type", "container",
        "--format", "{{json .}}", containerId
      ], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 65_536,
        windowsHide: true,
        shell: false
      });
    } catch {
      throw new TaskWorktreeTestError("DOCKER_RECOVERY_INSPECT_FAILED");
    }
    let container;
    try {
      container = JSON.parse(result.stdout.trim());
      if (Array.isArray(container)) container = container[0];
    } catch {
      throw new TaskWorktreeTestError("DOCKER_RECOVERY_INSPECT_INVALID");
    }
    if (!container || container.Id !== containerId ||
        container.Name !== "/" + execution.intent.containerName ||
        !container.Config?.Labels ||
        !container.State || typeof container.State.Running !== "boolean" ||
        !["created", "running", "exited"].includes(container.State.Status)) {
      throw new TaskWorktreeTestError("DOCKER_RECOVERY_INSPECT_INVALID");
    }
    const labels = container.Config.Labels;
    const expected = {
      "cormia.execution-ref": execution.intent.executionRef,
      "cormia.project-ref": execution.intent.projectRef,
      "cormia.task-ref": execution.intent.taskRef,
      "cormia.attempt": String(execution.intent.attempt),
      "cormia.manifest-digest": execution.intent.manifestDigest,
      "cormia.plan-ref": execution.intent.planRef,
      "cormia.plan-digest": execution.intent.planDigest,
      "cormia.step-ref": execution.intent.stepRef,
      "cormia.image-digest": execution.intent.imageDigest
    };
    for (const [key, value] of Object.entries(expected)) {
      if (labels[key] !== value) {
        throw new TaskWorktreeTestError("DOCKER_RECOVERY_CONTAINER_IDENTITY_MISMATCH");
      }
    }
    return container;
  }

  async function removeAndRecord(execution, containerId) {
    let removalStatus = "removed";
    if (containerId === null) {
      removalStatus = "already_absent";
    } else {
      try {
        await executeFile(dockerExecutable, [
          "--context", dockerContext, "rm", containerId
        ], {
          encoding: "utf8",
          timeout: 5_000,
          maxBuffer: 16_384,
          windowsHide: true,
          shell: false
        });
      } catch {
        const remaining = await listByExecution(execution.intent.executionRef);
        if (remaining.length !== 0) {
          throw new TaskWorktreeTestError("DOCKER_RECOVERY_CONTAINER_CLEANUP_UNVERIFIED");
        }
        removalStatus = "already_absent";
      }
      const remaining = await listByExecution(execution.intent.executionRef);
      if (remaining.length !== 0) {
        throw new TaskWorktreeTestError("DOCKER_RECOVERY_CONTAINER_CLEANUP_UNVERIFIED");
      }
    }
    await executionJournal.recordContainerRemoved({
      executionRef: execution.intent.executionRef,
      containerId,
      removalStatus,
      actorRef: "actor:cormia-docker-execution-recovery",
      reasonCode: "docker_container_removal_verified"
    });
  }

  return Object.freeze({
    contractVersion: "cormia.docker-task-execution-recovery/0.1",
    projectRef: executionJournal.projectRef,

    async reconcileTaskExecutions(command) {
      if (!exactDataObject(command, ["taskRef", "attempt"]) ||
          !isText(command.taskRef, 256) ||
          !Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20) {
        throw new TypeError("Docker task execution recovery command is invalid.");
      }
      const pending = await executionJournal.listPending({
        taskRef: command.taskRef,
        attempt: command.attempt
      });
      if (pending.length === 0) {
        return Object.freeze({
          projectRef: executionJournal.projectRef,
          taskRef: command.taskRef,
          attempt: command.attempt,
          reconciledCount: 0,
          results: Object.freeze([])
        });
      }
      if (processLifecyclePort === null) {
        throw new TaskWorktreeTestError("DOCKER_RECOVERY_PROCESS_LIFECYCLE_REQUIRED");
      }
      const currentDaemonIdentity = await inspectRecoveryDaemonIdentity();
      const results = [];

      for (const execution of pending) {
        const executionRef = execution.intent.executionRef;
        const knownContainerId = execution.terminal?.containerId ??
          execution.reconciled?.containerId ?? null;

        if (!execution.intent.daemonIdentity) {
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_RECOVERY_DAEMON_IDENTITY_MISSING"
          }));
          continue;
        }
        if (!sameDockerDaemonIdentity(execution.intent.daemonIdentity, currentDaemonIdentity)) {
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_RECOVERY_DAEMON_IDENTITY_MISMATCH"
          }));
          continue;
        }

        // A start request without a durable CLI PID receipt is ambiguous: the
        // host may have spawned Docker immediately before crashing. Do not
        // inspect, stop or remove anything without a process identity to check.
        if (!execution.quiescent && execution.startRequested && !execution.cliStarted) {
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_CLI_PROCESS_RECEIPT_MISSING"
          }));
          continue;
        }

        // A terminal receipt is written only after the spawned CLI emits its
        // close event. A durable CLI-reconciled receipt already proves that
        // the recorded process no longer owns its identity. Do not make
        // cleanup depend on re-running the OS helper once either proof exists.
        // Legacy reconciliations with a CLI PID but no CLI receipt still need
        // the process identity check before any container action.
        if (execution.cliStarted && !execution.terminal && !execution.cliReconciled) {
          let processResult;
          try {
            processResult = await processLifecyclePort.terminateDockerCliProcess({
              pid: execution.cliStarted.dockerCliPid,
              contextName: dockerContext,
              expectedExecutable: process.platform === "win32" &&
                path.extname(path.basename(dockerExecutable)) === ""
                ? path.basename(dockerExecutable) + ".exe"
                : path.basename(dockerExecutable),
              executionRef,
              containerName: execution.intent.containerName,
              imageDigest: execution.intent.imageDigest,
              expectedLabels: {
                "cormia.execution-ref": executionRef,
                "cormia.project-ref": execution.intent.projectRef,
                "cormia.task-ref": execution.intent.taskRef,
                "cormia.manifest-digest": execution.intent.manifestDigest,
                "cormia.attempt": String(execution.intent.attempt),
                "cormia.plan-ref": execution.intent.planRef,
                "cormia.plan-digest": execution.intent.planDigest,
                "cormia.step-ref": execution.intent.stepRef,
                "cormia.image-digest": execution.intent.imageDigest
              },
              graceMs: stopGraceMs
            });
          } catch {
            processResult = null;
          }
          if (!processResult ||
              !["already_exited", "terminated", "pid_reused"].includes(processResult.status)) {
            results.push(Object.freeze({
              executionRef,
              quiescent: false,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: processResult?.reasonCode ?? "DOCKER_CLI_PROCESS_IDENTITY_UNVERIFIED"
            }));
            continue;
          }
          try {
            await executionJournal.recordCliReconciled({
              executionRef,
              dockerCliPid: execution.cliStarted.dockerCliPid,
              processStatus: processResult.status,
              evidenceRef: "evidence:docker-cli-process:" + randomUUID(),
              actorRef: "actor:cormia-docker-execution-recovery",
              reasonCode: "docker_cli_process_identity_and_exit_verified"
            });
          } catch {
            results.push(Object.freeze({
              executionRef,
              quiescent: false,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: "DOCKER_CLI_PROCESS_RECONCILIATION_NOT_DURABLE"
            }));
            continue;
          }
        }

        if (execution.quiescent) {
          const ids = await listByExecution(executionRef);
          if (ids.length > 1) {
            results.push(Object.freeze({
              executionRef,
              quiescent: false,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: "DOCKER_RECOVERY_MULTIPLE_CONTAINERS"
            }));
            continue;
          }
          if (ids.length === 1) {
            const container = await inspectContainer(ids[0], execution);
            if (knownContainerId !== null && container.Id !== knownContainerId) {
              throw new TaskWorktreeTestError("DOCKER_RECOVERY_CONTAINER_ID_CHANGED");
            }
            if (container.State.Running) {
              // A prior quiescence journal entry must never coexist with a
              // running container. Do not mask the contradiction by stopping
              // it silently.
              throw new TaskWorktreeTestError("DOCKER_RECOVERY_TERMINAL_CONTAINER_RUNNING");
            }
            if (execution.terminal &&
                (container.State.Status !== "exited" ||
                 container.State.ExitCode !== execution.terminal.exitCode)) {
              throw new TaskWorktreeTestError("DOCKER_RECOVERY_TERMINAL_STATE_MISMATCH");
            }
            if (execution.reconciled &&
                container.State.Status !== execution.reconciled.containerStatus) {
              throw new TaskWorktreeTestError("DOCKER_RECOVERY_RECONCILED_STATE_MISMATCH");
            }
          }
          await removeAndRecord(execution, ids[0] ?? knownContainerId);
          results.push(Object.freeze({
            executionRef,
            quiescent: true,
            outcomeKnown: Boolean(execution.terminal),
            ...(execution.terminal ? { exitCode: execution.terminal.exitCode } : {}),
            classification: execution.terminal ? "terminal_result_recorded" : "blocked",
            reasonCode: execution.terminal
              ? "DOCKER_TERMINAL_CONTAINER_CLEANED"
              : "DOCKER_RECONCILED_CONTAINER_CLEANED"
          }));
          continue;
        }

        const ids = await listByExecution(executionRef);
        if (ids.length === 0) {
          // A Docker CLI may have been spawned between its durable start-request
          // and process-PID receipt. Do not interpret absence as safe-to-retry.
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_CONTAINER_ABSENT_DURING_UNCERTAIN_START"
          }));
          continue;
        }
        if (ids.length !== 1) {
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_RECOVERY_MULTIPLE_CONTAINERS"
          }));
          continue;
        }

        let container = await inspectContainer(ids[0], execution);
        const initialStatus = container.State.Status;
        if (container.State.Running) {
          try {
            await executeFile(dockerExecutable, [
              "--context", dockerContext, "stop",
              "--time", String(Math.max(1, Math.ceil(stopGraceMs / 1_000))),
              ids[0]
            ], {
              encoding: "utf8",
              timeout: stopGraceMs + 5_000,
              maxBuffer: 16_384,
              windowsHide: true,
              shell: false
            });
          } catch {
            // Re-inspection, not the stop command's exit code, proves quiescence.
          }
          container = await inspectContainer(ids[0], execution);
        }
        if (container.State.Running) {
          results.push(Object.freeze({
            executionRef,
            quiescent: false,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_CONTAINER_STOP_NOT_CONFIRMED"
          }));
          continue;
        }

        let resolution;
        if (container.State.Status === "created") {
          resolution = execution.cliStarted ? "created_after_cli_exit" : "created_not_started";
        } else if (container.State.Status === "exited" && initialStatus === "running") {
          resolution = execution.cliStarted ? "stopped_after_cli_exit" : "stopped_after_crash";
        } else if (container.State.Status === "exited") {
          resolution = execution.cliStarted ? "already_exited_after_cli_exit" : "already_exited";
        } else {
          throw new TaskWorktreeTestError("DOCKER_RECOVERY_CONTAINER_STATE_INVALID");
        }

        await executionJournal.recordReconciliation({
          executionRef,
          containerId: container.Id,
          containerStatus: container.State.Status,
          resolution,
          evidenceRef: "evidence:docker-recovery:" + randomUUID(),
          actorRef: "actor:cormia-docker-execution-recovery",
          reasonCode: execution.cliStarted
            ? "docker_container_state_inspected_after_cli_process_reconciled"
            : "docker_container_state_inspected_after_interruption"
        });
        await removeAndRecord(execution, container.Id);

        const didNotStart = resolution === "created_not_started" ||
          resolution === "created_after_cli_exit";
        results.push(Object.freeze({
          executionRef,
          quiescent: true,
          outcomeKnown: false,
          classification: "blocked",
          reasonCode: didNotStart
            ? "DOCKER_CREATED_CONTAINER_CLEANED_BUT_START_OUTCOME_UNPROVEN"
            : "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT"
        }));
      }

      return Object.freeze({
        projectRef: executionJournal.projectRef,
        taskRef: command.taskRef,
        attempt: command.attempt,
        reconciledCount: results.filter(item => item.quiescent).length,
        results: Object.freeze(results)
      });
    }
  });
}

export function createTaskWorktreeTestOperationAdapter({
  worktreeManager,
  executionProfiles,
  testRunner
} = {}) {
  if (!worktreeManager ||
      !isText(worktreeManager.projectRef, 512) ||
      typeof worktreeManager.resolveTaskWorkspace !== "function" ||
      typeof worktreeManager.withTaskPathLock !== "function") {
    throw new TypeError("A host-owned Task Worktree Manager is required.");
  }
  if (!Array.isArray(executionProfiles) || executionProfiles.length < 1 ||
      typeof testRunner?.run !== "function") {
    throw new TypeError("Host execution profiles and a fixed test runner are required.");
  }

  const profiles = new Map();
  for (const input of executionProfiles) {
    const profile = validateProfile(input);
    if (profiles.has(profile.executionProfileId)) {
      throw new TypeError("Duplicate host execution profile identifier.");
    }
    profiles.set(profile.executionProfileId, profile);
  }

  function validateInput(input, context) {
    if (!exactDataObject(context, ["phase", "taskRef", "operation", "executionProfileId"]) ||
        context.phase !== "PLAN" ||
        context.operation !== "workspace.test" ||
        !isText(context.taskRef, 256) ||
        !isText(context.executionProfileId, 128) ||
        !exactDataObject(input, ["executionProfileId"]) ||
        input.executionProfileId !== context.executionProfileId ||
        !profiles.has(context.executionProfileId)) {
      throw new TaskWorktreeTestError("TEST_PROFILE_NOT_HOST_AUTHORIZED");
    }
    return Object.freeze({ executionProfileId: context.executionProfileId });
  }

  return Object.freeze({
    validateInput,
    async execute(context) {
      if (!exactDataObject(context, [
        "taskRef", "manifestDigest", "operation", "input", "authorization",
        "resourceLease", "assertResourceActive"
      ], ["planRef", "planDigest", "stepRef", "attempt"]) ||
          context.operation !== "workspace.test" ||
          context.authorization?.allowed !== true ||
          context.authorization?.operation !== "workspace.test" ||
          !/^sha256:[a-f0-9]{64}$/.test(context.manifestDigest) ||
          !isText(context.taskRef, 256) ||
          !exactDataObject(context.input, ["executionProfileId"]) ||
          !isText(context.input.executionProfileId, 128) ||
          (Object.hasOwn(context, "attempt") &&
            (!Number.isSafeInteger(context.attempt) || context.attempt < 1 || context.attempt > 20)) ||
          !context.resourceLease ||
          context.resourceLease.leaseState !== "active" ||
          typeof context.assertResourceActive !== "function") {
        throw new TaskWorktreeTestError("TEST_EXECUTE_CONTEXT_INVALID");
      }

      const profile = profiles.get(context.input.executionProfileId);
      if (!profile) throw new TaskWorktreeTestError("TEST_PROFILE_NOT_HOST_AUTHORIZED");
      const workspace = await worktreeManager.resolveTaskWorkspace({ taskRef: context.taskRef });
      if (workspace.projectRef !== worktreeManager.projectRef ||
          workspace.taskRef !== context.taskRef ||
          workspace.state !== "ready" ||
          typeof workspace.rootPath !== "string" ||
          !path.isAbsolute(workspace.rootPath) ||
          typeof workspace.projectRootPath !== "string" ||
          !path.isAbsolute(workspace.projectRootPath) ||
          workspace.projectRootRelativePath !== worktreeManager.projectRootRelativePath) {
        throw new TaskWorktreeTestError("TEST_WORKSPACE_RUNTIME_BINDING_MISMATCH");
      }
      const canonicalWorktreeRoot = await realpath(workspace.rootPath);
      const canonicalProjectRoot = await realpath(workspace.projectRootPath);
      const relativeProjectRoot = workspace.projectRootRelativePath;
      if (!isText(relativeProjectRoot, 4_096) ||
          path.isAbsolute(relativeProjectRoot) ||
          relativeProjectRoot.split(/[\\/]/).some(segment => segment === "..")) {
        throw new TaskWorktreeTestError("TEST_WORKSPACE_PROJECT_SCOPE_INVALID");
      }
      let canonicalExpectedProjectRoot;
      try {
        canonicalExpectedProjectRoot = await realpath(
          path.resolve(canonicalWorktreeRoot, relativeProjectRoot)
        );
      } catch {
        throw new TaskWorktreeTestError("TEST_WORKSPACE_PROJECT_SCOPE_INVALID");
      }
      const projectRootWithinWorktree = sameCanonicalPath(canonicalProjectRoot, canonicalWorktreeRoot) ||
        isWithin(canonicalWorktreeRoot, canonicalProjectRoot);
      if (!sameCanonicalPath(canonicalProjectRoot, canonicalExpectedProjectRoot) ||
          !projectRootWithinWorktree) {
        throw new TaskWorktreeTestError("TEST_WORKSPACE_PROJECT_SCOPE_INVALID");
      }

      context.assertResourceActive();
      let result;
      await worktreeManager.withTaskPathLock({
        taskRef: context.taskRef,
        // A test is a workspace operation for the full runner lifetime. The
        // Manager's G2 operation lease therefore fences concurrent removal.
        relativePath: profile.testFiles[0],
        run: async lockedWorkspace => {
          context.assertResourceActive();
          if (!lockedWorkspace ||
              lockedWorkspace.rootPath !== workspace.rootPath ||
              lockedWorkspace.projectRootPath !== workspace.projectRootPath ||
              lockedWorkspace.projectRootRelativePath !== workspace.projectRootRelativePath) {
            throw new TaskWorktreeTestError("TEST_WORKSPACE_ROOT_CHANGED");
          }
          // The runner's rootPath contract is intentionally narrowed to the
          // canonical project root, never the enclosing Git worktree root.
          const projectWorkspace = Object.freeze({
            ...lockedWorkspace,
            rootPath: canonicalProjectRoot,
            projectRootPath: canonicalProjectRoot
          });
          result = await testRunner.run({
            profile,
            workspace: projectWorkspace,
            projectRef: worktreeManager.projectRef,
            taskRef: context.taskRef,
            manifestDigest: context.manifestDigest,
            attempt: context.attempt,
            planRef: context.planRef,
            planDigest: context.planDigest,
            stepRef: context.stepRef,
            assertResourceActive: context.assertResourceActive
          });
          context.assertResourceActive();
        }
      });
      if (!exactDataObject(result, [
        "runner", "imageDigest", "testFiles", "passed", "exitCode",
        "signal", "durationMs", "stdout", "stderr"
      ]) ||
          result.runner !== "docker-node-test" ||
          result.imageDigest !== profile.imageDigest ||
          result.passed !== (result.exitCode === 0) ||
          !Array.isArray(result.testFiles) ||
          result.testFiles.length !== profile.testFiles.length ||
          result.testFiles.some((item, index) => item !== profile.testFiles[index]) ||
          !Number.isSafeInteger(result.durationMs) || result.durationMs < 0 ||
          typeof result.stdout !== "string" || typeof result.stderr !== "string" ||
          Buffer.byteLength(result.stdout + result.stderr, "utf8") >
            profile.maxOutputBytes * 2) {
        throw new TaskWorktreeTestError("TEST_RUNNER_RESULT_INVALID");
      }
      context.assertResourceActive();
      return Object.freeze({
        operation: "workspace.test",
        taskRef: context.taskRef,
        manifestDigest: context.manifestDigest,
        executionProfileId: profile.executionProfileId,
        passed: result.passed,
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs: result.durationMs,
        imageDigest: result.imageDigest,
        testFiles: result.testFiles,
        stdout: result.stdout,
        stderr: result.stderr
      });
    }
  });
}
