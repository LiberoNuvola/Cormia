import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createProjectTaskStore } from "../core/project-task-store.mjs";
import { createTaskWorktreeEffectJournal } from "../core/task-worktree-effect-journal.mjs";
import {
  createProjectTaskRecoveryCoordinator
} from "./project-task-recovery-coordinator.mjs";

const PROJECT_REF = "project:recovery-coordinator";
const TASK_REF = "task:recovery-coordinator:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const PLAN_DIGEST = "sha256:" + "b".repeat(64);
const AFTER_DIGEST = "c".repeat(64);
const NOW = new Date("2026-12-30T00:00:00.000Z");

async function makeHarness({
  checkpointBoundary = null,
  maxAttempts = 3,
  effectStates = [],
  queued = false
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-task-recovery-"));
  const taskStore = createProjectTaskStore({
    journalPath: path.join(directory, "tasks.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW)
  });
  const effectJournal = createTaskWorktreeEffectJournal({
    journalPath: path.join(directory, "effects.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW)
  });

  let revision = 0;
  await taskStore.enqueue({
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    goal: "Complete a bounded task and recover it using verified host evidence.",
    sourceRef: "source:operator",
    maxAttempts,
    dependsOn: [],
    expectedRevision: revision++,
    actorRef: "actor:operator",
    reasonCode: "operator_requested"
  });
  if (!queued) {
    await taskStore.claim({
      taskRef: TASK_REF,
      workerRef: "worker:recovery-test",
      expectedRevision: revision++,
      actorRef: "actor:supervisor",
      reasonCode: "task_claimed"
    });
  }
  if (!queued && checkpointBoundary !== null) {
    await taskStore.checkpoint({
      taskRef: TASK_REF,
      workerRef: "worker:recovery-test",
      attempt: 1,
      checkpointRef: "checkpoint:recovery-test",
      effectBoundary: checkpointBoundary,
      evidenceRefs: ["evidence:checkpoint"],
      expectedRevision: revision++,
      actorRef: "actor:supervisor",
      reasonCode: "checkpoint_written"
    });
  }
  if (!queued) {
    await taskStore.interrupt({
      taskRef: TASK_REF,
      workerRef: "worker:recovery-test",
      attempt: 1,
      expectedRevision: revision++,
      actorRef: "actor:supervisor",
      reasonCode: "worker_interrupted"
    });
  }

  let effectIndex = 0;
  for (const state of effectStates) {
    effectIndex += 1;
    const effectRef = "effect:recovery-test:" + effectIndex;
    const planRef = "plan:recovery-test:" + (state.planSuffix ?? "one");
    const stepRef = "step:workspace-write-" + effectIndex;
    await effectJournal.recordIntent({
      effectRef,
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      attempt: 1,
      planRef,
      planDigest: PLAN_DIGEST,
      stepRef,
      operation: "workspace.create",
      relativePath: "generated/file-" + effectIndex + ".txt",
      beforeSha256: null,
      afterSha256: AFTER_DIGEST,
      actorRef: "actor:worker",
      reasonCode: "workspace_create"
    });

    if (state.kind === "safe_to_retry") {
      await effectJournal.recordReconciliation({
        effectRef,
        taskRef: TASK_REF,
        attempt: 1,
        planRef,
        planDigest: PLAN_DIGEST,
        stepRef,
        observedSha256: null,
        observationStatus: "absent",
        classification: "safe_to_retry",
        evidenceRef: "evidence:effect-reconciled:" + effectIndex,
        actorRef: "actor:recovery",
        reasonCode: "target_absent"
      });
    } else if (state.kind === "confirmed_complete") {
      await effectJournal.recordReconciliation({
        effectRef,
        taskRef: TASK_REF,
        attempt: 1,
        planRef,
        planDigest: PLAN_DIGEST,
        stepRef,
        observedSha256: AFTER_DIGEST,
        observationStatus: "file",
        classification: "confirmed_complete",
        evidenceRef: "evidence:effect-reconciled:" + effectIndex,
        actorRef: "actor:recovery",
        reasonCode: "target_digest_matches"
      });
    } else if (state.kind === "applied") {
      await effectJournal.recordOutcome({
        effectRef,
        taskRef: TASK_REF,
        attempt: 1,
        planRef,
        planDigest: PLAN_DIGEST,
        stepRef,
        observedSha256: AFTER_DIGEST,
        evidenceRef: "evidence:effect-observed:" + effectIndex,
        actorRef: "actor:worker",
        reasonCode: "write_verified"
      });
    } else if (state.kind === "blocked") {
      await effectJournal.recordReconciliation({
        effectRef,
        taskRef: TASK_REF,
        attempt: 1,
        planRef,
        planDigest: PLAN_DIGEST,
        stepRef,
        observedSha256: null,
        observationStatus: "unavailable",
        classification: "blocked",
        evidenceRef: "evidence:effect-blocked:" + effectIndex,
        actorRef: "actor:recovery",
        reasonCode: "target_unavailable"
      });
    } else if (state.kind !== "pending") {
      throw new TypeError("Unsupported test effect state: " + state.kind);
    }
  }

  let releaseCount = 0;
  const executionFenceProvider = Object.freeze({
    contractVersion: "cormia.task-recovery-execution-fence/0.1",
    projectRef: PROJECT_REF,
    async acquireTaskRecoveryFence({ projectRef, taskRef }) {
      assert.equal(projectRef, PROJECT_REF);
      assert.equal(taskRef, TASK_REF);
      const snapshot = await taskStore.read();
      const task = snapshot.tasks.find(item => item.taskRef === TASK_REF);
      return {
        contractVersion: "cormia.task-recovery-execution-fence-lease/0.1",
        projectRef: PROJECT_REF,
        taskRef: TASK_REF,
        attempt: task.attempt,
        quiescent: true,
        evidenceRef: "evidence:execution-fence:" + snapshot.revision,
        async release() { releaseCount += 1; }
      };
    }
  });

  return {
    directory,
    taskStore,
    effectJournal,
    executionFenceProvider,
    get releaseCount() { return releaseCount; },
    async cleanup() { await rm(directory, { recursive: true, force: true }); }
  };
}

function makeCoordinator(harness, options = {}) {
  return createProjectTaskRecoveryCoordinator({
    projectRef: PROJECT_REF,
    taskStore: harness.taskStore,
    effectJournal: harness.effectJournal,
    executionFenceProvider: harness.executionFenceProvider,
    ...options
  });
}

function decisionCommand(snapshot, decision) {
  return {
    taskRef: TASK_REF,
    decision,
    expectedRevision: snapshot.revision,
    actorRef: "actor:operator",
    reasonCode: "operator_confirmed_recovery_decision"
  };
}

function makeNoEffectAttemptVerifier({
  noUnaccountedEffects = true,
  onVerify = () => {}
} = {}) {
  return Object.freeze({
    contractVersion: "cormia.task-recovery-no-effect-attempt-verifier/0.1",
    projectRef: PROJECT_REF,
    async verifyNoEffectAttempt(command) {
      onVerify(command);
      return {
        contractVersion: "cormia.task-recovery-no-effect-attempt/0.1",
        projectRef: command.projectRef,
        taskRef: command.taskRef,
        manifestDigest: command.manifestDigest,
        attempt: command.attempt,
        noUnaccountedEffects,
        coverageDigest: "sha256:" + "d".repeat(64),
        evidenceRef: "evidence:no-effect-attempt-coverage"
      };
    }
  });
}

test("read-only recovery inspection reports candidates without changing Task Store state", async () => {
  const h = await makeHarness({ checkpointBoundary: "no_external_effects" });
  try {
    const coordinator = makeCoordinator(h, {
      attemptCoverageVerifier: makeNoEffectAttemptVerifier()
    });
    const before = await h.taskStore.read();
    const inspected = await coordinator.inspectRecovery({ taskRef: TASK_REF });
    const after = await h.taskStore.read();

    assert.equal(inspected.taskState, "recovery_required");
    assert.equal(inspected.effects.effectCount, 0);
    assert.equal(inspected.decisionReadiness.safe_to_retry.status,
      "candidate_requires_fence_and_final_verification");
    assert.equal(after.revision, before.revision);
    assert.equal(after.tasks[0].state, "recovery_required");
  } finally {
    await h.cleanup();
  }
});

test("safe_to_retry requires a no-effects checkpoint when the journal is empty", async () => {
  const h = await makeHarness({ checkpointBoundary: "no_external_effects" });
  try {
    const coordinator = makeCoordinator(h, {
      attemptCoverageVerifier: makeNoEffectAttemptVerifier()
    });
    const before = await h.taskStore.read();
    const result = await coordinator.resolveRecovery(decisionCommand(before, "safe_to_retry"));

    assert.equal(result.toState, "queued");
    assert.equal(result.task.state, "queued");
    assert.ok(result.evidenceRefs.includes("evidence:execution-fence:" + before.revision));
    assert.equal(h.releaseCount, 1);
    assert.equal((await h.taskStore.read()).tasks[0].state, "queued");
  } finally {
    await h.cleanup();
  }
});

test("safe_to_retry requires every effect to be retry-safe and independent plan coverage", async () => {
  const h = await makeHarness({
    effectStates: [{ kind: "safe_to_retry" }]
  });
  try {
    const coordinator = makeCoordinator(h, {
      planCoverageVerifier: Object.freeze({
        contractVersion: "cormia.task-recovery-plan-coverage-verifier/0.1",
        projectRef: PROJECT_REF,
        async verifyRetryCoverage(command) {
          return {
            contractVersion: "cormia.task-recovery-plan-coverage/0.1",
            projectRef: command.projectRef,
            taskRef: command.taskRef,
            manifestDigest: command.manifestDigest,
            attempt: command.attempt,
            retrySafe: true,
            coveredPlans: command.plans,
            evidenceRef: "evidence:whole-plan-retry-coverage"
          };
        }
      })
    });
    const before = await h.taskStore.read();
    const result = await coordinator.resolveRecovery(decisionCommand(before, "safe_to_retry"));

    assert.equal(result.toState, "queued");
    assert.ok(result.evidenceRefs.includes("evidence:whole-plan-retry-coverage"));
    assert.ok(result.evidenceRefs.some(reference => reference.startsWith("evidence:task-effect-snapshot:sha256:")));
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("a mixed plan with an applied effect cannot be requeued as a whole", async () => {
  const h = await makeHarness({
    effectStates: [
      { kind: "safe_to_retry" },
      { kind: "applied", planSuffix: "two" }
    ]
  });
  try {
    const coordinator = makeCoordinator(h, {
      planCoverageVerifier: Object.freeze({
        contractVersion: "cormia.task-recovery-plan-coverage-verifier/0.1",
        projectRef: PROJECT_REF,
        async verifyRetryCoverage(command) {
          return {
            contractVersion: "cormia.task-recovery-plan-coverage/0.1",
            projectRef: command.projectRef,
            taskRef: command.taskRef,
            manifestDigest: command.manifestDigest,
            attempt: command.attempt,
            retrySafe: true,
            coveredPlans: command.plans,
            evidenceRef: "evidence:must-not-be-used"
          };
        }
      })
    });
    const before = await h.taskStore.read();

    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(before, "safe_to_retry")),
      error => error.code === "PROJECT_TASK_RECOVERY_EFFECT_SET_NOT_RETRY_SAFE"
    );
    const after = await h.taskStore.read();
    assert.equal(after.tasks[0].state, "recovery_required");
    assert.equal(after.revision, before.revision);
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("a confirmed file receipt alone cannot complete the whole task", async () => {
  const h = await makeHarness({
    effectStates: [{ kind: "confirmed_complete" }]
  });
  try {
    const coordinator = makeCoordinator(h);
    const before = await h.taskStore.read();

    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(before, "confirmed_complete")),
      error => error.code === "PROJECT_TASK_RECOVERY_COMPLETION_VERIFIER_REQUIRED"
    );
    assert.equal((await h.taskStore.read()).tasks[0].state, "recovery_required");
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("confirmed_complete requires independent whole-task proof covering journaled plans", async () => {
  const h = await makeHarness({
    effectStates: [{ kind: "confirmed_complete" }]
  });
  try {
    const coordinator = makeCoordinator(h, {
      taskCompletionVerifier: Object.freeze({
        contractVersion: "cormia.task-recovery-task-completion-verifier/0.1",
        projectRef: PROJECT_REF,
        async verifyTaskCompletion(command) {
          return {
            contractVersion: "cormia.task-recovery-task-completion/0.1",
            projectRef: command.projectRef,
            taskRef: command.taskRef,
            manifestDigest: command.manifestDigest,
            attempt: command.attempt,
            completed: true,
            verifiedPlans: command.plans,
            evidenceRefs: ["evidence:whole-task-completion"],
            completionDigest: "sha256:" + "d".repeat(64)
          };
        }
      })
    });
    const before = await h.taskStore.read();
    const result = await coordinator.resolveRecovery(decisionCommand(before, "confirmed_complete"));

    assert.equal(result.toState, "completed");
    assert.ok(result.evidenceRefs.includes("evidence:whole-task-completion"));
    assert.ok(result.evidenceRefs.some(reference => reference.startsWith("evidence:task-effect-snapshot:sha256:")));
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("blocked is an explicit host decision and may preserve unresolved effect evidence", async () => {
  const h = await makeHarness({
    effectStates: [{ kind: "pending" }]
  });
  try {
    const coordinator = makeCoordinator(h);
    const before = await h.taskStore.read();
    const result = await coordinator.resolveRecovery(decisionCommand(before, "blocked"));

    assert.equal(result.toState, "blocked");
    assert.equal(result.event.recoveryDecision, "blocked");
    assert.ok(result.evidenceRefs.includes("evidence:execution-fence:" + before.revision));
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("a task without a no-effects checkpoint cannot retry merely because no intent is journaled", async () => {
  const h = await makeHarness();
  try {
    const coordinator = makeCoordinator(h);
    const before = await h.taskStore.read();

    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(before, "safe_to_retry")),
      error => error.code === "PROJECT_TASK_RECOVERY_NO_EFFECT_BOUNDARY_UNPROVEN"
    );
    assert.equal((await h.taskStore.read()).tasks[0].state, "recovery_required");
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});


test("blocked recovery with 256 effects persists one aggregate journal-snapshot reference", async () => {
  const h = await makeHarness({
    effectStates: Array.from({ length: 256 }, () => ({ kind: "blocked" }))
  });
  try {
    const coordinator = makeCoordinator(h);
    const before = await h.taskStore.read();
    const result = await coordinator.resolveRecovery(decisionCommand(before, "blocked"));
    const snapshotRef = result.evidenceRefs.find(reference =>
      reference.startsWith("evidence:task-effect-snapshot:sha256:")
    );
    const journalSnapshot = await h.effectJournal.read();

    assert.equal(result.toState, "blocked");
    assert.equal(journalSnapshot.effects.length, 256);
    assert.ok(snapshotRef);
    assert.equal(result.event.evidenceRefs.length, 2,
      "the Task Store retains the fence reference and one bounded aggregate commitment");
    assert.deepEqual(result.event.evidenceRefs, result.evidenceRefs);
    assert.equal(result.event.evidenceRefs.some(reference =>
      reference.startsWith("task-effect:sha256:")
    ), false);
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});


test("recovery inspection accepts a legitimately queued task at attempt zero", async () => {
  const h = await makeHarness({ queued: true });
  try {
    const coordinator = makeCoordinator(h);
    const inspected = await coordinator.inspectRecovery({ taskRef: TASK_REF });
    assert.equal(inspected.taskState, "queued");
    assert.equal(inspected.attempt, 0);
    assert.equal(inspected.decisionReadiness.safe_to_retry.status, "not_established");
  } finally {
    await h.cleanup();
  }
});

test("recovery coordinator releases a raw acquired fence even when its lease shape is invalid", async () => {
  const h = await makeHarness();
  let releaseCount = 0;
  try {
    const provider = Object.freeze({
      contractVersion: "cormia.task-recovery-execution-fence/0.1",
      projectRef: PROJECT_REF,
      async acquireTaskRecoveryFence() {
        return {
          contractVersion: "cormia.task-recovery-execution-fence-lease/0.1",
          projectRef: "project:wrong",
          taskRef: TASK_REF,
          attempt: 1,
          quiescent: true,
          evidenceRef: "evidence:malformed-fence",
          async release() { releaseCount += 1; }
        };
      }
    });
    const coordinator = makeCoordinator(h, { executionFenceProvider: provider });
    const before = await h.taskStore.read();
    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(before, "blocked")),
      error => error.code === "PROJECT_TASK_RECOVERY_FENCE_INVALID"
    );
    assert.equal(releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});


test("Docker execution history prevents safe_to_retry even when the filesystem journal is empty", async () => {
  const h = await makeHarness({ checkpointBoundary: "no_external_effects" });
  const digest = "sha256:" + "f".repeat(64);
  const dockerExecutionJournal = Object.freeze({
    contractVersion: "cormia.docker-task-execution-journal/0.1",
    projectRef: PROJECT_REF,
    async read() {
      return {
        projectRef: PROJECT_REF,
        revision: 6,
        lastEventDigest: digest,
        executions: [{
          intent: {
            executionRef: "execution:recovery-coordinator:docker-test",
            taskRef: TASK_REF,
            manifestDigest: MANIFEST_DIGEST,
            attempt: 1,
            planRef: "plan:recovery-coordinator:docker-test",
            planDigest: PLAN_DIGEST,
            stepRef: "step:workspace-test",
            containerName: "cormia-test-12345678-1234-4234-8234-123456789abc",
            imageDigest: "node@sha256:" + "c".repeat(64),
            recordDigest: digest
          },
          startRequested: { recordDigest: digest },
          cliStarted: { recordDigest: digest },
          cliReconciled: { recordDigest: digest },
          terminal: null,
          reconciled: {
            resolution: "stopped_after_cli_exit",
            recordDigest: digest
          },
          removed: { recordDigest: digest },
          state: "closed",
          quiescent: true
        }]
      };
    }
  });

  try {
    const coordinator = makeCoordinator(h, { dockerExecutionJournal });
    const inspected = await coordinator.inspectRecovery({ taskRef: TASK_REF });
    assert.equal(inspected.effects.effectCount, 0);
    assert.equal(inspected.dockerExecutionCount, 1);
    assert.equal(inspected.dockerExecutionStates[0].state, "closed");
    assert.equal(inspected.decisionReadiness.safe_to_retry.status, "not_established");
    assert.equal(
      inspected.decisionReadiness.safe_to_retry.reasonCode,
      "DOCKER_EXECUTION_HISTORY_REQUIRES_ATTEMPT_COVERAGE_VERIFIER"
    );

    const beforeRetry = await h.taskStore.read();
    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(beforeRetry, "safe_to_retry")),
      error => error.code === "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_VERIFIER_REQUIRED"
    );
    assert.equal((await h.taskStore.read()).revision, beforeRetry.revision,
      "a denied Docker-backed retry must not mutate the Task Store");

    let coveredDockerCount = 0;
    const verifierCoordinator = makeCoordinator(h, {
      dockerExecutionJournal,
      attemptCoverageVerifier: makeNoEffectAttemptVerifier({
        noUnaccountedEffects: false,
        onVerify(command) {
          coveredDockerCount = command.dockerExecutions.length;
        }
      })
    });
    const beforeVerifier = await h.taskStore.read();
    await assert.rejects(
      verifierCoordinator.resolveRecovery(decisionCommand(beforeVerifier, "safe_to_retry")),
      error => error.code === "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_UNVERIFIED"
    );
    assert.equal(coveredDockerCount, 1,
      "the independent verifier must receive closed Docker execution history");

    const beforeBlocked = await h.taskStore.read();
    const blocked = await coordinator.resolveRecovery(decisionCommand(beforeBlocked, "blocked"));
    assert.equal(blocked.toState, "blocked");
    assert.ok(blocked.evidenceRefs.some(reference =>
      reference.startsWith("evidence:docker-execution-snapshot:sha256:")
    ));
    assert.equal(blocked.dockerExecutionJournalRevision, 6);
    assert.equal(h.releaseCount, 3);
  } finally {
    await h.cleanup();
  }
});


test("a no_external_effects checkpoint cannot authorize retry without current-attempt coverage", async () => {
  const h = await makeHarness({ checkpointBoundary: "no_external_effects" });
  try {
    const coordinator = makeCoordinator(h);
    const inspected = await coordinator.inspectRecovery({ taskRef: TASK_REF });
    assert.equal(inspected.effects.effectCount, 0);
    assert.equal(inspected.dockerExecutionCount, 0);
    assert.equal(inspected.decisionReadiness.safe_to_retry.status, "not_established");
    assert.equal(
      inspected.decisionReadiness.safe_to_retry.reasonCode,
      "NO_EFFECT_ATTEMPT_VERIFIER_REQUIRED"
    );

    const before = await h.taskStore.read();
    await assert.rejects(
      coordinator.resolveRecovery(decisionCommand(before, "safe_to_retry")),
      error => error.code === "PROJECT_TASK_RECOVERY_ATTEMPT_COVERAGE_VERIFIER_REQUIRED"
    );
    assert.equal((await h.taskStore.read()).revision, before.revision);
    assert.equal(h.releaseCount, 1);
  } finally {
    await h.cleanup();
  }
});
