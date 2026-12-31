/**
 * Durable lifecycle journal for host-owned Docker test executions.
 *
 * The journal records a Docker execution intent before the Docker CLI is
 * invoked. Container labels bind the external resource to the exact project,
 * task, attempt, plan and step. Recovery never infers success from a missing
 * container and never retries a task.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { isDockerDaemonIdentity } from "./docker-daemon-identity.mjs";

const SCHEMA_VERSION = "0.1.0";
const RECORD_TYPE = "cormia.core.docker-task-execution";
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID_PATTERN = /^[a-f0-9]{64}$/;
const DEFAULT_LOCK_TIMEOUT_MS = 2_500;
const LOCK_RETRY_MS = 20;
const MAX_EVENTS = 250_000;

export class DockerTaskExecutionJournalError extends Error {
  constructor(message, code = "DOCKER_TASK_EXECUTION_JOURNAL_ERROR", details = undefined) {
    super(message);
    this.name = "DockerTaskExecutionJournalError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class DockerTaskExecutionJournalCorruptionError extends DockerTaskExecutionJournalError {
  constructor(message, details) {
    super(message, "DOCKER_TASK_EXECUTION_JOURNAL_CORRUPT", details);
    this.name = "DockerTaskExecutionJournalCorruptionError";
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, required, optional = []) {
  if (!isPlainObject(value)) return false;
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

function isText(value, maxLength = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= maxLength &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function isDigest(value) {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

function isContainerId(value) {
  return typeof value === "string" && CONTAINER_ID_PATTERN.test(value);
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function digestRecord(value) {
  const copy = { ...value };
  delete copy.recordDigest;
  return "sha256:" + sha256(stableJson(copy));
}

function nowIso(clock) {
  let value;
  try { value = clock(); }
  catch {
    throw new DockerTaskExecutionJournalError(
      "Host clock is unavailable.", "DOCKER_EXECUTION_CLOCK_UNAVAILABLE"
    );
  }
  const milliseconds = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new DockerTaskExecutionJournalError(
      "Host clock is invalid.", "DOCKER_EXECUTION_CLOCK_INVALID"
    );
  }
  return new Date(milliseconds).toISOString();
}

function validateEvent(event, projectRef, sequence, previousDigest) {
  const required = [
    "schemaVersion", "recordType", "eventId", "sequence", "projectRef",
    "eventType", "executionRef", "taskRef", "manifestDigest", "attempt",
    "planRef", "planDigest", "stepRef", "containerName", "imageDigest",
    "occurredAt", "actorRef", "reasonCode", "previousEventDigest", "recordDigest"
  ];
  const optional = [
    "dockerCliPid", "containerId", "containerStatus", "exitCode", "signal",
    "terminalReason", "resolution", "evidenceRef", "removalStatus",
    "processStatus", "daemonIdentity"
  ];
  if (!exactDataObject(event, required, optional) ||
      event.schemaVersion !== SCHEMA_VERSION ||
      event.recordType !== RECORD_TYPE ||
      event.projectRef !== projectRef ||
      event.sequence !== sequence ||
      !isText(event.eventId, 512) ||
      !isText(event.executionRef, 128) ||
      !isText(event.taskRef, 256) ||
      !isDigest(event.manifestDigest) ||
      !Number.isSafeInteger(event.attempt) || event.attempt < 1 || event.attempt > 20 ||
      !isText(event.planRef, 256) ||
      !isDigest(event.planDigest) ||
      !isText(event.stepRef, 128) ||
      !/^cormia-test-[a-f0-9-]{36}$/.test(event.containerName) ||
      !isDigest(event.imageDigest) &&
        !(typeof event.imageDigest === "string" &&
          /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(event.imageDigest)) ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !isText(event.actorRef, 512) ||
      !isText(event.reasonCode, 128) ||
      (Object.hasOwn(event, "daemonIdentity") &&
        !isDockerDaemonIdentity(event.daemonIdentity)) ||
      event.previousEventDigest !== previousDigest ||
      event.recordDigest !== digestRecord(event)) {
    throw new DockerTaskExecutionJournalCorruptionError(
      "Docker execution event identity, sequence or digest chain is invalid.",
      { sequence }
    );
  }

  if (event.eventType === "execution_intended") {
    if (!exactDataObject(event, required, optional.filter(key =>
      key === "evidenceRef" || key === "daemonIdentity"
    ))) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker execution intent payload is invalid.");
    }
  } else if (event.eventType === "docker_cli_start_requested") {
    if (!exactDataObject(event, required, [])) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker CLI start-intent payload is invalid.");
    }
  } else if (event.eventType === "docker_cli_started") {
    if (!exactDataObject(event, required, ["dockerCliPid"]) ||
        !Number.isSafeInteger(event.dockerCliPid) || event.dockerCliPid < 1) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker CLI start payload is invalid.");
    }
  } else if (event.eventType === "docker_cli_reconciled") {
    if (!exactDataObject(event, required, [
      "dockerCliPid", "processStatus", "evidenceRef"
    ]) ||
        !Number.isSafeInteger(event.dockerCliPid) || event.dockerCliPid < 1 ||
        !["already_exited", "terminated", "pid_reused"].includes(event.processStatus) ||
        !isText(event.evidenceRef, 512)) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker CLI process reconciliation payload is invalid.");
    }
  } else if (event.eventType === "execution_terminal") {
    if (!exactDataObject(event, required, [
      "containerId", "containerStatus", "exitCode", "signal", "terminalReason"
    ]) ||
        !isContainerId(event.containerId) ||
        event.containerStatus !== "exited" ||
        !(event.exitCode === null ||
          (Number.isSafeInteger(event.exitCode) && event.exitCode >= 0)) ||
        !(event.signal === null || isText(event.signal, 64)) ||
        !(event.terminalReason === null || isText(event.terminalReason, 128))) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker execution terminal payload is invalid.");
    }
  } else if (event.eventType === "execution_reconciled") {
    if (!exactDataObject(event, required, [
      "containerId", "containerStatus", "resolution", "evidenceRef"
    ]) ||
        !(event.containerId === null || isContainerId(event.containerId)) ||
        !["created", "exited"].includes(event.containerStatus) ||
        ![
          "spawn_failed", "created_not_started", "created_after_cli_exit",
          "stopped_after_crash", "already_exited",
          "stopped_after_cli_exit", "already_exited_after_cli_exit"
        ].includes(event.resolution) ||
        !isText(event.evidenceRef, 512)) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker execution reconciliation payload is invalid.");
    }
  } else if (event.eventType === "container_removed") {
    if (!exactDataObject(event, required, ["containerId", "removalStatus"]) ||
        !(event.containerId === null || isContainerId(event.containerId)) ||
        !["removed", "already_absent"].includes(event.removalStatus)) {
      throw new DockerTaskExecutionJournalCorruptionError("Docker container removal payload is invalid.");
    }
  } else {
    throw new DockerTaskExecutionJournalCorruptionError("Unsupported Docker execution event type.");
  }
}

function replay(events, projectRef) {
  const executions = new Map();
  const eventIds = new Set();
  let previousDigest = null;
  let sequence = 0;
  for (const event of events) {
    sequence += 1;
    validateEvent(event, projectRef, sequence, previousDigest);
    if (eventIds.has(event.eventId)) {
      throw new DockerTaskExecutionJournalCorruptionError("Duplicate Docker execution eventId.");
    }
    eventIds.add(event.eventId);
    previousDigest = event.recordDigest;
    const current = executions.get(event.executionRef) ?? null;

    if (event.eventType === "execution_intended") {
      if (current) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "An executionRef cannot be reused for a second intent.",
          { executionRef: event.executionRef }
        );
      }
      executions.set(event.executionRef, {
        intent: event,
        startRequested: null,
        cliStarted: null,
        cliReconciled: null,
        terminal: null,
        reconciled: null,
        removed: null
      });
      continue;
    }

    if (!current) {
      throw new DockerTaskExecutionJournalCorruptionError(
        "Docker execution event has no prior intent.",
        { executionRef: event.executionRef }
      );
    }
    const intent = current.intent;
    for (const key of [
      "taskRef", "manifestDigest", "attempt", "planRef", "planDigest",
      "stepRef", "containerName", "imageDigest"
    ]) {
      if (event[key] !== intent[key]) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "Docker execution event binding differs from its intent.",
          { executionRef: event.executionRef, field: key }
        );
      }
    }

    if (event.eventType === "docker_cli_start_requested") {
      if (current.startRequested || current.cliStarted || current.terminal || current.reconciled || current.removed) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker CLI start-intent transition is invalid.");
      }
      current.startRequested = event;
    } else if (event.eventType === "docker_cli_started") {
      if (!current.startRequested || current.cliStarted || current.terminal || current.reconciled || current.removed) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker CLI start transition is invalid.");
      }
      current.cliStarted = event;
    } else if (event.eventType === "docker_cli_reconciled") {
      if (!current.cliStarted || current.cliReconciled || current.removed ||
          current.cliStarted.dockerCliPid !== event.dockerCliPid) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker CLI process reconciliation transition is invalid.");
      }
      current.cliReconciled = event;
    } else if (event.eventType === "execution_terminal") {
      if (!current.cliStarted || current.terminal || current.reconciled || current.removed) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker terminal transition is invalid.");
      }
      current.terminal = event;
    } else if (event.eventType === "execution_reconciled") {
      if (current.terminal || current.reconciled || current.removed) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker reconciliation transition is invalid.");
      }
      if (event.resolution === "not_started" && current.startRequested) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "A Docker CLI start request cannot be reconciled as never started."
        );
      }
      if (event.resolution === "created_not_started" &&
          (!current.startRequested || current.cliStarted ||
           event.containerStatus !== "created" || event.containerId === null)) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "A created container can only be reconciled as not started when its identity and durable start intent are observed."
        );
      }
      if (event.resolution === "created_after_cli_exit" &&
          (!current.startRequested || !current.cliStarted || !current.cliReconciled ||
           event.containerStatus !== "created" || event.containerId === null)) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "A created container after CLI launch requires durable process-exit reconciliation."
        );
      }
      if (["stopped_after_cli_exit", "already_exited_after_cli_exit"].includes(event.resolution) &&
          (!current.startRequested || !current.cliStarted || !current.cliReconciled ||
           event.containerStatus !== "exited" || event.containerId === null)) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "An exited container after CLI launch requires durable process-exit reconciliation."
        );
      }
      if (event.resolution === "spawn_failed" &&
          (current.cliStarted || !current.startRequested ||
           event.containerStatus !== "created" || event.containerId !== null)) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "A spawn failure requires a durable start request, no process receipt and a created/absent container observation."
        );
      }
      if (["stopped_after_crash", "already_exited"].includes(event.resolution) &&
          (!current.startRequested || event.containerStatus !== "exited" || event.containerId === null)) {
        throw new DockerTaskExecutionJournalCorruptionError(
          "Docker execution exit reconciliation requires a durable start request and exited-state observation."
        );
      }
      current.reconciled = event;
    } else if (event.eventType === "container_removed") {
      if ((!current.terminal && !current.reconciled) || current.removed) {
        throw new DockerTaskExecutionJournalCorruptionError("Docker container removal transition is invalid.");
      }
      const knownId = current.terminal?.containerId ?? current.reconciled?.containerId ?? null;
      if (knownId !== null && event.containerId !== knownId) {
        throw new DockerTaskExecutionJournalCorruptionError("Removed Docker container ID differs from terminal evidence.");
      }
      current.removed = event;
    }
  }

  return { executions, revision: events.length, lastEventDigest: previousDigest };
}

function snapshotOf(projectRef, events) {
  const state = replay(events, projectRef);
  const executions = [...state.executions.values()].map(item => Object.freeze({
    intent: Object.freeze({ ...item.intent }),
    startRequested: item.startRequested ? Object.freeze({ ...item.startRequested }) : null,
    cliStarted: item.cliStarted ? Object.freeze({ ...item.cliStarted }) : null,
    cliReconciled: item.cliReconciled ? Object.freeze({ ...item.cliReconciled }) : null,
    terminal: item.terminal ? Object.freeze({ ...item.terminal }) : null,
    reconciled: item.reconciled ? Object.freeze({ ...item.reconciled }) : null,
    removed: item.removed ? Object.freeze({ ...item.removed }) : null,
    state: item.removed ? "closed" :
      item.terminal || item.reconciled ? "quiescent_cleanup_pending" :
      item.startRequested ? "start_attempted" : "intent_only",
    quiescent: Boolean(item.terminal || item.reconciled)
  }));
  return Object.freeze({
    projectRef,
    revision: state.revision,
    lastEventDigest: state.lastEventDigest,
    executions: Object.freeze(executions)
  });
}

async function ensureDirectory(journalPath) {
  await mkdir(path.dirname(journalPath), { recursive: true });
}

async function assertSafeFile(journalPath) {
  let info;
  try { info = await lstat(journalPath); }
  catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new DockerTaskExecutionJournalError(
      "Docker execution journal path is unavailable.", "DOCKER_EXECUTION_JOURNAL_UNAVAILABLE"
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new DockerTaskExecutionJournalError(
      "Docker execution journal must be a regular non-symlink file.",
      "DOCKER_EXECUTION_JOURNAL_UNSAFE"
    );
  }
  return true;
}

async function acquireLock(lockPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let handle = null;
    let stat = null;
    try {
      handle = await open(lockPath, "wx", 0o600);
      stat = await handle.stat();
      await handle.writeFile(JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString()
      }) + "\n", "utf8");
      await handle.sync();
      const ownedHandle = handle;
      const ownedStat = stat;
      return {
        async release() {
          const current = await lstat(lockPath).catch(() => null);
          await ownedHandle.close();
          if (!current || current.isSymbolicLink() ||
              current.dev !== ownedStat.dev || current.ino !== ownedStat.ino) {
            throw new DockerTaskExecutionJournalError(
              "Docker execution journal lock ownership changed; refusing cleanup.",
              "DOCKER_EXECUTION_JOURNAL_LOCK_OWNERSHIP_CHANGED"
            );
          }
          await unlink(lockPath);
        }
      };
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => {});
        // Remove only the inode proven to belong to this failed acquisition.
        // If ownership cannot be proven, fail closed for trusted host repair.
        if (stat !== null) {
          const current = await lstat(lockPath).catch(() => null);
          if (current && !current.isSymbolicLink() &&
              current.dev === stat.dev && current.ino === stat.ino) {
            await unlink(lockPath).catch(() => {});
          }
        }
      }
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new DockerTaskExecutionJournalError(
          "Docker execution journal lock is held; stale lock requires trusted host inspection.",
          "DOCKER_EXECUTION_JOURNAL_LOCKED"
        );
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

async function readEventsUnlocked(journalPath, projectRef, maxEvents = MAX_EVENTS) {
  const exists = await assertSafeFile(journalPath);
  if (!exists) return [];
  const bytes = await readFile(journalPath);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
    throw new DockerTaskExecutionJournalCorruptionError(
      "Docker execution journal has an incomplete final line; repair is not automatic."
    );
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split("\n");
  if (lines.at(-1) !== "") {
    throw new DockerTaskExecutionJournalCorruptionError("Docker execution journal tail is malformed.");
  }
  lines.pop();
  if (lines.length > maxEvents) {
    throw new DockerTaskExecutionJournalError(
      "Docker execution journal event cap reached.", "DOCKER_EXECUTION_JOURNAL_CAPACITY_REACHED"
    );
  }
  const events = lines.map((line, index) => {
    if (!line) {
      throw new DockerTaskExecutionJournalCorruptionError(
        "Docker execution journal contains an empty line.", { line: index + 1 }
      );
    }
    try { return JSON.parse(line); }
    catch {
      throw new DockerTaskExecutionJournalCorruptionError(
        "Docker execution journal contains malformed JSON.", { line: index + 1 }
      );
    }
  });
  replay(events, projectRef);
  return events;
}

export function createDockerTaskExecutionJournal({
  journalPath,
  projectRef,
  clock = () => new Date(),
  idFactory = randomUUID,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  maxEvents = MAX_EVENTS
} = {}) {
  if (typeof journalPath !== "string" || !path.isAbsolute(journalPath) ||
      !isText(projectRef, 512) ||
      typeof clock !== "function" || typeof idFactory !== "function" ||
      !Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 100 || lockTimeoutMs > 30_000 ||
      !Number.isSafeInteger(maxEvents) || maxEvents < 6 || maxEvents > MAX_EVENTS) {
    throw new TypeError("Docker task execution journal host configuration is invalid.");
  }
  const absolutePath = path.resolve(journalPath);
  const lockPath = absolutePath + ".lock";
  const eventLimit = maxEvents;

  async function withLock(callback) {
    await ensureDirectory(absolutePath);
    const lock = await acquireLock(lockPath, lockTimeoutMs);
    try { return await callback(); }
    finally { await lock.release(); }
  }

  async function loadUnlocked() {
    const events = await readEventsUnlocked(absolutePath, projectRef, eventLimit);
    return { events, state: replay(events, projectRef) };
  }

  function reservedClosureEvents(state) {
    let reserved = 0;
    for (const execution of state.executions.values()) {
      if (execution.removed) continue;
      if (execution.terminal || execution.reconciled) reserved += 1;
      else if (execution.cliReconciled) reserved += 2;
      else if (execution.cliStarted) reserved += 3;
      else if (execution.startRequested) reserved += 4;
      else reserved += 5;
    }
    return reserved;
  }

  async function appendUnlocked(loaded, command, eventType, payload) {
    const event = {
      schemaVersion: SCHEMA_VERSION,
      recordType: RECORD_TYPE,
      eventId: command.eventId ?? idFactory(),
      sequence: loaded.events.length + 1,
      projectRef,
      eventType,
      ...payload,
      occurredAt: command.occurredAt ?? nowIso(clock),
      actorRef: command.actorRef ?? "actor:cormia-docker-runner",
      reasonCode: command.reasonCode ?? eventType,
      previousEventDigest: loaded.state.lastEventDigest,
      recordDigest: ""
    };
    event.recordDigest = digestRecord(event);
    validateEvent(event, projectRef, event.sequence, loaded.state.lastEventDigest);

    // Replay the complete candidate state before touching disk. This checks
    // eventId uniqueness and all lifecycle transitions before the append.
    const nextEvents = [...loaded.events, event];
    const nextState = replay(nextEvents, projectRef);
    if (nextEvents.length + reservedClosureEvents(nextState) > eventLimit) {
      throw new DockerTaskExecutionJournalError(
        "Docker journal cannot admit this event while preserving capacity for all active execution receipts.",
        "DOCKER_EXECUTION_JOURNAL_CAPACITY_REACHED"
      );
    }

    const handle = await open(absolutePath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
    try {
      await handle.writeFile(JSON.stringify(event) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    loaded.events = nextEvents;
    loaded.state = nextState;
    return Object.freeze({ appended: true, event: Object.freeze({ ...event }) });
  }

  async function intentFor(executionRef, eventsLoaded = null) {
    const loaded = eventsLoaded ?? await loadUnlocked();
    const current = loaded.state.executions.get(executionRef);
    if (!current) {
      throw new DockerTaskExecutionJournalError(
        "Docker execution reference is not present.", "DOCKER_EXECUTION_NOT_FOUND"
      );
    }
    return { loaded, current };
  }

  return Object.freeze({
    contractVersion: "cormia.docker-task-execution-journal/0.1",
    projectRef,
    journalPath: absolutePath,
    async recordIntent(command) {
      if (!exactDataObject(command, [
        "executionRef", "taskRef", "manifestDigest", "attempt", "planRef",
        "planDigest", "stepRef", "containerName", "imageDigest", "daemonIdentity"
      ], ["eventId", "occurredAt", "actorRef", "reasonCode"]) ||
          !isText(command.executionRef, 128) ||
          !isText(command.taskRef, 256) ||
          !isDigest(command.manifestDigest) ||
          !Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20 ||
          !isText(command.planRef, 256) ||
          !isDigest(command.planDigest) ||
          !isText(command.stepRef, 128) ||
          !/^cormia-test-[a-f0-9-]{36}$/.test(command.containerName) ||
          !(typeof command.imageDigest === "string" &&
            /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(command.imageDigest)) ||
          !isDockerDaemonIdentity(command.daemonIdentity)) {
        throw new TypeError("Docker execution intent is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const current = loaded.state.executions.get(command.executionRef);
        if (current) {
          const prior = current.intent;
          const fields = [
            "taskRef", "manifestDigest", "attempt", "planRef", "planDigest",
            "stepRef", "containerName", "imageDigest"
          ];
          if (fields.some(field => prior[field] !== command[field]) ||
              prior.daemonIdentity?.fingerprint !== command.daemonIdentity.fingerprint) {
            throw new DockerTaskExecutionJournalError(
              "executionRef was already used for a different intent.",
              "DOCKER_EXECUTION_IDEMPOTENCY_CONFLICT"
            );
          }
          return Object.freeze({
            appended: false,
            duplicate: true,
            event: Object.freeze({ ...prior }),
            state: current.removed ? "closed" :
              current.terminal || current.reconciled ? "quiescent_cleanup_pending" :
              current.startRequested ? "start_attempted" : "intent_only"
          });
        }
        return appendUnlocked(loaded, command, "execution_intended", {
          executionRef: command.executionRef,
          taskRef: command.taskRef,
          manifestDigest: command.manifestDigest,
          attempt: command.attempt,
          planRef: command.planRef,
          planDigest: command.planDigest,
          stepRef: command.stepRef,
          containerName: command.containerName,
          imageDigest: command.imageDigest,
          daemonIdentity: command.daemonIdentity
        });
      });
    },
    async recordStartRequested(command) {
      if (!exactDataObject(command, ["executionRef"], [
        "eventId", "occurredAt", "actorRef", "reasonCode"
      ]) || !isText(command.executionRef, 128)) {
        throw new TypeError("Docker CLI start-intent command is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (current.startRequested) {
          return Object.freeze({ appended: false, duplicate: true, event: current.startRequested });
        }
        if (current.terminal || current.reconciled || current.removed) {
          throw new DockerTaskExecutionJournalError(
            "Docker CLI start intent cannot follow a terminal event.",
            "DOCKER_EXECUTION_TERMINAL"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "docker_cli_start_requested", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest
        });
      });
    },
    async recordCliStarted(command) {
      if (!exactDataObject(command, ["executionRef", "dockerCliPid"], [
        "eventId", "occurredAt", "actorRef", "reasonCode"
      ]) || !isText(command.executionRef, 128) ||
          !Number.isSafeInteger(command.dockerCliPid) || command.dockerCliPid < 1) {
        throw new TypeError("Docker CLI start receipt is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (!current.startRequested) {
          throw new DockerTaskExecutionJournalError(
            "Docker CLI start receipt requires a prior durable start request.",
            "DOCKER_EXECUTION_START_INTENT_REQUIRED"
          );
        }
        if (current.cliStarted) {
          if (current.cliStarted.dockerCliPid === command.dockerCliPid) {
            return Object.freeze({ appended: false, duplicate: true, event: current.cliStarted });
          }
          throw new DockerTaskExecutionJournalError(
            "Docker CLI start receipt conflicts with its existing record.",
            "DOCKER_EXECUTION_ALREADY_STARTED"
          );
        }
        if (current.terminal || current.reconciled || current.removed) {
          throw new DockerTaskExecutionJournalError(
            "Docker CLI start cannot follow a terminal event.",
            "DOCKER_EXECUTION_TERMINAL"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "docker_cli_started", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest,
          dockerCliPid: command.dockerCliPid
        });
      });
    },
    async recordCliReconciled(command) {
      if (!exactDataObject(command, [
        "executionRef", "dockerCliPid", "processStatus", "evidenceRef"
      ], ["eventId", "occurredAt", "actorRef", "reasonCode"]) ||
          !isText(command.executionRef, 128) ||
          !Number.isSafeInteger(command.dockerCliPid) || command.dockerCliPid < 1 ||
          !["already_exited", "terminated", "pid_reused"].includes(command.processStatus) ||
          !isText(command.evidenceRef, 512)) {
        throw new TypeError("Docker CLI process reconciliation receipt is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (!current.cliStarted || current.cliStarted.dockerCliPid !== command.dockerCliPid) {
          throw new DockerTaskExecutionJournalError(
            "Docker CLI process reconciliation must match a durable start receipt.",
            "DOCKER_EXECUTION_CLI_PROCESS_RECEIPT_REQUIRED"
          );
        }
        if (current.cliReconciled) {
          if (current.cliReconciled.dockerCliPid === command.dockerCliPid) {
            // Any accepted processStatus is positive proof that the original
            // process no longer owns this identity. Preserve the first durable
            // observation; later recovery attempts are idempotent.
            return Object.freeze({ appended: false, duplicate: true, event: current.cliReconciled });
          }
          throw new DockerTaskExecutionJournalError(
            "Docker CLI process reconciliation refers to a different PID.",
            "DOCKER_EXECUTION_CLI_PROCESS_ALREADY_RECONCILED"
          );
        }
        if (current.removed) {
          throw new DockerTaskExecutionJournalError(
            "Docker CLI process cannot be reconciled after container cleanup.",
            "DOCKER_EXECUTION_ALREADY_REMOVED"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "docker_cli_reconciled", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest,
          dockerCliPid: command.dockerCliPid,
          processStatus: command.processStatus,
          evidenceRef: command.evidenceRef
        });
      });
    },
    async recordTerminal(command) {
      if (!exactDataObject(command, [
        "executionRef", "containerId", "containerStatus", "exitCode", "signal", "terminalReason"
      ], ["eventId", "occurredAt", "actorRef", "reasonCode"]) ||
          !isText(command.executionRef, 128) ||
          !isContainerId(command.containerId) ||
          command.containerStatus !== "exited" ||
          !(command.exitCode === null ||
            (Number.isSafeInteger(command.exitCode) && command.exitCode >= 0)) ||
          !(command.signal === null || isText(command.signal, 64)) ||
          !(command.terminalReason === null || isText(command.terminalReason, 128))) {
        throw new TypeError("Docker execution terminal receipt is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (!current.cliStarted) {
          throw new DockerTaskExecutionJournalError(
            "Docker terminal receipt has no CLI start event.",
            "DOCKER_EXECUTION_START_NOT_RECORDED"
          );
        }
        if (current.terminal) {
          if (current.terminal.containerId === command.containerId &&
              current.terminal.exitCode === command.exitCode &&
              current.terminal.signal === command.signal &&
              current.terminal.terminalReason === command.terminalReason) {
            return Object.freeze({ appended: false, duplicate: true, event: current.terminal });
          }
          throw new DockerTaskExecutionJournalError(
            "Docker execution already has a different terminal receipt.",
            "DOCKER_EXECUTION_ALREADY_TERMINAL"
          );
        }
        if (current.reconciled || current.removed) {
          throw new DockerTaskExecutionJournalError(
            "Docker terminal receipt conflicts with recovery evidence.",
            "DOCKER_EXECUTION_ALREADY_RECONCILED"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "execution_terminal", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest,
          containerId: command.containerId,
          containerStatus: command.containerStatus,
          exitCode: command.exitCode,
          signal: command.signal,
          terminalReason: command.terminalReason
        });
      });
    },
    async recordReconciliation(command) {
      if (!exactDataObject(command, [
        "executionRef", "containerId", "containerStatus", "resolution", "evidenceRef"
      ], ["eventId", "occurredAt", "actorRef", "reasonCode"]) ||
          !isText(command.executionRef, 128) ||
          !(command.containerId === null || isContainerId(command.containerId)) ||
          !["created", "exited"].includes(command.containerStatus) ||
          ![
            "not_started", "spawn_failed", "created_not_started", "created_after_cli_exit",
            "stopped_after_crash", "already_exited",
            "stopped_after_cli_exit", "already_exited_after_cli_exit"
          ].includes(command.resolution) ||
          !isText(command.evidenceRef, 512)) {
        throw new TypeError("Docker execution reconciliation receipt is invalid.");
      }
      if (command.resolution === "not_started") {
        throw new DockerTaskExecutionJournalError(
          "An intent-only execution remains indeterminate; absence of a Docker start receipt is not a terminal observation.",
          "DOCKER_EXECUTION_START_NOT_RECORDED"
        );
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (current.reconciled) {
          if (current.reconciled.resolution === command.resolution &&
              current.reconciled.containerId === command.containerId) {
            return Object.freeze({ appended: false, duplicate: true, event: current.reconciled });
          }
          throw new DockerTaskExecutionJournalError(
            "Docker execution already has a different reconciliation receipt.",
            "DOCKER_EXECUTION_ALREADY_RECONCILED"
          );
        }
        if (current.terminal || current.removed) {
          throw new DockerTaskExecutionJournalError(
            "Docker reconciliation conflicts with an existing terminal receipt.",
            "DOCKER_EXECUTION_ALREADY_TERMINAL"
          );
        }
        if (command.resolution === "created_not_started" &&
            (!current.startRequested || current.cliStarted ||
             command.containerStatus !== "created" || command.containerId === null)) {
          throw new DockerTaskExecutionJournalError(
            "Created-container recovery requires a durable start intent and an observed container identity.",
            "DOCKER_EXECUTION_CREATED_STATE_REQUIRED"
          );
        }
        if (command.resolution === "created_after_cli_exit" &&
            (!current.startRequested || !current.cliStarted || !current.cliReconciled ||
             command.containerStatus !== "created" || command.containerId === null)) {
          throw new DockerTaskExecutionJournalError(
            "Created-container recovery requires durable Docker CLI process-exit evidence.",
            "DOCKER_EXECUTION_CLI_PROCESS_RECEIPT_REQUIRED"
          );
        }
        if (["stopped_after_cli_exit", "already_exited_after_cli_exit"].includes(command.resolution) &&
            (!current.startRequested || !current.cliStarted || !current.cliReconciled ||
             command.containerStatus !== "exited" || command.containerId === null)) {
          throw new DockerTaskExecutionJournalError(
            "Exited-container recovery requires durable Docker CLI process-exit evidence.",
            "DOCKER_EXECUTION_CLI_PROCESS_RECEIPT_REQUIRED"
          );
        }
        if (command.resolution === "spawn_failed" &&
            (current.cliStarted || !current.startRequested ||
             command.containerStatus !== "created" || command.containerId !== null)) {
          throw new DockerTaskExecutionJournalError(
            "A spawn failure requires a durable start request, no process receipt and a created/absent container observation.",
            "DOCKER_EXECUTION_SPAWN_FAILURE_MISMATCH"
          );
        }
        if (command.resolution === "not_started" &&
            (current.startRequested || command.containerStatus !== "created")) {
          throw new DockerTaskExecutionJournalError(
            "A never-started execution cannot have a start request and must remain in created state.",
            "DOCKER_EXECUTION_NOT_STARTED_MISMATCH"
          );
        }
        if (["stopped_after_crash", "already_exited"].includes(command.resolution) &&
            (!current.startRequested || command.containerStatus !== "exited" || command.containerId === null)) {
          throw new DockerTaskExecutionJournalError(
            "Docker recovery requires a durable start request and exited-state observation.",
            "DOCKER_EXECUTION_EXIT_STATE_REQUIRED"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "execution_reconciled", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest,
          containerId: command.containerId,
          containerStatus: command.containerStatus,
          resolution: command.resolution,
          evidenceRef: command.evidenceRef
        });
      });
    },
    async recordContainerRemoved(command) {
      if (!exactDataObject(command, [
        "executionRef", "containerId", "removalStatus"
      ], ["eventId", "occurredAt", "actorRef", "reasonCode"]) ||
          !isText(command.executionRef, 128) ||
          !(command.containerId === null || isContainerId(command.containerId)) ||
          !["removed", "already_absent"].includes(command.removalStatus)) {
        throw new TypeError("Docker container removal receipt is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const { current } = await intentFor(command.executionRef, loaded);
        if (!current.terminal && !current.reconciled) {
          throw new DockerTaskExecutionJournalError(
            "A container cannot be marked removed before quiescence is proven.",
            "DOCKER_EXECUTION_QUIESCENCE_REQUIRED"
          );
        }
        if (current.removed) {
          if (current.removed.containerId === command.containerId) {
            return Object.freeze({ appended: false, duplicate: true, event: current.removed });
          }
          throw new DockerTaskExecutionJournalError(
            "Docker container has a conflicting removal receipt.",
            "DOCKER_EXECUTION_ALREADY_REMOVED"
          );
        }
        const knownId = current.terminal?.containerId ?? current.reconciled?.containerId ?? null;
        if (knownId !== null && command.containerId !== knownId) {
          throw new DockerTaskExecutionJournalError(
            "Docker removal container ID differs from quiescence evidence.",
            "DOCKER_EXECUTION_CONTAINER_ID_MISMATCH"
          );
        }
        const intent = current.intent;
        return appendUnlocked(loaded, command, "container_removed", {
          executionRef: intent.executionRef,
          taskRef: intent.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: intent.attempt,
          planRef: intent.planRef,
          planDigest: intent.planDigest,
          stepRef: intent.stepRef,
          containerName: intent.containerName,
          imageDigest: intent.imageDigest,
          containerId: command.containerId,
          removalStatus: command.removalStatus
        });
      });
    },
    async read() {
      return withLock(async () => snapshotOf(projectRef, (await loadUnlocked()).events));
    },
    async listPending(command = {}) {
      if (!exactDataObject(command, [], ["taskRef", "attempt"]) ||
          (Object.hasOwn(command, "taskRef") && !isText(command.taskRef, 256)) ||
          (Object.hasOwn(command, "attempt") &&
            (!Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20))) {
        throw new TypeError("Docker execution pending-list command is invalid.");
      }
      return withLock(async () => {
        const snapshot = snapshotOf(projectRef, (await loadUnlocked()).events);
        return Object.freeze(snapshot.executions.filter(item =>
          item.state !== "closed" &&
          (!Object.hasOwn(command, "taskRef") || item.intent.taskRef === command.taskRef) &&
          (!Object.hasOwn(command, "attempt") || item.intent.attempt === command.attempt)
        ));
      });
    }
  });
}
