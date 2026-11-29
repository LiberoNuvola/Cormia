import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createModelEvidenceObserver,
  MODEL_EVIDENCE_ADVISORY_ARTIFACT_VERSION
} from "./model-evidence-observer.mjs";

const TASK_REF = "task:immortal-jev-review";
const ATTEMPT = 2;
const NOW = new Date("2026-11-29T06:30:00.000Z");
const EVIDENCE_CONTENT = "Historical JEV registry records REVEAL.TX.SIZE FAIL.";

function sha256(value) {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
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

const EXPECTED_EVIDENCE_INDEX = [{
  evidenceRef: "evidence:jev-registry",
  sourceRef: "github:Immortal-Protocol/audit/jev-reveal-registry-run-1718-attempt-2.json",
  observedAt: "2026-10-14T18:59:05.000Z",
  contentDigest: sha256(EVIDENCE_CONTENT)
}];
const EXPECTED_EVIDENCE_SET_DIGEST = sha256(stableStringify(EXPECTED_EVIDENCE_INDEX));

function evidenceSnapshot(overrides = {}) {
  return {
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    goal: "Analyze the already-recorded JEV evidence without taking action.",
    evidence: [{
      evidenceRef: "evidence:jev-registry",
      sourceRef: "github:Immortal-Protocol/audit/jev/registry-run-1718-attempt-2.json",
      observedAt: "2026-10-14T18:59:05.000Z",
      content: EVIDENCE_CONTENT
    }],
    ...overrides
  };
}

function analysisResult(overrides = {}) {
  return {
    contractVersion: "cormia.model-evidence-reasoning-result/0.1",
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    attemptRef: "attempt:jev-2",
    requestRef: "request:jev-2",
    analyzedAt: NOW.toISOString(),
    providerInstanceRef: "provider:local-granite:test",
    observedModelId: "granite-test-model",
    evidenceSetDigest: EXPECTED_EVIDENCE_SET_DIGEST,
    evidenceIndex: structuredClone(EXPECTED_EVIDENCE_INDEX),
    responseDigest: "sha256:" + "c".repeat(64),
    analysisDigest: "sha256:" + "d".repeat(64),
    report: {
      contractVersion: "cormia.model-evidence-analysis/0.1",
      summary: { text: "A recorded size failure is present.", evidenceRefs: ["evidence:jev-registry"] },
      findings: [],
      limitations: [],
      openQuestions: [],
      nextChecks: [],
      nonConclusions: []
    },
    ...overrides
  };
}

function makeObserver({
  authorization = {
    authorized: true,
    analysisOptIn: true,
    operatorRef: "principal:operator",
    consentRef: "consent:local-analysis"
  },
  snapshot = evidenceSnapshot(),
  analysis = analysisResult(),
  authorizeImpl,
  resolveImpl,
  analyzeImpl,
  writeImpl
} = {}) {
  const calls = [];
  const persisted = [];
  const reasoner = {
    async analyze(input) {
      calls.push({ port: "reasoner", input: structuredClone(input) });
      return analyzeImpl ? analyzeImpl(input) : structuredClone(analysis);
    }
  };
  const requestAuthorizationProvider = {
    async authorizeAnalysisRequest(input) {
      calls.push({ port: "authorize", input: structuredClone(input) });
      return authorizeImpl ? authorizeImpl(input) : structuredClone(authorization);
    }
  };
  const evidenceSnapshotProvider = {
    async resolveAnalysisSnapshot(input) {
      calls.push({ port: "resolve", input: structuredClone(input) });
      return resolveImpl ? resolveImpl(input) : structuredClone(snapshot);
    }
  };
  const advisoryArtifactStore = {
    async writeAdvisoryArtifact(artifact) {
      calls.push({ port: "store" });
      persisted.push({
        artifact: structuredClone(artifact),
        wasFrozenAtStoreBoundary: Object.isFrozen(artifact)
      });
      return writeImpl
        ? writeImpl(artifact)
        : {
            artifactRef: artifact.artifactRef,
            artifactDigest: "sha256:" + "e".repeat(64)
          };
    }
  };
  const observer = createModelEvidenceObserver({
    reasoner,
    requestAuthorizationProvider,
    evidenceSnapshotProvider,
    advisoryArtifactStore,
    artifactRefFactory: () => "advisory:jev-2",
    clock: () => NOW
  });
  return { observer, calls, persisted };
}

test("authorizes and checks opt-in before resolving evidence, then stores only a separate advisory artifact", async () => {
  const model = makeObserver();
  const result = await model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });

  assert.deepEqual(model.calls.map(x => x.port), ["authorize", "resolve", "reasoner", "store"]);
  assert.deepEqual(model.calls[0].input, { taskRef: TASK_REF, attempt: ATTEMPT });
  assert.deepEqual(model.calls[1].input, { taskRef: TASK_REF, attempt: ATTEMPT });
  assert.equal(result.status, "advisory_only");
  assert.equal(result.artifactRef, "advisory:jev-2");
  assert.equal(result.taskRef, TASK_REF);
  assert.equal(result.attempt, ATTEMPT);
  assert.match(result.artifactDigest, /^sha256:[a-f0-9]{64}$/);

  const { artifact, wasFrozenAtStoreBoundary } = model.persisted[0];
  assert.equal(wasFrozenAtStoreBoundary, true);
  assert.equal(artifact.contractVersion, MODEL_EVIDENCE_ADVISORY_ARTIFACT_VERSION);
  assert.equal(artifact.status, "advisory_only");
  assert.equal(artifact.operatorRef, "principal:operator");
  assert.equal(artifact.consentRef, "consent:local-analysis");
  assert.equal(artifact.evidenceIndex.length, 1);
  assert.equal(artifact.report.summary.text, "A recorded size failure is present.");
  assert.equal(JSON.stringify(artifact).includes(EVIDENCE_CONTENT), false);
  assert.equal("evidence" in artifact, false);
  assert.equal("taskState" in artifact, false);
  assert.equal(wasFrozenAtStoreBoundary, true);
});

test("does not resolve or export evidence without explicit local-analysis opt-in", async () => {
  const model = makeObserver({
    authorization: {
      authorized: true,
      analysisOptIn: false,
      operatorRef: "principal:operator",
      consentRef: "consent:none"
    }
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ANALYSIS_NOT_AUTHORIZED"
  );
  assert.deepEqual(model.calls.map(x => x.port), ["authorize"]);
  assert.equal(model.persisted.length, 0);
});

test("does not resolve evidence when the host operator authorization is denied", async () => {
  const model = makeObserver({
    authorization: {
      authorized: false,
      analysisOptIn: true,
      operatorRef: "principal:operator",
      consentRef: "consent:local-analysis"
    }
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ANALYSIS_NOT_AUTHORIZED"
  );
  assert.equal(model.calls.some(x => x.port === "resolve"), false);
  assert.equal(model.persisted.length, 0);
});

test("rejects evidence snapshots for another task or attempt before model inference", async () => {
  const model = makeObserver({
    snapshot: evidenceSnapshot({ attempt: ATTEMPT + 1 })
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "EVIDENCE_SNAPSHOT_INVALID"
  );
  assert.equal(model.calls.some(x => x.port === "reasoner"), false);
  assert.equal(model.persisted.length, 0);
});

test("a reasoner failure does not persist an advisory artifact or mutate task state", async () => {
  const model = makeObserver({
    analyzeImpl: async () => {
      const error = new Error("private provider detail");
      error.code = "MODEL_PROVIDER_NOT_READY";
      throw error;
    }
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "MODEL_PROVIDER_NOT_READY" &&
      error.message === "MODEL_PROVIDER_NOT_READY"
  );
  assert.equal(model.calls.some(x => x.port === "store"), false);
  assert.equal(model.persisted.length, 0);
  assert.equal(model.calls.some(x => x.port === "taskStore"), false);
});

test("rejects a reasoner result bound to a different evidence snapshot", async () => {
  const wrongDigest = makeObserver({
    analysis: analysisResult({ evidenceSetDigest: "sha256:" + "f".repeat(64) })
  });
  await assert.rejects(
    wrongDigest.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "MODEL_ANALYSIS_RESULT_INVALID"
  );
  assert.equal(wrongDigest.persisted.length, 0);

  const wrongIndex = makeObserver({
    analysis: analysisResult({
      evidenceIndex: [{
        ...EXPECTED_EVIDENCE_INDEX[0],
        contentDigest: "sha256:" + "f".repeat(64)
      }]
    })
  });
  await assert.rejects(
    wrongIndex.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "MODEL_ANALYSIS_EVIDENCE_SNAPSHOT_MISMATCH"
  );
  assert.equal(wrongIndex.persisted.length, 0);

  const changedSnapshot = makeObserver({
    snapshot: evidenceSnapshot({
      evidence: [{
        ...evidenceSnapshot().evidence[0],
        content: "A different source snapshot for the same task and attempt."
      }]
    })
  });
  await assert.rejects(
    changedSnapshot.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "MODEL_ANALYSIS_RESULT_INVALID" ||
      error.code === "MODEL_ANALYSIS_EVIDENCE_SNAPSHOT_MISMATCH"
  );
  assert.equal(changedSnapshot.persisted.length, 0);
});

test("rejects a reasoner result bound to another attempt", async () => {
  const model = makeObserver({
    analysis: analysisResult({ attempt: ATTEMPT + 1 })
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "MODEL_ANALYSIS_RESULT_INVALID"
  );
  assert.equal(model.persisted.length, 0);
});

test("rejects an invalid receipt returned by the separate advisory store", async () => {
  const model = makeObserver({
    writeImpl: async () => ({
      artifactRef: "advisory:other",
      artifactDigest: "not-a-digest"
    })
  });

  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ADVISORY_STORE_RECEIPT_INVALID"
  );
});

test("fences concurrent analysis requests for the same task attempt", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise(resolve => { authorizationStarted = resolve; });
  const gate = new Promise(resolve => { releaseAuthorization = resolve; });
  const model = makeObserver({
    authorizeImpl: async () => {
      authorizationStarted();
      await gate;
      return {
        authorized: true,
        analysisOptIn: true,
        operatorRef: "principal:operator",
        consentRef: "consent:local-analysis"
      };
    }
  });

  const first = model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  await started;
  await assert.rejects(
    model.observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ANALYSIS_ALREADY_IN_PROGRESS"
  );
  releaseAuthorization();
  const result = await first;
  assert.equal(result.status, "advisory_only");
  assert.equal(model.persisted.length, 1);
});
