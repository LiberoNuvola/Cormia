import test from "node:test";
import assert from "node:assert/strict";
import {
  createModelEvidenceSnapshotResolver,
  MODEL_EVIDENCE_SNAPSHOT_RESOLVER_VERSION
} from "./model-evidence-snapshot-resolver.mjs";

const TASK_REF = "task:demo-42";
const ATTEMPT = 3;
const SOURCE_REF = "local-task-evidence";
const EVIDENCE_REF = "artifact:run-17";

function index(overrides = {}) {
  return {
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    goal: "Inspect the persisted task evidence.",
    evidenceRefs: [{ evidenceRef: EVIDENCE_REF, sourceRef: SOURCE_REF }],
    ...overrides
  };
}

function sourceRecord(overrides = {}) {
  return {
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    evidenceRef: EVIDENCE_REF,
    sourceRef: SOURCE_REF,
    observedAt: "2026-11-29T06:30:00.000Z",
    content: "{\"status\":\"completed\",\"api_token\":\"secret_demo_value\"}",
    ...overrides
  };
}

function makeResolver({
  indexValue = index(),
  indexError = null,
  reader = async () => sourceRecord(),
  sanitizer = async ({ content }) => ({
    safeForModel: true,
    content: content.replace("secret_demo_value", "[REDACTED]")
  }),
  sourceAdapters = null
} = {}) {
  const calls = { index: 0, read: [], sanitize: [], release: 0 };
  const resolver = createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider: {
      async resolveTaskAttemptEvidenceIndex(request) {
        calls.index++;
        calls.indexRequest = request;
        if (indexError) throw indexError;
        return indexValue;
      },
      async releaseTaskAttemptEvidenceIndex(request) {
        calls.release++;
        calls.releaseRequest = request;
      }
    },
    sourceAdapters: sourceAdapters ?? [{
      sourceRef: SOURCE_REF,
      async readEvidence(request) {
        calls.read.push(request);
        return reader(request);
      }
    }],
    contentSanitizer: {
      async sanitizeEvidenceContent(record) {
        calls.sanitize.push(record);
        return sanitizer(record);
      }
    }
  });
  return { resolver, calls };
}

test("resolves only indexed evidence through a fixed adapter and sanitizes before export", async () => {
  const { resolver, calls } = makeResolver();
  const result = await resolver.resolveAnalysisSnapshot({
    taskRef: TASK_REF,
    attempt: ATTEMPT
  });

  assert.equal(resolver.contractVersion, MODEL_EVIDENCE_SNAPSHOT_RESOLVER_VERSION);
  assert.equal(result.taskRef, TASK_REF);
  assert.equal(result.attempt, ATTEMPT);
  assert.equal(result.goal, "Inspect the persisted task evidence.");
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].evidenceRef, EVIDENCE_REF);
  assert.equal(result.evidence[0].sourceRef, SOURCE_REF);
  assert.equal(result.evidence[0].content.includes("secret_demo_value"), false);
  assert.equal(JSON.stringify(result).includes("secret_demo_value"), false);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.evidence), true);
  assert.equal(Object.isFrozen(result.evidence[0]), true);
  assert.equal(calls.index, 1);
  assert.equal(calls.read.length, 1);
  assert.equal(calls.sanitize.length, 1);
  assert.equal(calls.release, 1);
  assert.deepEqual(calls.releaseRequest, { taskRef: TASK_REF, attempt: ATTEMPT });
  assert.equal(Object.keys(calls.read[0]).sort().join(","), "attempt,evidenceRef,taskRef");
});

test("rejects an unregistered source before performing any source read", async () => {
  const { resolver, calls } = makeResolver({
    indexValue: index({
      evidenceRefs: [
        { evidenceRef: "artifact:allowed", sourceRef: SOURCE_REF },
        { evidenceRef: "artifact:unknown", sourceRef: "unregistered-source" }
      ]
    })
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SOURCE_NOT_ALLOWLISTED"
  );
  assert.equal(calls.read.length, 0);
  assert.equal(calls.sanitize.length, 0);
  assert.equal(calls.release, 1);
});

test("rejects an evidence index bound to another task or attempt before reads", async () => {
  for (const mismatch of [
    { taskRef: "task:other", attempt: ATTEMPT },
    { taskRef: TASK_REF, attempt: ATTEMPT + 1 }
  ]) {
    const { resolver, calls } = makeResolver({ indexValue: index(mismatch) });
    await assert.rejects(
      resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
      error => error.code === "EVIDENCE_INDEX_BINDING_MISMATCH"
    );
    assert.equal(calls.read.length, 0);
  }
});

test("rejects duplicate evidence references before reads", async () => {
  const { resolver, calls } = makeResolver({
    indexValue: index({
      evidenceRefs: [
        { evidenceRef: EVIDENCE_REF, sourceRef: SOURCE_REF },
        { evidenceRef: EVIDENCE_REF, sourceRef: SOURCE_REF }
      ]
    })
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_INDEX_INVALID"
  );
  assert.equal(calls.read.length, 0);
});

test("rejects malformed, empty or oversized evidence indexes before reads", async () => {
  const cases = [
    index({ evidenceRefs: [] }),
    index({ evidenceRefs: Array.from({ length: 17 }, (_, i) => ({
      evidenceRef: "artifact:" + i,
      sourceRef: SOURCE_REF
    })) }),
    index({ extraPath: "C:\\private\\file.json" }),
    index({ evidenceRefs: [{ evidenceRef: "https://example.invalid/evidence", sourceRef: SOURCE_REF }] })
  ];

  for (const indexValue of cases) {
    const { resolver, calls } = makeResolver({ indexValue });
    await assert.rejects(
      resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
      error => error.code === "EVIDENCE_INDEX_INVALID"
    );
    assert.equal(calls.read.length, 0);
  }
});

test("rejects a source record whose task, attempt, evidence or source binding differs", async () => {
  const { resolver, calls } = makeResolver({
    reader: async () => sourceRecord({ attempt: ATTEMPT + 1 })
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SOURCE_RECORD_INVALID"
  );
  assert.equal(calls.sanitize.length, 0);
});

test("rejects a source record with undeclared fields rather than exporting extra payloads", async () => {
  const { resolver } = makeResolver({
    reader: async () => sourceRecord({ rawHeaders: { authorization: "secret" } })
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SOURCE_RECORD_INVALID"
  );
});

test("does not export source content when the sanitizer does not positively approve it", async () => {
  for (const sanitizer of [
    async ({ content }) => ({ safeForModel: false, content }),
    async ({ content }) => ({ safeForModel: true, content: "" }),
    async ({ content }) => ({ safeForModel: true, content, rawCopy: content })
  ]) {
    const { resolver } = makeResolver({ sanitizer });
    await assert.rejects(
      resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
      error => error.code === "EVIDENCE_REDACTION_UNCONFIRMED"
    );
  }
});

test("sanitizer failures are normalized without leaking raw evidence or provider errors", async () => {
  const { resolver } = makeResolver({
    sanitizer: async () => {
      throw new Error("secret_demo_value must not appear in errors");
    }
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_REDACTION_FAILED" &&
      !error.message.includes("secret_demo_value")
  );
});

test("rejects oversized raw source payload before it reaches the sanitizer", async () => {
  let sanitizerCalls = 0;
  const { resolver } = makeResolver({
    reader: async () => sourceRecord({ content: "x".repeat(512_001) }),
    sanitizer: async ({ content }) => {
      sanitizerCalls++;
      return { safeForModel: true, content };
    }
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SOURCE_RECORD_TOO_LARGE"
  );
  assert.equal(sanitizerCalls, 0);
});

test("enforces sanitized per-item and total snapshot byte bounds", async () => {
  const largeItem = "x".repeat(64_001);
  const itemResolver = makeResolver({
    sanitizer: async () => ({ safeForModel: true, content: largeItem })
  });
  await assert.rejects(
    itemResolver.resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SNAPSHOT_TOO_LARGE"
  );

  const refs = [0, 1, 2].map(i => ({
    evidenceRef: "artifact:" + i,
    sourceRef: SOURCE_REF
  }));
  const totalResolver = makeResolver({
    indexValue: index({ evidenceRefs: refs }),
    reader: async request => sourceRecord({
      evidenceRef: request.evidenceRef,
      content: "raw"
    }),
    sanitizer: async () => ({ safeForModel: true, content: "x".repeat(60_000) })
  });
  await assert.rejects(
    totalResolver.resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SNAPSHOT_TOO_LARGE"
  );
});

test("does not disclose source-reader failures or continue after a failed read", async () => {
  const { resolver, calls } = makeResolver({
    reader: async () => {
      throw new Error("C:\\private\\secret.json");
    }
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SOURCE_READ_FAILED" &&
      !error.message.includes("private")
  );
  assert.equal(calls.sanitize.length, 0);
});

test("requires unique fixed source IDs and refuses arbitrary adapter configuration fields", () => {
  const taskEvidenceIndexProvider = {
    async resolveTaskAttemptEvidenceIndex() {
      return index();
    }
  };
  const contentSanitizer = {
    async sanitizeEvidenceContent(record) {
      return { safeForModel: true, content: record.content };
    }
  };

  assert.throws(() => createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider,
    sourceAdapters: [
      { sourceRef: SOURCE_REF, readEvidence: async () => sourceRecord() },
      { sourceRef: SOURCE_REF, readEvidence: async () => sourceRecord() }
    ],
    contentSanitizer
  }), /fixed source IDs/);

  assert.throws(() => createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider,
    sourceAdapters: [{
      sourceRef: SOURCE_REF,
      readEvidence: async () => sourceRecord(),
      baseUrl: "https://untrusted.invalid"
    }],
    contentSanitizer
  }), /fixed source IDs/);
});

test("normalizes evidence index provider failures without exposing their messages", async () => {
  const { resolver } = makeResolver({
    indexError: new Error("C:\\private\\tasks.ndjson")
  });

  await assert.rejects(
    resolver.resolveAnalysisSnapshot({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_INDEX_PROVIDER_FAILED" &&
      !error.message.includes("private")
  );
});

test("rejects caller-supplied paths, URLs and undeclared request fields", async () => {
  const { resolver, calls } = makeResolver();
  for (const request of [
    { taskRef: TASK_REF, attempt: ATTEMPT, path: "C:\\private\\file.json" },
    { taskRef: TASK_REF, attempt: ATTEMPT, url: "https://example.invalid" }
  ]) {
    await assert.rejects(
      resolver.resolveAnalysisSnapshot(request),
      error => error.code === "EVIDENCE_REQUEST_INVALID"
    );
  }
  assert.equal(calls.index, 0);
  assert.equal(calls.read.length, 0);
});
