/**
 * Local host Project Supervisor v0.1.
 *
 * Composes one durable task store per project with the host Project Runtime
 * Registry. It schedules fairly across projects and delegates execution only
 * to a fixed host-owned taskExecutor port.
 *
 * This is an explicit in-process run loop; it is not a daemon/service manager.
 * A host-resolved lock file prevents two cooperating local Supervisor
 * instances from recovering/claiming the same journals concurrently.
 */

import { randomUUID } from "node:crypto";
import { open, lstat, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import {
  TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION
} from "./task-attempt-activity-journal.mjs";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const DEFAULT_CAS_RETRIES = 4;
const MAX_PROJECTS = 256;
const MAX_CONCURRENCY = 64;
const TASK_REF_MAX = 256;
const PROJECT_REF_MAX = 512;
const DEFAULT_RECOVERY_FENCE_TIMEOUT_MS = 30_000;

export class ProjectSupervisorError extends Error {
  constructor(message, code = "PROJECT_SUPERVISOR_ERROR") {
    super(message);
    this.name = "ProjectSupervisorError";
    this.code = code;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyDataKeys(value, required, optional = []) {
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

function isText(value, max = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= max &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function validConcurrency(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new TypeError(label + " must be an integer from 1 to " + MAX_CONCURRENCY + ".");
  }
  return value;
}

function normalizeErrorCode(error, fallback) {
  return typeof error?.code === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(error.code)
    ? error.code
    : fallback;
}

function validateRoute(route, task) {
  return hasOnlyDataKeys(route, [
    "schemaVersion", "status", "taskRef", "projectRef", "manifestDigest", "routeDigest"
  ]) &&
    route.schemaVersion === "0.1.0" &&
    route.status === "verified" &&
    route.taskRef === task.taskRef &&
    route.projectRef === task.projectRef &&
    route.manifestDigest === task.manifestDigest &&
    DIGEST_PATTERN.test(route.manifestDigest) &&
    typeof route.routeDigest === "string" &&
    DIGEST_PATTERN.test(route.routeDigest);
}

function validateExecutorOutcome(value) {
  if (!isPlainObject(value) || !["completed", "failed", "blocked"].includes(value.state) ||
      !Array.isArray(value.evidenceRefs) ||
      value.evidenceRefs.length > 256 ||
      value.evidenceRefs.some(item => !isText(item, 512)) ||
      new Set(value.evidenceRefs).size !== value.evidenceRefs.length) {
    throw new ProjectSupervisorError("Host task executor returned an invalid outcome.", "TASK_EXECUTOR_OUTCOME_INVALID");
  }
  const expectedKeys = value.state === "completed"
    ? ["state", "evidenceRefs"]
    : ["state", "reasonCode", "evidenceRefs"];
  if (!hasOnlyDataKeys(value, expectedKeys)) {
    throw new ProjectSupervisorError("Host task executor returned undeclared outcome fields.", "TASK_EXECUTOR_OUTCOME_INVALID");
  }
  if (value.state === "completed" && value.evidenceRefs.length < 1) {
    throw new ProjectSupervisorError("Completed tasks require evidence references.", "TASK_EXECUTOR_EVIDENCE_REQUIRED");
  }
  if (value.state !== "completed" && !isText(value.reasonCode, 128)) {
    throw new ProjectSupervisorError("Failed/blocked outcomes require a stable reason code.", "TASK_EXECUTOR_REASON_REQUIRED");
  }
  if (value.state === "failed" && value.evidenceRefs.length < 1) {
    throw new ProjectSupervisorError("Failed tasks require evidence that the host runner reconciled their side effects.", "TASK_EXECUTOR_EVIDENCE_REQUIRED");
  }
  return value;
}

async function acquireSupervisorLock(lockPath) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new ProjectSupervisorError(
        "Another Supervisor owns this local lock, or a stale lock requires host inspection.",
        "PROJECT_SUPERVISOR_LOCKED"
      );
    }
    throw error;
  }

  const owner = Object.freeze({
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
    ownerToken: randomUUID()
  });
  try {
    await handle.writeFile(JSON.stringify(owner) + "\n", "utf8");
    await handle.sync();
    const stat = await handle.stat();
    return Object.freeze({
      owner,
      dev: stat.dev,
      ino: stat.ino,
      async release() {
        const current = await lstat(lockPath);
        if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
          throw new ProjectSupervisorError(
            "Supervisor lock ownership changed; refusing to remove the lock.",
            "PROJECT_SUPERVISOR_LOCK_OWNERSHIP_CHANGED"
          );
        }
        await handle.close();
        await unlink(lockPath);
      }
    });
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
}

function makeId(factory, label) {
  const value = factory();
  if (!isText(value, 512)) {
    throw new ProjectSupervisorError(label + " factory returned an invalid reference.", "PROJECT_SUPERVISOR_ID_INVALID");
  }
  return value;
}

function validateEffectRecoveryOutcome(value, registration, task) {
  if (!hasOnlyDataKeys(value, [
    "projectRef", "taskRef", "reconciledCount", "results"
  ]) ||
      value.projectRef !== registration.projectRef ||
      value.taskRef !== task.taskRef ||
      !Number.isSafeInteger(value.reconciledCount) ||
      value.reconciledCount < 0 ||
      value.reconciledCount > 250_000 ||
      !Array.isArray(value.results) ||
      value.results.length !== value.reconciledCount ||
      value.results.length > 250_000) {
    throw new ProjectSupervisorError(
      "Host effect recovery returned an invalid or cross-project result.",
      "PROJECT_SUPERVISOR_EFFECT_RECOVERY_OUTCOME_INVALID"
    );
  }

  const effectRefs = new Set();
  const evidenceRefs = new Set();
  const results = value.results.map(item => {
    if (!hasOnlyDataKeys(item, [
      "effectRef", "relativePath", "classification",
      "observationStatus", "observedSha256", "evidenceRef"
    ]) ||
        !isText(item.effectRef, 512) ||
        !isText(item.relativePath, 512) ||
        !["confirmed_complete", "safe_to_retry", "blocked"].includes(item.classification) ||
        !["file", "absent", "unavailable"].includes(item.observationStatus) ||
        !(item.observedSha256 === null ||
          (typeof item.observedSha256 === "string" && /^[a-f0-9]{64}$/.test(item.observedSha256))) ||
        !isText(item.evidenceRef, 512) ||
        !/^task-effect:sha256:[a-f0-9]{64}$/.test(item.evidenceRef) ||
        (item.classification === "confirmed_complete" &&
          (item.observationStatus !== "file" || item.observedSha256 === null)) ||
        (item.classification === "safe_to_retry" &&
          (item.observationStatus === "unavailable" ||
           (item.observationStatus === "file" && item.observedSha256 === null) ||
           (item.observationStatus === "absent" && item.observedSha256 !== null))) ||
        effectRefs.has(item.effectRef) ||
        evidenceRefs.has(item.evidenceRef)) {
      throw new ProjectSupervisorError(
        "Host effect recovery returned an invalid receipt classification.",
        "PROJECT_SUPERVISOR_EFFECT_RECOVERY_OUTCOME_INVALID"
      );
    }
    effectRefs.add(item.effectRef);
    evidenceRefs.add(item.evidenceRef);
    return Object.freeze({ ...item });
  });

  return Object.freeze({
    projectRef: value.projectRef,
    taskRef: value.taskRef,
    reconciledCount: value.reconciledCount,
    results: Object.freeze(results)
  });
}

function validateDockerExecutionRecoveryOutcome(value, registration, task) {
  if (!hasOnlyDataKeys(value, [
    "projectRef", "taskRef", "attempt", "reconciledCount", "results"
  ]) ||
      value.projectRef !== registration.projectRef ||
      value.taskRef !== task.taskRef ||
      value.attempt !== task.attempt ||
      !Number.isSafeInteger(value.reconciledCount) ||
      value.reconciledCount < 0 ||
      value.reconciledCount > 250_000 ||
      !Array.isArray(value.results) ||
      value.results.length > 250_000) {
    throw new ProjectSupervisorError(
      "Docker execution recovery returned an invalid or cross-project result.",
      "PROJECT_SUPERVISOR_DOCKER_RECOVERY_OUTCOME_INVALID"
    );
  }

  const executionRefs = new Set();
  const results = value.results.map(item => {
    if (!hasOnlyDataKeys(item, [
      "executionRef", "quiescent", "outcomeKnown", "classification", "reasonCode"
    ], ["exitCode"]) ||
        !isText(item.executionRef, 128) ||
        typeof item.quiescent !== "boolean" ||
        typeof item.outcomeKnown !== "boolean" ||
        !["terminal_result_recorded", "blocked"].includes(item.classification) ||
        !isText(item.reasonCode, 128) ||
        (Object.hasOwn(item, "exitCode") &&
          (!Number.isSafeInteger(item.exitCode) || item.exitCode < 0)) ||
        (item.outcomeKnown && item.classification !== "terminal_result_recorded") ||
        (item.classification === "terminal_result_recorded" &&
          (!item.quiescent || !item.outcomeKnown || !Object.hasOwn(item, "exitCode"))) ||
        (item.classification === "blocked" && item.outcomeKnown) ||
        executionRefs.has(item.executionRef)) {
      throw new ProjectSupervisorError(
        "Docker execution recovery returned an invalid lifecycle classification.",
        "PROJECT_SUPERVISOR_DOCKER_RECOVERY_OUTCOME_INVALID"
      );
    }
    executionRefs.add(item.executionRef);
    return Object.freeze({ ...item });
  });

  const reconciledCount = results.filter(item => item.quiescent).length;
  if (value.reconciledCount !== reconciledCount) {
    throw new ProjectSupervisorError(
      "Docker execution recovery count does not match the quiescent result set.",
      "PROJECT_SUPERVISOR_DOCKER_RECOVERY_OUTCOME_INVALID"
    );
  }

  return Object.freeze({
    projectRef: value.projectRef,
    taskRef: value.taskRef,
    attempt: value.attempt,
    reconciledCount,
    results: Object.freeze(results)
  });
}

export function createProjectSupervisor({
  projectStores,
  runtimeRegistry,
  taskRoutingProvider,
  taskExecutor,
  supervisorLockPath,
  actorRef = "actor:cormia-supervisor",
  workerRefFactory = () => "worker:cormia-supervisor:" + randomUUID(),
  eventIdFactory = randomUUID,
  maxGlobalConcurrency = 2,
  casRetries = DEFAULT_CAS_RETRIES,
  clock = () => new Date()
} = {}) {
  if (!Array.isArray(projectStores) || projectStores.length < 1 || projectStores.length > MAX_PROJECTS) {
    throw new TypeError("projectStores must contain between 1 and " + MAX_PROJECTS + " project registrations.");
  }
  if (!runtimeRegistry ||
      typeof runtimeRegistry.prepareTaskPlan !== "function" ||
      typeof runtimeRegistry.executeTaskPlan !== "function" ||
      typeof runtimeRegistry.listRegisteredProjects !== "function") {
    throw new TypeError("A host Project Runtime Registry is required.");
  }
  if (!taskRoutingProvider || typeof taskRoutingProvider.resolveVerifiedTaskRoute !== "function") {
    throw new TypeError("A host-verified taskRoutingProvider is required.");
  }
  if (!taskExecutor || typeof taskExecutor.executeTask !== "function") {
    throw new TypeError("A fixed host-owned taskExecutor.executeTask port is required.");
  }
  if (typeof supervisorLockPath !== "string" || !path.isAbsolute(supervisorLockPath)) {
    throw new TypeError("supervisorLockPath must be an absolute host-resolved local path.");
  }
  if (!isText(actorRef, 512) ||
      typeof workerRefFactory !== "function" ||
      typeof eventIdFactory !== "function" ||
      typeof clock !== "function") {
    throw new TypeError("Host actor, worker/event ID factories and clock are required.");
  }
  validConcurrency(maxGlobalConcurrency, "maxGlobalConcurrency");
  if (!Number.isSafeInteger(casRetries) || casRetries < 1 || casRetries > 16) {
    throw new TypeError("casRetries must be between 1 and 16.");
  }

  const registrations = [];
  const byProject = new Map();
  const journalPaths = new Set();
  for (const entry of projectStores) {
    if (!hasOnlyDataKeys(entry, ["projectRef", "taskStore"], [
      "maxConcurrency", "effectReceiptVerifier", "effectRecovery",
      "dockerExecutionRecovery", "attemptActivityJournal"
    ]) ||
        !isText(entry.projectRef, PROJECT_REF_MAX) ||
        !entry.taskStore ||
        entry.taskStore.projectRef !== entry.projectRef ||
        !isText(entry.taskStore.journalPath, 8_192) ||
        typeof entry.taskStore.read !== "function" ||
        typeof entry.taskStore.listRunnable !== "function" ||
        typeof entry.taskStore.enqueue !== "function" ||
        typeof entry.taskStore.claim !== "function" ||
        typeof entry.taskStore.checkpoint !== "function" ||
        typeof entry.taskStore.complete !== "function" ||
        typeof entry.taskStore.fail !== "function" ||
        typeof entry.taskStore.block !== "function" ||
        typeof entry.taskStore.interrupt !== "function" ||
        typeof entry.taskStore.recoverInterruptedTasks !== "function") {
      throw new TypeError("Each registration must bind a projectRef to its own durable Project Task Store.");
    }
    if (entry.effectReceiptVerifier !== undefined &&
        (!hasOnlyDataKeys(entry.effectReceiptVerifier, [
          "contractVersion", "projectRef", "verifyTaskEffectEvidence"
        ]) ||
         entry.effectReceiptVerifier.contractVersion !== "cormia.task-worktree-effect-receipt-verifier/0.1" ||
         entry.effectReceiptVerifier.projectRef !== entry.projectRef ||
         typeof entry.effectReceiptVerifier.verifyTaskEffectEvidence !== "function")) {
      throw new TypeError("Each effect receipt verifier must be a host-owned port bound to its project.");
    }
    if (entry.effectRecovery !== undefined &&
        (!hasOnlyDataKeys(entry.effectRecovery, [
          "contractVersion", "projectRef", "reconcileTaskEffects"
        ]) ||
         entry.effectRecovery.contractVersion !== "cormia.task-worktree-effect-recovery/0.1" ||
         entry.effectRecovery.projectRef !== entry.projectRef ||
         typeof entry.effectRecovery.reconcileTaskEffects !== "function")) {
      throw new TypeError("Each effect recovery port must be a host-owned port bound to its project.");
    }
    if (entry.dockerExecutionRecovery !== undefined &&
        (!hasOnlyDataKeys(entry.dockerExecutionRecovery, [
          "contractVersion", "projectRef", "reconcileTaskExecutions"
        ]) ||
         entry.dockerExecutionRecovery.contractVersion !== "cormia.docker-task-execution-recovery/0.1" ||
         entry.dockerExecutionRecovery.projectRef !== entry.projectRef ||
         typeof entry.dockerExecutionRecovery.reconcileTaskExecutions !== "function")) {
      throw new TypeError("Each Docker execution recovery port must be a host-owned port bound to its project.");
    }
    if (entry.effectReceiptVerifier !== undefined && entry.effectRecovery === undefined) {
      throw new TypeError("A project effect receipt verifier requires startup effect recovery.");
    }
    if (entry.attemptActivityJournal !== undefined &&
        (entry.attemptActivityJournal.contractVersion !== TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION ||
         entry.attemptActivityJournal.projectRef !== entry.projectRef ||
         typeof entry.attemptActivityJournal.recordAttemptOpened !== "function" ||
         typeof entry.attemptActivityJournal.recordAttemptInterrupted !== "function" ||
         typeof entry.attemptActivityJournal.recordAttemptClosed !== "function" ||
         typeof entry.attemptActivityJournal.recordInvocationIntent !== "function" ||
         typeof entry.attemptActivityJournal.recordInvocationDispatched !== "function" ||
         typeof entry.attemptActivityJournal.recordInvocationSettled !== "function" ||
         typeof entry.attemptActivityJournal.recordActivityReconciliation !== "function" ||
         typeof entry.attemptActivityJournal.read !== "function" ||
         typeof entry.attemptActivityJournal.getAttempt !== "function" ||
         typeof entry.attemptActivityJournal.listOpenAttempts !== "function" ||
         typeof entry.attemptActivityJournal.listOutstandingActivities !== "function")) {
      throw new TypeError("Each Attempt Activity Journal must be a complete host-owned port bound to its project.");
    }
    if (typeof runtimeRegistry.matchesAttemptActivityJournal === "function") {
      if (!runtimeRegistry.matchesAttemptActivityJournal(
        entry.projectRef,
        entry.attemptActivityJournal ?? null
      )) {
        throw new TypeError(
          "Project Supervisor and Project Runtime Registry must use the exact same Attempt Activity Journal instance."
        );
      }
    } else if (entry.attemptActivityJournal !== undefined) {
      throw new TypeError(
        "A Project Runtime Registry identity check is required when an Attempt Activity Journal is configured."
      );
    }
    if (byProject.has(entry.projectRef)) {
      throw new TypeError("Duplicate task store registration for " + entry.projectRef + ".");
    }
    const journalPath = path.resolve(entry.taskStore.journalPath);
    if (journalPaths.has(journalPath)) {
      throw new TypeError("Two projects cannot share one task journal path.");
    }
    journalPaths.add(journalPath);
    const registration = Object.freeze({
      projectRef: entry.projectRef,
      taskStore: entry.taskStore,
      maxConcurrency: validConcurrency(entry.maxConcurrency ?? 1, "project maxConcurrency"),
      effectReceiptVerifier: entry.effectReceiptVerifier === undefined
        ? null
        : Object.freeze({ ...entry.effectReceiptVerifier }),
      effectRecovery: entry.effectRecovery === undefined
        ? null
        : Object.freeze({ ...entry.effectRecovery }),
      dockerExecutionRecovery: entry.dockerExecutionRecovery === undefined
        ? null
        : Object.freeze({ ...entry.dockerExecutionRecovery }),
      attemptActivityJournal: entry.attemptActivityJournal ?? null
    });
    registrations.push(registration);
    byProject.set(entry.projectRef, registration);
  }

  const registered = runtimeRegistry.listRegisteredProjects();
  if (!Array.isArray(registered) ||
      registered.length !== byProject.size ||
      [...registered].sort().some((projectRef, index) =>
        projectRef !== [...byProject.keys()].sort()[index]
      )) {
    throw new TypeError("Project Task Stores and Project Runtime Registry must register the same projects.");
  }

  const absoluteLockPath = path.resolve(supervisorLockPath);
  const running = new Map();
  const activePerProject = new Map(registrations.map(item => [item.projectRef, 0]));
  let cursor = 0;
  let lock = null;
  let started = false;
  let stopped = false;
  let stopping = false;
  let startPromise = null;
  let cyclePromise = null;
  const fencedTasks = new Map();

  function taskFenceKey(projectRef, taskRef) {
    return JSON.stringify([projectRef, taskRef]);
  }

  function isTaskFenced(projectRef, taskRef) {
    return fencedTasks.has(taskFenceKey(projectRef, taskRef));
  }

  function nowIso() {
    const value = clock();
    const ms = value instanceof Date ? value.getTime() :
      typeof value === "string" ? Date.parse(value) :
      typeof value === "number" ? value : NaN;
    if (!Number.isFinite(ms)) {
      throw new ProjectSupervisorError("Host clock returned an invalid time.", "PROJECT_SUPERVISOR_CLOCK_INVALID");
    }
    return new Date(ms).toISOString();
  }

  async function mutateWithRevision(registration, method, fields) {
    const store = registration.taskStore;
    const eventId = makeId(eventIdFactory, "eventId");
    for (let attempt = 0; attempt < casRetries; attempt += 1) {
      const snapshot = await store.read();
      try {
        return await store[method]({
          ...fields,
          expectedRevision: snapshot.revision,
          actorRef,
          eventId
        });
      } catch (error) {
        if (error?.code !== "PROJECT_TASK_REVISION_CONFLICT" || attempt + 1 >= casRetries) {
          throw error;
        }
      }
    }
    throw new ProjectSupervisorError("Task journal compare-and-set retries were exhausted.", "PROJECT_SUPERVISOR_CAS_EXHAUSTED");
  }

  async function verifyTaskRoute(registration, task) {
    let route;
    try {
      route = await taskRoutingProvider.resolveVerifiedTaskRoute({ taskRef: task.taskRef });
    } catch {
      return { ok: false, reason: "TASK_ROUTE_PROVIDER_FAILED" };
    }
    if (!validateRoute(route, { ...task, projectRef: registration.projectRef })) {
      return { ok: false, reason: "TASK_ROUTE_UNVERIFIED_OR_MISMATCHED" };
    }
    return { ok: true, route };
  }


  const attemptClosingTaskEvents = new Set([
    "task_interrupted", "task_completed", "task_failed", "task_blocked",
    "task_recovery_reconciled"
  ]);
  const attemptClosedTaskStates = new Set([
    "queued", "recovery_required", "blocked", "completed", "failed"
  ]);

  async function appendAttemptClosedForTaskEvent(
    registration, taskIdentity, taskStoreEvent, interruptionEvent = null
  ) {
    const journal = registration.attemptActivityJournal;
    if (!journal) return;
    if (!taskStoreEvent ||
        taskStoreEvent.projectRef !== registration.projectRef ||
        taskStoreEvent.taskRef !== taskIdentity.taskRef ||
        taskStoreEvent.attempt !== taskIdentity.attempt ||
        !attemptClosingTaskEvents.has(taskStoreEvent.eventType) ||
        !attemptClosedTaskStates.has(taskStoreEvent.toState) ||
        !Number.isSafeInteger(taskStoreEvent.sequence) || taskStoreEvent.sequence < 1 ||
        !DIGEST_PATTERN.test(taskStoreEvent.recordDigest) ||
        !isText(taskStoreEvent.reasonCode, 128)) {
      throw new ProjectSupervisorError(
        "Task Store did not return the exact durable transition receipt required to close this attempt.",
        "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_TASK_STORE_RECEIPT_INVALID"
      );
    }
    const identity = {
      taskRef: taskIdentity.taskRef,
      manifestDigest: taskIdentity.manifestDigest,
      attempt: taskIdentity.attempt
    };
    if (interruptionEvent !== null) {
      if (interruptionEvent.projectRef !== registration.projectRef ||
          interruptionEvent.taskRef !== taskIdentity.taskRef ||
          interruptionEvent.attempt !== taskIdentity.attempt ||
          interruptionEvent.eventType !== "task_interrupted" ||
          interruptionEvent.toState !== "recovery_required" ||
          !Number.isSafeInteger(interruptionEvent.sequence) ||
          interruptionEvent.sequence > taskStoreEvent.sequence ||
          !isText(interruptionEvent.reasonCode, 128)) {
        throw new ProjectSupervisorError(
          "Task Store interruption receipt does not match the activity attempt.",
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_INTERRUPTION_RECEIPT_INVALID"
        );
      }
      await journal.recordAttemptInterrupted({
        ...identity, actorRef, reasonCode: interruptionEvent.reasonCode
      });
    }
    await journal.recordAttemptClosed({
      ...identity,
      taskState: taskStoreEvent.toState,
      taskStoreRevision: taskStoreEvent.sequence,
      taskStoreEventDigest: taskStoreEvent.recordDigest,
      actorRef,
      reasonCode: taskStoreEvent.reasonCode
    });
  }

  async function reconcileAttemptActivityJournal(registration, taskStoreSnapshot) {
    const journal = registration.attemptActivityJournal;
    if (!journal) return;
    if (!Array.isArray(taskStoreSnapshot?.tasks) ||
        !Array.isArray(taskStoreSnapshot?.events)) {
      throw new ProjectSupervisorError(
        "Task Store recovery did not return its event history for Attempt Activity reconciliation.",
        "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_TASK_HISTORY_UNAVAILABLE"
      );
    }
    let openAttempts;
    try {
      openAttempts = await journal.listOpenAttempts();
    } catch (error) {
      throw new ProjectSupervisorError(
        "Attempt Activity Journal could not enumerate open attempts: " +
          normalizeErrorCode(error, "TASK_ACTIVITY_JOURNAL_UNAVAILABLE"),
        "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_RECOVERY_FAILED"
      );
    }
    if (!Array.isArray(openAttempts)) {
      throw new ProjectSupervisorError(
        "Attempt Activity Journal returned an invalid open-attempt collection.",
        "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_RECOVERY_FAILED"
      );
    }
    for (const attempt of openAttempts) {
      if (!attempt || !isText(attempt.taskRef, TASK_REF_MAX) ||
          !DIGEST_PATTERN.test(attempt.manifestDigest) ||
          !Number.isSafeInteger(attempt.attempt) || attempt.attempt < 1 ||
          !["open", "interrupted"].includes(attempt.status)) {
        throw new ProjectSupervisorError(
          "Attempt Activity Journal returned an invalid open-attempt identity.",
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_RECOVERY_FAILED"
        );
      }
      const task = taskStoreSnapshot.tasks.find(item => item.taskRef === attempt.taskRef);
      if (!task || task.manifestDigest !== attempt.manifestDigest ||
          !Number.isSafeInteger(task.attempt) || task.attempt < attempt.attempt) {
        throw new ProjectSupervisorError(
          "Open activity attempt has no matching Task Store task/manifest history.",
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_TASK_IDENTITY_MISMATCH"
        );
      }
      const attemptEvents = taskStoreSnapshot.events.filter(event =>
        event.projectRef === registration.projectRef &&
        event.taskRef === attempt.taskRef &&
        event.attempt === attempt.attempt &&
        attemptClosingTaskEvents.has(event.eventType)
      );
      const taskStoreEvent = attemptEvents.at(-1) ?? null;
      if (!taskStoreEvent) {
        throw new ProjectSupervisorError(
          "Open activity attempt has no durable Task Store outcome; no outcome is fabricated.",
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_TASK_OUTCOME_NOT_FOUND"
        );
      }
      const interruptionEvent = attemptEvents
        .filter(event => event.eventType === "task_interrupted").at(-1) ?? null;
      if ((attempt.status === "interrupted" ||
           taskStoreEvent.eventType === "task_recovery_reconciled") &&
          !interruptionEvent) {
        throw new ProjectSupervisorError(
          "Attempt recovery lacks the Task Store interruption receipt.",
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_INTERRUPTION_RECEIPT_NOT_FOUND"
        );
      }
      try {
        await appendAttemptClosedForTaskEvent(
          registration,
          { taskRef: attempt.taskRef, manifestDigest: attempt.manifestDigest, attempt: attempt.attempt },
          taskStoreEvent,
          attempt.status === "open" ? interruptionEvent : null
        );
      } catch (error) {
        throw new ProjectSupervisorError(
          "Attempt Activity recovery could not close the attempt from its exact Task Store event: " +
            normalizeErrorCode(error, "TASK_ACTIVITY_CLOSE_FAILED"),
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_RECOVERY_FAILED"
        );
      }
    }
  }

  async function recordAttemptActivityOpened(registration, task, workerRef) {
    if (!registration.attemptActivityJournal) return;
    await registration.attemptActivityJournal.recordAttemptOpened({
      taskRef: task.taskRef,
      manifestDigest: task.manifestDigest,
      attempt: task.attempt,
      workerRef,
      executorArtifactDigest: null,
      capabilityCatalogDigest: null,
      actorRef,
      reasonCode: "SUPERVISOR_TASK_ATTEMPT_OPENED"
    });
  }

  async function runClaimedTask(registration, task, workerRef) {
    const store = registration.taskStore;
    if (registration.attemptActivityJournal) {
      try {
        await recordAttemptActivityOpened(registration, task, workerRef);
      } catch (error) {
        return Object.freeze({
          taskRef: task.taskRef,
          projectRef: registration.projectRef,
          state: "running",
          reason: normalizeErrorCode(error, "ATTEMPT_ACTIVITY_OPEN_FAILED"),
          recoveryRequiredOnNextStartup: true,
          attemptActivityJournalUnresolved: true
        });
      }
    }
    const runnerContext = Object.freeze({
      projectRef: registration.projectRef,
      task: Object.freeze({ ...task }),
      workerRef,
      attempt: task.attempt,
      preparePlan: proposal => runtimeRegistry.prepareTaskPlan({
        taskRef: task.taskRef,
        proposal,
        attempt: task.attempt
      }),
      executePlan: (planRef, expectedPlanDigest) => runtimeRegistry.executeTaskPlan({
        taskRef: task.taskRef,
        planRef,
        expectedPlanDigest,
        attempt: task.attempt
      }),
      checkpoint: async ({ checkpointRef, effectBoundary, evidenceRefs = [], reasonCode = "task_checkpointed" }) =>
        mutateWithRevision(registration, "checkpoint", {
          taskRef: task.taskRef,
          workerRef,
          attempt: task.attempt,
          checkpointRef,
          effectBoundary,
          evidenceRefs,
          reasonCode
        }),
      releaseTaskPlan: async ({
        planRef,
        expectedPlanDigest,
        checkpointRef,
        effectBoundary,
        evidenceRefs
      }) => {
        if (typeof runtimeRegistry.releaseTaskPlan !== "function") {
          throw new ProjectSupervisorError(
            "Runtime Registry does not support proof-gated plan retirement.",
            "PROJECT_SUPERVISOR_PLAN_RETIREMENT_UNAVAILABLE"
          );
        }
        const snapshot = await store.read();
        const current = snapshot.tasks.find(item => item.taskRef === task.taskRef);
        const validEvidence = Array.isArray(evidenceRefs) &&
          evidenceRefs.length > 0 &&
          evidenceRefs.length <= 256 &&
          evidenceRefs.every(reference =>
            isText(reference, 512) && current?.evidenceRefs.includes(reference)
          ) &&
          new Set(evidenceRefs).size === evidenceRefs.length;
        if (!current || current.state !== "running" ||
            current.workerRef !== workerRef || current.attempt !== task.attempt ||
            current.lastCheckpointRef !== checkpointRef ||
            current.lastEffectBoundary !== effectBoundary ||
            !["no_external_effects", "idempotent_or_reconciled"].includes(effectBoundary) ||
            !current.checkpointRefs.includes(checkpointRef) ||
            !validEvidence) {
          throw new ProjectSupervisorError(
            "Plan retirement requires a durable checkpoint and matching evidence for the active attempt.",
            "PROJECT_SUPERVISOR_PLAN_RETIREMENT_EVIDENCE_REQUIRED"
          );
        }

        const taskEffectRefs = evidenceRefs.filter(reference => reference.startsWith("task-effect:"));
        if (registration.effectReceiptVerifier) {
          let verification;
          try {
            verification = await registration.effectReceiptVerifier.verifyTaskEffectEvidence({
              taskRef: task.taskRef,
              attempt: task.attempt,
              planRef,
              planDigest: expectedPlanDigest,
              effectBoundary,
              evidenceRefs
            });
          } catch {
            throw new ProjectSupervisorError(
              "The host effect journal could not verify plan receipts.",
              "PROJECT_SUPERVISOR_EFFECT_RECEIPT_VERIFICATION_FAILED"
            );
          }
          if (verification?.verified !== true) {
            throw new ProjectSupervisorError(
              "Plan retirement requires complete, matching effect journal receipts.",
              "PROJECT_SUPERVISOR_EFFECT_RECEIPT_INVALID"
            );
          }
        } else if (taskEffectRefs.length > 0) {
          throw new ProjectSupervisorError(
            "Task effect receipt references require a project-bound host verifier.",
            "PROJECT_SUPERVISOR_EFFECT_RECEIPT_VERIFIER_REQUIRED"
          );
        }

        return runtimeRegistry.releaseTaskPlan({
          taskRef: task.taskRef,
          planRef,
          expectedPlanDigest,
          checkpointRef,
          effectBoundary,
          evidenceRefs
        });
      }
    });

    let outcome;
    try {
      outcome = validateExecutorOutcome(await taskExecutor.executeTask(runnerContext));
    } catch (error) {
      const interruptionReason = normalizeErrorCode(error, "TASK_EXECUTOR_INTERRUPTED");
      let interruption;
      try {
        interruption = await mutateWithRevision(registration, "interrupt", {
          taskRef: task.taskRef, workerRef, attempt: task.attempt,
          reasonCode: interruptionReason, evidenceRefs: []
        });
      } catch (interruptError) {
        return Object.freeze({
          taskRef: task.taskRef, projectRef: registration.projectRef, state: "running",
          reason: normalizeErrorCode(interruptError, "TASK_INTERRUPT_RECORD_FAILED"),
          recoveryRequiredOnNextStartup: true
        });
      }
      let activityFailure = null;
      if (registration.attemptActivityJournal) {
        try {
          await appendAttemptClosedForTaskEvent(registration, task, interruption.event, interruption.event);
        } catch (activityError) {
          activityFailure = normalizeErrorCode(activityError, "ATTEMPT_ACTIVITY_INTERRUPTION_RECORD_FAILED");
        }
      }
      return Object.freeze({
        taskRef: task.taskRef, projectRef: registration.projectRef, state: "recovery_required",
        reason: interruptionReason, revision: interruption.snapshot.revision,
        ...(activityFailure === null ? {} : {
          attemptActivityJournalUnresolved: true, attemptActivityJournalReason: activityFailure
        })
      });
    }

    let result;
    try {
      if (outcome.state === "completed") {
        result = await mutateWithRevision(registration, "complete", {
          taskRef: task.taskRef, workerRef, attempt: task.attempt,
          reasonCode: "TASK_COMPLETED_WITH_EVIDENCE", evidenceRefs: outcome.evidenceRefs
        });
      } else if (outcome.state === "failed") {
        result = await mutateWithRevision(registration, "fail", {
          taskRef: task.taskRef, workerRef, attempt: task.attempt,
          reasonCode: outcome.reasonCode, evidenceRefs: outcome.evidenceRefs
        });
      } else {
        result = await mutateWithRevision(registration, "block", {
          taskRef: task.taskRef, workerRef, attempt: task.attempt,
          reasonCode: outcome.reasonCode, evidenceRefs: outcome.evidenceRefs
        });
      }
    } catch (error) {
      const persistenceReason = normalizeErrorCode(error, "TASK_OUTCOME_PERSISTENCE_FAILED");
      try {
        const interrupted = await mutateWithRevision(registration, "interrupt", {
          taskRef: task.taskRef, workerRef, attempt: task.attempt,
          reasonCode: persistenceReason, evidenceRefs: outcome.evidenceRefs
        });
        let activityFailure = null;
        if (registration.attemptActivityJournal) {
          try {
            await appendAttemptClosedForTaskEvent(registration, task, interrupted.event, interrupted.event);
          } catch (activityError) {
            activityFailure = normalizeErrorCode(activityError, "ATTEMPT_ACTIVITY_INTERRUPTION_RECORD_FAILED");
          }
        }
        return Object.freeze({
          taskRef: task.taskRef, projectRef: registration.projectRef, state: "recovery_required",
          reason: persistenceReason, revision: interrupted.snapshot.revision,
          ...(activityFailure === null ? {} : {
            attemptActivityJournalUnresolved: true, attemptActivityJournalReason: activityFailure
          })
        });
      } catch (interruptError) {
        return Object.freeze({
          taskRef: task.taskRef, projectRef: registration.projectRef, state: "running",
          reason: normalizeErrorCode(interruptError, "TASK_INTERRUPT_RECORD_FAILED"),
          recoveryRequiredOnNextStartup: true
        });
      }
    }

    if (registration.attemptActivityJournal) {
      try {
        await appendAttemptClosedForTaskEvent(registration, task, result.event);
      } catch (error) {
        throw new ProjectSupervisorError(
          "Task Store outcome " + String(result.event?.toState ?? "unknown") +
            " is durable, but the Attempt Activity close receipt is unresolved: " +
            normalizeErrorCode(error, "TASK_ACTIVITY_CLOSE_FAILED"),
          "PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_CLOSE_FAILED"
        );
      }
    }
    return Object.freeze({
      taskRef: task.taskRef,
      projectRef: registration.projectRef,
      state: result.task?.state ?? result.event.toState,
      revision: result.snapshot.revision,
      evidenceRefs: result.task?.evidenceRefs ?? outcome.evidenceRefs
    });
  }

  async function pickAndClaim(registration, task) {
    if (isTaskFenced(registration.projectRef, task.taskRef)) {
      return { claimed: false, reason: "SUPERVISOR_TASK_RECOVERY_FENCED" };
    }
    const route = await verifyTaskRoute(registration, task);
    if (!route.ok) return { claimed: false, reason: route.reason };
    if (isTaskFenced(registration.projectRef, task.taskRef)) {
      return { claimed: false, reason: "SUPERVISOR_TASK_RECOVERY_FENCED" };
    }

    try {
      const claim = await mutateWithRevision(registration, "claim", {
        taskRef: task.taskRef,
        workerRef: makeId(workerRefFactory, "workerRef"),
        reasonCode: "SUPERVISOR_FAIR_SCHEDULE_CLAIMED"
      });
      return { claimed: true, task: claim.task, workerRef: claim.task.workerRef };
    } catch (error) {
      if (error?.code === "PROJECT_TASK_REVISION_CONFLICT" ||
          error?.code === "PROJECT_TASK_NOT_QUEUED" ||
          error?.code === "PROJECT_TASK_DEPENDENCIES_NOT_READY") {
        return { claimed: false, reason: normalizeErrorCode(error, "TASK_CLAIM_NOT_AVAILABLE") };
      }
      return { claimed: false, reason: normalizeErrorCode(error, "TASK_CLAIM_FAILED") };
    }
  }

  async function start() {
    if (stopping) throw new ProjectSupervisorError("Supervisor is stopping and no longer accepts new work.", "PROJECT_SUPERVISOR_STOPPING");
    if (stopped) throw new ProjectSupervisorError("Supervisor has been stopped.", "PROJECT_SUPERVISOR_STOPPED");
    if (started) return Object.freeze({ started: true, recovered: Object.freeze([]) });
    if (startPromise) return startPromise;

    startPromise = (async () => {
      lock = await acquireSupervisorLock(absoluteLockPath);
      const recovered = [];
      try {
        for (const registration of registrations) {
          const snapshot = await registration.taskStore.read();
          const interruptedTasks = snapshot.tasks.filter(task =>
            task.state === "running" || task.state === "recovery_required"
          );
          const effectRecoveryResults = [];
          const dockerExecutionRecoveryResults = [];

          // External Docker executions must be quiescent before filesystem
          // effect reconciliation: a still-running test container can write
          // into the same task worktree and invalidate a filesystem observation.
          // Both phases are evidence-only and never choose a retry/completion
          // decision or replay a task automatically.
          if (registration.dockerExecutionRecovery) {
            for (const task of interruptedTasks) {
              let rawDockerRecovery;
              try {
                rawDockerRecovery = await registration.dockerExecutionRecovery.reconcileTaskExecutions({
                  taskRef: task.taskRef,
                  attempt: task.attempt
                });
              } catch {
                throw new ProjectSupervisorError(
                  "Host Docker execution reconciliation failed before Task Store recovery.",
                  "PROJECT_SUPERVISOR_DOCKER_RECOVERY_FAILED"
                );
              }
              const dockerRecovery = validateDockerExecutionRecoveryOutcome(
                rawDockerRecovery, registration, task
              );
              if (dockerRecovery.results.some(item => !item.quiescent)) {
                throw new ProjectSupervisorError(
                  "Docker execution quiescence is unproven; filesystem effect recovery must not proceed.",
                  "PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT"
                );
              }
              dockerExecutionRecoveryResults.push(dockerRecovery);
            }
          }

          if (registration.effectRecovery) {
            for (const task of interruptedTasks) {
              let rawRecovery;
              try {
                rawRecovery = await registration.effectRecovery.reconcileTaskEffects({
                  taskRef: task.taskRef,
                  actorRef,
                  reasonCode: "supervisor_startup_effect_reconciliation"
                });
              } catch {
                throw new ProjectSupervisorError(
                  "Host effect reconciliation failed before task recovery.",
                  "PROJECT_SUPERVISOR_EFFECT_RECOVERY_FAILED"
                );
              }
              const result = validateEffectRecoveryOutcome(rawRecovery, registration, task);
              effectRecoveryResults.push(Object.freeze({
                taskRef: task.taskRef,
                attempt: task.attempt,
                ...result
              }));
            }
          }

          const result = await registration.taskStore.recoverInterruptedTasks({
            expectedRevision: snapshot.revision,
            actorRef,
            reasonCode: "SUPERVISOR_STARTUP_RECOVERY",
            eventId: makeId(eventIdFactory, "recoveryEventId")
          });
          await reconcileAttemptActivityJournal(registration, result.snapshot);
          recovered.push(Object.freeze({
            projectRef: registration.projectRef,
            taskRefs: result.recovered,
            ...(registration.effectRecovery === null ? {} : {
              effectRecovery: Object.freeze(effectRecoveryResults)
            }),
            ...(registration.dockerExecutionRecovery === null ? {} : {
              dockerExecutionRecovery: Object.freeze(dockerExecutionRecoveryResults)
            })
          }));
        }
        started = true;
        return Object.freeze({ started: true, recovered: Object.freeze(recovered) });
      } catch (error) {
        await lock.release().catch(() => {});
        lock = null;
        throw new ProjectSupervisorError(
          "Supervisor startup recovery failed closed: " + normalizeErrorCode(error, "TASK_RECOVERY_FAILED"),
          "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED"
        );
      }
    })();
    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function acquireTaskRecoveryFence(command = {}) {
    if (!hasOnlyDataKeys(command, ["projectRef", "taskRef"]) ||
        !isText(command.projectRef, PROJECT_REF_MAX) ||
        !isText(command.taskRef, TASK_REF_MAX)) {
      throw new TypeError("Task recovery fence identity is invalid.");
    }
    const { projectRef, taskRef } = command;
    if (stopping) {
      throw new ProjectSupervisorError(
        "Supervisor is releasing its host lock and cannot admit a recovery fence.",
        "PROJECT_SUPERVISOR_STOPPING"
      );
    }
    if (!started || stopped || !lock) {
      throw new ProjectSupervisorError(
        "Supervisor must be started and own its host lock before fencing task execution.",
        "PROJECT_SUPERVISOR_NOT_STARTED"
      );
    }
    const registration = byProject.get(projectRef);
    if (!registration) {
      throw new ProjectSupervisorError(
        "Task recovery fence project is not registered.",
        "PROJECT_SUPERVISOR_PROJECT_NOT_REGISTERED"
      );
    }
    if (typeof runtimeRegistry.acquireTaskExecutionFence !== "function") {
      throw new ProjectSupervisorError(
        "Project Runtime Registry does not implement host task execution fencing.",
        "PROJECT_SUPERVISOR_RUNTIME_FENCE_UNAVAILABLE"
      );
    }

    const key = taskFenceKey(projectRef, taskRef);
    const priorFence = fencedTasks.get(key) ?? null;
    const wasQuarantined = priorFence?.state === "quarantined";
    if (priorFence !== null && !wasQuarantined) {
      throw new ProjectSupervisorError(
        "Task already has an active Supervisor recovery fence.",
        "PROJECT_SUPERVISOR_TASK_FENCE_BUSY"
      );
    }
    const token = priorFence ?? { state: "acquiring" };
    token.state = "acquiring";
    fencedTasks.set(key, token);

    let runtimeLease = null;
    let keepQuarantine = wasQuarantined;
    try {
      const initial = await registration.taskStore.read();
      const task = initial.tasks.find(item => item.taskRef === taskRef);
      if (running.has(taskRef)) {
        throw new ProjectSupervisorError(
          "Task still has an active Supervisor worker; it must settle before recovery fencing.",
          "PROJECT_SUPERVISOR_TASK_STILL_RUNNING"
        );
      }
      if (!task || task.state !== "recovery_required" ||
          !Number.isSafeInteger(task.attempt) || task.attempt < 1) {
        throw new ProjectSupervisorError(
          "Only a recovery_required task can be fenced for a recovery decision.",
          "PROJECT_SUPERVISOR_TASK_NOT_RECOVERY_REQUIRED"
        );
      }

      try {
        runtimeLease = await runtimeRegistry.acquireTaskExecutionFence({
          projectRef,
          taskRef,
          attempt: task.attempt,
          timeoutMs: DEFAULT_RECOVERY_FENCE_TIMEOUT_MS
        });
      } catch (error) {
        if (error?.code === "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED") {
          token.state = "quarantined";
          keepQuarantine = true;
          throw new ProjectSupervisorError(
            "Project Runtime drain timed out; the task remains quarantined until the in-flight operation settles.",
            "PROJECT_SUPERVISOR_TASK_FENCE_QUARANTINED"
          );
        }
        throw new ProjectSupervisorError(
          "Project Runtime could not establish task execution quiescence: " +
            normalizeErrorCode(error, "PROJECT_RUNTIME_FENCE_FAILED"),
          "PROJECT_SUPERVISOR_RUNTIME_FENCE_FAILED"
        );
      }

      if (!hasOnlyDataKeys(runtimeLease, [
        "contractVersion", "projectRef", "taskRef", "attempt",
        "quiescent", "evidenceRef", "release"
      ]) ||
          runtimeLease.contractVersion !== "cormia.project-runtime-task-execution-fence-lease/0.1" ||
          runtimeLease.projectRef !== projectRef ||
          runtimeLease.taskRef !== taskRef ||
          runtimeLease.attempt !== task.attempt ||
          runtimeLease.quiescent !== true ||
          !isText(runtimeLease.evidenceRef, 512) ||
          typeof runtimeLease.release !== "function") {
        throw new ProjectSupervisorError(
          "Project Runtime returned an invalid or mismatched task fence lease.",
          "PROJECT_SUPERVISOR_RUNTIME_FENCE_INVALID"
        );
      }

      if (registration.dockerExecutionRecovery) {
        let rawDockerRecovery;
        try {
          rawDockerRecovery = await registration.dockerExecutionRecovery.reconcileTaskExecutions({
            taskRef,
            attempt: task.attempt
          });
        } catch (error) {
          token.state = "quarantined";
          keepQuarantine = true;
          throw new ProjectSupervisorError(
            "Docker execution recovery could not prove task quiescence before a recovery decision: " +
              normalizeErrorCode(error, "DOCKER_RECOVERY_FAILED"),
            "PROJECT_SUPERVISOR_DOCKER_RECOVERY_FAILED"
          );
        }
        const dockerRecovery = validateDockerExecutionRecoveryOutcome(
          rawDockerRecovery, registration, task
        );
        if (dockerRecovery.results.some(item => !item.quiescent)) {
          token.state = "quarantined";
          keepQuarantine = true;
          throw new ProjectSupervisorError(
            "Docker execution remains active or unobservable; the task recovery fence stays quarantined.",
            "PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT"
          );
        }
      }

      const finalSnapshot = await registration.taskStore.read();
      const finalTask = finalSnapshot.tasks.find(item => item.taskRef === taskRef);
      if (!finalTask || finalTask.state !== "recovery_required" ||
          finalTask.attempt !== task.attempt ||
          running.has(taskRef) ||
          !fencedTasks.has(key) || fencedTasks.get(key) !== token) {
        throw new ProjectSupervisorError(
          "Task state changed while the recovery fence was being established.",
          "PROJECT_SUPERVISOR_TASK_FENCE_RACE"
        );
      }

      token.state = "held";
      let released = false;
      return Object.freeze({
        contractVersion: "cormia.task-recovery-execution-fence-lease/0.1",
        projectRef,
        taskRef,
        attempt: task.attempt,
        quiescent: true,
        evidenceRef: runtimeLease.evidenceRef,
        async release() {
          if (released) {
            throw new ProjectSupervisorError(
              "Task recovery fence lease was already released.",
              "PROJECT_SUPERVISOR_TASK_FENCE_ALREADY_RELEASED"
            );
          }
          // Keep the scheduling barrier in place if the Runtime Registry
          // refuses release; reopening scheduling without releasing the
          // underlying Broker fence would create split-brain authority.
          try {
            await runtimeLease.release();
          } catch (error) {
            token.state = "quarantined";
            throw new ProjectSupervisorError(
              "Runtime fence release failed; the Supervisor keeps the task scheduling barrier closed.",
              "PROJECT_SUPERVISOR_TASK_FENCE_QUARANTINED"
            );
          }
          if (fencedTasks.get(key) !== token) {
            throw new ProjectSupervisorError(
              "Supervisor task fence ownership changed.",
              "PROJECT_SUPERVISOR_TASK_FENCE_OWNERSHIP_CHANGED"
            );
          }
          fencedTasks.delete(key);
          released = true;
        }
      });
    } catch (error) {
      if (runtimeLease && typeof runtimeLease.release === "function") {
        try {
          await runtimeLease.release();
        } catch {
          token.state = "quarantined";
          keepQuarantine = true;
        }
      }
      if (keepQuarantine) token.state = "quarantined";
      if (!keepQuarantine && fencedTasks.get(key) === token) fencedTasks.delete(key);
      if (error instanceof ProjectSupervisorError) throw error;
      throw new ProjectSupervisorError(
        "Task recovery fence failed closed: " + normalizeErrorCode(error, "TASK_FENCE_FAILED"),
        "PROJECT_SUPERVISOR_TASK_FENCE_FAILED"
      );
    }
  }

  function createTaskRecoveryExecutionFenceProvider(projectRef) {
    if (!isText(projectRef, PROJECT_REF_MAX) || !byProject.has(projectRef)) {
      throw new TypeError("A registered projectRef is required for a task recovery fence provider.");
    }
    return Object.freeze({
      contractVersion: "cormia.task-recovery-execution-fence/0.1",
      projectRef,
      acquireTaskRecoveryFence: command => {
        if (!hasOnlyDataKeys(command, ["projectRef", "taskRef"]) ||
            command.projectRef !== projectRef) {
          throw new ProjectSupervisorError(
            "Task recovery fence request has a cross-project or invalid identity.",
            "PROJECT_SUPERVISOR_TASK_FENCE_PROJECT_MISMATCH"
          );
        }
        return acquireTaskRecoveryFence(command);
      }
    });
  }

  async function runCycleInternal() {
    if (!started || stopped || stopping || !lock) {
      throw new ProjectSupervisorError("Call start() before scheduling tasks.", "PROJECT_SUPERVISOR_NOT_STARTED");
    }

    const queues = new Map();
    for (const registration of registrations) {
      try {
        queues.set(registration.projectRef, [...await registration.taskStore.listRunnable()]);
      } catch (error) {
        queues.set(registration.projectRef, []);
      }
    }

    const launched = [];
    const skipped = [];
    let inspectedWithoutProgress = 0;

    while (launched.length < maxGlobalConcurrency &&
        inspectedWithoutProgress < registrations.length) {
      const index = cursor;
      cursor = (cursor + 1) % registrations.length;
      const registration = registrations[index];
      const queue = queues.get(registration.projectRef) ?? [];
      const activeCount = activePerProject.get(registration.projectRef) ?? 0;

      if (activeCount >= registration.maxConcurrency || queue.length === 0) {
        inspectedWithoutProgress += 1;
        continue;
      }

      const task = queue.shift();
      if (isTaskFenced(registration.projectRef, task.taskRef)) {
        queue.unshift(task);
        skipped.push(Object.freeze({
          projectRef: registration.projectRef,
          taskRef: task.taskRef,
          reason: "SUPERVISOR_TASK_RECOVERY_FENCED"
        }));
        inspectedWithoutProgress += 1;
        continue;
      }
      const route = await verifyTaskRoute(registration, task);
      if (!route.ok) {
        skipped.push(Object.freeze({
          projectRef: registration.projectRef,
          taskRef: task.taskRef,
          reason: route.reason
        }));
        inspectedWithoutProgress = 0;
        continue;
      }

      const claim = await pickAndClaim(registration, task);
      if (!claim.claimed) {
        skipped.push(Object.freeze({
          projectRef: registration.projectRef,
          taskRef: task.taskRef,
          reason: claim.reason
        }));
        inspectedWithoutProgress = 0;
        continue;
      }

      if (isTaskFenced(registration.projectRef, task.taskRef)) {
        try {
          await mutateWithRevision(registration, "interrupt", {
            taskRef: claim.task.taskRef,
            workerRef: claim.workerRef,
            attempt: claim.task.attempt,
            reasonCode: "SUPERVISOR_RECOVERY_FENCE_PREVENTED_WORKER_START",
            evidenceRefs: []
          });
        } catch {
          // The task remains running and is handled by startup recovery if the
          // interruption cannot be durably appended. No worker is launched.
        }
        skipped.push(Object.freeze({
          projectRef: registration.projectRef,
          taskRef: task.taskRef,
          reason: "SUPERVISOR_RECOVERY_FENCE_PREVENTED_WORKER_START"
        }));
        inspectedWithoutProgress += 1;
        continue;
      }

      activePerProject.set(registration.projectRef, activeCount + 1);
      const promise = (async () => {
        const result = await runClaimedTask(registration, claim.task, claim.workerRef);
        return result;
      })().finally(() => {
        activePerProject.set(
          registration.projectRef,
          Math.max(0, (activePerProject.get(registration.projectRef) ?? 1) - 1)
        );
        running.delete(claim.task.taskRef);
      });
      running.set(claim.task.taskRef, promise);
      launched.push(promise);
      inspectedWithoutProgress = 0;
    }

    const results = await Promise.all(launched);
    return Object.freeze({
      scheduledCount: launched.length,
      results: Object.freeze(results),
      skipped: Object.freeze(skipped),
      remainingRunnableCount: [...queues.values()].reduce((total, queue) => total + queue.length, 0),
      activeCount: running.size
    });
  }

  async function runCycle() {
    if (cyclePromise) {
      throw new ProjectSupervisorError("A scheduling cycle is already in progress.", "PROJECT_SUPERVISOR_CYCLE_BUSY");
    }
    cyclePromise = runCycleInternal();
    try {
      return await cyclePromise;
    } finally {
      cyclePromise = null;
    }
  }

  async function runUntilIdle({ maxCycles = 32 } = {}) {
    if (!Number.isSafeInteger(maxCycles) || maxCycles < 1 || maxCycles > 10_000) {
      throw new TypeError("maxCycles must be an integer between 1 and 10000.");
    }
    const cycles = [];
    for (let index = 0; index < maxCycles; index += 1) {
      const cycle = await runCycle();
      cycles.push(cycle);
      if (cycle.scheduledCount === 0) {
        return Object.freeze({
          idle: cycle.skipped.length === 0,
          blocked: cycle.skipped.length > 0,
          limitReached: false,
          cycles: Object.freeze(cycles)
        });
      }
    }
    return Object.freeze({
      idle: false,
      blocked: false,
      limitReached: true,
      cycles: Object.freeze(cycles)
    });
  }

  async function stop() {
    if (stopping) {
      throw new ProjectSupervisorError(
        "Supervisor lock release is already in progress or quarantined.",
        "PROJECT_SUPERVISOR_STOPPING"
      );
    }
    if (cyclePromise || running.size > 0 || startPromise || fencedTasks.size > 0) {
      throw new ProjectSupervisorError(
        "Supervisor cannot release its lock while a scheduling/startup cycle is active.",
        "PROJECT_SUPERVISOR_BUSY"
      );
    }
    if (stopped) return Object.freeze({ stopped: true });
    // Close admission synchronously before the asynchronous filesystem lock
    // release. A new recovery fence must not enter this await window.
    stopping = true;
    try {
      if (lock) {
        await lock.release();
        lock = null;
      }
    } catch (error) {
      // Do not reopen admission: release may have closed the handle even if
      // unlink/ownership verification failed. Host inspection is required.
      throw new ProjectSupervisorError(
        "Supervisor lock release failed; admission remains closed for host inspection.",
        "PROJECT_SUPERVISOR_STOP_FAILED"
      );
    }
    stopped = true;
    started = false;
    stopping = false;
    return Object.freeze({ stopped: true });
  }

  function getStatus() {
    return Object.freeze({
      started,
      stopped,
      stopping,
      projectCount: registrations.length,
      globalConcurrency: maxGlobalConcurrency,
      activeCount: running.size,
      fencedTaskCount: fencedTasks.size,
      activeByProject: Object.freeze(Object.fromEntries(activePerProject)),
      cursor
    });
  }

  return Object.freeze({
    contractVersion: "cormia.project-supervisor/0.1",
    start,
    runCycle,
    runUntilIdle,
    acquireTaskRecoveryFence,
    createTaskRecoveryExecutionFenceProvider,
    stop,
    getStatus
  });
}
