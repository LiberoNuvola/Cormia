/**
 * Host-only composition of project-scoped Plan–Execute runtimes.
 *
 * A Project Runtime captures one project's trusted resolver, Task Authority,
 * resource admission/provider ports and fixed operation adapters. The
 * registry selects a Runtime only from a host-verified task route; callers
 * never provide a projectRef.
 *
 * This is an in-process composition slice, not yet the durable Supervisor,
 * Task Engine, Project Descriptor registry or production Task Router.
 */

import { randomUUID } from "node:crypto";
import {
  createPlanExecuteCapabilityBroker
} from "./plan-execute-capability-broker.mjs";
import {
  TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION
} from "./task-attempt-activity-journal.mjs";

export const PROJECT_RUNTIME_CONTRACT_VERSION = "cormia.project-runtime/0.1";
export const PROJECT_RUNTIME_REGISTRY_VERSION = "cormia.project-runtime-registry/0.1";
export const TASK_ROUTE_SCHEMA_VERSION = "0.1.0";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_PROJECT_REF_LENGTH = 512;
const MAX_TASK_REF_LENGTH = 256;
const DEFAULT_EXECUTION_FENCE_TIMEOUT_MS = 30_000;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactDataKeys(value, required, optional = []) {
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

function isText(value, maxLength) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= maxLength &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function blocked(reason, extra = {}) {
  return Object.freeze({ accepted: false, executed: false, state: "BLOCKED", reason, ...extra });
}

function validateTaskRoute(value, expectedTaskRef) {
  if (!hasExactDataKeys(value, [
    "schemaVersion", "status", "taskRef", "projectRef", "manifestDigest", "routeDigest"
  ]) ||
      value.schemaVersion !== TASK_ROUTE_SCHEMA_VERSION ||
      value.status !== "verified" ||
      value.taskRef !== expectedTaskRef ||
      !isText(value.projectRef, MAX_PROJECT_REF_LENGTH) ||
      typeof value.manifestDigest !== "string" ||
      !DIGEST_PATTERN.test(value.manifestDigest) ||
      typeof value.routeDigest !== "string" ||
      !DIGEST_PATTERN.test(value.routeDigest)) {
    return null;
  }
  return Object.freeze({
    schemaVersion: value.schemaVersion,
    status: value.status,
    taskRef: value.taskRef,
    projectRef: value.projectRef,
    manifestDigest: value.manifestDigest,
    routeDigest: value.routeDigest
  });
}

function sameRoute(left, right) {
  return left.taskRef === right.taskRef &&
    left.projectRef === right.projectRef &&
    left.manifestDigest === right.manifestDigest &&
    left.routeDigest === right.routeDigest;
}

function requireFunction(value, method, label) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(label + "." + method + " is required.");
  }
}

/**
 * Compose the existing broker with the trusted ports for exactly one project.
 * Every project gets a separate instance and therefore separate broker plan
 * state, resolver binding, Task Authority Provider and adapter registry.
 */
export function createProjectRuntime({
  projectRef,
  trustedProjectResolver,
  taskAuthorityProvider,
  resourceAdmissionProvider,
  resourceProvider,
  operationAdapters,
  attemptActivityJournal,
  clock,
  idFactory,
  maxSteps,
  maxPlanBytes,
  maxResultBytes,
  maxPlanRecords
} = {}) {
  if (!isText(projectRef, MAX_PROJECT_REF_LENGTH)) {
    throw new TypeError("projectRef must be a host-resolved non-empty reference.");
  }
  requireFunction(trustedProjectResolver, "createTaskSession", "trustedProjectResolver");
  requireFunction(taskAuthorityProvider, "loadVerifiedTask", "taskAuthorityProvider");
  requireFunction(taskAuthorityProvider, "revalidateVerifiedTask", "taskAuthorityProvider");
  requireFunction(resourceAdmissionProvider, "resolveRequirement", "resourceAdmissionProvider");
  if (attemptActivityJournal !== undefined &&
      (attemptActivityJournal.contractVersion !== TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION ||
       attemptActivityJournal.projectRef !== projectRef ||
       typeof attemptActivityJournal.recordAttemptOpened !== "function" ||
       typeof attemptActivityJournal.recordAttemptInterrupted !== "function" ||
       typeof attemptActivityJournal.recordAttemptClosed !== "function" ||
       typeof attemptActivityJournal.recordInvocationIntent !== "function" ||
       typeof attemptActivityJournal.recordInvocationDispatched !== "function" ||
       typeof attemptActivityJournal.recordInvocationSettled !== "function" ||
       typeof attemptActivityJournal.recordActivityReconciliation !== "function" ||
       typeof attemptActivityJournal.read !== "function" ||
       typeof attemptActivityJournal.getAttempt !== "function" ||
       typeof attemptActivityJournal.listOpenAttempts !== "function" ||
       typeof attemptActivityJournal.listOutstandingActivities !== "function")) {
    throw new TypeError("attemptActivityJournal must be a complete host-owned port bound to this Project Runtime.");
  }

  const broker = createPlanExecuteCapabilityBroker({
    trustedProjectResolver,
    taskAuthorityProvider,
    resourceAdmissionProvider,
    resourceProvider,
    operationAdapters,
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    ...(clock === undefined ? {} : { clock }),
    ...(idFactory === undefined ? {} : { idFactory }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxPlanBytes === undefined ? {} : { maxPlanBytes }),
    ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    ...(maxPlanRecords === undefined ? {} : { maxPlanRecords })
  });

  async function preparePlan(command) {
    if (!hasExactDataKeys(command, ["taskRef", "proposal"], ["attempt"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        (Object.hasOwn(command, "attempt") &&
          (!Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20))) {
      return blocked("PROJECT_RUNTIME_PLAN_COMMAND_INVALID", { projectRef });
    }
    return broker.preparePlan(command);
  }

  async function executePlan(command) {
    if (!hasExactDataKeys(command, ["taskRef", "planRef", "expectedPlanDigest"], ["attempt"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH) ||
        typeof command.expectedPlanDigest !== "string" ||
        !DIGEST_PATTERN.test(command.expectedPlanDigest)) {
      return Object.freeze({
        executed: false, state: "BLOCKED", reason: "PROJECT_RUNTIME_EXECUTE_COMMAND_INVALID"
      });
    }

    const status = broker.getPlanStatus(command.planRef);
    if (!status || status.taskRef !== command.taskRef ||
        status.planDigest !== command.expectedPlanDigest ||
        (Object.hasOwn(command, "attempt") && status.attempt !== command.attempt)) {
      return Object.freeze({
        executed: false, state: "BLOCKED", reason: "PROJECT_RUNTIME_PLAN_BINDING_MISMATCH"
      });
    }
    return broker.executePlan({
      planRef: command.planRef,
      expectedPlanDigest: command.expectedPlanDigest
    });
  }

  function discardPreparedPlan(command) {
    if (!hasExactDataKeys(command, ["taskRef", "planRef", "expectedPlanDigest"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH) ||
        typeof command.expectedPlanDigest !== "string" ||
        !DIGEST_PATTERN.test(command.expectedPlanDigest)) {
      return Object.freeze({ discarded: false, reason: "PROJECT_RUNTIME_DISCARD_COMMAND_INVALID" });
    }
    const status = broker.getPlanStatus(command.planRef);
    if (!status || status.taskRef !== command.taskRef ||
        status.planDigest !== command.expectedPlanDigest) {
      return Object.freeze({ discarded: false, reason: "PROJECT_RUNTIME_PLAN_BINDING_MISMATCH" });
    }
    return broker.discardPreparedPlan(command);
  }

  function retirePlan(command) {
    if (!hasExactDataKeys(command, [
      "taskRef", "planRef", "expectedPlanDigest", "checkpointRef",
      "effectBoundary", "evidenceRefs"
    ]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH) ||
        typeof command.expectedPlanDigest !== "string" ||
        !DIGEST_PATTERN.test(command.expectedPlanDigest) ||
        !isText(command.checkpointRef, 512) ||
        !["no_external_effects", "idempotent_or_reconciled"].includes(command.effectBoundary) ||
        !Array.isArray(command.evidenceRefs) ||
        command.evidenceRefs.length < 1 || command.evidenceRefs.length > 256 ||
        command.evidenceRefs.some(item => !isText(item, 512)) ||
        new Set(command.evidenceRefs).size !== command.evidenceRefs.length) {
      return Object.freeze({ retired: false, reason: "PROJECT_RUNTIME_RETIRE_COMMAND_INVALID" });
    }
    const status = broker.getPlanStatus(command.planRef);
    if (!status || status.taskRef !== command.taskRef ||
        status.planDigest !== command.expectedPlanDigest) {
      return Object.freeze({ retired: false, reason: "PROJECT_RUNTIME_PLAN_BINDING_MISMATCH" });
    }
    return broker.retirePlan(command);
  }

  function getPlanStatus(command) {
    if (!hasExactDataKeys(command, ["taskRef", "planRef"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH)) return null;

    const status = broker.getPlanStatus(command.planRef);
    if (!status || status.taskRef !== command.taskRef) return null;
    return status;
  }

  return Object.freeze({
    contractVersion: PROJECT_RUNTIME_CONTRACT_VERSION,
    projectRef,
    ...(broker.attemptActivityJournal === undefined
      ? {}
      : { attemptActivityJournal: broker.attemptActivityJournal }),
    preparePlan,
    executePlan,
    getPlanStatus,
    discardPreparedPlan,
    retirePlan
  });
}

/**
 * Compose a fixed set of Project Runtimes. Task routing is resolved by a
 * trusted host port from taskRef; neither prepare nor execute accepts a
 * projectRef. The same route is checked before plan preparation, after
 * preparation and again immediately before execution.
 *
 * Runtime registrations are immutable for this instance. Project onboarding,
 * mandate verification and durable registry updates belong to a later
 * host-owned Supervisor/registry layer.
 */
export function createProjectRuntimeRegistry({
  projectRuntimes,
  taskRoutingProvider,
  maxPlanBindings = 10_000
} = {}) {
  if (!Array.isArray(projectRuntimes) || projectRuntimes.length < 1 ||
      projectRuntimes.length > 256) {
    throw new TypeError("projectRuntimes must contain between 1 and 256 host registrations.");
  }
  requireFunction(taskRoutingProvider, "resolveVerifiedTaskRoute", "taskRoutingProvider");
  if (!Number.isSafeInteger(maxPlanBindings) || maxPlanBindings < 1 || maxPlanBindings > 100_000) {
    throw new TypeError("maxPlanBindings must be an integer between 1 and 100000.");
  }

  const runtimes = new Map();
  for (const registration of projectRuntimes) {
    if (!hasExactDataKeys(registration, ["projectRef", "runtime"]) ||
        !isText(registration.projectRef, MAX_PROJECT_REF_LENGTH) ||
        !registration.runtime ||
        registration.runtime.contractVersion !== PROJECT_RUNTIME_CONTRACT_VERSION ||
        registration.runtime.projectRef !== registration.projectRef ||
        typeof registration.runtime.preparePlan !== "function" ||
        typeof registration.runtime.executePlan !== "function" ||
        typeof registration.runtime.getPlanStatus !== "function" ||
        typeof registration.runtime.discardPreparedPlan !== "function" ||
        typeof registration.runtime.retirePlan !== "function") {
      throw new TypeError("Each host registration must bind one valid Project Runtime to its projectRef.");
    }
    if (runtimes.has(registration.projectRef)) {
      throw new TypeError("Duplicate Project Runtime registration: " + registration.projectRef);
    }
    runtimes.set(registration.projectRef, registration.runtime);
  }

  const planBindings = new Map();
  const taskFences = new Map();
  const activeTaskOperations = new Map();
 

  function taskKey(projectRef, taskRef) {
    return JSON.stringify([projectRef, taskRef]);
  }

  function enterTaskOperation(projectRef, taskRef) {
    const key = taskKey(projectRef, taskRef);
    if (taskFences.has(key)) return null;
    const active = activeTaskOperations.get(key) ?? new Set();
    let settle;
    const done = new Promise(resolve => { settle = resolve; });
    const operation = { done, settle };
    active.add(operation);
    activeTaskOperations.set(key, active);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      operation.settle();
      active.delete(operation);
      if (active.size === 0) activeTaskOperations.delete(key);
    };
  }

  async function resolveRoute(taskRef) {
    let raw;
    try {
      raw = await taskRoutingProvider.resolveVerifiedTaskRoute({ taskRef });
    } catch {
      return { ok: false, reason: "TASK_ROUTE_PROVIDER_FAILED" };
    }
    const route = validateTaskRoute(raw, taskRef);
    if (!route) return { ok: false, reason: "TASK_ROUTE_UNVERIFIED" };
    return { ok: true, route };
  }

  let pendingPlanBindingReservations = 0;

  function makePlanBindingRoom() {
    // Reconcile bindings whose Broker record was explicitly retired by a
    // trusted host. Terminal records are kept until that host proves that
    // their durable checkpoint/evidence was committed.
    for (const [planRef, binding] of planBindings) {
      const runtime = runtimes.get(binding.projectRef);
      if (!runtime?.getPlanStatus({ taskRef: binding.taskRef, planRef })) {
        planBindings.delete(planRef);
      }
      if (planBindings.size + pendingPlanBindingReservations < maxPlanBindings) return true;
    }
    return planBindings.size + pendingPlanBindingReservations < maxPlanBindings;
  }

  function reservePlanBindingSlot() {
    if (!makePlanBindingRoom()) return false;
    // No await occurs between the capacity check and increment: concurrent
    // prepare calls cannot reserve the same final slot.
    pendingPlanBindingReservations += 1;
    return true;
  }

  async function prepareTaskPlan(command) {
    if (!hasExactDataKeys(command, ["taskRef", "proposal"], ["attempt"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        (Object.hasOwn(command, "attempt") &&
          (!Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20))) {
      return blocked("REGISTRY_PLAN_COMMAND_INVALID");
    }

    const initial = await resolveRoute(command.taskRef);
    if (!initial.ok) return blocked(initial.reason);
    const leaveTaskOperation = enterTaskOperation(initial.route.projectRef, command.taskRef);
    if (!leaveTaskOperation) {
      return blocked("PROJECT_RUNTIME_TASK_RECOVERY_FENCED", {
        projectRef: initial.route.projectRef
      });
    }

    try {
      const runtime = runtimes.get(initial.route.projectRef);
      if (!runtime) return blocked("PROJECT_RUNTIME_NOT_REGISTERED", {
        projectRef: initial.route.projectRef
      });
      if (!reservePlanBindingSlot()) {
        return blocked("PROJECT_RUNTIME_PLAN_BINDING_CAPACITY_REACHED", {
          projectRef: initial.route.projectRef
        });
      }

      let reservationHeld = true;
      try {
      let prepared;
      try {
        prepared = await runtime.preparePlan({
          taskRef: command.taskRef,
          proposal: command.proposal,
          ...(Object.hasOwn(command, "attempt") ? { attempt: command.attempt } : {})
        });
      } catch {
        return blocked("PROJECT_RUNTIME_PREPARATION_FAILED", {
          projectRef: initial.route.projectRef
        });
      }

      if (!prepared || prepared.accepted !== true) {
        return Object.freeze({
          accepted: false,
          state: "BLOCKED",
          reason: typeof prepared?.reason === "string" ? prepared.reason : "PROJECT_RUNTIME_PLAN_REJECTED",
          projectRef: initial.route.projectRef
        });
      }

      if (!isText(prepared.planRef, MAX_TASK_REF_LENGTH) ||
          typeof prepared.planDigest !== "string" ||
          !DIGEST_PATTERN.test(prepared.planDigest) ||
          prepared.taskRef !== initial.route.taskRef ||
          prepared.manifestDigest !== initial.route.manifestDigest ||
          !Number.isSafeInteger(prepared.stepCount) || prepared.stepCount < 1) {
        return blocked("PROJECT_RUNTIME_PLAN_BINDING_INVALID", {
          projectRef: initial.route.projectRef
        });
      }

      const current = await resolveRoute(command.taskRef);
      if (!current.ok || !sameRoute(initial.route, current.route)) {
        const discarded = runtime.discardPreparedPlan({
          taskRef: command.taskRef,
          planRef: prepared.planRef,
          expectedPlanDigest: prepared.planDigest
        });
        if (discarded?.discarded !== true) {
          return blocked("TASK_ROUTE_CHANGED_PLAN_DISCARD_FAILED", {
            projectRef: initial.route.projectRef,
            planRef: prepared.planRef,
            discardReason: discarded?.reason ?? "PLAN_DISCARD_RESULT_INVALID"
          });
        }
        return blocked("TASK_ROUTE_CHANGED_DURING_PREPARATION", {
          projectRef: initial.route.projectRef,
          discardedPlanRef: prepared.planRef
        });
      }
      if (planBindings.has(prepared.planRef)) {
        return blocked("PROJECT_RUNTIME_PLAN_REFERENCE_COLLISION", {
          projectRef: initial.route.projectRef
        });
      }

      planBindings.set(prepared.planRef, Object.freeze({
        taskRef: command.taskRef,
        projectRef: initial.route.projectRef,
        manifestDigest: initial.route.manifestDigest,
        routeDigest: initial.route.routeDigest,
        planDigest: prepared.planDigest,
        attempt: command.attempt ?? null
      }));
      pendingPlanBindingReservations -= 1;
      reservationHeld = false;

      return Object.freeze({
        accepted: true,
        state: "READY",
        taskRef: command.taskRef,
        projectRef: initial.route.projectRef,
        manifestDigest: initial.route.manifestDigest,
        routeDigest: initial.route.routeDigest,
        planRef: prepared.planRef,
        planDigest: prepared.planDigest,
        stepCount: prepared.stepCount
      });
      } finally {
        if (reservationHeld) pendingPlanBindingReservations -= 1;
      }
    } finally {
      leaveTaskOperation();
    }
  }

  function releaseTaskPlan(command) {
    if (!hasExactDataKeys(command, [
      "taskRef", "planRef", "expectedPlanDigest", "checkpointRef",
      "effectBoundary", "evidenceRefs"
    ]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH) ||
        typeof command.expectedPlanDigest !== "string" ||
        !DIGEST_PATTERN.test(command.expectedPlanDigest) ||
        !isText(command.checkpointRef, 512) ||
        !["no_external_effects", "idempotent_or_reconciled"].includes(command.effectBoundary) ||
        !Array.isArray(command.evidenceRefs) ||
        command.evidenceRefs.length < 1 || command.evidenceRefs.length > 256 ||
        command.evidenceRefs.some(item => !isText(item, 512)) ||
        new Set(command.evidenceRefs).size !== command.evidenceRefs.length) {
      return Object.freeze({ retired: false, reason: "REGISTRY_RETIRE_EVIDENCE_INVALID" });
    }
    const binding = planBindings.get(command.planRef);
    if (!binding || binding.taskRef !== command.taskRef ||
        binding.planDigest !== command.expectedPlanDigest) {
      return Object.freeze({ retired: false, reason: "REGISTRY_PLAN_BINDING_MISMATCH" });
    }
    if (taskFences.has(taskKey(binding.projectRef, command.taskRef))) {
      return Object.freeze({ retired: false, reason: "PROJECT_RUNTIME_TASK_RECOVERY_FENCED" });
    }
    const runtime = runtimes.get(binding.projectRef);
    const result = runtime.retirePlan(command);
    if (result?.retired === true) {
      planBindings.delete(command.planRef);
      return Object.freeze({ ...result, projectRef: binding.projectRef });
    }
    return result ?? Object.freeze({ retired: false, reason: "REGISTRY_PLAN_RETIRE_FAILED" });
  }

  async function executeTaskPlan(command) {
    if (!hasExactDataKeys(command, [
      "taskRef", "planRef", "expectedPlanDigest"
    ], ["attempt"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH) ||
        typeof command.expectedPlanDigest !== "string" ||
        !DIGEST_PATTERN.test(command.expectedPlanDigest) ||
        (Object.hasOwn(command, "attempt") &&
          (!Number.isSafeInteger(command.attempt) ||
           command.attempt < 1 || command.attempt > 20))) {
      return Object.freeze({
        executed: false, state: "BLOCKED", reason: "REGISTRY_EXECUTE_COMMAND_INVALID"
      });
    }

    const binding = planBindings.get(command.planRef);
    if (!binding || binding.taskRef !== command.taskRef ||
        binding.planDigest !== command.expectedPlanDigest ||
        (Object.hasOwn(command, "attempt") && binding.attempt !== command.attempt)) {
      return Object.freeze({
        executed: false, state: "BLOCKED", reason: "REGISTRY_PLAN_BINDING_MISMATCH"
      });
    }

    const leaveTaskOperation = enterTaskOperation(binding.projectRef, command.taskRef);
    if (!leaveTaskOperation) {
      return Object.freeze({
        executed: false,
        state: "BLOCKED",
        reason: "PROJECT_RUNTIME_TASK_RECOVERY_FENCED",
        projectRef: binding.projectRef
      });
    }

    try {
    const current = await resolveRoute(command.taskRef);
    if (!current.ok || current.route.projectRef !== binding.projectRef ||
        current.route.manifestDigest !== binding.manifestDigest ||
        current.route.routeDigest !== binding.routeDigest) {
      return Object.freeze({
        executed: false,
        state: "BLOCKED",
        reason: "TASK_ROUTE_CHANGED_BEFORE_EXECUTION",
        projectRef: binding.projectRef
      });
    }

    const runtime = runtimes.get(binding.projectRef);
    const status = runtime?.getPlanStatus({
      taskRef: command.taskRef,
      planRef: command.planRef
    });
    if (!status || status.taskRef !== command.taskRef ||
        status.planDigest !== command.expectedPlanDigest ||
        status.state !== "READY") {
      return Object.freeze({
        executed: false,
        state: "BLOCKED",
        reason: "REGISTRY_RUNTIME_PLAN_NOT_READY",
        projectRef: binding.projectRef
      });
    }

    let result;
    try {
      result = await runtime.executePlan({
        taskRef: command.taskRef,
        planRef: command.planRef,
        expectedPlanDigest: command.expectedPlanDigest,
        ...(binding.attempt === null ? {} : { attempt: binding.attempt })
      });
    } catch {
      return Object.freeze({
        executed: false,
        state: "FAILED",
        reason: "PROJECT_RUNTIME_EXECUTION_FAILED",
        projectRef: binding.projectRef
      });
    }
    return Object.freeze({ ...result, projectRef: binding.projectRef });
    } finally {
      leaveTaskOperation();
    }
  }

  async function acquireTaskExecutionFence(command) {
    if (!hasExactDataKeys(command, [
      "projectRef", "taskRef", "attempt"
    ], ["timeoutMs"]) ||
        !isText(command.projectRef, MAX_PROJECT_REF_LENGTH) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !Number.isSafeInteger(command.attempt) || command.attempt < 1 || command.attempt > 20 ||
        (Object.hasOwn(command, "timeoutMs") &&
          (!Number.isSafeInteger(command.timeoutMs) ||
           command.timeoutMs < 100 || command.timeoutMs > 300_000))) {
      throw new TypeError("Task execution fence command is invalid.");
    }
    if (!runtimes.has(command.projectRef)) {
      throw new Error("Project Runtime is not registered for this task execution fence.");
    }

    const key = taskKey(command.projectRef, command.taskRef);
    let fence = taskFences.get(key) ?? null;
    if (fence !== null) {
      // A timed-out drain leaves a quarantine barrier in place. A later host
      // request may adopt it only after every previously admitted operation
      // has actually settled.
      if (fence.state !== "quarantined" || fence.attempt !== command.attempt) {
        const error = new Error("Task already has an active Project Runtime execution fence.");
        error.code = "PROJECT_RUNTIME_TASK_FENCE_BUSY";
        throw error;
      }
      if ((activeTaskOperations.get(key)?.size ?? 0) > 0) {
        const error = new Error("Quarantined task operations have not drained yet.");
        error.code = "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED";
        throw error;
      }
      fence.state = "held";
    } else {
      fence = { attempt: command.attempt, state: "acquiring" };
      taskFences.set(key, fence);
      const timeoutMs = command.timeoutMs ?? DEFAULT_EXECUTION_FENCE_TIMEOUT_MS;
      try {
        const active = [...(activeTaskOperations.get(key) ?? [])];
        if (active.length > 0) {
          let timer;
          try {
            await Promise.race([
              Promise.all(active.map(operation => operation.done)),
              new Promise((_, reject) => {
                timer = setTimeout(() => {
                  const error = new Error("Project Runtime operations did not quiesce before the recovery-fence deadline.");
                  error.code = "PROJECT_RUNTIME_TASK_FENCE_TIMEOUT";
                  reject(error);
                }, timeoutMs);
              })
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
        if ((activeTaskOperations.get(key)?.size ?? 0) > 0) {
          const error = new Error("Project Runtime task still has active operations.");
          error.code = "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED";
          throw error;
        }
        fence.state = "held";
      } catch (error) {
        if (taskFences.get(key) === fence) {
          if (error?.code === "PROJECT_RUNTIME_TASK_FENCE_TIMEOUT" ||
              error?.code === "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED") {
            fence.state = "quarantined";
            const quarantined = new Error(
              "Project Runtime task fence remains quarantined until all admitted operations settle."
            );
            quarantined.code = "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED";
            quarantined.causeCode = error.code;
            throw quarantined;
          }
          taskFences.delete(key);
        }
        throw error;
      }
    }

    const evidenceRef = "evidence:project-runtime-fence-session:" + randomUUID();
    let released = false;
    return Object.freeze({
      contractVersion: "cormia.project-runtime-task-execution-fence-lease/0.1",
      projectRef: command.projectRef,
      taskRef: command.taskRef,
      attempt: command.attempt,
      quiescent: true,
      evidenceRef,
      async release() {
        if (released) {
          const error = new Error("Project Runtime execution fence lease was already released.");
          error.code = "PROJECT_RUNTIME_TASK_FENCE_ALREADY_RELEASED";
          throw error;
        }
        if (taskFences.get(key) !== fence || fence.state !== "held") {
          const error = new Error("Project Runtime execution fence ownership changed.");
          error.code = "PROJECT_RUNTIME_TASK_FENCE_OWNERSHIP_CHANGED";
          throw error;
        }
        if ((activeTaskOperations.get(key)?.size ?? 0) > 0) {
          fence.state = "quarantined";
          const error = new Error("Cannot release a Project Runtime fence while task operations remain active; the task is quarantined.");
          error.code = "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED";
          throw error;
        }
        taskFences.delete(key);
        fence.state = "released";
        released = true;
      }
    });
  }

  function getTaskPlanStatus(command) {
    if (!hasExactDataKeys(command, ["taskRef", "planRef"]) ||
        !isText(command.taskRef, MAX_TASK_REF_LENGTH) ||
        !isText(command.planRef, MAX_TASK_REF_LENGTH)) return null;
    const binding = planBindings.get(command.planRef);
    if (!binding || binding.taskRef !== command.taskRef) return null;
    const runtime = runtimes.get(binding.projectRef);
    const status = runtime?.getPlanStatus(command);
    if (!status) return null;
    return Object.freeze({
      ...status,
      projectRef: binding.projectRef,
      manifestDigest: binding.manifestDigest,
      routeDigest: binding.routeDigest,
      ...(binding.attempt === null ? {} : { attempt: binding.attempt })
    });
  }

  function listRegisteredProjects() {
    return Object.freeze([...runtimes.keys()].sort());
  }

  function matchesAttemptActivityJournal(projectRef, journal) {
    if (!isText(projectRef, MAX_PROJECT_REF_LENGTH)) return false;
    const runtime = runtimes.get(projectRef);
    if (!runtime) return false;
    return (runtime.attemptActivityJournal ?? null) === journal;
  }

  return Object.freeze({
    contractVersion: PROJECT_RUNTIME_REGISTRY_VERSION,
    matchesAttemptActivityJournal,
    prepareTaskPlan,
    executeTaskPlan,
    getTaskPlanStatus,
    releaseTaskPlan,
    acquireTaskExecutionFence,
    listRegisteredProjects
  });
}
