import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  createTaskWorktreeEffectJournal,
  TaskWorktreeEffectJournalCorruptionError
} from "./task-worktree-effect-journal.mjs";

const PROJECT = "project:effect-journal-test";
const TASK = "task:effect-journal-test";
const MANIFEST = "sha256:" + "a".repeat(64);
const PLAN = "plan:effect-journal-test";
const PLAN_DIGEST = "sha256:" + "b".repeat(64);
const ACTOR = "actor:effect-journal-test";
const BEFORE = "original bytes\\n";
const AFTER = "replacement bytes\\n";
const beforeSha = createHash("sha256").update(BEFORE).digest("hex");
const afterSha = createHash("sha256").update(AFTER).digest("hex");

async function fixture({ maxEvents = undefined } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-effect-journal-"));
  const journalPath = path.join(directory, "effects", "project.ndjson");
  let sequence = 0;
  const journal = createTaskWorktreeEffectJournal({
    journalPath,
    projectRef: PROJECT,
    clock: () => new Date("2026-12-30T00:00:00.000Z"),
    idFactory: () => "event:effect-journal:" + (++sequence),
    ...(maxEvents === undefined ? {} : { maxEvents })
  });
  return {
    directory,
    journalPath,
    journal,
    async cleanup() { await rm(directory, { recursive: true, force: true }); }
  };
}

function intent(overrides = {}) {
  return {
    effectRef: "effect:task:attempt-1:plan:step-1",
    taskRef: TASK,
    manifestDigest: MANIFEST,
    attempt: 1,
    planRef: PLAN,
    planDigest: PLAN_DIGEST,
    stepRef: "step:1",
    operation: "workspace.replace",
    relativePath: "src/module.mjs",
    beforeSha256: beforeSha,
    afterSha256: afterSha,
    actorRef: ACTOR,
    reasonCode: "workspace_replace_intended",
    ...overrides
  };
}

function receipt(overrides = {}) {
  return {
    effectRef: "effect:task:attempt-1:plan:step-1",
    taskRef: TASK,
    attempt: 1,
    planRef: PLAN,
    planDigest: PLAN_DIGEST,
    stepRef: "step:1",
    observedSha256: afterSha,
    evidenceRef: "evidence:filesystem-reread:replace-1",
    actorRef: ACTOR,
    reasonCode: "workspace_replace_observed",
    ...overrides
  };
}

test("journal durably records intent before outcome and replays its digest chain", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const started = await f.journal.recordIntent(intent());
  assert.equal(started.appended, true);
  assert.match(started.event.recordDigest, /^sha256:[a-f0-9]{64}$/);

  const pending = await f.journal.listPending({ taskRef: TASK });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].effectRef, intent().effectRef);

  const observed = await f.journal.recordOutcome(receipt());
  assert.equal(observed.appended, true);
  assert.equal(observed.event.eventType, "effect_observed");
  assert.match(observed.evidenceRef, /^task-effect:sha256:/);

  const snapshot = await f.journal.read();
  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.effects.length, 1);
  assert.equal(snapshot.effects[0].state, "applied");
  assert.equal(snapshot.effects[0].terminal.observedSha256, afterSha);
  assert.equal((await f.journal.listPending()).length, 0);

  const restarted = createTaskWorktreeEffectJournal({
    journalPath: f.journalPath,
    projectRef: PROJECT,
    clock: () => new Date("2026-12-30T00:01:00.000Z")
  });
  const replayed = await restarted.read();
  assert.equal(replayed.revision, 2);
  assert.equal(replayed.effects[0].state, "applied");
  assert.equal(replayed.lastEventDigest, snapshot.lastEventDigest);
});

test("repeating an identical intent is idempotent while a changed intent conflicts", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const first = await f.journal.recordIntent(intent());
  const duplicate = await f.journal.recordIntent(intent());
  assert.equal(first.appended, true);
  assert.equal(duplicate.appended, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await f.journal.read()).revision, 1);

  await assert.rejects(
    f.journal.recordIntent(intent({ afterSha256: beforeSha })),
    error => error.code === "TASK_EFFECT_IDEMPOTENCY_CONFLICT"
  );
});

test("outcome requires a known intent and the exact desired byte digest", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await assert.rejects(
    f.journal.recordOutcome(receipt()),
    error => error.code === "TASK_EFFECT_INTENT_NOT_FOUND"
  );
  await f.journal.recordIntent(intent());
  await assert.rejects(
    f.journal.recordOutcome(receipt({ observedSha256: beforeSha })),
    error => error.code === "TASK_EFFECT_DIGEST_MISMATCH"
  );
  assert.equal((await f.journal.listPending()).length, 1);
});

test("reconciliation classifies an unchanged target as safe to retry without performing a retry", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());
  const result = await f.journal.recordReconciliation({
    ...receipt(),
    observedSha256: beforeSha,
    classification: "safe_to_retry",
    observationStatus: "file",
    evidenceRef: "evidence:filesystem-reread:before"
  });
  assert.equal(result.appended, true);
  const effect = await f.journal.getEffect(intent().effectRef);
  assert.equal(effect.state, "safe_to_retry");
  assert.equal(effect.terminal.observedSha256, beforeSha);
  assert.equal((await f.journal.listPending()).length, 0);
});

test("reconciliation confirms a rename already applied before the receipt was appended", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());
  const result = await f.journal.recordReconciliation({
    ...receipt(),
    classification: "confirmed_complete",
    observationStatus: "file",
    evidenceRef: "evidence:filesystem-reread:after"
  });
  assert.equal(result.appended, true);
  assert.equal((await f.journal.getEffect(intent().effectRef)).state, "confirmed_complete");
});

test("reconciliation blocks an unexpected third digest and rejects false classifications", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());
  const unknownSha = "c".repeat(64);
  await assert.rejects(
    f.journal.recordReconciliation({
      ...receipt(),
      observedSha256: unknownSha,
      classification: "safe_to_retry",
      observationStatus: "file",
      evidenceRef: "evidence:filesystem-reread:conflict"
    }),
    error => error.code === "TASK_EFFECT_RECONCILIATION_MISMATCH"
  );
  const blocked = await f.journal.recordReconciliation({
    ...receipt(),
    observedSha256: unknownSha,
    classification: "blocked",
    observationStatus: "file",
    evidenceRef: "evidence:filesystem-reread:conflict"
  });
  assert.equal(blocked.appended, true);
  assert.equal((await f.journal.getEffect(intent().effectRef)).state, "blocked");
});

test("create intent treats an absent target as safe to retry but a partial file as blocked", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const createIntent = intent({
    effectRef: "effect:task:attempt-1:plan:create-step",
    operation: "workspace.create",
    relativePath: "generated/new.mjs",
    stepRef: "step:2",
    beforeSha256: null
  });
  await f.journal.recordIntent(createIntent);

  const absent = await f.journal.recordReconciliation({
    ...receipt({
      effectRef: createIntent.effectRef,
      stepRef: "step:2",
      observedSha256: null,
      evidenceRef: "evidence:create-target-absent"
    }),
    classification: "safe_to_retry",
    observationStatus: "absent"
  });
  assert.equal(absent.appended, true);
  assert.equal((await f.journal.getEffect(createIntent.effectRef)).state, "safe_to_retry");

  const partialRef = "effect:task:attempt-1:plan:create-partial";
  const partialIntent = intent({
    effectRef: partialRef,
    operation: "workspace.create",
    relativePath: "generated/partial.mjs",
    stepRef: "step:3",
    beforeSha256: null
  });
  await f.journal.recordIntent(partialIntent);
  const partial = await f.journal.recordReconciliation({
    ...receipt({
      effectRef: partialRef,
      stepRef: "step:3",
      observedSha256: "d".repeat(64),
      evidenceRef: "evidence:create-partial-file"
    }),
    classification: "blocked",
    observationStatus: "file"
  });
  assert.equal(partial.appended, true);
  assert.equal((await f.journal.getEffect(partialRef)).state, "blocked");
});

test("a torn or modified journal fails closed instead of silently replaying", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());
  const original = await readFile(f.journalPath, "utf8");
  await writeFile(f.journalPath, original.replace(afterSha, beforeSha), "utf8");
  await assert.rejects(
    f.journal.read(),
    error => error instanceof TaskWorktreeEffectJournalCorruptionError &&
      error.code === "TASK_WORKTREE_EFFECT_JOURNAL_CORRUPT"
  );

  await writeFile(f.journalPath, original.slice(0, -1), "utf8");
  await assert.rejects(
    f.journal.read(),
    error => error.code === "TASK_WORKTREE_EFFECT_JOURNAL_CORRUPT"
  );
});

test("verifies plan effect evidence against exact journal receipt digests and identity", async t => {
  const f = await fixture();
  t.after(f.cleanup);

  const started = await f.journal.recordIntent(intent());
  assert.equal(started.appended, true);
  const observed = await f.journal.recordOutcome(receipt());
  assert.equal(observed.appended, true);

  const command = {
    taskRef: TASK,
    attempt: 1,
    planRef: PLAN,
    planDigest: PLAN_DIGEST,
    effectBoundary: "idempotent_or_reconciled",
    evidenceRefs: [observed.evidenceRef]
  };
  assert.deepEqual(await f.journal.verifyAppliedEvidence(command), {
    verified: true,
    effectCount: 1
  });

  assert.equal((await f.journal.verifyAppliedEvidence({
    ...command,
    evidenceRefs: []
  })).verified, false);
  assert.equal((await f.journal.verifyAppliedEvidence({
    ...command,
    evidenceRefs: ["task-effect:sha256:" + "0".repeat(64)]
  })).verified, false);
  assert.equal((await f.journal.verifyAppliedEvidence({
    ...command,
    attempt: 2
  })).verified, false);
  assert.equal((await f.journal.verifyAppliedEvidence({
    ...command,
    planRef: "plan:another-task-plan"
  })).verified, false);

  // The same task may execute a separate read-only plan without inheriting
  // receipts from a different plan or attempt.
  assert.deepEqual(await f.journal.verifyAppliedEvidence({
    taskRef: TASK,
    attempt: 1,
    planRef: "plan:read-only",
    planDigest: "sha256:" + "c".repeat(64),
    effectBoundary: "no_external_effects",
    evidenceRefs: ["evidence:read-only-observation"]
  }), {
    verified: true,
    effectCount: 0
  });

  assert.equal((await f.journal.verifyAppliedEvidence({
    ...command,
    effectBoundary: "no_external_effects",
    evidenceRefs: ["evidence:plan"]
  })).verified, false);
});

test("refuses plan retirement while a matching effect remains pending reconciliation", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());

  const result = await f.journal.verifyAppliedEvidence({
    taskRef: TASK,
    attempt: 1,
    planRef: PLAN,
    planDigest: PLAN_DIGEST,
    effectBoundary: "idempotent_or_reconciled",
    evidenceRefs: []
  });
  assert.deepEqual(result, {
    verified: false,
    reason: "TASK_EFFECT_RECEIPT_PENDING"
  });
});


test("effect intent admission reserves room for every admitted terminal receipt", async t => {
  const f = await fixture({ maxEvents: 4 });
  t.after(f.cleanup);
  const first = intent({ effectRef: "effect:capacity:first", relativePath: "src/first.mjs" });
  const second = intent({ effectRef: "effect:capacity:second", relativePath: "src/second.mjs" });
  const third = intent({ effectRef: "effect:capacity:third", relativePath: "src/third.mjs" });

  await f.journal.recordIntent(first);
  await f.journal.recordIntent(second);
  await assert.rejects(
    f.journal.recordIntent(third),
    error => error.code === "TASK_EFFECT_JOURNAL_CAPACITY_REACHED"
  );

  await f.journal.recordOutcome(receipt({ effectRef: first.effectRef }));
  await f.journal.recordOutcome(receipt({ effectRef: second.effectRef }));
  const snapshot = await f.journal.read();
  assert.equal(snapshot.revision, 4);
  assert.equal(snapshot.effects.length, 2);
  assert.equal(snapshot.effects.every(effect => effect.terminal !== null), true);
});

test("duplicate effect terminal replies return the original evidence reference", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.journal.recordIntent(intent());

  const first = await f.journal.recordOutcome(receipt());
  const duplicate = await f.journal.recordOutcome(receipt());
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.evidenceRef, first.evidenceRef);
  assert.match(duplicate.evidenceRef, /^task-effect:sha256:[a-f0-9]{64}$/);

  const other = await fixture();
  try {
    await other.journal.recordIntent(intent());
    const reconciliation = {
      effectRef: intent().effectRef,
      taskRef: TASK,
      attempt: 1,
      planRef: PLAN,
      planDigest: PLAN_DIGEST,
      stepRef: "step:1",
      observedSha256: beforeSha,
      observationStatus: "file",
      classification: "safe_to_retry",
      evidenceRef: "evidence:duplicate-reconciliation",
      actorRef: ACTOR,
      reasonCode: "reconciliation_duplicate_test"
    };
    const firstReconciliation = await other.journal.recordReconciliation(reconciliation);
    const duplicateReconciliation = await other.journal.recordReconciliation(reconciliation);
    assert.equal(duplicateReconciliation.duplicate, true);
    assert.equal(duplicateReconciliation.evidenceRef, firstReconciliation.evidenceRef);
    assert.match(duplicateReconciliation.evidenceRef, /^task-effect:sha256:[a-f0-9]{64}$/);
  } finally {
    await other.cleanup();
  }
});
