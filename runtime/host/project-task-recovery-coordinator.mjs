/**
 * Host-only policy coordinator for durable Project Task Store recovery.
 *
 * The Task Store remains the durable state machine. This module is the
 * guarded host path that turns explicit operator decisions into
 * reconcileInterrupted() calls after verifying the relevant evidence.
 *
 * It is deliberately not a Broker operation and never chooses a decision.
 */

import { createHash, randomUUID } from "node:crypto";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_EFFECTS = 250_000;
const MAX_EVIDENCE_REFS = 256;
const MAX_PROOF_REFS = 64;

export class ProjectTaskRecoveryCoordinatorError extends Error {
  constructor(message, code = "PROJECT_TASK_RECOVERY_COORDINATOR_ERROR", details = undefined) {
    super(message);
    this.name = "ProjectTaskRecoveryCoordinatorError";
    this.code = code;
    if (details !== undefined) this.details = details;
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

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const output = {};
    for (const key of Object.keys(value).sort()) output[key] = stableValue(value[key]);
    return output;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

function planKey(plan) {
  return stableStringify({
    attempt: plan.attempt,
    planRef: plan.planRef,
    planDigest: plan.planDigest
  });
}

function validateTaskSnapshot(snapshot, projectRef, taskRef) {
  if (!isPlainObject(snapshot) ||
      snapshot.projectRef !== projectRef ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 0 ||
      !(snapshot.lastEventDigest === null || isDigest(snapshot.lastEventDigest)) ||
      !Array.isArray(snapshot.tasks)) {
    throw new ProjectTaskRecoveryCoordinatorError(
      "Task Store returned an invalid or cross-project snapshot.",
      "PROJECT_TASK_RECOVERY_TASK_SNAPSHOT_INVALID"
    );
  }
  const task = snapshot.tasks.find(item => item?.taskRef === taskRef);
  if (!task || task.projectRef !== projectRef ||
      !isText(task.manifestDigest, 71) || !isDigest(task.manifestDigest) ||
      !Number.isSafeInteger(task.attempt) || task.attempt < 0 ||
      !Number.isSafeInteger(task.maxAttempts) || task.maxAttempts < 1 ||
      task.attempt > task.maxAttempts ||
      !["queued", "running", "blocked", "recovery_required", "completed", "failed"].includes(task.state) ||
      !(task.lastEffectBoundary === null ||
        ["no_external_effects", "idempotent_or_reconciled", "unknown"].includes(task.lastEffectBoundary))) {
    throw new ProjectTaskRecoveryCoordinatorError(
      "Task Store snapshot does not contain a valid task in this project.",
      "PROJECT_TASK_RECOVERY_TASK_NOT_FOUND"
    );
  }
  return task;
}

function validateEffectSnapshot(snapshot, projectRef, task) {
  if (!isPlainObject(snapshot) ||
      snapshot.projectRef !== projectRef ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 0 ||
      !(snapshot.lastEventDigest === null || isDigest(snapshot.lastEventDigest)) ||
      !Array.isArray(snapshot.effects) ||
      snapshot.effects.length > MAX_EFFECTS) {
    throw new ProjectTaskRecoveryCoordinatorError(
      "Effect Journal returned an invalid or cross-project snapshot.",
      "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
    );
  }

  const effectRefs = new Set();
  const matching = [];
  for (const item of snapshot.effects) {
    const intent = item?.intent;
    if (!isPlainObject(intent) ||
        !isText(intent.effectRef, 512) ||
        !isText(intent.taskRef, 256) ||
        !isDigest(intent.manifestDigest) ||
        !isDigest(intent.recordDigest) ||
        !Number.isSafeInteger(intent.attempt) || intent.attempt < 1 ||
        !isText(intent.planRef, 256) ||
        !isDigest(intent.planDigest) ||
        !isText(intent.stepRef, 128) ||
        effectRefs.has(intent.effectRef)) {
      throw new ProjectTaskRecoveryCoordinatorError(
        "Effect Journal contains an invalid or duplicate effect intent.",
        "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
      );
    }
    effectRefs.add(intent.effectRef);

    if (item.state === "pending") {
      if (item.terminal !== null) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Pending effect unexpectedly has a terminal receipt.",
          "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
        );
      }
    } else {
      const terminal = item.terminal;
      if (!isPlainObject(terminal) ||
          terminal.effectRef !== intent.effectRef ||
          terminal.taskRef !== intent.taskRef ||
          terminal.attempt !== intent.attempt ||
          terminal.planRef !== intent.planRef ||
          terminal.planDigest !== intent.planDigest ||
          terminal.stepRef !== intent.stepRef ||
          !isDigest(terminal.recordDigest)) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Effect terminal receipt does not match its intent.",
          "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
        );
      }
      const expectedState = terminal.eventType === "effect_observed"
        ? "applied"
        : terminal.eventType === "effect_reconciled"
          ? terminal.classification
          : null;
      if (expectedState !== item.state ||
          !["applied", "confirmed_complete", "safe_to_retry", "blocked"].includes(item.state)) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Effect state does not match its terminal receipt.",
          "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
        );
      }
      if (terminal.eventType === "effect_observed" &&
          terminal.observedSha256 !== intent.afterSha256) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Applied effect receipt does not match the intended digest.",
          "PROJECT_TASK_RECOVERY_EFFECT_SNAPSHOT_INVALID"
        );
      }
    }

    if (intent.taskRef !== task.taskRef) continue;
    if (intent.manifestDigest !== task.manifestDigest ||
        intent.attempt > task.attempt) {
      throw new ProjectTaskRecoveryCoordinatorError(
        "Effect intent does not belong to the current task identity or attempt history.",
        "PROJECT_TASK_RECOVERY_EFFECT_BINDING_MISMATCH"
      );
    }
    matching.push(item);
  }

  const plans = new Map();
  for (const item of matching) {
    const intent = item.intent;
    const plan = {
      attempt: intent.attempt,
      planRef: intent.planRef,
      planDigest: intent.planDigest
    };
    plans.set(planKey(plan), plan);
  }

  return {
    matching,
    plans: [...plans.values()].sort((a, b) =>
      a.attempt - b.attempt ||
      a.planRef.localeCompare(b.planRef) ||
      a.planDigest.localeCompare(b.planDigest)
    )
  };
}

function validateDockerExecutionSnapshot(snapshot, projectRef, task) {
  if (!isPlainObject(snapshot) ||
      snapshot.projectRef !== projectRef ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
      !(snapshot.lastEventDigest === null || isDigest(snapshot.lastEventDigest)) ||
      !Array.isArray(snapshot.executions) ||
      snapshot.executions.length > MAX_EFFECTS) {
    throw new ProjectTaskRecoveryCoordinatorError(
      "Docker Execution Journal returned an invalid or cross-project snapshot.",
      "PROJECT_TASK_RECOVERY_DOCKER_SNAPSHOT_INVALID"
    );
  }
  const refs = new Set();
  const matching = [];
  for (const item of snapshot.executions) {
    const intent = item?.intent;
    if (!isPlainObject(intent) ||
        !isText(intent.executionRef, 128) ||
        !isText(intent.taskRef, 256) ||
        !isDigest(intent.manifestDigest) ||
        !Number.isSafeInteger(intent.attempt) || intent.attempt < 1 ||
        !isText(intent.planRef, 256) ||
        !isDigest(intent.planDigest) ||
        !isText(intent.stepRef, 128) ||
        !isText(intent.containerName, 256) ||
        !isText(intent.imageDigest, 512) ||
        !isDigest(intent.recordDigest) ||
        refs.has(intent.executionRef) ||
        !["intent_only", "start_attempted", "quiescent_cleanup_pending", "closed"].includes(item.state) ||
        typeof item.quiescent !== "boolean") {
      throw new ProjectTaskRecoveryCoordinatorError(
        "Docker Execution Journal contains an invalid or duplicate execution intent.",
        "PROJECT_TASK_RECOVERY_DOCKER_SNAPSHOT_INVALID"
      );
    }
    refs.add(intent.executionRef);
    if (item.state === "closed" && item.quiescent !== true) {
      throw new ProjectTaskRecoveryCoordinatorError(
        "Closed Docker execution is not proven quiescent.",
        "PROJECT_TASK_RECOVERY_DOCKER_SNAPSHOT_INVALID"
      );
    }
    if (intent.taskRef !== task.taskRef) continue;
    if (intent.manifestDigest !== task.manifestDigest || intent.attempt > task.attempt) {
      throw new ProjectTaskRecoveryCoordinatorError(
        "Docker execution intent does not belong to this task identity or attempt history.",
        "PROJECT_TASK_RECOVERY_DOCKER_BINDING_MISMATCH"
      );
    }
    matching.push(item);
  }
  matching.sort((left, right) =>
    left.intent.attempt - right.intent.attempt ||
    left.intent.executionRef.localeCompare(right.intent.executionRef)
  );
  return { snapshot, matching };
}

function requireEvidenceRefs(value, label, { min = 1, max = MAX_PROOF_REFS } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max ||
      value.some(item => !isText(item, 512)) ||
      new Set(value).size !== value.length) {
    throw new ProjectTaskRecoveryCoordinatorError(
      label + " must contain unique, non-empty evidence references.",
      "PROJECT_TASK_RECOVERY_VERIFIER_EVIDENCE_INVALID"
    );
  }
  return [...value];
}

function assertPlansCovered(actualPlans, proofPlans, label) {
  if (!Array.isArray(proofPlans) || proofPlans.length < 1 || proofPlans.length > MAX_EFFECTS) {
    throw new ProjectTaskRecoveryCoordinatorError(
      label + " did not return plan coverage.",
      "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_INVALID"
    );
  }
  const proofKeys = [];
  for (const plan of proofPlans) {
    if (!hasOnlyDataKeys(plan, ["attempt", "planRef", "planDigest"]) ||
        !Number.isSafeInteger(plan.attempt) || plan.attempt < 1 ||
        !isText(plan.planRef, 256) || !isDigest(plan.planDigest)) {
      throw new ProjectTaskRecoveryCoordinatorError(
        label + " returned a malformed plan reference.",
        "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_INVALID"
      );
    }
    proofKeys.push(planKey(plan));
  }
  if (new Set(proofKeys).size !== proofKeys.length ||
      actualPlans.some(plan => !proofKeys.includes(planKey(plan)))) {
    throw new ProjectTaskRecoveryCoordinatorError(
      label + " did not cover every journaled plan.",
      "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_INCOMPLETE"
    );
  }
}

function collectEffectSnapshotEvidenceRef(projectRef, task, snapshot, effects) {
  // The Task Store has a deliberately bounded evidenceRefs array. A recovery
  // decision must not copy one reference per effect into that array. Instead,
  // commit the verified, project-scoped journal snapshot and the exact subset
  // of task effects examined; the full receipts remain in the durable journal
  // and are independently supplied to the plan/completion verifier above.
  const effectSetHash = createHash("sha256");
  for (const item of effects) {
    effectSetHash.update(stableStringify({
      effectRef: item.intent.effectRef,
      intentRecordDigest: item.intent.recordDigest,
      state: item.state,
      terminalRecordDigest: item.terminal?.recordDigest ?? null
    }), "utf8");
    effectSetHash.update("\n", "utf8");
  }
  const binding = {
    schemaVersion: "cormia.task-effect-snapshot-evidence/0.1",
    projectRef,
    taskRef: task.taskRef,
    manifestDigest: task.manifestDigest,
    attempt: task.attempt,
    journalRevision: snapshot.revision,
    journalLastEventDigest: snapshot.lastEventDigest,
    matchingEffectCount: effects.length,
    matchingEffectSetDigest: "sha256:" + effectSetHash.digest("hex")
  };
  const digest = createHash("sha256")
    .update(stableStringify(binding), "utf8")
    .digest("hex");
  return "evidence:task-effect-snapshot:sha256:" + digest;
}

function collectDockerExecutionSnapshotEvidenceRef(projectRef, task, snapshot, executions) {
  const executionSetHash = createHash("sha256");
  for (const item of executions) {
    executionSetHash.update(stableStringify({
      executionRef: item.intent.executionRef,
      intentRecordDigest: item.intent.recordDigest,
      startRequestedRecordDigest: item.startRequested?.recordDigest ?? null,
      cliStartedRecordDigest: item.cliStarted?.recordDigest ?? null,
      cliReconciledRecordDigest: item.cliReconciled?.recordDigest ?? null,
      terminalRecordDigest: item.terminal?.recordDigest ?? null,
      reconciledRecordDigest: item.reconciled?.recordDigest ?? null,
      removedRecordDigest: item.removed?.recordDigest ?? null,
      state: item.state,
      quiescent: item.quiescent
    }), "utf8");
    executionSetHash.update("\\n", "utf8");
  }
  const binding = {
    schemaVersion: "cormia.docker-execution-snapshot-evidence/0.1",
    projectRef,
    taskRef: task.taskRef,
    manifestDigest: task.manifestDigest,
    currentAttempt: task.attempt,
    journalRevision: snapshot.revision,
    journalLastEventDigest: snapshot.lastEventDigest,
    matchingExecutionCount: executions.length,
    matchingExecutionSetDigest: "sha256:" + executionSetHash.digest("hex")
  };
  const digest = createHash("sha256").update(stableStringify(binding), "utf8").digest("hex");
  return "evidence:docker-execution-snapshot:sha256:" + digest;
}

function validateFenceLease(lease, projectRef, taskRef) {
  if (!hasOnlyDataKeys(lease, [
    "contractVersion", "projectRef", "taskRef", "attempt",
    "quiescent", "evidenceRef", "release"
  ]) ||
      lease.contractVersion !== "cormia.task-recovery-execution-fence-lease/0.1" ||
      lease.projectRef !== projectRef ||
      lease.taskRef !== taskRef ||
      !Number.isSafeInteger(lease.attempt) || lease.attempt < 1 ||
      lease.quiescent !== true ||
      !isText(lease.evidenceRef, 512) ||
      typeof lease.release !== "function") {
    throw new ProjectTaskRecoveryCoordinatorError(
      "Execution-fence provider did not return a valid recovery fence lease.",
      "PROJECT_TASK_RECOVERY_FENCE_INVALID"
    );
  }
  return lease;
}

export function createProjectTaskRecoveryCoordinator({
  projectRef,
  taskStore,
  effectJournal,
  dockerExecutionJournal,
  executionFenceProvider,
  attemptCoverageVerifier,
  planCoverageVerifier,
  taskCompletionVerifier
} = {}) {
  if (!isText(projectRef, 512) ||
      !taskStore ||
      taskStore.projectRef !== projectRef ||
      typeof taskStore.read !== "function" ||
      typeof taskStore.reconcileInterrupted !== "function" ||
      !effectJournal ||
      effectJournal.contractVersion !== "cormia.task-worktree-effect-journal/0.1" ||
      effectJournal.projectRef !== projectRef ||
      typeof effectJournal.read !== "function" ||
      !hasOnlyDataKeys(executionFenceProvider, [
        "contractVersion", "projectRef", "acquireTaskRecoveryFence"
      ]) ||
      executionFenceProvider.contractVersion !== "cormia.task-recovery-execution-fence/0.1" ||
      executionFenceProvider.projectRef !== projectRef ||
      typeof executionFenceProvider.acquireTaskRecoveryFence !== "function" ||
      (dockerExecutionJournal !== undefined &&
        (dockerExecutionJournal.contractVersion !== "cormia.docker-task-execution-journal/0.1" ||
         dockerExecutionJournal.projectRef !== projectRef ||
         typeof dockerExecutionJournal.read !== "function")) ||
      (attemptCoverageVerifier !== undefined &&
        (!hasOnlyDataKeys(attemptCoverageVerifier, [
          "contractVersion", "projectRef", "verifyNoEffectAttempt"
        ]) ||
         attemptCoverageVerifier.contractVersion !== "cormia.task-recovery-no-effect-attempt-verifier/0.1" ||
         attemptCoverageVerifier.projectRef !== projectRef ||
         typeof attemptCoverageVerifier.verifyNoEffectAttempt !== "function")) ||
      (planCoverageVerifier !== undefined &&
        (!hasOnlyDataKeys(planCoverageVerifier, [
          "contractVersion", "projectRef", "verifyRetryCoverage"
        ]) ||
         planCoverageVerifier.contractVersion !== "cormia.task-recovery-plan-coverage-verifier/0.1" ||
         planCoverageVerifier.projectRef !== projectRef ||
         typeof planCoverageVerifier.verifyRetryCoverage !== "function")) ||
      (taskCompletionVerifier !== undefined &&
        (!hasOnlyDataKeys(taskCompletionVerifier, [
          "contractVersion", "projectRef", "verifyTaskCompletion"
        ]) ||
         taskCompletionVerifier.contractVersion !== "cormia.task-recovery-task-completion-verifier/0.1" ||
         taskCompletionVerifier.projectRef !== projectRef ||
         typeof taskCompletionVerifier.verifyTaskCompletion !== "function"))) {
    throw new TypeError(
      "A project-bound Task Store, Effect Journal and host recovery-fence port are required."
    );
  }

  async function loadContext(taskRef) {
    if (!isText(taskRef, 256)) throw new TypeError("taskRef must be a non-empty reference.");
    const taskStoreSnapshot = await taskStore.read();
    const task = validateTaskSnapshot(taskStoreSnapshot, projectRef, taskRef);
    const effectSnapshot = await effectJournal.read();
    const effectState = validateEffectSnapshot(effectSnapshot, projectRef, task);
    const dockerState = dockerExecutionJournal === undefined
      ? { snapshot: null, matching: [] }
      : validateDockerExecutionSnapshot(
          await dockerExecutionJournal.read(), projectRef, task
        );
    const planMap = new Map(effectState.plans.map(plan => [planKey(plan), plan]));
    for (const execution of dockerState.matching) {
      const intent = execution.intent;
      const plan = {
        attempt: intent.attempt,
        planRef: intent.planRef,
        planDigest: intent.planDigest
      };
      planMap.set(planKey(plan), plan);
    }
    const plans = [...planMap.values()].sort((left, right) =>
      left.attempt - right.attempt ||
      left.planRef.localeCompare(right.planRef) ||
      left.planDigest.localeCompare(right.planDigest)
    );
    return {
      taskStoreSnapshot,
      task,
      effectSnapshot,
      ...effectState,
      plans,
      dockerSnapshot: dockerState.snapshot,
      dockerExecutions: dockerState.matching
    };
  }

  function summarize(context) {
    const counts = {
      pending: 0,
      applied: 0,
      confirmed_complete: 0,
      safe_to_retry: 0,
      blocked: 0
    };
    for (const item of context.matching) counts[item.state] += 1;
    return Object.freeze({
      effectCount: context.matching.length,
      pendingCount: counts.pending,
      appliedCount: counts.applied,
      confirmedCompleteCount: counts.confirmed_complete,
      safeToRetryCount: counts.safe_to_retry,
      blockedCount: counts.blocked,
      plans: Object.freeze(context.plans.map(plan => Object.freeze({ ...plan })))
    });
  }

  async function inspectRecovery({ taskRef } = {}) {
    const context = await loadContext(taskRef);
    const effects = summarize(context);
    const recoveryEligible = context.task.state === "recovery_required";
    const noEffectRetryReady = recoveryEligible &&
      context.matching.length === 0 &&
      context.dockerExecutions.length === 0 &&
      context.task.lastEffectBoundary === "no_external_effects" &&
      attemptCoverageVerifier !== undefined &&
      context.task.attempt < context.task.maxAttempts;
    const journalRetryReady = recoveryEligible &&
      context.matching.length > 0 &&
      context.dockerExecutions.length === 0 &&
      context.matching.every(item => item.state === "safe_to_retry") &&
      context.task.attempt < context.task.maxAttempts &&
      planCoverageVerifier !== undefined;

    return Object.freeze({
      projectRef,
      taskRef,
      taskState: context.task.state,
      attempt: context.task.attempt,
      maxAttempts: context.task.maxAttempts,
      taskStoreRevision: context.taskStoreSnapshot.revision,
      effectJournalRevision: context.effectSnapshot.revision,
      effects,
      dockerExecutionCount: context.dockerExecutions.length,
      dockerExecutionStates: Object.freeze(context.dockerExecutions.map(item => Object.freeze({
        executionRef: item.intent.executionRef,
        attempt: item.intent.attempt,
        state: item.state,
        quiescent: item.quiescent
      }))),
      decisionReadiness: Object.freeze({
        safe_to_retry: Object.freeze({
          status: noEffectRetryReady || journalRetryReady ? "candidate_requires_fence_and_final_verification" : "not_established",
          reasonCode: context.matching.length === 0 &&
            context.task.lastEffectBoundary === "no_external_effects" &&
            attemptCoverageVerifier === undefined
            ? context.dockerExecutions.length > 0
              ? "DOCKER_EXECUTION_HISTORY_REQUIRES_ATTEMPT_COVERAGE_VERIFIER"
              : "NO_EFFECT_ATTEMPT_VERIFIER_REQUIRED"
            : noEffectRetryReady
              ? "NO_EXTERNAL_EFFECTS_AND_ATTEMPT_COVERAGE_VERIFIED"
              : journalRetryReady
                ? "ALL_EFFECTS_AND_DOCKER_EXECUTIONS_COVERED_BY_PLAN_VERIFIER"
                : "TASK_OR_EFFECT_STATE_NOT_PROVEN_RETRY_SAFE"
        }),
        confirmed_complete: Object.freeze({
          status: !recoveryEligible
            ? "not_recovery_required"
            : taskCompletionVerifier === undefined
              ? "independent_completion_verifier_not_configured"
              : "requires_independent_completion_verification",
          reasonCode: "WHOLE_TASK_COMPLETION_PROOF_REQUIRED"
        }),
        blocked: Object.freeze({
          status: recoveryEligible ? "explicit_host_decision" : "not_recovery_required",
          reasonCode: "OPERATOR_SELECTED_CONSERVATIVE_TERMINAL_STATE"
        })
      })
    });
  }

  async function resolveRecovery(command) {
    if (!hasOnlyDataKeys(command, [
      "taskRef", "decision", "expectedRevision", "actorRef", "reasonCode"
    ], ["eventId"]) ||
        !isText(command.taskRef, 256) ||
        !["safe_to_retry", "confirmed_complete", "blocked"].includes(command.decision) ||
        !Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0 ||
        !isText(command.actorRef, 512) ||
        !isText(command.reasonCode, 128) ||
        (Object.hasOwn(command, "eventId") && !isText(command.eventId, 512))) {
      throw new TypeError("Recovery decision command is malformed.");
    }

    let lease = null;
    let acquiredLease = null;
    let committed = false;
    try {
      let rawLease;
      try {
        rawLease = await executionFenceProvider.acquireTaskRecoveryFence({
          projectRef,
          taskRef: command.taskRef
        });
        acquiredLease = rawLease;
      } catch {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Task execution could not be fenced before recovery decision.",
          "PROJECT_TASK_RECOVERY_FENCE_UNAVAILABLE"
        );
      }
      lease = validateFenceLease(rawLease, projectRef, command.taskRef);

      const context = await loadContext(command.taskRef);
      if (context.task.state !== "recovery_required") {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Only recovery_required tasks can receive a recovery decision.",
          "PROJECT_TASK_RECOVERY_STATE_INVALID"
        );
      }
      if (context.taskStoreSnapshot.revision !== command.expectedRevision) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Task Store revision changed; inspect recovery again before deciding.",
          "PROJECT_TASK_RECOVERY_REVISION_CONFLICT"
        );
      }
      if (lease.attempt !== context.task.attempt) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Execution fence belongs to a different task attempt.",
          "PROJECT_TASK_RECOVERY_FENCE_ATTEMPT_MISMATCH"
        );
      }

      const effects = context.matching;
      const effectSnapshotEvidenceRef = collectEffectSnapshotEvidenceRef(
        projectRef, context.task, context.effectSnapshot, effects
      );
      const verifierEvidence = [];
      const dockerExecutionSnapshotEvidenceRef = context.dockerSnapshot === null
        ? null
        : collectDockerExecutionSnapshotEvidenceRef(
            projectRef, context.task, context.dockerSnapshot, context.dockerExecutions
          );

      if (command.decision === "safe_to_retry") {
        if (context.task.attempt >= context.task.maxAttempts) {
          throw new ProjectTaskRecoveryCoordinatorError(
            "Task exhausted maxAttempts and cannot be requeued.",
            "PROJECT_TASK_ATTEMPTS_EXHAUSTED"
          );
        }
        if (effects.length === 0) {
          if (context.task.lastEffectBoundary !== "no_external_effects") {
            throw new ProjectTaskRecoveryCoordinatorError(
              "An empty journal is not proof of no side effects; a no_external_effects checkpoint is required.",
              "PROJECT_TASK_RECOVERY_NO_EFFECT_BOUNDARY_UNPROVEN"
            );
          }
          if (attemptCoverageVerifier === undefined) {
            throw new ProjectTaskRecoveryCoordinatorError(
              "A no_external_effects checkpoint can become stale within the same task attempt. An independent verifier must cover every executor and Docker execution after that checkpoint before retry.",
              "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_VERIFIER_REQUIRED"
            );
          }
          let proof;
          try {
            proof = await attemptCoverageVerifier.verifyNoEffectAttempt({
              projectRef,
              taskRef: command.taskRef,
              manifestDigest: context.task.manifestDigest,
              attempt: context.task.attempt,
              task: context.task,
              plans: context.plans,
              effects: [],
              dockerExecutions: context.dockerExecutions,
              taskStoreRevision: context.taskStoreSnapshot.revision,
              effectJournalRevision: context.effectSnapshot.revision,
              dockerExecutionJournalRevision: context.dockerSnapshot?.revision ?? null
            });
          } catch {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Independent no-effect attempt verification failed.",
              "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_UNVERIFIED"
            );
          }
          if (!hasOnlyDataKeys(proof, [
            "contractVersion", "projectRef", "taskRef", "manifestDigest",
            "attempt", "noUnaccountedEffects", "coverageDigest", "evidenceRef"
          ]) ||
              proof.contractVersion !== "cormia.task-recovery-no-effect-attempt/0.1" ||
              proof.projectRef !== projectRef ||
              proof.taskRef !== command.taskRef ||
              proof.manifestDigest !== context.task.manifestDigest ||
              proof.attempt !== context.task.attempt ||
              proof.noUnaccountedEffects !== true ||
              !isDigest(proof.coverageDigest) ||
              !isText(proof.evidenceRef, 512)) {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Independent no-effect attempt coverage proof is invalid or denies retry.",
              "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_UNVERIFIED"
            );
          }
          verifierEvidence.push(proof.evidenceRef);
        } else {
          if (!effects.every(item => item.state === "safe_to_retry")) {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Every journaled effect across the task attempt history must be safe_to_retry; partial or applied plans cannot be replayed as a whole.",
              "PROJECT_TASK_RECOVERY_EFFECT_SET_NOT_RETRY_SAFE"
            );
          }
          if (planCoverageVerifier === undefined) {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Journaled file effects do not prove that the complete execution plan is retry-safe.",
              "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_VERIFIER_REQUIRED"
            );
          }
          let proof;
          try {
            proof = await planCoverageVerifier.verifyRetryCoverage({
              projectRef,
              taskRef: command.taskRef,
              manifestDigest: context.task.manifestDigest,
              attempt: context.task.attempt,
              task: context.task,
              plans: context.plans,
              dockerExecutions: context.dockerExecutions,
              effects: effects.map(item => Object.freeze({
                intent: item.intent,
                terminal: item.terminal,
                state: item.state
              }))
            });
          } catch {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Independent plan retry-coverage verification failed.",
              "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_UNVERIFIED"
            );
          }
          if (!hasOnlyDataKeys(proof, [
            "contractVersion", "projectRef", "taskRef", "manifestDigest",
            "attempt", "retrySafe", "coveredPlans", "evidenceRef"
          ]) ||
              proof.contractVersion !== "cormia.task-recovery-plan-coverage/0.1" ||
              proof.projectRef !== projectRef ||
              proof.taskRef !== command.taskRef ||
              proof.manifestDigest !== context.task.manifestDigest ||
              proof.attempt !== context.task.attempt ||
              proof.retrySafe !== true ||
              !isText(proof.evidenceRef, 512)) {
            throw new ProjectTaskRecoveryCoordinatorError(
              "Independent plan retry-coverage proof is invalid or denies retry.",
              "PROJECT_TASK_RECOVERY_PLAN_COVERAGE_UNVERIFIED"
            );
          }
          assertPlansCovered(context.plans, proof.coveredPlans, "Retry-coverage verifier");
          verifierEvidence.push(proof.evidenceRef);
        }
      } else if (command.decision === "confirmed_complete") {
        if (effects.some(item =>
          item.state === "pending" ||
          item.state === "blocked" ||
          (item.intent.attempt === context.task.attempt && item.state === "safe_to_retry")
        )) {
          throw new ProjectTaskRecoveryCoordinatorError(
            "Pending, blocked or unapplied current-attempt effects prevent whole-task completion.",
            "PROJECT_TASK_RECOVERY_EFFECTS_NOT_COMPLETE"
          );
        }
        if (taskCompletionVerifier === undefined) {
          throw new ProjectTaskRecoveryCoordinatorError(
            "A file receipt or a completed individual write cannot prove completion of the whole task.",
            "PROJECT_TASK_RECOVERY_COMPLETION_VERIFIER_REQUIRED"
          );
        }
        let proof;
        try {
          proof = await taskCompletionVerifier.verifyTaskCompletion({
            projectRef,
            taskRef: command.taskRef,
            manifestDigest: context.task.manifestDigest,
            attempt: context.task.attempt,
            task: context.task,
            plans: context.plans,
            dockerExecutions: context.dockerExecutions,
            effects: effects.map(item => Object.freeze({
              intent: item.intent,
              terminal: item.terminal,
              state: item.state
            }))
          });
        } catch {
          throw new ProjectTaskRecoveryCoordinatorError(
            "Independent whole-task completion verification failed.",
            "PROJECT_TASK_RECOVERY_COMPLETION_UNVERIFIED"
          );
        }
        if (!hasOnlyDataKeys(proof, [
          "contractVersion", "projectRef", "taskRef", "manifestDigest",
          "attempt", "completed", "verifiedPlans", "evidenceRefs", "completionDigest"
        ]) ||
            proof.contractVersion !== "cormia.task-recovery-task-completion/0.1" ||
            proof.projectRef !== projectRef ||
            proof.taskRef !== command.taskRef ||
            proof.manifestDigest !== context.task.manifestDigest ||
            proof.attempt !== context.task.attempt ||
            proof.completed !== true ||
            !isDigest(proof.completionDigest)) {
          throw new ProjectTaskRecoveryCoordinatorError(
            "Independent whole-task completion proof is invalid or denies completion.",
            "PROJECT_TASK_RECOVERY_COMPLETION_UNVERIFIED"
          );
        }
        assertPlansCovered(context.plans, proof.verifiedPlans, "Task completion verifier");
        verifierEvidence.push(...requireEvidenceRefs(
          proof.evidenceRefs,
          "Task completion verifier evidence"
        ));
      }

      // Re-read both journals after verification. The execution-fence lease
      // must prevent new writes while this compare-and-set window is open.
      const currentTaskSnapshot = await taskStore.read();
      const currentTask = validateTaskSnapshot(currentTaskSnapshot, projectRef, command.taskRef);
      const currentEffectSnapshot = await effectJournal.read();
      validateEffectSnapshot(currentEffectSnapshot, projectRef, currentTask);
      const currentDockerState = dockerExecutionJournal === undefined
        ? { snapshot: null, matching: [] }
        : validateDockerExecutionSnapshot(
            await dockerExecutionJournal.read(), projectRef, currentTask
          );
      if (currentTaskSnapshot.revision !== context.taskStoreSnapshot.revision ||
          currentTaskSnapshot.lastEventDigest !== context.taskStoreSnapshot.lastEventDigest ||
          currentTask.state !== "recovery_required" ||
          currentTask.attempt !== context.task.attempt) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Task Store changed during recovery verification.",
          "PROJECT_TASK_RECOVERY_REVISION_CONFLICT"
        );
      }
      if (currentEffectSnapshot.revision !== context.effectSnapshot.revision ||
          currentEffectSnapshot.lastEventDigest !== context.effectSnapshot.lastEventDigest) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Effect Journal changed during recovery verification.",
          "PROJECT_TASK_RECOVERY_EFFECT_JOURNAL_CHANGED"
        );
      }
      if (dockerExecutionJournal !== undefined &&
          (currentDockerState.snapshot.revision !== context.dockerSnapshot.revision ||
           currentDockerState.snapshot.lastEventDigest !== context.dockerSnapshot.lastEventDigest)) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Docker Execution Journal changed during recovery verification.",
          "PROJECT_TASK_RECOVERY_DOCKER_JOURNAL_CHANGED"
        );
      }

      const evidenceRefs = [...new Set([
        lease.evidenceRef,
        effectSnapshotEvidenceRef,
        ...(dockerExecutionSnapshotEvidenceRef === null ? [] : [dockerExecutionSnapshotEvidenceRef]),
        ...verifierEvidence
      ])];
      if (evidenceRefs.length < 1 || evidenceRefs.length > MAX_EVIDENCE_REFS) {
        throw new ProjectTaskRecoveryCoordinatorError(
          "Recovery decision exceeds the Task Store evidence-reference limit.",
          "PROJECT_TASK_RECOVERY_EVIDENCE_LIMIT"
        );
      }

      const result = await taskStore.reconcileInterrupted({
        taskRef: command.taskRef,
        decision: command.decision,
        expectedRevision: command.expectedRevision,
        actorRef: command.actorRef,
        reasonCode: command.reasonCode,
        evidenceRefs,
        ...(command.eventId === undefined ? {} : { eventId: command.eventId })
      });
      committed = true;
      return Object.freeze({
        projectRef,
        taskRef: command.taskRef,
        decision: command.decision,
        attempt: context.task.attempt,
        fromState: "recovery_required",
        toState: result.task.state,
        task: result.task,
        event: result.event,
        evidenceRefs: Object.freeze(evidenceRefs),
        taskStoreRevision: result.snapshot.revision,
        effectJournalRevision: context.effectSnapshot.revision,
        ...(context.dockerSnapshot === null ? {} : {
          dockerExecutionJournalRevision: context.dockerSnapshot.revision
        })
      });
    } finally {
      // Preserve the raw host lease before validating its shape. Even a
      // malformed lease may own a fence that must be released fail-closed.
      const leaseToRelease = lease ?? acquiredLease;
      if (leaseToRelease !== null && typeof leaseToRelease?.release === "function") {
        try {
          await leaseToRelease.release();
        } catch (error) {
          throw new ProjectTaskRecoveryCoordinatorError(
            committed
              ? "Recovery decision was committed, but the execution fence could not be released; host intervention is required."
              : "Execution fence could not be released after recovery verification.",
            committed
              ? "PROJECT_TASK_RECOVERY_FENCE_RELEASE_FAILED_AFTER_COMMIT"
              : "PROJECT_TASK_RECOVERY_FENCE_RELEASE_FAILED",
            { decisionCommitted: committed, causeCode: isText(error?.code, 128) ? error.code : "UNKNOWN" }
          );
        }
      }
    }
  }

  return Object.freeze({
    contractVersion: "cormia.project-task-recovery-coordinator/0.1",
    projectRef,
    inspectRecovery,
    resolveRecovery
  });
}
