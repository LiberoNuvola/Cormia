/**
 * Durable, append-only effect journal for task-scoped filesystem mutations.
 *
 * The journal records an intent before create/replace and a byte-level
 * observation after the effect. It never retries an effect. Pending intents
 * must be reconciled by a trusted host before a task can be retried.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

const SCHEMA_VERSION = "0.1.0";
const RECORD_TYPE = "cormia.core.task-worktree-effect";
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const FILE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const MAX_EVENTS = 250_000;
const DEFAULT_LOCK_TIMEOUT_MS = 2_500;
const LOCK_RETRY_MS = 20;
const CLASSIFICATIONS = new Set(["confirmed_complete", "safe_to_retry", "blocked"]);

export class TaskWorktreeEffectJournalError extends Error {
  constructor(message, code = "TASK_WORKTREE_EFFECT_JOURNAL_ERROR", details = undefined) {
    super(message);
    this.name = "TaskWorktreeEffectJournalError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class TaskWorktreeEffectJournalCorruptionError extends TaskWorktreeEffectJournalError {
  constructor(message, details) {
    super(message, "TASK_WORKTREE_EFFECT_JOURNAL_CORRUPT", details);
    this.name = "TaskWorktreeEffectJournalCorruptionError";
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

function isFileDigest(value) {
  return typeof value === "string" && FILE_DIGEST_PATTERN.test(value);
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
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
  catch { throw new TaskWorktreeEffectJournalError("Host clock is unavailable.", "TASK_EFFECT_CLOCK_UNAVAILABLE"); }
  const ms = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(ms)) {
    throw new TaskWorktreeEffectJournalError("Host clock is invalid.", "TASK_EFFECT_CLOCK_INVALID");
  }
  return new Date(ms).toISOString();
}

function validateCommonEvent(event, projectRef, expectedSequence, previousDigest) {
  const required = [
    "schemaVersion", "recordType", "eventId", "sequence", "projectRef",
    "eventType", "effectRef", "taskRef", "manifestDigest", "attempt",
    "planRef", "planDigest", "stepRef", "occurredAt", "actorRef",
    "reasonCode", "previousEventDigest", "recordDigest"
  ];
  const optional = [
    "operation", "relativePath", "beforeSha256", "afterSha256",
    "observedSha256", "evidenceRef", "classification", "observationStatus"
  ];
  if (!exactDataObject(event, required, optional) ||
      event.schemaVersion !== SCHEMA_VERSION ||
      event.recordType !== RECORD_TYPE ||
      event.projectRef !== projectRef ||
      event.sequence !== expectedSequence ||
      !isText(event.eventId, 512) ||
      !isText(event.effectRef, 512) ||
      !isText(event.taskRef, 256) ||
      !isDigest(event.manifestDigest) ||
      !Number.isSafeInteger(event.attempt) || event.attempt < 1 ||
      !isText(event.planRef, 256) ||
      !isDigest(event.planDigest) ||
      !isText(event.stepRef, 128) ||
      !isText(event.actorRef, 512) ||
      !isText(event.reasonCode, 128) ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      event.previousEventDigest !== previousDigest ||
      event.recordDigest !== digestRecord(event)) {
    throw new TaskWorktreeEffectJournalCorruptionError(
      "Effect journal event identity, sequence or digest chain is invalid.",
      { sequence: expectedSequence }
    );
  }
  if (event.eventType === "effect_intended") {
    if (!exactDataObject(event, required, optional.filter(key =>
      ["operation", "relativePath", "beforeSha256", "afterSha256"].includes(key)
    )) ||
        !["workspace.create", "workspace.replace"].includes(event.operation) ||
        !isText(event.relativePath, 512) ||
        !(event.beforeSha256 === null || isFileDigest(event.beforeSha256)) ||
        !isFileDigest(event.afterSha256)) {
      throw new TaskWorktreeEffectJournalCorruptionError("Effect intent payload is invalid.");
    }
  } else if (event.eventType === "effect_observed") {
    if (!exactDataObject(event, required, ["observedSha256", "evidenceRef"]) ||
        !isFileDigest(event.observedSha256) ||
        !isText(event.evidenceRef, 512)) {
      throw new TaskWorktreeEffectJournalCorruptionError("Effect observation payload is invalid.");
    }
  } else if (event.eventType === "effect_reconciled") {
    if (!exactDataObject(event, required, ["observedSha256", "evidenceRef", "classification", "observationStatus"]) ||
        !(event.observedSha256 === null || isFileDigest(event.observedSha256)) ||
        !isText(event.evidenceRef, 512) ||
        !CLASSIFICATIONS.has(event.classification) ||
        !["file", "absent", "unavailable"].includes(event.observationStatus)) {
      throw new TaskWorktreeEffectJournalCorruptionError("Effect reconciliation payload is invalid.");
    }
  } else {
    throw new TaskWorktreeEffectJournalCorruptionError("Unsupported effect journal event type.");
  }
}

function replay(events, projectRef) {
  const effects = new Map();
  let previousDigest = null;
  let sequence = 0;
  const eventIds = new Set();

  for (const event of events) {
    sequence += 1;
    validateCommonEvent(event, projectRef, sequence, previousDigest);
    if (eventIds.has(event.eventId)) {
      throw new TaskWorktreeEffectJournalCorruptionError("Duplicate effect journal eventId.");
    }
    eventIds.add(event.eventId);
    previousDigest = event.recordDigest;

    const current = effects.get(event.effectRef) ?? null;
    if (event.eventType === "effect_intended") {
      if (current) {
        throw new TaskWorktreeEffectJournalCorruptionError(
          "An effectRef cannot be reused for a second intent.",
          { effectRef: event.effectRef }
        );
      }
      effects.set(event.effectRef, {
        intent: event,
        terminal: null
      });
      continue;
    }

    if (!current || current.terminal) {
      throw new TaskWorktreeEffectJournalCorruptionError(
        "An effect observation/reconciliation has no unique pending intent.",
        { effectRef: event.effectRef }
      );
    }
    const intent = current.intent;
    for (const key of ["taskRef", "manifestDigest", "attempt", "planRef", "planDigest", "stepRef"]) {
      if (event[key] !== intent[key]) {
        throw new TaskWorktreeEffectJournalCorruptionError(
          "Effect journal event binding differs from its intent.",
          { effectRef: event.effectRef, field: key }
        );
      }
    }

    if (event.eventType === "effect_observed") {
      if (event.observedSha256 !== intent.afterSha256) {
        throw new TaskWorktreeEffectJournalCorruptionError(
          "An applied effect receipt does not match the intended content digest.",
          { effectRef: event.effectRef }
        );
      }
      current.terminal = event;
    } else {
      const confirmed = event.observationStatus === "file" &&
        event.observedSha256 === intent.afterSha256;
      const safe = event.observationStatus === "absent"
        ? intent.beforeSha256 === null
        : event.observationStatus === "file" &&
          intent.beforeSha256 !== null &&
          event.observedSha256 === intent.beforeSha256;
      const expected = confirmed ? "confirmed_complete" : safe ? "safe_to_retry" : "blocked";
      if (event.classification !== expected) {
        throw new TaskWorktreeEffectJournalCorruptionError(
          "Effect reconciliation classification does not match the observed digest.",
          { effectRef: event.effectRef, expected, actual: event.classification }
        );
      }
      current.terminal = event;
    }
  }

  return {
    effects,
    revision: events.length,
    lastEventDigest: previousDigest
  };
}

async function ensureJournalDirectory(journalPath) {
  await mkdir(path.dirname(journalPath), { recursive: true });
}

async function syncDirectoryBestEffort(directoryPath) {
  if (process.platform === "win32") return;
  let handle;
  try {
    handle = await open(directoryPath, constants.O_RDONLY);
    await handle.sync();
  } catch {
    // The record is already fsynced. Directory fsync is best-effort on
    // platforms/filesystems that do not support opening directory handles.
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function assertSafeJournalFile(journalPath) {
  let info;
  try {
    info = await lstat(journalPath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new TaskWorktreeEffectJournalError("Effect journal path is unavailable.", "TASK_EFFECT_JOURNAL_UNAVAILABLE");
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new TaskWorktreeEffectJournalError("Effect journal must be a regular non-symlink file.", "TASK_EFFECT_JOURNAL_UNSAFE");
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
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }) + "\n", "utf8");
      await handle.sync();
      const ownedHandle = handle;
      const ownedStat = stat;
      return {
        async release() {
          const current = await lstat(lockPath).catch(() => null);
          await ownedHandle.close();
          if (!current || current.isSymbolicLink() ||
              current.dev !== ownedStat.dev || current.ino !== ownedStat.ino) {
            throw new TaskWorktreeEffectJournalError(
              "Effect journal lock ownership changed; refusing cleanup.",
              "TASK_EFFECT_JOURNAL_LOCK_OWNERSHIP_CHANGED"
            );
          }
          await unlink(lockPath);
        }
      };
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => {});
        // Only remove a lock whose inode was captured from the newly opened
        // handle. If ownership cannot be proven, leave it for host inspection.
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
        throw new TaskWorktreeEffectJournalError(
          "Effect journal lock is held; stale lock requires trusted host inspection.",
          "TASK_EFFECT_JOURNAL_LOCKED"
        );
      }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

async function readEventsUnlocked(journalPath, projectRef, maxEvents = MAX_EVENTS) {
  const exists = await assertSafeJournalFile(journalPath);
  if (!exists) return [];
  const bytes = await readFile(journalPath);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
    throw new TaskWorktreeEffectJournalCorruptionError(
      "Effect journal has an incomplete final line; explicit repair is not supported."
    );
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split("\n");
  if (lines.at(-1) !== "") throw new TaskWorktreeEffectJournalCorruptionError("Effect journal tail is malformed.");
  lines.pop();
  if (lines.length > maxEvents) {
    throw new TaskWorktreeEffectJournalError("Effect journal event cap reached.", "TASK_EFFECT_JOURNAL_CAPACITY_REACHED");
  }
  const events = lines.map((line, index) => {
    if (!line) throw new TaskWorktreeEffectJournalCorruptionError("Effect journal contains an empty line.", { line: index + 1 });
    try { return JSON.parse(line); }
    catch { throw new TaskWorktreeEffectJournalCorruptionError("Effect journal contains malformed JSON.", { line: index + 1 }); }
  });
  replay(events, projectRef);
  return events;
}

function snapshotOf(projectRef, events) {
  const state = replay(events, projectRef);
  const effects = [...state.effects.values()].map(item => Object.freeze({
    intent: Object.freeze({ ...item.intent }),
    terminal: item.terminal ? Object.freeze({ ...item.terminal }) : null,
    state: !item.terminal ? "pending" :
      item.terminal.eventType === "effect_observed" ? "applied" :
      item.terminal.classification
  }));
  return Object.freeze({
    projectRef,
    revision: state.revision,
    lastEventDigest: state.lastEventDigest,
    effects: Object.freeze(effects)
  });
}

function validateIntent(command) {
  if (!exactDataObject(command, [
    "effectRef", "taskRef", "manifestDigest", "attempt", "planRef",
    "planDigest", "stepRef", "operation", "relativePath", "beforeSha256",
    "afterSha256", "actorRef", "reasonCode"
  ], ["eventId", "occurredAt"]) ||
      !isText(command.effectRef, 512) ||
      !isText(command.taskRef, 256) ||
      !isDigest(command.manifestDigest) ||
      !Number.isSafeInteger(command.attempt) || command.attempt < 1 ||
      !isText(command.planRef, 256) ||
      !isDigest(command.planDigest) ||
      !isText(command.stepRef, 128) ||
      !["workspace.create", "workspace.replace"].includes(command.operation) ||
      !isText(command.relativePath, 512) ||
      !(command.beforeSha256 === null || isFileDigest(command.beforeSha256)) ||
      !isFileDigest(command.afterSha256) ||
      !isText(command.actorRef, 512) ||
      !isText(command.reasonCode, 128) ||
      (Object.hasOwn(command, "eventId") && !isText(command.eventId, 512)) ||
      (Object.hasOwn(command, "occurredAt") && !Number.isFinite(Date.parse(command.occurredAt)))) {
    throw new TypeError("Task effect intent is invalid.");
  }
}

function validateReferenceCommand(command, eventType) {
  const required = eventType === "effect_observed"
    ? ["effectRef", "taskRef", "attempt", "planRef", "planDigest", "stepRef", "observedSha256", "evidenceRef", "actorRef", "reasonCode"]
    : ["effectRef", "taskRef", "attempt", "planRef", "planDigest", "stepRef", "observedSha256", "classification", "observationStatus", "evidenceRef", "actorRef", "reasonCode"];
  if (!exactDataObject(command, required, ["eventId", "occurredAt"]) ||
      !isText(command.effectRef, 512) ||
      !isText(command.taskRef, 256) ||
      !Number.isSafeInteger(command.attempt) || command.attempt < 1 ||
      !isText(command.planRef, 256) ||
      !isDigest(command.planDigest) ||
      !isText(command.stepRef, 128) ||
      !(command.observedSha256 === null || isFileDigest(command.observedSha256)) ||
      !isText(command.evidenceRef, 512) ||
      (eventType === "effect_reconciled" && !["file", "absent", "unavailable"].includes(command.observationStatus)) ||
      !isText(command.actorRef, 512) ||
      !isText(command.reasonCode, 128) ||
      (eventType === "effect_observed" && !isFileDigest(command.observedSha256)) ||
      (eventType === "effect_reconciled" && !CLASSIFICATIONS.has(command.classification)) ||
      (Object.hasOwn(command, "eventId") && !isText(command.eventId, 512)) ||
      (Object.hasOwn(command, "occurredAt") && !Number.isFinite(Date.parse(command.occurredAt)))) {
    throw new TypeError("Task effect receipt/reconciliation command is invalid.");
  }
}

export function createTaskWorktreeEffectJournal({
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
      !Number.isSafeInteger(maxEvents) || maxEvents < 2 || maxEvents > MAX_EVENTS) {
    throw new TypeError("Task Worktree Effect Journal host configuration is invalid.");
  }
  const absolutePath = path.resolve(journalPath);
  const lockPath = absolutePath + ".lock";
  const eventLimit = maxEvents;

  async function withLock(callback) {
    await ensureJournalDirectory(absolutePath);
    const lock = await acquireLock(lockPath, lockTimeoutMs);
    try { return await callback(); }
    finally { await lock.release(); }
  }

  async function loadUnlocked() {
    const events = await readEventsUnlocked(absolutePath, projectRef, eventLimit);
    return { events, state: replay(events, projectRef) };
  }

  return Object.freeze({
    contractVersion: "cormia.task-worktree-effect-journal/0.1",
    projectRef,
    journalPath: absolutePath,
    async recordIntent(command) {
      validateIntent(command);
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const current = loaded.state.effects.get(command.effectRef);
        if (current) {
          const prior = current.intent;
          const fields = [
            "taskRef", "manifestDigest", "attempt", "planRef", "planDigest",
            "stepRef", "operation", "relativePath", "beforeSha256", "afterSha256"
          ];
          if (fields.some(field => prior[field] !== command[field])) {
            throw new TaskWorktreeEffectJournalError(
              "effectRef was already used for a different intent.",
              "TASK_EFFECT_IDEMPOTENCY_CONFLICT"
            );
          }
          return Object.freeze({
            appended: false,
            duplicate: true,
            event: Object.freeze({ ...prior }),
            terminal: current.terminal ? Object.freeze({ ...current.terminal }) : null,
            state: !current.terminal ? "pending" :
              current.terminal.eventType === "effect_observed" ? "applied" :
              current.terminal.classification
          });
        }
        const pendingEffectCount = [...loaded.state.effects.values()]
          .filter(effect => effect.terminal === null).length;
        // Every admitted intent reserves one future terminal journal record.
        // This keeps an already-performed filesystem effect reconcilable at cap.
        if (loaded.events.length + pendingEffectCount + 2 > eventLimit) {
          throw new TaskWorktreeEffectJournalError(
            "Effect journal has no capacity for a new intent and its terminal receipt.",
            "TASK_EFFECT_JOURNAL_CAPACITY_REACHED"
          );
        }
        return appendWhileLocked(command, loaded, "effect_intended", {
          effectRef: command.effectRef,
          taskRef: command.taskRef,
          manifestDigest: command.manifestDigest,
          attempt: command.attempt,
          planRef: command.planRef,
          planDigest: command.planDigest,
          stepRef: command.stepRef,
          operation: command.operation,
          relativePath: command.relativePath,
          beforeSha256: command.beforeSha256,
          afterSha256: command.afterSha256
        }, eventLimit);
      });
    },
    async recordOutcome(command) {
      validateReferenceCommand(command, "effect_observed");
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const current = loaded.state.effects.get(command.effectRef);
        if (!current || current.intent.taskRef !== command.taskRef ||
            current.intent.attempt !== command.attempt ||
            current.intent.planRef !== command.planRef ||
            current.intent.planDigest !== command.planDigest ||
            current.intent.stepRef !== command.stepRef) {
          throw new TaskWorktreeEffectJournalError("Effect outcome does not match a known intent.", "TASK_EFFECT_INTENT_NOT_FOUND");
        }
        if (current.terminal) {
          if (current.terminal.eventType === "effect_observed" &&
              current.terminal.observedSha256 === command.observedSha256 &&
              current.terminal.evidenceRef === command.evidenceRef) {
            return Object.freeze({
              appended: false,
              duplicate: true,
              event: Object.freeze({ ...current.terminal }),
              evidenceRef: "task-effect:" + current.terminal.recordDigest
            });
          }
          throw new TaskWorktreeEffectJournalError("Effect already has a terminal receipt.", "TASK_EFFECT_ALREADY_TERMINAL");
        }
        if (command.observedSha256 !== current.intent.afterSha256) {
          throw new TaskWorktreeEffectJournalError("Observed file digest differs from the intended content.", "TASK_EFFECT_DIGEST_MISMATCH");
        }
        return appendWhileLocked(command, loaded, "effect_observed", {
          effectRef: command.effectRef,
          taskRef: command.taskRef,
          manifestDigest: current.intent.manifestDigest,
          attempt: command.attempt,
          planRef: command.planRef,
          planDigest: command.planDigest,
          stepRef: command.stepRef,
          observedSha256: command.observedSha256,
          evidenceRef: command.evidenceRef
        }, eventLimit);
      });
    },
    async recordReconciliation(command) {
      validateReferenceCommand(command, "effect_reconciled");
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const current = loaded.state.effects.get(command.effectRef);
        if (!current || current.intent.taskRef !== command.taskRef ||
            current.intent.attempt !== command.attempt ||
            current.intent.planRef !== command.planRef ||
            current.intent.planDigest !== command.planDigest ||
            current.intent.stepRef !== command.stepRef) {
          throw new TaskWorktreeEffectJournalError("Effect reconciliation does not match a known intent.", "TASK_EFFECT_INTENT_NOT_FOUND");
        }
        if (current.terminal) {
          if (current.terminal.eventType === "effect_reconciled" &&
              current.terminal.classification === command.classification &&
              current.terminal.observedSha256 === command.observedSha256 &&
              current.terminal.evidenceRef === command.evidenceRef) {
            return Object.freeze({
              appended: false,
              duplicate: true,
              event: Object.freeze({ ...current.terminal }),
              evidenceRef: "task-effect:" + current.terminal.recordDigest
            });
          }
          throw new TaskWorktreeEffectJournalError("Effect already has a terminal receipt.", "TASK_EFFECT_ALREADY_TERMINAL");
        }
        const intent = current.intent;
        const confirmed = command.observationStatus === "file" &&
          command.observedSha256 === intent.afterSha256;
        const safe = command.observationStatus === "absent"
          ? intent.beforeSha256 === null
          : command.observationStatus === "file" &&
            intent.beforeSha256 !== null &&
            command.observedSha256 === intent.beforeSha256;
        const expected = confirmed ? "confirmed_complete" : safe ? "safe_to_retry" : "blocked";
        if (command.classification !== expected) {
          throw new TaskWorktreeEffectJournalError("Reconciliation classification does not match the current file digest.", "TASK_EFFECT_RECONCILIATION_MISMATCH");
        }
        return appendWhileLocked(command, loaded, "effect_reconciled", {
          effectRef: command.effectRef,
          taskRef: command.taskRef,
          manifestDigest: intent.manifestDigest,
          attempt: command.attempt,
          planRef: command.planRef,
          planDigest: command.planDigest,
          stepRef: command.stepRef,
          observedSha256: command.observedSha256,
          classification: command.classification,
          observationStatus: command.observationStatus,
          evidenceRef: command.evidenceRef
        }, eventLimit);
      });
    },
    async verifyAppliedEvidence(command) {
      if (!exactDataObject(command, [
        "taskRef", "attempt", "planRef", "planDigest", "effectBoundary", "evidenceRefs"
      ]) ||
          !isText(command.taskRef, 256) ||
          !Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20 ||
          !isText(command.planRef, 256) ||
          !isDigest(command.planDigest) ||
          !["no_external_effects", "idempotent_or_reconciled"].includes(command.effectBoundary) ||
          !Array.isArray(command.evidenceRefs) || command.evidenceRefs.length > 256 ||
          command.evidenceRefs.some(reference => !isText(reference, 512)) ||
          new Set(command.evidenceRefs).size !== command.evidenceRefs.length) {
        throw new TypeError("Task effect evidence verification command is invalid.");
      }

      return withLock(async () => {
        // loadUnlocked replays and validates the complete append-only digest chain.
        const loaded = await loadUnlocked();
        const matching = [...loaded.state.effects.values()].filter(({ intent }) =>
          intent.taskRef === command.taskRef &&
          intent.attempt === command.attempt &&
          intent.planRef === command.planRef &&
          intent.planDigest === command.planDigest
        );
        const suppliedRefs = command.evidenceRefs.filter(reference =>
          reference.startsWith("task-effect:")
        );
        if (suppliedRefs.some(reference => !/^task-effect:sha256:[a-f0-9]{64}$/.test(reference))) {
          return Object.freeze({ verified: false, reason: "TASK_EFFECT_RECEIPT_REFERENCE_INVALID" });
        }

        if (command.effectBoundary === "no_external_effects") {
          if (matching.length !== 0 || suppliedRefs.length !== 0) {
            return Object.freeze({ verified: false, reason: "TASK_EFFECT_PRESENT_FOR_NO_EFFECT_BOUNDARY" });
          }
          return Object.freeze({ verified: true, effectCount: 0 });
        }

        const expectedRefs = [];
        for (const effect of matching) {
          const terminal = effect.terminal;
          if (!terminal) {
            return Object.freeze({ verified: false, reason: "TASK_EFFECT_RECEIPT_PENDING" });
          }
          if (terminal.eventType === "effect_observed") {
            if (terminal.observedSha256 !== effect.intent.afterSha256) {
              return Object.freeze({ verified: false, reason: "TASK_EFFECT_OBSERVATION_MISMATCH" });
            }
          } else if (terminal.eventType === "effect_reconciled") {
            if (!["confirmed_complete", "safe_to_retry"].includes(terminal.classification)) {
              return Object.freeze({ verified: false, reason: "TASK_EFFECT_RECONCILIATION_BLOCKED" });
            }
          } else {
            return Object.freeze({ verified: false, reason: "TASK_EFFECT_TERMINAL_EVENT_INVALID" });
          }
          if (!isDigest(terminal.recordDigest)) {
            return Object.freeze({ verified: false, reason: "TASK_EFFECT_RECEIPT_DIGEST_INVALID" });
          }
          expectedRefs.push("task-effect:" + terminal.recordDigest);
        }

        const expectedSorted = [...expectedRefs].sort();
        const suppliedSorted = [...suppliedRefs].sort();
        if (expectedSorted.length !== suppliedSorted.length ||
            expectedSorted.some((reference, index) => reference !== suppliedSorted[index])) {
          return Object.freeze({ verified: false, reason: "TASK_EFFECT_RECEIPT_SET_MISMATCH" });
        }
        return Object.freeze({ verified: true, effectCount: matching.length });
      });
    },
    async read() {
      return withLock(async () => snapshotOf(projectRef, (await loadUnlocked()).events));
    },
    async getEffect(effectRef) {
      if (!isText(effectRef, 512)) throw new TypeError("effectRef is invalid.");
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const current = loaded.state.effects.get(effectRef);
        if (!current) return null;
        return Object.freeze({
          intent: Object.freeze({ ...current.intent }),
          terminal: current.terminal ? Object.freeze({ ...current.terminal }) : null,
          state: !current.terminal ? "pending" :
            current.terminal.eventType === "effect_observed" ? "applied" :
            current.terminal.classification
        });
      });
    },
    async listPending({ taskRef } = {}) {
      return withLock(async () => {
        const loaded = await loadUnlocked();
        const pending = [];
        for (const current of loaded.state.effects.values()) {
          if (!current.terminal && (taskRef === undefined || current.intent.taskRef === taskRef)) {
            pending.push(Object.freeze({ ...current.intent }));
          }
        }
        return Object.freeze(pending);
      });
    }
  });

  async function appendWhileLocked(command, loaded, eventType, intent, eventLimit = MAX_EVENTS) {
    const eventId = command.eventId ?? idFactory();
    if (!isText(eventId, 512)) throw new TypeError("Effect journal idFactory returned an invalid eventId.");
    const occurredAt = command.occurredAt ?? nowIso(clock);
    if (loaded.events.length >= eventLimit) {
      throw new TaskWorktreeEffectJournalError("Effect journal reached its event cap.", "TASK_EFFECT_JOURNAL_CAPACITY_REACHED");
    }
    const event = {
      schemaVersion: SCHEMA_VERSION,
      recordType: RECORD_TYPE,
      eventId,
      sequence: loaded.events.length + 1,
      projectRef,
      eventType,
      ...intent,
      occurredAt,
      actorRef: command.actorRef,
      reasonCode: command.reasonCode,
      previousEventDigest: loaded.state.lastEventDigest
    };
    const signed = { ...event, recordDigest: digestRecord(event) };
    const all = [...loaded.events, signed];
    replay(all, projectRef);
    const existed = await assertSafeJournalFile(absolutePath);
    const handle = await open(absolutePath, "a", 0o600);
    try {
      await handle.writeFile(JSON.stringify(signed) + "\n", "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    if (!existed) await syncDirectoryBestEffort(path.dirname(absolutePath));
    return Object.freeze({
      appended: true,
      duplicate: false,
      event: Object.freeze({ ...signed }),
      evidenceRef: "task-effect:" + signed.recordDigest
    });
  }
}
