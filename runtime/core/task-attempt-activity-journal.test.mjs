import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createTaskAttemptActivityJournal,
  TaskAttemptActivityJournalCorruptionError
} from "./task-attempt-activity-journal.mjs";

const PROJECT = "project:attempt-activity-journal-test";
const TASK = "task:attempt-activity-journal-test";
const MANIFEST = "sha256:" + "a".repeat(64);
const PLAN_DIGEST = "sha256:" + "b".repeat(64);
const EXECUTOR_DIGEST = "sha256:" + "c".repeat(64);
const CATALOG_DIGEST = "sha256:" + "d".repeat(64);
const STORE_EVENT_DIGEST = "sha256:" + "e".repeat(64);
const ACTOR = "actor:attempt-activity-journal-test";
const NOW = "2026-12-31T10:00:00.000Z";

async function fixture({ maxEvents = undefined, idFactory = undefined } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-attempt-activity-"));
  const journalPath = path.join(directory, "activity", "attempts.ndjson");
  let nextId = 0;
  const options = {
    journalPath,
    projectRef: PROJECT,
    clock: () => new Date(NOW),
    idFactory: idFactory ?? (() => "event:attempt-activity:" + (++nextId)),
    ...(maxEvents === undefined ? {} : { maxEvents })
  };
  const journal = createTaskAttemptActivityJournal(options);
  return {
    directory,
    journalPath,
    journal,
    options,
    async cleanup() { await rm(directory, { recursive: true, force: true }); }
  };
}

function opened(overrides = {}) {
  return {
    taskRef: TASK,
    manifestDigest: MANIFEST,
    attempt: 1,
    workerRef: "worker:attempt-1",
    executorArtifactDigest: EXECUTOR_DIGEST,
    capabilityCatalogDigest: CATALOG_DIGEST,
    actorRef: ACTOR,
    reasonCode: "supervisor_task_claimed",
    ...overrides
  };
}

function invocation(overrides = {}) {
  return {
    taskRef: TASK,
    manifestDigest: MANIFEST,
    attempt: 1,
    activityRef: "activity:attempt-1:plan-1:step-1",
    parentActivityRef: null,
    planRef: "plan:attempt-1",
    planDigest: PLAN_DIGEST,
    stepRef: "step:1",
    capabilityRef: "capability:workspace",
    operation: "workspace.create",
    effectClass: "workspace_mutation",
    resourceRef: "resource:project-a",
    leaseRef: "lease:workspace-1",
    actorRef: ACTOR,
    reasonCode: "broker_invocation_intended",
    ...overrides
  };
}

function closeCommand(overrides = {}) {
  return {
    taskRef: TASK,
    manifestDigest: MANIFEST,
    attempt: 1,
    taskState: "completed",
    taskStoreRevision: 9,
    taskStoreEventDigest: STORE_EVENT_DIGEST,
    actorRef: ACTOR,
    reasonCode: "task_store_outcome_committed",
    ...overrides
  };
}

test("journal records a complete invocation trace, replays its hash chain and survives reopen", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  const openedResult = await f.journal.recordAttemptOpened(opened());
  assert.equal(openedResult.appended, true);
  assert.match(openedResult.event.recordDigest, /^sha256:[a-f0-9]{64}$/);
  const duplicateOpen = await f.journal.recordAttemptOpened(opened());
  assert.equal(duplicateOpen.appended, false);
  assert.equal(duplicateOpen.duplicate, true);

  const intentResult = await f.journal.recordInvocationIntent(invocation());
  assert.equal(intentResult.appended, true);
  const duplicateIntent = await f.journal.recordInvocationIntent(invocation());
  assert.equal(duplicateIntent.appended, false);
  assert.equal(duplicateIntent.duplicate, true);

  await f.journal.recordInvocationDispatched({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, actorRef: ACTOR,
    reasonCode: "broker_adapter_boundary_entered"
  });
  await f.journal.recordInvocationSettled({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, invocationOutcome: "returned",
    resultDigest: null, actorRef: ACTOR, reasonCode: "adapter_returned"
  });
  const reconciled = await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "dispatched",
    effectDisposition: "unknown", evidenceRefs: [],
    actorRef: ACTOR, reasonCode: "adapter_specific_effect_evidence_not_integrated"
  });
  assert.equal(reconciled.appended, true);
  const duplicateReconciliation = await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "dispatched",
    effectDisposition: "unknown", evidenceRefs: [],
    actorRef: ACTOR, reasonCode: "adapter_specific_effect_evidence_not_integrated"
  });
  assert.equal(duplicateReconciliation.appended, false);
  assert.equal(duplicateReconciliation.duplicate, true);

  const closed = await f.journal.recordAttemptClosed(closeCommand());
  assert.equal(closed.appended, true);

  const snapshot = await f.journal.read();
  assert.equal(snapshot.revision, 6);
  assert.equal(snapshot.eventCount, 6);
  assert.equal(snapshot.outstandingActivityCount, 0);
  assert.equal(snapshot.unknownEffectDispositionCount, 1);
  assert.equal(snapshot.attempts.length, 1);
  assert.equal(snapshot.attempts[0].status, "closed");
  assert.equal(snapshot.attempts[0].activities[0].executionState, "reconciled");
  assert.equal(snapshot.attempts[0].activities[0].effectDisposition, "unknown");
  assert.equal(snapshot.attempts[0].capabilityCatalogDigest, CATALOG_DIGEST);

  const reopened = createTaskAttemptActivityJournal({
    journalPath: f.journalPath,
    projectRef: PROJECT,
    clock: () => new Date("2026-12-31T10:01:00.000Z")
  });
  const afterRestart = await reopened.read();
  assert.equal(afterRestart.lastEventDigest, snapshot.lastEventDigest);
  assert.equal(afterRestart.revision, snapshot.revision);
  assert.equal(afterRestart.attempts[0].status, "closed");
});

test("an interrupted attempt retains uncertain invocation state until explicit reconciliation", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await f.journal.recordInvocationIntent(invocation());
  await f.journal.recordInvocationDispatched({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, actorRef: ACTOR,
    reasonCode: "dispatch_entered"
  });
  await f.journal.recordAttemptInterrupted({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    actorRef: ACTOR, reasonCode: "TASK_EXECUTOR_INTERRUPTED"
  });

  await assert.rejects(
    f.journal.recordAttemptClosed(closeCommand({ taskState: "recovery_required" })),
    error => error.code === "TASK_ACTIVITY_ATTEMPT_HAS_UNRECONCILED_ACTIVITY"
  );
  await assert.rejects(
    f.journal.recordInvocationIntent(invocation({
      activityRef: "activity:must-not-start-after-interruption"
    })),
    error => error.code === "TASK_ACTIVITY_ATTEMPT_NOT_OPEN"
  );
  await assert.rejects(
    f.journal.recordInvocationSettled({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      activityRef: invocation().activityRef, invocationOutcome: "returned",
      resultDigest: null, actorRef: ACTOR, reasonCode: "late_settlement"
    }),
    error => error.code === "TASK_ACTIVITY_SETTLEMENT_NOT_ALLOWED"
  );

  await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "dispatched",
    effectDisposition: "unknown", evidenceRefs: [],
    actorRef: ACTOR, reasonCode: "restart_observation_indeterminate"
  });
  await f.journal.recordAttemptClosed(closeCommand({ taskState: "recovery_required" }));

  const snapshot = await f.journal.read();
  assert.equal(snapshot.attempts[0].status, "closed");
  assert.equal(snapshot.attempts[0].interrupted.reasonCode, "TASK_EXECUTOR_INTERRUPTED");
  assert.equal(snapshot.attempts[0].activities[0].effectDisposition, "unknown");
});

test("an intent-only invocation can be reconciled as not dispatched after interruption", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await f.journal.recordInvocationIntent(invocation());
  await f.journal.recordAttemptInterrupted({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    actorRef: ACTOR, reasonCode: "WORKER_PROCESS_EXITED"
  });
  await assert.rejects(
    f.journal.recordActivityReconciliation({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      activityRef: invocation().activityRef, dispatchStatus: "not_dispatched",
      effectDisposition: "unknown", evidenceRefs: [],
      actorRef: ACTOR, reasonCode: "unsupported_dispatch_assertion"
    }),
    error => error.code === "TASK_ACTIVITY_DISPATCH_RECONCILIATION_EVIDENCE_REQUIRED"
  );
  await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "not_dispatched",
    effectDisposition: "no_effect_observed",
    evidenceRefs: ["evidence:host-dispatch-boundary-inspection"],
    actorRef: ACTOR, reasonCode: "host_reconciled_before_dispatch"
  });
  await f.journal.recordAttemptClosed(closeCommand({ taskState: "queued" }));

  const attempt = await f.journal.getAttempt({ taskRef: TASK, attempt: 1 });
  assert.equal(attempt.status, "closed");
  assert.equal(attempt.activities[0].executionState, "reconciled");
  assert.equal(attempt.activities[0].reconciliation.dispatchStatus, "not_dispatched");
  assert.equal((await f.journal.listOpenAttempts()).length, 0);
  assert.equal((await f.journal.listOutstandingActivities()).length, 0);
});

test("attempt cannot close with a pending invocation and settlement is required after dispatch", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await f.journal.recordInvocationIntent(invocation());
  await assert.rejects(
    f.journal.recordAttemptClosed(closeCommand()),
    error => error.code === "TASK_ACTIVITY_ATTEMPT_HAS_UNRECONCILED_ACTIVITY"
  );
  await assert.rejects(
    f.journal.recordInvocationSettled({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      activityRef: invocation().activityRef, invocationOutcome: "returned",
      resultDigest: null, actorRef: ACTOR, reasonCode: "settled_too_early"
    }),
    error => error.code === "TASK_ACTIVITY_SETTLEMENT_NOT_ALLOWED"
  );
  assert.equal((await f.journal.read()).revision, 2);
});

test("activity admission reserves dispatch, settlement, reconciliation and attempt closure capacity", async t => {
  const f = await fixture({ maxEvents: 7 });
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await f.journal.recordInvocationIntent(invocation());
  await f.journal.recordInvocationDispatched({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, actorRef: ACTOR,
    reasonCode: "dispatch_entered"
  });
  await f.journal.recordInvocationSettled({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, invocationOutcome: "returned",
    resultDigest: null, actorRef: ACTOR, reasonCode: "adapter_returned"
  });
  await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "dispatched",
    effectDisposition: "unknown", evidenceRefs: [],
    actorRef: ACTOR, reasonCode: "effect_status_unknown"
  });
  await f.journal.recordAttemptClosed(closeCommand());
  assert.equal((await f.journal.read()).revision, 6);
});

test("capacity exhaustion rejects new activity before writing an intent without consuming reserved receipts", async t => {
  const f = await fixture({ maxEvents: 6 });
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await assert.rejects(
    f.journal.recordInvocationIntent(invocation()),
    error => error.code === "TASK_ACTIVITY_JOURNAL_CAPACITY_REACHED"
  );
  assert.equal((await f.journal.read()).revision, 1);

  await f.journal.recordAttemptClosed(closeCommand());
  assert.equal((await f.journal.read()).revision, 2);
});

test("non-unknown effect dispositions require evidence and evidence cannot be silently changed", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await f.journal.recordInvocationIntent(invocation());
  await f.journal.recordAttemptInterrupted({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    actorRef: ACTOR, reasonCode: "WORKER_EXIT"
  });
  await assert.rejects(
    f.journal.recordActivityReconciliation({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      activityRef: invocation().activityRef, dispatchStatus: "unknown",
      effectDisposition: "no_effect_observed", evidenceRefs: [],
      actorRef: ACTOR, reasonCode: "invalid_empty_evidence"
    }),
    error => error instanceof TypeError
  );
  await f.journal.recordActivityReconciliation({
    taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
    activityRef: invocation().activityRef, dispatchStatus: "unknown",
    effectDisposition: "effect_observed",
    evidenceRefs: ["evidence:adapter-journal:sha256:" + "f".repeat(64)],
    actorRef: ACTOR, reasonCode: "effect_evidence_observed"
  });
  await assert.rejects(
    f.journal.recordActivityReconciliation({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      activityRef: invocation().activityRef, dispatchStatus: "unknown",
      effectDisposition: "no_effect_observed",
      evidenceRefs: ["evidence:different-observation"],
      actorRef: ACTOR, reasonCode: "contradictory_reconciliation"
    }),
    error => error.code === "TASK_ACTIVITY_ALREADY_RECONCILED"
  );
});

test("attempt identity, manifest and activity references are strictly project-bound", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await assert.rejects(
    f.journal.recordInvocationIntent(invocation({ manifestDigest: "sha256:" + "9".repeat(64) })),
    error => error.code === "TASK_ACTIVITY_ATTEMPT_NOT_FOUND"
  );
  await assert.rejects(
    f.journal.recordInvocationIntent(invocation({ undeclared: true })),
    error => error instanceof TypeError
  );
  await assert.rejects(
    f.journal.recordInvocationIntent(invocation({ parentActivityRef: "activity:foreign-attempt" })),
    error => error.code === "TASK_ACTIVITY_PARENT_BINDING_MISMATCH"
  );
});

test("concurrent project-local appenders serialize sequence allocation under the journal lock", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const second = createTaskAttemptActivityJournal({
    ...f.options,
    idFactory: (() => {
      let counter = 100;
      return () => "event:second-writer:" + (++counter);
    })()
  });
  await Promise.all([
    f.journal.recordAttemptOpened(opened({ taskRef: "task:parallel-a" })),
    second.recordAttemptOpened(opened({ taskRef: "task:parallel-b", attempt: 2 }))
  ]);
  const snapshot = await f.journal.read();
  assert.equal(snapshot.revision, 2);
  assert.deepEqual(snapshot.attempts.map(item => item.taskRef).sort(), [
    "task:parallel-a", "task:parallel-b"
  ]);
});

test("hash-chain tampering and a torn final line fail closed", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordAttemptOpened(opened());

  const original = await readFile(f.journalPath, "utf8");
  await writeFile(f.journalPath, original.replace("worker:attempt-1", "worker:attempt-x"), "utf8");
  await assert.rejects(
    f.journal.read(),
    error => error instanceof TaskAttemptActivityJournalCorruptionError
  );

  await writeFile(f.journalPath, original.trimEnd(), "utf8");
  await assert.rejects(
    f.journal.read(),
    error => error instanceof TaskAttemptActivityJournalCorruptionError
  );
});

test("duplicate event ids are rejected before a second event is written", async t => {
  const f = await fixture({ idFactory: () => "event:duplicate-id" });
  t.after(f.cleanup);

  await f.journal.recordAttemptOpened(opened());
  await assert.rejects(
    f.journal.recordAttemptInterrupted({
      taskRef: TASK, manifestDigest: MANIFEST, attempt: 1,
      actorRef: ACTOR, reasonCode: "WORKER_EXIT"
    }),
    error => error instanceof TaskAttemptActivityJournalCorruptionError
  );
  assert.equal((await f.journal.read()).revision, 1);
});
