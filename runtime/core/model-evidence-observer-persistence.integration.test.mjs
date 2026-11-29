import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createModelEvidenceObserver } from "./model-evidence-observer.mjs";
import { createModelEvidenceSnapshotResolver } from "./model-evidence-snapshot-resolver.mjs";
import { createModelEvidenceAdvisoryArtifactStore } from "./model-evidence-advisory-artifact-store.mjs";

const TASK_REF = "task:observer-store-integration";
const ATTEMPT = 2;
const EVIDENCE_REF = "artifact:sidecar-entry";
const SOURCE_REF = "local-agent-sidecar";

function sha256(value) {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = stableValue(value[key]);
    return sorted;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function analysisReport() {
  return {
    contractVersion: "cormia.model-evidence-analysis/0.1",
    summary: {
      text: "One sanitized evidence record was inspected.",
      evidenceRefs: [EVIDENCE_REF]
    },
    findings: [{
      findingId: "finding.sidecar",
      classification: "observed",
      statement: "The source record contains one observation.",
      evidenceRefs: [EVIDENCE_REF],
      basis: "The bounded source snapshot contains one item."
    }],
    limitations: [{
      text: "This analysis does not establish source authenticity.",
      evidenceRefs: [EVIDENCE_REF]
    }],
    openQuestions: [{
      text: "Does the source correspond to the authoritative attempt?",
      evidenceRefs: [EVIDENCE_REF]
    }],
    nextChecks: [{
      checkId: "check.provenance",
      description: "Compare the source reference with the host evidence index.",
      requiredInputs: ["authoritative evidence index"]
    }],
    nonConclusions: [{
      text: "No task completion verdict is made.",
      evidenceRefs: [EVIDENCE_REF]
    }]
  };
}

async function createHarness(t, { authorized = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cormia-observer-store-integration-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const calls = [];

  const resolver = createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider: {
      async resolveTaskAttemptEvidenceIndex(request) {
        calls.push("index");
        return {
          taskRef: request.taskRef,
          attempt: request.attempt,
          goal: "Review one persisted attempt evidence item.",
          evidenceRefs: [{ evidenceRef: EVIDENCE_REF, sourceRef: SOURCE_REF }]
        };
      }
    },
    sourceAdapters: [{
      sourceRef: SOURCE_REF,
      async readEvidence(request) {
        calls.push("source-read");
        return {
          taskRef: request.taskRef,
          attempt: request.attempt,
          evidenceRef: request.evidenceRef,
          sourceRef: SOURCE_REF,
          observedAt: "2026-11-29T07:10:00.000Z",
          content: "{\"result\":\"observed\",\"api_token\":\"private-sentinel\"}"
        };
      }
    }],
    contentSanitizer: {
      async sanitizeEvidenceContent(record) {
        calls.push("sanitize");
        return {
          safeForModel: true,
          content: record.content.replace("private-sentinel", "[REDACTED]")
        };
      }
    }
  });

  const baseStore = createModelEvidenceAdvisoryArtifactStore({
    journalPath: path.join(root, "private", "advisory-analysis.ndjson")
  });
  const advisoryArtifactStore = {
    async writeAdvisoryArtifact(artifact) {
      calls.push("store-write");
      return baseStore.writeAdvisoryArtifact(artifact);
    }
  };

  const reasoner = {
    async analyze(input) {
      calls.push("reason");
      const evidenceIndex = input.evidence.map(item => ({
        evidenceRef: item.evidenceRef,
        sourceRef: item.sourceRef,
        observedAt: item.observedAt,
        contentDigest: sha256(item.content)
      }));
      return {
        taskRef: input.taskRef,
        attempt: input.attempt,
        requestRef: "request:integration",
        attemptRef: "attempt:integration",
        analyzedAt: "2026-11-29T07:11:00.000Z",
        providerInstanceRef: "provider:synthetic-local",
        observedModelId: "model:contract-test",
        evidenceSetDigest: sha256(stableStringify(evidenceIndex)),
        evidenceIndex,
        responseDigest: sha256("synthetic response"),
        analysisDigest: sha256("synthetic analysis"),
        report: analysisReport()
      };
    }
  };

  const observer = createModelEvidenceObserver({
    reasoner,
    requestAuthorizationProvider: {
      async authorizeAnalysisRequest(request) {
        calls.push("authorize");
        assert.deepEqual(request, { taskRef: TASK_REF, attempt: ATTEMPT });
        return {
          authorized,
          analysisOptIn: authorized,
          operatorRef: "principal:test-operator",
          consentRef: "consent:test-local-analysis"
        };
      }
    },
    evidenceSnapshotProvider: resolver,
    advisoryArtifactStore,
    artifactRefFactory: () => "advisory:integration-001",
    clock: () => new Date("2026-11-29T07:12:00.000Z")
  });

  return { observer, resolver, baseStore, calls };
}

test("authorizes, resolves, sanitizes, reasons and persists a separate digest-bound advisory report", async t => {
  const { observer, baseStore, calls } = await createHarness(t);
  const result = await observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });

  assert.equal(result.status, "advisory_only");
  assert.equal(result.taskRef, TASK_REF);
  assert.equal(result.attempt, ATTEMPT);
  assert.match(result.artifactDigest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(calls, [
    "authorize", "index", "source-read", "sanitize", "reason", "store-write"
  ]);

  const saved = await baseStore.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  assert.equal(saved.artifacts.length, 1);
  assert.equal(saved.artifacts[0].artifactRef, "advisory:integration-001");
  assert.equal(saved.artifacts[0].artifact.status, "advisory_only");
  assert.equal(saved.artifacts[0].artifact.evidenceIndex.length, 1);
  assert.equal(saved.artifacts[0].artifact.evidenceIndex[0].evidenceRef, EVIDENCE_REF);
  assert.equal(JSON.stringify(saved).includes("private-sentinel"), false);
  assert.equal(JSON.stringify(saved).includes("api_token"), false);
  assert.equal(JSON.stringify(saved).includes("rawResultText"), false);
});

test("denied operator authorization stops before evidence reads, model inference and persistence", async t => {
  const { observer, baseStore, calls } = await createHarness(t, { authorized: false });

  await assert.rejects(
    observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT }),
    error => error.code === "ANALYSIS_NOT_AUTHORIZED"
  );
  assert.deepEqual(calls, ["authorize"]);
  const saved = await baseStore.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  assert.equal(saved.artifacts.length, 0);
});
