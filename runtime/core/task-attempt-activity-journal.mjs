/**
 * Durable, project-bound activity journal for Cormia task attempts.
 *
 * This is evidence of events admitted through its host-owned recording API.
 * It does not prove that the executor cannot bypass that API, and it never
 * decides retry safety, no-effect status or task completion.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

export const TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION =
  "cormia.task-attempt-activity-journal/0.1";

const SCHEMA_VERSION = "0.1.0";
const RECORD_TYPE = "cormia.core.task-attempt-activity";
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_EVENTS = 250_000;
const DEFAULT_LOCK_TIMEOUT_MS = 2_500;
const LOCK_RETRY_MS = 20;
const EFFECT_CLASSES = new Set([
  "workspace_mutation",
  "process_container_execution",
  "remote_mutation",
  "data_egress",
  "read_observation",
  "host_lifecycle_evidence"
]);
const TASK_STATES = new Set([
  "queued", "running", "recovery_required", "blocked", "completed", "failed"
]);
const CLOSED_TASK_STATES = new Set([
  "queued", "recovery_required", "blocked", "completed", "failed"
]);
const DISPATCH_STATUSES = new Set(["not_dispatched", "dispatched", "unknown"]);
const EFFECT_DISPOSITIONS = new Set([
  "no_effect_observed", "effect_observed", "unknown"
]);

export class TaskAttemptActivityJournalError extends Error {
  constructor(message, code = "TASK_ATTEMPT_ACTIVITY_JOURNAL_ERROR", details = undefined) {
    super(message);
    this.name = "TaskAttemptActivityJournalError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class TaskAttemptActivityJournalCorruptionError extends TaskAttemptActivityJournalError {
  constructor(message, details) {
    super(message, "TASK_ATTEMPT_ACTIVITY_JOURNAL_CORRUPT", details);
    this.name = "TaskAttemptActivityJournalCorruptionError";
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

function isNullableDigest(value) {
  return value === null || isDigest(value);
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function digestRecord(value) {
  const unsigned = { ...value };
  delete unsigned.recordDigest;
  return "sha256:" + sha256(stableJson(unsigned));
}

function nowIso(clock) {
  let value;
  try { value = clock(); }
  catch {
    throw new TaskAttemptActivityJournalError(
      "Host clock is unavailable.", "TASK_ACTIVITY_CLOCK_UNAVAILABLE"
    );
  }
  const ms = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(ms)) {
    throw new TaskAttemptActivityJournalError(
      "Host clock is invalid.", "TASK_ACTIVITY_CLOCK_INVALID"
    );
  }
  return new Date(ms).toISOString();
}

function attemptKey(taskRef, attempt) {
  return JSON.stringify([taskRef, attempt]);
}

function validateReferences(value, label, { min = 0, max = 32 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max ||
      value.some(item => !isText(item, 512)) ||
      new Set(value).size !== value.length) {
    throw new TypeError(label + " must contain unique bounded references.");
  }
}

function validateCommon(event, projectRef, expectedSequence, previousDigest) {
  const required = [
    "schemaVersion", "recordType", "eventId", "sequence", "projectRef",
    "taskRef", "manifestDigest", "attempt", "eventType", "occurredAt",
    "actorRef", "reasonCode", "previousEventDigest", "recordDigest"
  ];
  if (!exactDataObject(event, required, [
    "workerRef", "executorArtifactDigest", "capabilityCatalogDigest",
    "taskState", "taskStoreRevision", "taskStoreEventDigest",
    "activityRef", "parentActivityRef", "planRef", "planDigest", "stepRef",
    "capabilityRef", "operation", "effectClass", "resourceRef", "leaseRef",
    "invocationOutcome", "resultDigest", "dispatchStatus",
    "effectDisposition", "evidenceRefs"
  ]) ||
      event.schemaVersion !== SCHEMA_VERSION ||
      event.recordType !== RECORD_TYPE ||
      event.projectRef !== projectRef ||
      event.sequence !== expectedSequence ||
      !isText(event.eventId, 512) ||
      !isText(event.taskRef, 256) ||
      !isDigest(event.manifestDigest) ||
      !Number.isSafeInteger(event.attempt) || event.attempt < 1 || event.attempt > 20 ||
      !isText(event.eventType, 64) ||
      !isText(event.occurredAt, 64) ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !isText(event.actorRef, 512) ||
      !isText(event.reasonCode, 128) ||
      event.previousEventDigest !== previousDigest ||
      event.recordDigest !== digestRecord(event) ||
      !isDigest(event.recordDigest)) {
    throw new TaskAttemptActivityJournalCorruptionError(
      "Activity event identity, shape, sequence or digest chain is invalid.",
      { sequence: expectedSequence }
    );
  }

  const base = required;
  if (event.eventType === "attempt_opened") {
    if (!exactDataObject(event, base, [
      "workerRef", "executorArtifactDigest", "capabilityCatalogDigest"
    ]) ||
        !isText(event.workerRef, 256) ||
        !isNullableDigest(event.executorArtifactDigest) ||
        !isNullableDigest(event.capabilityCatalogDigest)) {
      throw new TaskAttemptActivityJournalCorruptionError("Attempt-opened event payload is invalid.");
    }
  } else if (event.eventType === "attempt_interrupted") {
    if (!exactDataObject(event, base)) {
      throw new TaskAttemptActivityJournalCorruptionError("Attempt-interrupted event payload is invalid.");
    }
  } else if (event.eventType === "attempt_closed") {
    if (!exactDataObject(event, base, [
      "taskState", "taskStoreRevision", "taskStoreEventDigest"
    ]) ||
        !CLOSED_TASK_STATES.has(event.taskState) ||
        !Number.isSafeInteger(event.taskStoreRevision) || event.taskStoreRevision < 1 ||
        !isDigest(event.taskStoreEventDigest)) {
      throw new TaskAttemptActivityJournalCorruptionError("Attempt-closed event payload is invalid.");
    }
  } else if (event.eventType === "capability_invocation_intended") {
    if (!exactDataObject(event, base, [
      "activityRef", "parentActivityRef", "planRef", "planDigest", "stepRef",
      "capabilityRef", "operation", "effectClass", "resourceRef", "leaseRef"
    ]) ||
        !isText(event.activityRef, 512) ||
        !(event.parentActivityRef === null || isText(event.parentActivityRef, 512)) ||
        !isText(event.planRef, 256) ||
        !isDigest(event.planDigest) ||
        !isText(event.stepRef, 128) ||
        !isText(event.capabilityRef, 256) ||
        !isText(event.operation, 128) ||
        !EFFECT_CLASSES.has(event.effectClass) ||
        !(event.resourceRef === null || isText(event.resourceRef, 512)) ||
        !(event.leaseRef === null || isText(event.leaseRef, 512))) {
      throw new TaskAttemptActivityJournalCorruptionError("Capability invocation intent payload is invalid.");
    }
  } else if (event.eventType === "capability_invocation_dispatched") {
    if (!exactDataObject(event, base, ["activityRef"]) || !isText(event.activityRef, 512)) {
      throw new TaskAttemptActivityJournalCorruptionError("Capability dispatch event payload is invalid.");
    }
  } else if (event.eventType === "capability_invocation_settled") {
    if (!exactDataObject(event, base, [
      "activityRef", "invocationOutcome", "resultDigest"
    ]) ||
        !isText(event.activityRef, 512) ||
        !["returned", "threw"].includes(event.invocationOutcome) ||
        !isNullableDigest(event.resultDigest)) {
      throw new TaskAttemptActivityJournalCorruptionError("Capability settlement event payload is invalid.");
    }
  } else if (event.eventType === "activity_reconciled") {
    if (!exactDataObject(event, base, [
      "activityRef", "dispatchStatus", "effectDisposition", "evidenceRefs"
    ]) ||
        !isText(event.activityRef, 512) ||
        !DISPATCH_STATUSES.has(event.dispatchStatus) ||
        !EFFECT_DISPOSITIONS.has(event.effectDisposition)) {
      throw new TaskAttemptActivityJournalCorruptionError("Activity reconciliation payload is invalid.");
    }
    try {
      validateReferences(event.evidenceRefs, "evidenceRefs");
    } catch {
      throw new TaskAttemptActivityJournalCorruptionError("Activity reconciliation evidence references are invalid.");
    }
    if (event.effectDisposition !== "unknown" && event.evidenceRefs.length < 1) {
      throw new TaskAttemptActivityJournalCorruptionError(
        "A non-unknown effect disposition requires evidence references."
      );
    }
  } else {
    throw new TaskAttemptActivityJournalCorruptionError("Unsupported activity journal event type.");
  }
}

function replay(events, projectRef) {
  const attempts = new Map();
  const activities = new Map();
  const eventIds = new Set();
  let previousDigest = null;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const sequence = index + 1;
    validateCommon(event, projectRef, sequence, previousDigest);
    if (eventIds.has(event.eventId)) {
      throw new TaskAttemptActivityJournalCorruptionError("Activity journal contains a duplicate eventId.");
    }
    eventIds.add(event.eventId);
    previousDigest = event.recordDigest;

    const key = attemptKey(event.taskRef, event.attempt);
    let attempt = attempts.get(key) ?? null;

    if (event.eventType === "attempt_opened") {
      if (attempt !== null) {
        throw new TaskAttemptActivityJournalCorruptionError(
          "A task attempt cannot be opened more than once.",
          { taskRef: event.taskRef, attempt: event.attempt }
        );
      }
      attempt = {
        taskRef: event.taskRef,
        manifestDigest: event.manifestDigest,
        attempt: event.attempt,
        workerRef: event.workerRef,
        executorArtifactDigest: event.executorArtifactDigest,
        capabilityCatalogDigest: event.capabilityCatalogDigest,
        opened: event,
        interrupted: null,
        closed: null,
        status: "open",
        activityRefs: []
      };
      attempts.set(key, attempt);
      continue;
    }

    if (!attempt || attempt.manifestDigest !== event.manifestDigest) {
      throw new TaskAttemptActivityJournalCorruptionError(
        "Activity event has no matching opened attempt or manifest binding.",
        { taskRef: event.taskRef, attempt: event.attempt }
      );
    }

    if (event.eventType === "attempt_interrupted") {
      if (attempt.status !== "open") {
        throw new TaskAttemptActivityJournalCorruptionError("Attempt interruption transition is invalid.");
      }
      attempt.interrupted = event;
      attempt.status = "interrupted";
      continue;
    }

    if (event.eventType === "attempt_closed") {
      if (attempt.status === "closed" ||
          attempt.activityRefs.some(ref => activities.get(ref)?.reconciliation === null)) {
        throw new TaskAttemptActivityJournalCorruptionError(
          "Attempt cannot close while an activity remains unreconciled."
        );
      }
      attempt.closed = event;
      attempt.status = "closed";
      continue;
    }

    if (attempt.status === "closed") {
      throw new TaskAttemptActivityJournalCorruptionError("Closed attempt cannot admit new activity events.");
    }

    if (event.eventType === "capability_invocation_intended") {
      if (attempt.status !== "open" || activities.has(event.activityRef) ||
          (event.parentActivityRef !== null &&
            (!activities.has(event.parentActivityRef) ||
             activities.get(event.parentActivityRef).attemptKey !== key))) {
        throw new TaskAttemptActivityJournalCorruptionError(
          "Capability invocation intent is duplicated, late or has an invalid parent activity."
        );
      }
      const activity = {
        attemptKey: key,
        intent: event,
        dispatched: null,
        settled: null,
        reconciliation: null
      };
      activities.set(event.activityRef, activity);
      attempt.activityRefs.push(event.activityRef);
      continue;
    }

    const activity = activities.get(event.activityRef);
    if (!activity || activity.attemptKey !== key) {
      throw new TaskAttemptActivityJournalCorruptionError(
        "Activity event has no matching capability invocation intent.",
        { activityRef: event.activityRef }
      );
    }

    if (event.eventType === "capability_invocation_dispatched") {
      if (attempt.status !== "open" || activity.dispatched ||
          activity.settled || activity.reconciliation) {
        throw new TaskAttemptActivityJournalCorruptionError("Capability dispatch transition is invalid.");
      }
      activity.dispatched = event;
    } else if (event.eventType === "capability_invocation_settled") {
      if (attempt.status !== "open" || !activity.dispatched ||
          activity.settled || activity.reconciliation) {
        throw new TaskAttemptActivityJournalCorruptionError("Capability settlement transition is invalid.");
      }
      activity.settled = event;
    } else if (event.eventType === "activity_reconciled") {
      if (activity.reconciliation ||
          (!activity.settled && attempt.status !== "interrupted") ||
          (activity.settled && event.dispatchStatus !== "dispatched") ||
          (activity.dispatched && event.dispatchStatus !== "dispatched")) {
        throw new TaskAttemptActivityJournalCorruptionError("Activity reconciliation transition is invalid.");
      }
      if (!activity.dispatched && !activity.settled &&
          event.dispatchStatus !== "unknown" && event.evidenceRefs.length < 1) {
        throw new TaskAttemptActivityJournalCorruptionError(
          "A reconciled dispatch status without a dispatch receipt requires evidence."
        );
      }
      activity.reconciliation = event;
    }
  }

  return {
    attempts,
    activities,
    revision: events.length,
    lastEventDigest: previousDigest
  };
}

function reservedClosureEvents(state) {
  let reserved = 0;
  for (const attempt of state.attempts.values()) {
    if (attempt.status === "open") reserved += 2;
    else if (attempt.status === "interrupted") reserved += 1;
  }
  for (const activity of state.activities.values()) {
    if (activity.reconciliation) continue;
    if (activity.settled) reserved += 1;
    else if (activity.dispatched) reserved += 2;
    else reserved += 3;
  }
  return reserved;
}

function freezeEvent(event) {
  return Object.freeze({ ...event });
}

function snapshotOf(projectRef, events) {
  const state = replay(events, projectRef);
  const attempts = [...state.attempts.values()].map(attempt => {
    const attemptActivities = attempt.activityRefs.map(ref => {
      const activity = state.activities.get(ref);
      return Object.freeze({
        intent: freezeEvent(activity.intent),
        dispatched: activity.dispatched ? freezeEvent(activity.dispatched) : null,
        settled: activity.settled ? freezeEvent(activity.settled) : null,
        reconciliation: activity.reconciliation ? freezeEvent(activity.reconciliation) : null,
        executionState: activity.reconciliation ? "reconciled" :
          activity.settled ? "settled" :
          activity.dispatched ? "dispatched" : "intended",
        effectDisposition: activity.reconciliation?.effectDisposition ?? "unknown"
      });
    });
    return Object.freeze({
      taskRef: attempt.taskRef,
      manifestDigest: attempt.manifestDigest,
      attempt: attempt.attempt,
      workerRef: attempt.workerRef,
      executorArtifactDigest: attempt.executorArtifactDigest,
      capabilityCatalogDigest: attempt.capabilityCatalogDigest,
      opened: freezeEvent(attempt.opened),
      interrupted: attempt.interrupted ? freezeEvent(attempt.interrupted) : null,
      closed: attempt.closed ? freezeEvent(attempt.closed) : null,
      status: attempt.status,
      activities: Object.freeze(attemptActivities)
    });
  });
  const outstandingActivities = [];
  let unknownEffectDispositionCount = 0;
  for (const activity of state.activities.values()) {
    if (!activity.reconciliation || activity.reconciliation.effectDisposition === "unknown") {
      unknownEffectDispositionCount += 1;
    }
    if (!activity.reconciliation) {
      outstandingActivities.push(Object.freeze({
        activityRef: activity.intent.activityRef,
        taskRef: activity.intent.taskRef,
        attempt: activity.intent.attempt,
        executionState: activity.settled ? "settled" :
          activity.dispatched ? "dispatched" : "intended"
      }));
    }
  }
  return Object.freeze({
    projectRef,
    revision: state.revision,
    eventCount: state.revision,
    lastEventDigest: state.lastEventDigest,
    outstandingActivityCount: outstandingActivities.length,
    unknownEffectDispositionCount,
    attempts: Object.freeze(attempts),
    outstandingActivities: Object.freeze(outstandingActivities)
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
    throw new TaskAttemptActivityJournalError(
      "Activity journal path is unavailable.", "TASK_ACTIVITY_JOURNAL_UNAVAILABLE"
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new TaskAttemptActivityJournalError(
      "Activity journal must be a regular non-symlink file.", "TASK_ACTIVITY_JOURNAL_UNSAFE"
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
            throw new TaskAttemptActivityJournalError(
              "Activity journal lock ownership changed; refusing cleanup.",
              "TASK_ACTIVITY_JOURNAL_LOCK_OWNERSHIP_CHANGED"
            );
          }
          await unlink(lockPath);
        }
      };
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => {});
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
        throw new TaskAttemptActivityJournalError(
          "Activity journal lock is held; stale lock requires trusted host inspection.",
          "TASK_ACTIVITY_JOURNAL_LOCKED"
        );
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

async function readEventsUnlocked(journalPath, projectRef, maxEvents) {
  const exists = await assertSafeFile(journalPath);
  if (!exists) return [];
  let bytes;
  try { bytes = await readFile(journalPath); }
  catch {
    throw new TaskAttemptActivityJournalError(
      "Activity journal cannot be read.", "TASK_ACTIVITY_JOURNAL_UNAVAILABLE"
    );
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
    throw new TaskAttemptActivityJournalCorruptionError(
      "Activity journal has an incomplete final line; repair is not automatic."
    );
  }
  let decoded;
  try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch {
    throw new TaskAttemptActivityJournalCorruptionError("Activity journal is not valid UTF-8.");
  }
  if (decoded.length === 0) return [];
  const lines = decoded.split("\n");
  if (lines.at(-1) !== "") {
    throw new TaskAttemptActivityJournalCorruptionError("Activity journal tail is malformed.");
  }
  lines.pop();
  if (lines.length > maxEvents) {
    throw new TaskAttemptActivityJournalError(
      "Activity journal event cap reached.", "TASK_ACTIVITY_JOURNAL_CAPACITY_REACHED"
    );
  }
  const events = lines.map((line, index) => {
    if (!line) {
      throw new TaskAttemptActivityJournalCorruptionError(
        "Activity journal contains an empty line.", { line: index + 1 }
      );
    }
    try { return JSON.parse(line); }
    catch {
      throw new TaskAttemptActivityJournalCorruptionError(
        "Activity journal contains malformed JSON.", { line: index + 1 }
      );
    }
  });
  replay(events, projectRef);
  return events;
}

function validateIdentity(command, projectRef, required, optional = []) {
  if (!exactDataObject(command, required, optional) ||
      !isText(command.taskRef, 256) ||
      !isDigest(command.manifestDigest) ||
      !Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20 ||
      !isText(command.actorRef, 512) ||
      !isText(command.reasonCode, 128) ||
      (Object.hasOwn(command, "eventId") && !isText(command.eventId, 512)) ||
      (Object.hasOwn(command, "occurredAt") &&
        (!isText(command.occurredAt, 64) || !Number.isFinite(Date.parse(command.occurredAt))))) {
    throw new TypeError("Attempt activity command identity or shape is invalid.");
  }
  return { projectRef };
}

function sameFields(left, right, fields) {
  return fields.every(field => left[field] === right[field]);
}

function eventResult(event, appended, duplicate = false) {
  return Object.freeze({
    appended,
    duplicate,
    event: freezeEvent(event)
  });
}

export function createTaskAttemptActivityJournal({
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
    throw new TypeError("Task Attempt Activity Journal host configuration is invalid.");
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

  async function appendWhileLocked(command, loaded, eventType, payload) {
    const eventId = command.eventId ?? idFactory();
    if (!isText(eventId, 512)) {
      throw new TypeError("Activity journal idFactory returned an invalid eventId.");
    }
    const occurredAt = command.occurredAt ?? nowIso(clock);
    if (!Number.isFinite(Date.parse(occurredAt))) {
      throw new TypeError("Activity journal occurredAt is invalid.");
    }
    const unsigned = {
      schemaVersion: SCHEMA_VERSION,
      recordType: RECORD_TYPE,
      eventId,
      sequence: loaded.events.length + 1,
      projectRef,
      taskRef: command.taskRef,
      manifestDigest: command.manifestDigest,
      attempt: command.attempt,
      eventType,
      ...payload,
      occurredAt,
      actorRef: command.actorRef,
      reasonCode: command.reasonCode,
      previousEventDigest: loaded.state.lastEventDigest
    };
    const event = { ...unsigned, recordDigest: digestRecord(unsigned) };
    const nextEvents = [...loaded.events, event];
    const nextState = replay(nextEvents, projectRef);
    if (nextEvents.length + reservedClosureEvents(nextState) > eventLimit) {
      throw new TaskAttemptActivityJournalError(
        "Activity journal cannot admit this event while preserving capacity for outstanding attempt and activity receipts.",
        "TASK_ACTIVITY_JOURNAL_CAPACITY_REACHED"
      );
    }
    const existed = await assertSafeFile(absolutePath);
    const handle = await open(
      absolutePath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
      0o600
    );
    try {
      await handle.writeFile(JSON.stringify(event) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!existed) {
      if (process.platform !== "win32") {
        let directoryHandle;
        try {
          directoryHandle = await open(path.dirname(absolutePath), constants.O_RDONLY);
          await directoryHandle.sync();
        } catch {
          // File data is fsynced; directory durability remains platform/filesystem dependent.
        } finally {
          await directoryHandle?.close().catch(() => {});
        }
      }
    }
    loaded.events = nextEvents;
    loaded.state = nextState;
    return eventResult(event, true);
  }

  function requireAttempt(state, command) {
    const attempt = state.attempts.get(attemptKey(command.taskRef, command.attempt));
    if (!attempt || attempt.manifestDigest !== command.manifestDigest) {
      throw new TaskAttemptActivityJournalError(
        "Attempt identity is not present in this project journal.",
        "TASK_ACTIVITY_ATTEMPT_NOT_FOUND"
      );
    }
    return attempt;
  }

  async function readSnapshot() {
    return withLock(async () => snapshotOf(projectRef, (await loadUnlocked()).events));
  }

  return Object.freeze({
    contractVersion: TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION,
    projectRef,
    journalPath: absolutePath,

    async recordAttemptOpened(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "workerRef",
        "executorArtifactDigest", "capabilityCatalogDigest", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      if (!isText(command.workerRef, 256) ||
          !isNullableDigest(command.executorArtifactDigest) ||
          !isNullableDigest(command.capabilityCatalogDigest)) {
        throw new TypeError("Attempt-opened command fields are invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const prior = loaded.state.attempts.get(attemptKey(command.taskRef, command.attempt));
        if (prior) {
          if (!sameFields(prior.opened, command, [
            "taskRef", "manifestDigest", "attempt", "workerRef",
            "executorArtifactDigest", "capabilityCatalogDigest"
          ])) {
            throw new TaskAttemptActivityJournalError(
              "Task attempt was already opened with different identity fields.",
              "TASK_ACTIVITY_ATTEMPT_IDEMPOTENCY_CONFLICT"
            );
          }
          return eventResult(prior.opened, false, true);
        }
        return appendWhileLocked(command, loaded, "attempt_opened", {
          workerRef: command.workerRef,
          executorArtifactDigest: command.executorArtifactDigest,
          capabilityCatalogDigest: command.capabilityCatalogDigest
        });
      });
    },

    async recordAttemptInterrupted(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        if (attempt.interrupted) {
          if (attempt.interrupted.reasonCode === command.reasonCode) {
            return eventResult(attempt.interrupted, false, true);
          }
          throw new TaskAttemptActivityJournalError(
            "Attempt interruption already has a different reason.",
            "TASK_ACTIVITY_ATTEMPT_ALREADY_INTERRUPTED"
          );
        }
        if (attempt.status !== "open") {
          throw new TaskAttemptActivityJournalError(
            "Only an open attempt can be interrupted.",
            "TASK_ACTIVITY_ATTEMPT_NOT_OPEN"
          );
        }
        return appendWhileLocked(command, loaded, "attempt_interrupted", {});
      });
    },

    async recordAttemptClosed(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "taskState",
        "taskStoreRevision", "taskStoreEventDigest", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      if (!["queued", "recovery_required", "blocked", "completed", "failed"].includes(command.taskState) ||
          !Number.isSafeInteger(command.taskStoreRevision) || command.taskStoreRevision < 1 ||
          !isDigest(command.taskStoreEventDigest)) {
        throw new TypeError("Attempt-closed command fields are invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        if (attempt.closed) {
          if (sameFields(attempt.closed, command, [
            "taskState", "taskStoreRevision", "taskStoreEventDigest"
          ])) {
            return eventResult(attempt.closed, false, true);
          }
          throw new TaskAttemptActivityJournalError(
            "Attempt is already closed with a different Task Store outcome.",
            "TASK_ACTIVITY_ATTEMPT_ALREADY_CLOSED"
          );
        }
        if (attempt.activityRefs.some(ref =>
          loaded.state.activities.get(ref)?.reconciliation === null
        )) {
          throw new TaskAttemptActivityJournalError(
            "Attempt cannot close while capability activities remain unreconciled.",
            "TASK_ACTIVITY_ATTEMPT_HAS_UNRECONCILED_ACTIVITY"
          );
        }
        return appendWhileLocked(command, loaded, "attempt_closed", {
          taskState: command.taskState,
          taskStoreRevision: command.taskStoreRevision,
          taskStoreEventDigest: command.taskStoreEventDigest
        });
      });
    },

    async recordInvocationIntent(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "activityRef", "planRef",
        "planDigest", "stepRef", "capabilityRef", "operation", "effectClass",
        "actorRef", "reasonCode"
      ], [
        "parentActivityRef", "resourceRef", "leaseRef", "eventId", "occurredAt"
      ]);
      if (!isText(command.activityRef, 512) ||
          !(command.parentActivityRef === undefined || command.parentActivityRef === null ||
            isText(command.parentActivityRef, 512)) ||
          !isText(command.planRef, 256) ||
          !isDigest(command.planDigest) ||
          !isText(command.stepRef, 128) ||
          !isText(command.capabilityRef, 256) ||
          !isText(command.operation, 128) ||
          !EFFECT_CLASSES.has(command.effectClass) ||
          !(command.resourceRef === undefined || command.resourceRef === null ||
            isText(command.resourceRef, 512)) ||
          !(command.leaseRef === undefined || command.leaseRef === null ||
            isText(command.leaseRef, 512))) {
        throw new TypeError("Capability invocation intent is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        const parentActivityRef = command.parentActivityRef ?? null;
        const resourceRef = command.resourceRef ?? null;
        const leaseRef = command.leaseRef ?? null;
        const existing = loaded.state.activities.get(command.activityRef);
        const candidate = {
          taskRef: command.taskRef,
          manifestDigest: command.manifestDigest,
          attempt: command.attempt,
          activityRef: command.activityRef,
          parentActivityRef,
          planRef: command.planRef,
          planDigest: command.planDigest,
          stepRef: command.stepRef,
          capabilityRef: command.capabilityRef,
          operation: command.operation,
          effectClass: command.effectClass,
          resourceRef,
          leaseRef
        };
        if (existing) {
          if (!sameFields(existing.intent, candidate, Object.keys(candidate))) {
            throw new TaskAttemptActivityJournalError(
              "activityRef was already used for a different invocation intent.",
              "TASK_ACTIVITY_IDEMPOTENCY_CONFLICT"
            );
          }
          return eventResult(existing.intent, false, true);
        }
        if (attempt.status !== "open") {
          throw new TaskAttemptActivityJournalError(
            "Capability invocation cannot begin after attempt interruption.",
            "TASK_ACTIVITY_ATTEMPT_NOT_OPEN"
          );
        }
        if (parentActivityRef !== null) {
          const parent = loaded.state.activities.get(parentActivityRef);
          if (!parent || parent.attemptKey !== attemptKey(command.taskRef, command.attempt)) {
            throw new TaskAttemptActivityJournalError(
              "Parent activity must belong to the same task attempt.",
              "TASK_ACTIVITY_PARENT_BINDING_MISMATCH"
            );
          }
        }
        return appendWhileLocked(command, loaded, "capability_invocation_intended", candidate);
      });
    },

    async recordInvocationDispatched(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "activityRef", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      if (!isText(command.activityRef, 512)) throw new TypeError("activityRef is invalid.");
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        const activity = loaded.state.activities.get(command.activityRef);
        if (!activity || activity.attemptKey !== attemptKey(command.taskRef, command.attempt)) {
          throw new TaskAttemptActivityJournalError(
            "Capability invocation has no matching durable intent.",
            "TASK_ACTIVITY_INTENT_NOT_FOUND"
          );
        }
        if (activity.dispatched) return eventResult(activity.dispatched, false, true);
        if (attempt.status !== "open" || activity.settled || activity.reconciliation) {
          throw new TaskAttemptActivityJournalError(
            "Capability dispatch is not valid after interruption or settlement.",
            "TASK_ACTIVITY_DISPATCH_NOT_ALLOWED"
          );
        }
        return appendWhileLocked(command, loaded, "capability_invocation_dispatched", {
          activityRef: command.activityRef
        });
      });
    },

    async recordInvocationSettled(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "activityRef",
        "invocationOutcome", "resultDigest", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      if (!isText(command.activityRef, 512) ||
          !["returned", "threw"].includes(command.invocationOutcome) ||
          !isNullableDigest(command.resultDigest)) {
        throw new TypeError("Capability invocation settlement is invalid.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        const activity = loaded.state.activities.get(command.activityRef);
        if (!activity || activity.attemptKey !== attemptKey(command.taskRef, command.attempt)) {
          throw new TaskAttemptActivityJournalError(
            "Capability invocation has no matching durable intent.",
            "TASK_ACTIVITY_INTENT_NOT_FOUND"
          );
        }
        if (activity.settled) {
          if (sameFields(activity.settled, command, [
            "invocationOutcome", "resultDigest"
          ])) return eventResult(activity.settled, false, true);
          throw new TaskAttemptActivityJournalError(
            "Capability invocation is already settled differently.",
            "TASK_ACTIVITY_ALREADY_SETTLED"
          );
        }
        if (attempt.status !== "open" || !activity.dispatched || activity.reconciliation) {
          throw new TaskAttemptActivityJournalError(
            "Only a dispatched invocation in an open attempt can be settled.",
            "TASK_ACTIVITY_SETTLEMENT_NOT_ALLOWED"
          );
        }
        return appendWhileLocked(command, loaded, "capability_invocation_settled", {
          activityRef: command.activityRef,
          invocationOutcome: command.invocationOutcome,
          resultDigest: command.resultDigest
        });
      });
    },

    async recordActivityReconciliation(command) {
      validateIdentity(command, projectRef, [
        "taskRef", "manifestDigest", "attempt", "activityRef",
        "dispatchStatus", "effectDisposition", "evidenceRefs", "actorRef", "reasonCode"
      ], ["eventId", "occurredAt"]);
      if (!isText(command.activityRef, 512) ||
          !DISPATCH_STATUSES.has(command.dispatchStatus) ||
          !EFFECT_DISPOSITIONS.has(command.effectDisposition)) {
        throw new TypeError("Activity reconciliation command is invalid.");
      }
      validateReferences(command.evidenceRefs, "evidenceRefs");
      if (command.effectDisposition !== "unknown" && command.evidenceRefs.length < 1) {
        throw new TypeError("A non-unknown effect disposition requires evidence references.");
      }
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const attempt = requireAttempt(loaded.state, command);
        const activity = loaded.state.activities.get(command.activityRef);
        if (!activity || activity.attemptKey !== attemptKey(command.taskRef, command.attempt)) {
          throw new TaskAttemptActivityJournalError(
            "Activity reconciliation has no matching durable invocation.",
            "TASK_ACTIVITY_INTENT_NOT_FOUND"
          );
        }
        const candidate = {
          activityRef: command.activityRef,
          dispatchStatus: command.dispatchStatus,
          effectDisposition: command.effectDisposition,
          evidenceRefs: command.evidenceRefs
        };
        if (activity.reconciliation) {
          if (sameFields(activity.reconciliation, candidate, [
            "activityRef", "dispatchStatus", "effectDisposition"
          ]) &&
              stableJson(activity.reconciliation.evidenceRefs) === stableJson(candidate.evidenceRefs)) {
            return eventResult(activity.reconciliation, false, true);
          }
          throw new TaskAttemptActivityJournalError(
            "Activity already has a different reconciliation record.",
            "TASK_ACTIVITY_ALREADY_RECONCILED"
          );
        }
        if ((!activity.settled && attempt.status !== "interrupted") ||
            (activity.settled && command.dispatchStatus !== "dispatched") ||
            (activity.dispatched && command.dispatchStatus !== "dispatched")) {
          throw new TaskAttemptActivityJournalError(
            "Activity reconciliation requires settlement or an interrupted attempt.",
            "TASK_ACTIVITY_RECONCILIATION_NOT_ALLOWED"
          );
        }
        if (!activity.dispatched && !activity.settled &&
            command.dispatchStatus !== "unknown" && command.evidenceRefs.length < 1) {
          throw new TaskAttemptActivityJournalError(
            "A reconciled dispatch status without a dispatch receipt requires evidence.",
            "TASK_ACTIVITY_DISPATCH_RECONCILIATION_EVIDENCE_REQUIRED"
          );
        }
        return appendWhileLocked(command, loaded, "activity_reconciled", candidate);
      });
    },

    async read() {
      return readSnapshot();
    },

    async getAttempt({ taskRef, attempt } = {}) {
      if (!isText(taskRef, 256) ||
          !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 20) {
        throw new TypeError("Task attempt lookup identity is invalid.");
      }
      const snapshot = await readSnapshot();
      return snapshot.attempts.find(item => item.taskRef === taskRef && item.attempt === attempt) ?? null;
    },

    async listOpenAttempts() {
      const snapshot = await readSnapshot();
      return Object.freeze(snapshot.attempts.filter(item => item.status !== "closed"));
    },

    async listOutstandingActivities({ taskRef, attempt } = {}) {
      if (taskRef !== undefined && !isText(taskRef, 256)) {
        throw new TypeError("taskRef filter is invalid.");
      }
      if (attempt !== undefined &&
          (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 20)) {
        throw new TypeError("attempt filter is invalid.");
      }
      const snapshot = await readSnapshot();
      const pending = [];
      for (const item of snapshot.attempts) {
        if ((taskRef === undefined || item.taskRef === taskRef) &&
            (attempt === undefined || item.attempt === attempt)) {
          for (const activity of item.activities) {
            if (!activity.reconciliation) {
              pending.push(Object.freeze({
                activityRef: activity.intent.activityRef,
                taskRef: item.taskRef,
                attempt: item.attempt,
                executionState: activity.executionState,
                effectDisposition: "unknown"
              }));
            }
          }
        }
      }
      return Object.freeze(pending);
    }
  });
}
