import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createModelEvidenceAdvisoryArtifactStore,
  MODEL_EVIDENCE_ADVISORY_STORE_VERSION
} from "./model-evidence-advisory-artifact-store.mjs";

const TASK_REF = "task:jev-reveal";
const OTHER_TASK = "task:other";
const ATTEMPT = 4;
const EVIDENCE_REF = "artifact:jev-run-1";
const SOURCE_REF = "jev-fixture";

function digest(char) {
  return "sha256:" + char.repeat(64);
}

function evidenceIndex() {
  return [{
    evidenceRef: EVIDENCE_REF,
    sourceRef: SOURCE_REF,
    observedAt: "2026-11-29T07:00:00.000Z",
    contentDigest: digest("a")
  }];
}

function evidenceSetDigest() {
  const canonical = JSON.stringify(evidenceIndex().map(item => ({
    contentDigest: item.contentDigest,
    evidenceRef: item.evidenceRef,
    observedAt: item.observedAt,
    sourceRef: item.sourceRef
  })));
  return "sha256:" + createHash("sha256").update(canonical, "utf8").digest("hex");
}

function report(overrides = {}) {
  return {
    contractVersion: "cormia.model-evidence-analysis/0.1",
    summary: { text: "The evidence records one bounded observation.", evidenceRefs: [EVIDENCE_REF] },
    findings: [{
      findingId: "finding.observed",
      classification: "observed",
      statement: "The recorded observation is present.",
      evidenceRefs: [EVIDENCE_REF],
      basis: "Directly recorded in the supplied source."
    }],
    limitations: [{
      text: "The source does not prove a live deployment.",
      evidenceRefs: [EVIDENCE_REF]
    }],
    openQuestions: [{
      text: "Which deployment state applies?",
      evidenceRefs: [EVIDENCE_REF]
    }],
    nextChecks: [{
      checkId: "check.verify",
      description: "Inspect the operator-selected source record.",
      requiredInputs: ["source evidence"]
    }],
    nonConclusions: [{
      text: "No causal conclusion is established.",
      evidenceRefs: [EVIDENCE_REF]
    }],
    ...overrides
  };
}

function artifact(overrides = {}) {
  return {
    contractVersion: "cormia.model-evidence-advisory-artifact/0.1",
    artifactRef: "advisory:jev-001",
    status: "advisory_only",
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    operatorRef: "principal:operator",
    consentRef: "consent:local-analysis",
    requestedAt: "2026-11-29T07:01:00.000Z",
    completedAt: "2026-11-29T07:02:00.000Z",
    providerInstanceRef: "provider:granite-local",
    observedModelId: "granite-4.2-8b-Q4_K_M",
    evidenceSetDigest: evidenceSetDigest(),
    evidenceIndex: evidenceIndex(),
    responseDigest: digest("c"),
    analysisDigest: digest("d"),
    report: report(),
    ...overrides
  };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cormia-advisory-store-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return { root, journalPath: path.join(root, "advisory", "analysis.ndjson") };
}

async function makeStore(t, options = {}) {
  const { journalPath } = await fixture(t);
  return {
    journalPath,
    store: createModelEvidenceAdvisoryArtifactStore({ journalPath, ...options })
  };
}

test("persists advisory-only artifacts and reads them by exact task attempt", async t => {
  const { store, journalPath } = await makeStore(t);
  assert.equal(store.contractVersion, MODEL_EVIDENCE_ADVISORY_STORE_VERSION);
  const receipt = await store.writeAdvisoryArtifact(artifact());
  assert.equal(receipt.artifactRef, "advisory:jev-001");
  const storedRecord = JSON.parse((await readFile(journalPath, "utf8")).trim());
  assert.equal(storedRecord.sequence, 1);
  assert.match(receipt.artifactDigest, /^sha256:[a-f0-9]{64}$/);

  const found = await store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  assert.equal(found.artifacts.length, 1);
  assert.equal(found.artifacts[0].artifact.status, "advisory_only");
  assert.equal(found.artifacts[0].artifact.report.findings[0].findingId, "finding.observed");
  assert.equal(Object.isFrozen(found), true);
  assert.equal(Object.isFrozen(found.artifacts[0].artifact), true);

  const raw = await readFile(journalPath, "utf8");
  assert.equal(raw.endsWith("\n"), true);
  assert.equal(raw.includes('"recordType":"cormia.core.model-evidence-advisory-record"'), true);
  assert.equal(raw.includes('"status":"advisory_only"'), true);
});

test("filters stored artifacts by exact task and attempt", async t => {
  const { store } = await makeStore(t);
  await store.writeAdvisoryArtifact(artifact());
  await store.writeAdvisoryArtifact(artifact({ artifactRef: "advisory:jev-002", attempt: ATTEMPT + 1 }));
  await store.writeAdvisoryArtifact(artifact({ artifactRef: "advisory:other-task", taskRef: OTHER_TASK }));
  assert.equal((await store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT })).artifacts.length, 1);
  assert.equal((await store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT + 1 })).artifacts.length, 1);
  assert.equal((await store.readForTaskAttempt({ taskRef: OTHER_TASK, attempt: ATTEMPT })).artifacts.length, 1);
});

test("same artifact reference and digest are idempotent", async t => {
  const { store, journalPath } = await makeStore(t);
  const first = await store.writeAdvisoryArtifact(artifact());
  const second = await store.writeAdvisoryArtifact(artifact());
  assert.equal(second.artifactRef, first.artifactRef);
  assert.equal(second.artifactDigest, first.artifactDigest);
  assert.equal((await readFile(journalPath, "utf8")).trim().split("\n").length, 1);
});

test("reusing an artifact reference for different content is rejected", async t => {
  const { store } = await makeStore(t);
  await store.writeAdvisoryArtifact(artifact());
  await assert.rejects(store.writeAdvisoryArtifact(artifact({
    report: report({ summary: { text: "Changed content.", evidenceRefs: [EVIDENCE_REF] } })
  })), error => error.code === "ADVISORY_STORE_IDEMPOTENCY_CONFLICT");
});

test("concurrent writers are serialized with contiguous journal sequences", async t => {
  const { store, journalPath } = await makeStore(t);
  const receipts = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    store.writeAdvisoryArtifact(artifact({ artifactRef: "advisory:parallel-" + i }))
  ));
  assert.equal(new Set(receipts.map(item => item.artifactRef)).size, 5);
  assert.equal(receipts.every(item => /^sha256:[a-f0-9]{64}$/.test(item.artifactDigest)), true);
  const records = (await readFile(journalPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(records.map(record => record.sequence), [1,2,3,4,5]);
});

test("rejects non-advisory status, unknown fields, invalid attempts and time reversal", async t => {
  const { store } = await makeStore(t);
  for (const candidate of [
    artifact({ status: "verified" }),
    artifact({ taskPath: "C:\\private\\file" }),
    artifact({ attempt: 0 }),
    artifact({ completedAt: "2026-11-29T06:00:00.000Z" })
  ]) {
    await assert.rejects(store.writeAdvisoryArtifact(candidate),
      error => error.code === "ADVISORY_ARTIFACT_INVALID");
  }
  assert.equal((await store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT })).artifacts.length, 0);
});

test("rejects an evidence-set digest that does not match its index", async t => {
  const { store } = await makeStore(t);
  await assert.rejects(store.writeAdvisoryArtifact(artifact({ evidenceSetDigest: digest("e") })),
    error => error.code === "ADVISORY_ARTIFACT_INVALID");
});

test("rejects report references that are not present in the evidence index", async t => {
  const { store } = await makeStore(t);
  await assert.rejects(store.writeAdvisoryArtifact(artifact({
    report: report({ summary: { text: "Unbound report.", evidenceRefs: ["artifact:not-present"] } })
  })), error => error.code === "ADVISORY_ARTIFACT_INVALID");
});

test("rejects raw evidence payload fields and undeclared nested report fields", async t => {
  const { store } = await makeStore(t);
  await assert.rejects(store.writeAdvisoryArtifact(artifact({ evidence: [{ rawResultText: "private" }] })),
    error => error.code === "ADVISORY_ARTIFACT_INVALID");
  await assert.rejects(store.writeAdvisoryArtifact(artifact({
    report: report({ secretPayload: "must not be stored" })
  })), error => error.code === "ADVISORY_ARTIFACT_INVALID");
});

test("rejects malformed task-attempt queries and caller-supplied selectors", async t => {
  const { store } = await makeStore(t);
  for (const query of [
    { taskRef: TASK_REF, attempt: ATTEMPT, path: "C:\\private" },
    { taskRef: TASK_REF, attempt: 0 },
    { taskRef: "", attempt: ATTEMPT }
  ]) {
    await assert.rejects(store.readForTaskAttempt(query),
      error => error.code === "ADVISORY_STORE_QUERY_INVALID");
  }
});

test("detects modification of a complete record through its digest", async t => {
  const { store, journalPath } = await makeStore(t);
  await store.writeAdvisoryArtifact(artifact());
  const record = JSON.parse((await readFile(journalPath, "utf8")).trim());
  record.artifact.report.summary.text = "tampered";
  await writeFile(journalPath, JSON.stringify(record) + "\n", "utf8");
  await assert.rejects(store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ADVISORY_STORE_CORRUPT");
});

test("incomplete final lines block reads and require explicit tail recovery", async t => {
  const { store, journalPath } = await makeStore(t);
  await store.writeAdvisoryArtifact(artifact());
  const valid = await readFile(journalPath);
  const partial = Buffer.from("{\"partial\":", "utf8");
  await writeFile(journalPath, Buffer.concat([valid, partial]));
  await assert.rejects(store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ADVISORY_STORE_TORN_TAIL");
  await assert.rejects(store.recover(),
    error => error.code === "ADVISORY_STORE_TORN_TAIL");
  const result = await store.recover({ repairTornTail: true });
  assert.equal(result.repaired, true);
  assert.equal(result.truncatedBytes, partial.length);
  assert.equal(result.recordCount, 1);
  assert.equal((await store.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT })).artifacts.length, 1);
});

test("torn-tail recovery never discards a complete corrupt record", async t => {
  const { store, journalPath } = await makeStore(t);
  await store.writeAdvisoryArtifact(artifact());
  const record = JSON.parse((await readFile(journalPath, "utf8")).trim());
  record.artifact.report.summary.text = "tampered complete record";
  await writeFile(journalPath, JSON.stringify(record) + "\n{\"partial\":", "utf8");
  await assert.rejects(store.recover({ repairTornTail: true }),
    error => error.code === "ADVISORY_STORE_CORRUPT");
  assert.equal((await readFile(journalPath, "utf8")).includes("tampered complete record"), true);
});

test("refuses symbolic-link journal paths", async t => {
  const { root, journalPath } = await fixture(t);
  const target = path.join(root, "target.ndjson");
  await writeFile(target, "", "utf8");
  await mkdir(path.dirname(journalPath), { recursive: true });
  await symlink(target, journalPath, "file");
  const store = createModelEvidenceAdvisoryArtifactStore({ journalPath });
  await assert.rejects(store.writeAdvisoryArtifact(artifact()),
    error => error.code === "ADVISORY_STORE_UNSAFE_PATH");
});

test("does not remove or steal a pre-existing lock", async t => {
  const { journalPath } = await fixture(t);
  await mkdir(path.dirname(journalPath), { recursive: true });
  await writeFile(journalPath + ".lock", "{\"pid\":999}\n", "utf8");
  const store = createModelEvidenceAdvisoryArtifactStore({ journalPath, lockTimeoutMs: 25 });
  await assert.rejects(store.writeAdvisoryArtifact(artifact()),
    error => error.code === "ADVISORY_STORE_LOCKED");
  assert.equal((await readFile(journalPath + ".lock", "utf8")).includes("999"), true);
});

test("requires an absolute host-resolved path and bounded lock timeout", () => {
  assert.throws(() => createModelEvidenceAdvisoryArtifactStore({ journalPath: "relative.ndjson" }),
    /absolute host-resolved path/);
  assert.throws(() => createModelEvidenceAdvisoryArtifactStore({
    journalPath: path.resolve("advisory.ndjson"), lockTimeoutMs: 0
  }), /lockTimeoutMs/);
});
