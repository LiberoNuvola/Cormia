import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjectTaskStore } from "../../../../runtime/core/project-task-store.mjs";
import { deriveProjectTaskRef } from "../../../../runtime/core/mission-task-bridge.mjs";
import { createModelEvidenceObserver } from "../../../../runtime/core/model-evidence-observer.mjs";
import { createModelEvidenceSnapshotResolver } from "../../../../runtime/core/model-evidence-snapshot-resolver.mjs";
import { createModelEvidenceAdvisoryArtifactStore } from "../../../../runtime/core/model-evidence-advisory-artifact-store.mjs";

const NOW = "2026-12-14T10:00:00.000Z";
const LAUNCH_AT = "2026-12-14T10:01:00.000Z";
const GATE_AT = "2026-12-14T10:02:30.000Z";
const TASK_REF = deriveProjectTaskRef({
  projectRef: "project:cormia-pa04-jev-fluxpoint",
  missionRef: "mission:pa04-provenance-composition",
  missionTaskRef: "mission-task:jev-fluxpoint-crossbinding"
});
const ATTEMPT = 1;
const EVIDENCE_REF = "evidence:orynq-trace-summary";
const SOURCE_REF = "orynq-process-trace-summary";
const OUTPUT_BYTES = Buffer.from("# PA-04 fixture output\nSynthetic, non-accepted candidate.\n", "utf8");
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const HEX40_RE = /^[a-f0-9]{40}$/;

function hashBytes(value) {
  return createHash("sha256").update(value).digest("hex");
}
function digestBytes(value) {
  return "sha256:" + hashBytes(value);
}
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }
  return value;
}
function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}
function digestObject(value) {
  return digestBytes(Buffer.from(stableStringify(value), "utf8"));
}
function pae(payloadType, payload) {
  const typeBytes = Buffer.from(payloadType, "utf8");
  const payloadBytes = Buffer.from(payload);
  return Buffer.concat([
    Buffer.from("DSSEv1 " + typeBytes.length + " ", "utf8"),
    typeBytes,
    Buffer.from(" " + payloadBytes.length + " ", "utf8"),
    payloadBytes
  ]);
}
function createEnvelope(statement, signerId, privateKey) {
  const payloadType = "application/vnd.in-toto+json";
  const payload = Buffer.from(JSON.stringify(statement), "utf8");
  const signature = sign(null, pae(payloadType, payload), privateKey).toString("base64");
  return {
    payloadType,
    payload: payload.toString("base64"),
    signatures: [{ keyid: signerId, sig: signature }]
  };
}
function verifyEnvelope(envelope, expectedSignerId, trustedKeys) {
  if (envelope?.payloadType !== "application/vnd.in-toto+json" ||
      !Array.isArray(envelope.signatures) || envelope.signatures.length !== 1 ||
      envelope.signatures[0]?.keyid !== expectedSignerId ||
      typeof envelope.payload !== "string" ||
      typeof envelope.signatures[0]?.sig !== "string") return false;
  const payload = Buffer.from(envelope.payload, "base64");
  if (payload.toString("base64") !== envelope.payload) return false;
  const trustedKey = trustedKeys.get(expectedSignerId);
  if (!trustedKey) return false;
  return verify(
    null,
    pae(envelope.payloadType, payload),
    trustedKey,
    Buffer.from(envelope.signatures[0].sig, "base64")
  );
}

// This is the narrow compatibility check mirrored from the pinned Flux Point
// source contract. It is not a replacement for upstream attest.py/record-run.py.
function verifyFluxPointHookRecord(row, launch, gateManifest) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const command = gateManifest?.gates?.[row.gate];
  if (typeof command !== "string" || command !== row.command) return false;
  if (row.witness !== "hook" || typeof row.attestId !== "string" ||
      !/^att_[a-f0-9]{12}$/.test(row.attestId)) return false;
  if (row.exit !== 0 || row.commandSha !== hashBytes(Buffer.from(command, "utf8"))) return false;
  if (!SHA256_RE.test(row.logSha256) || !SHA256_RE.test(row.treeSha) ||
      !HEX40_RE.test(row.headSha) || !HEX40_RE.test(row.treeOid)) return false;
  if (row.manifestSha256 !== launch.manifestSha256 ||
      launch.manifestSha256 !== digestBytes(Buffer.from(stableStringify(gateManifest), "utf8"))) return false;
  if (row.nonce !== launch.nonce || !launch.nonce) return false;
  if (typeof row.when !== "string" || !Number.isFinite(Date.parse(row.when)) ||
      Date.parse(row.when) < Date.parse(launch.since)) return false;
  if (row.dirty !== false || !Array.isArray(row.dirtyPaths) || row.dirtyPaths.length !== 0) return false;
  return true;
}
function consumeAttestationOnce(attestId, used) {
  if (typeof attestId !== "string" || used.has(attestId)) return false;
  used.add(attestId);
  return true;
}
function verifyCandidateCrossBinding(statement, jevArtifact, fluxPointRow) {
  const predicate = statement?.predicate;
  if (!predicate || predicate.taskRef !== TASK_REF || predicate.attempt !== ATTEMPT) return false;
  if (jevArtifact?.status !== "advisory_only" ||
      jevArtifact.taskRef !== predicate.taskRef ||
      jevArtifact.attempt !== predicate.attempt) return false;
  const jevRef = predicate.evidenceRefs?.find(item => item.kind === "jev-advisory");
  const fluxRef = predicate.evidenceRefs?.find(item => item.kind === "fluxpoint-execution");
  return jevRef?.artifactRef === jevArtifact.artifactRef &&
    jevRef?.digest?.sha256 === digestObject(jevArtifact).slice(7) &&
    fluxRef?.attestId === fluxPointRow.attestId &&
    fluxRef?.evidenceDigest?.sha256 === hashBytes(Buffer.from(stableStringify(fluxPointRow), "utf8")) &&
    predicate.acceptance?.decision === "not-issued";
}

let passed = 0;
const results = [];
async function check(name, fn, expected = true) {
  try {
    const actual = await fn();
    assert.equal(actual, expected);
    passed += 1;
    results.push({ name, result: "PASS", actual });
  } catch (error) {
    results.push({ name, result: "FAIL", error: String(error?.stack ?? error) });
  }
}

const tempDir = await mkdtemp(join(tmpdir(), "pa04-jev-fluxpoint-crossbinding-"));
let taskStore;
let taskSnapshotBeforeJev;
let taskSnapshotAfterJev;
let observerResult;
let savedJevArtifact;
let gateManifest;
let launch;
let fluxPointRow;
let statement;
let envelope;
let assemblerKeys;

try {
  // A real Cormia Project Task Store lifecycle, deliberately separate from JEV.
  taskStore = createProjectTaskStore({
    journalPath: join(tempDir, "project-tasks.ndjson"),
    projectRef: "project:cormia-pa04-jev-fluxpoint",
    clock: () => new Date(NOW)
  });
  const taskManifestDigest = digestBytes(Buffer.from("synthetic-pa04-task-manifest-v1", "utf8"));
  await taskStore.enqueue({
    taskRef: TASK_REF,
    manifestDigest: taskManifestDigest,
    goal: "Cross-bind a JEV advisory artifact and a Flux Point execution observation.",
    sourceRef: "task-manifest-source:fixture",
    maxAttempts: 2,
    dependsOn: [],
    expectedRevision: 0,
    actorRef: "host:mission-task-bridge",
    reasonCode: "PA04_FIXTURE_ENQUEUE",
    eventId: "pa04-jev-fluxpoint-enqueue-001",
    occurredAt: NOW
  });
  let taskState = await taskStore.read();
  const claim = await taskStore.claim({
    taskRef: TASK_REF,
    workerRef: "worker:cormia-pa04-fixture",
    expectedRevision: taskState.revision,
    actorRef: "host:project-supervisor",
    reasonCode: "PA04_FIXTURE_CLAIM",
    eventId: "pa04-jev-fluxpoint-claim-001",
    occurredAt: NOW
  });
  taskState = claim.snapshot;
  const checkpoint = await taskStore.checkpoint({
    taskRef: TASK_REF,
    workerRef: "worker:cormia-pa04-fixture",
    attempt: ATTEMPT,
    checkpointRef: "checkpoint:pa04-jev-fluxpoint-001",
    effectBoundary: "idempotent_or_reconciled",
    expectedRevision: taskState.revision,
    actorRef: "host:project-supervisor",
    reasonCode: "PA04_FIXTURE_CHECKPOINT",
    eventId: "pa04-jev-fluxpoint-checkpoint-001",
    occurredAt: NOW,
    evidenceRefs: [EVIDENCE_REF]
  });
  taskState = checkpoint.snapshot;
  await taskStore.complete({
    taskRef: TASK_REF,
    workerRef: "worker:cormia-pa04-fixture",
    attempt: ATTEMPT,
    expectedRevision: taskState.revision,
    actorRef: "host:project-supervisor",
    reasonCode: "PA04_FIXTURE_COMPLETED",
    eventId: "pa04-jev-fluxpoint-complete-001",
    occurredAt: NOW,
    evidenceRefs: [EVIDENCE_REF, "evidence:tests:pa04-jev-fixture"]
  });
  taskSnapshotBeforeJev = await taskStore.read();

  // Exercise the real resolver, observer and append-only advisory store.
  const resolver = createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider: {
      async resolveTaskAttemptEvidenceIndex(request) {
        return {
          taskRef: request.taskRef,
          attempt: request.attempt,
          goal: "Review the trace summary without making an acceptance decision.",
          evidenceRefs: [{ evidenceRef: EVIDENCE_REF, sourceRef: SOURCE_REF }]
        };
      }
    },
    sourceAdapters: [{
      sourceRef: SOURCE_REF,
      async readEvidence(request) {
        return {
          taskRef: request.taskRef,
          attempt: request.attempt,
          evidenceRef: request.evidenceRef,
          sourceRef: SOURCE_REF,
          observedAt: "2026-12-14T09:58:00.000Z",
          content: JSON.stringify({
            integrity: "fixture-verified",
            traceDigest: digestBytes(Buffer.from("synthetic-orynq-trace-bundle", "utf8")),
            privateSentinel: "do-not-export-this-raw-value"
          })
        };
      }
    }],
    contentSanitizer: {
      async sanitizeEvidenceContent(record) {
        return {
          safeForModel: true,
          content: record.content.replace("do-not-export-this-raw-value", "[REDACTED]")
        };
      }
    }
  });

  const advisoryStore = createModelEvidenceAdvisoryArtifactStore({
    journalPath: join(tempDir, "advisory", "analysis.ndjson")
  });
  const reasoner = {
    async analyze(input) {
      const evidenceIndex = input.evidence.map(item => ({
        evidenceRef: item.evidenceRef,
        sourceRef: item.sourceRef,
        observedAt: item.observedAt,
        contentDigest: digestBytes(Buffer.from(item.content, "utf8"))
      }));
      const evidenceSetDigest = digestBytes(Buffer.from(stableStringify(evidenceIndex), "utf8"));
      const report = {
        contractVersion: "cormia.model-evidence-analysis/0.1",
        summary: {
          text: "A single sanitized trace-summary item was reviewed.",
          evidenceRefs: [EVIDENCE_REF]
        },
        findings: [{
          findingId: "finding.trace-summary",
          classification: "observed",
          statement: "The bounded snapshot contains one trace-summary record.",
          evidenceRefs: [EVIDENCE_REF],
          basis: "The observer supplied a single allowlisted evidence item."
        }],
        limitations: [{
          text: "This fixture does not establish source authenticity or task acceptance.",
          evidenceRefs: [EVIDENCE_REF]
        }],
        openQuestions: [{
          text: "Does the trace summary correspond to the authoritative invocation?",
          evidenceRefs: [EVIDENCE_REF]
        }],
        nextChecks: [{
          checkId: "check.execution-attestation",
          description: "Validate a current Flux Point execution attestation independently.",
          requiredInputs: ["Flux Point attestation log", "launch stamp", "gate manifest"]
        }],
        nonConclusions: [{
          text: "No task-verifier decision is made.",
          evidenceRefs: [EVIDENCE_REF]
        }]
      };
      return {
        taskRef: input.taskRef,
        attempt: ATTEMPT,
        requestRef: "request:pa04-jev-fluxpoint-fixture",
        attemptRef: "attempt:pa04-jev-fluxpoint-fixture:01",
        analyzedAt: "2026-12-14T10:03:00.000Z",
        providerInstanceRef: "provider:synthetic-local-fixture",
        observedModelId: "model:contract-test-fixture",
        evidenceSetDigest,
        evidenceIndex,
        responseDigest: digestBytes(Buffer.from("synthetic-model-response", "utf8")),
        analysisDigest: digestObject(report),
        report
      };
    }
  };
  const observer = createModelEvidenceObserver({
    reasoner,
    requestAuthorizationProvider: {
      async authorizeAnalysisRequest() {
        return {
          authorized: true,
          analysisOptIn: true,
          operatorRef: "principal:pa04-fixture-operator",
          consentRef: "consent:pa04-fixture-opt-in"
        };
      }
    },
    evidenceSnapshotProvider: resolver,
    advisoryArtifactStore: advisoryStore,
    artifactRefFactory: () => "advisory:pa04-jev-fluxpoint-001",
    clock: () => new Date("2026-12-14T10:03:30.000Z")
  });
  observerResult = await observer.analyzeTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  const saved = await advisoryStore.readForTaskAttempt({ taskRef: TASK_REF, attempt: ATTEMPT });
  savedJevArtifact = saved.artifacts[0]?.artifact;
  taskSnapshotAfterJev = await taskStore.read();

  // Values and field names mirror the Flux Point hook row observed in the
  // pinned upstream attest.py source. All execution values below are synthetic.
  gateManifest = {
    version: 1,
    gates: { harness: "scripts/harness.sh --full" }
  };
  const manifestSha256 = digestBytes(Buffer.from(stableStringify(gateManifest), "utf8"));
  launch = {
    since: LAUNCH_AT,
    nonce: "pa04-run-20261214-001",
    manifestSha256
  };
  fluxPointRow = {
    attestId: "att_0123456789ab",
    gate: "harness",
    command: "scripts/harness.sh --full",
    commandSha: hashBytes(Buffer.from("scripts/harness.sh --full", "utf8")),
    exit: 0,
    logSha256: digestBytes(Buffer.from("synthetic-fluxpoint-harness-log", "utf8")),
    headSha: "0123456789abcdef0123456789abcdef01234567",
    treeSha: digestBytes(Buffer.from("synthetic-clean-working-tree", "utf8")),
    treeOid: "89abcdef0123456789abcdef0123456789abcdef",
    tree: "C:\\fixture\\worktree",
    manifestSha256,
    dirty: false,
    dirtyPaths: [],
    when: GATE_AT,
    sessionId: "fixture-session-001",
    agent: "fixture-agent",
    witness: "hook",
    nonce: launch.nonce
  };

  const fluxPointEvidenceDigest = hashBytes(Buffer.from(stableStringify(fluxPointRow), "utf8"));
  statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{
      name: "deliverables/pa04-fixture-output.txt",
      digest: { sha256: hashBytes(OUTPUT_BYTES) }
    }],
    predicateType: "https://cormia.example.invalid/attestations/work-completion-candidate/v0.1",
    predicate: {
      taskRef: TASK_REF,
      attempt: ATTEMPT,
      taskManifestDigest: { sha256: taskManifestDigest.slice(7) },
      evidenceRefs: [
        {
          kind: "jev-advisory",
          artifactRef: observerResult.artifactRef,
          digest: { sha256: observerResult.artifactDigest.slice(7) },
          status: observerResult.status
        },
        {
          kind: "fluxpoint-execution",
          repository: "Flux-Point-Studios/fluxpoint-plugins",
          sourceCommit: "02cbdacc11912dc1d277b06282aabde5b621fd59",
          gate: fluxPointRow.gate,
          witness: fluxPointRow.witness,
          attestId: fluxPointRow.attestId,
          exit: fluxPointRow.exit,
          headSha: fluxPointRow.headSha,
          treeSha: fluxPointRow.treeSha,
          manifestSha256: fluxPointRow.manifestSha256,
          nonce: fluxPointRow.nonce,
          evidenceDigest: { sha256: fluxPointEvidenceDigest }
        }
      ],
      trustAssessment: {
        jev: "advisory-only",
        fluxpoint: "local-hook-observation",
        limitations: [
          "This fixture uses a synthetic upstream-shaped Flux Point row; no live Flux Point hook ran.",
          "The local attestation log is writable by the local executor and is not a containment boundary.",
          "The DSSE signer authenticates this assembled candidate, not the truth or provenance of its source records."
        ]
      },
      acceptance: {
        decision: "not-issued",
        reasonCode: "INDEPENDENT_TASK_VERIFIER_AND_TRUSTED_EXECUTION_SOURCE_NOT_QUALIFIED"
      }
    }
  };
  assemblerKeys = generateKeyPairSync("ed25519");
  envelope = createEnvelope(
    statement,
    "cormia:evidence-assembler:key-pa04-fixture",
    assemblerKeys.privateKey
  );
} finally {
  // Keep the temp directory alive until assertions below have consumed the
  // store snapshots, then clean it at the end of the fixture.
}

await check("real Project Task Store records task, worker, attempt and completion", async () =>
  taskSnapshotBeforeJev.tasks[0].taskRef === TASK_REF &&
  taskSnapshotBeforeJev.tasks[0].workerRef === "worker:cormia-pa04-fixture" &&
  taskSnapshotBeforeJev.tasks[0].attempt === ATTEMPT &&
  taskSnapshotBeforeJev.tasks[0].state === "completed");
await check("real JEV observer returns advisory_only for the same task and attempt", async () =>
  observerResult.status === "advisory_only" &&
  observerResult.taskRef === TASK_REF && observerResult.attempt === ATTEMPT);
await check("real advisory store read-back matches observer artifact digest", async () =>
  savedJevArtifact.status === "advisory_only" &&
  savedJevArtifact.artifactRef === observerResult.artifactRef &&
  digestObject(savedJevArtifact) === observerResult.artifactDigest);
await check("JEV report retains explicit non-conclusion and bounded evidence index", async () =>
  savedJevArtifact.report.nonConclusions.length === 1 &&
  savedJevArtifact.evidenceIndex.length === 1);
await check("JEV store does not retain the sanitized-away raw sentinel", async () =>
  !JSON.stringify(savedJevArtifact).includes("do-not-export-this-raw-value"));
await check("JEV advisory analysis does not mutate Project Task Store state", async () =>
  stableStringify(taskSnapshotBeforeJev) === stableStringify(taskSnapshotAfterJev));
await check("Flux Point record uses the pinned upstream hook witness field set", async () =>
  ["attestId", "gate", "command", "commandSha", "exit", "logSha256", "headSha",
   "treeSha", "treeOid", "manifestSha256", "dirty", "dirtyPaths", "when",
   "sessionId", "agent", "witness", "nonce"].every(key => Object.hasOwn(fluxPointRow, key)));
await check("Flux Point command, gate, manifest digest and current launch nonce bind", async () =>
  verifyFluxPointHookRecord(fluxPointRow, launch, gateManifest));
await check("Flux Point witness timestamp is after the launch stamp", async () =>
  Date.parse(fluxPointRow.when) >= Date.parse(launch.since));
await check("Stop-hook WORK Evidence row is not promoted into graph execution attestation", async () => {
  const loopRow = { when: GATE_AT, source: "gate", outcome: "PASS", claim: "harness passed", proof: "tree digest" };
  return !verifyFluxPointHookRecord(loopRow, launch, gateManifest);
});
await check("wrong launch nonce is rejected", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.nonce = "another-run";
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("pre-launch or stale execution is rejected", async () => {
  const stale = structuredClone(fluxPointRow);
  stale.when = "2026-12-14T09:59:59.000Z";
  return verifyFluxPointHookRecord(stale, launch, gateManifest);
}, false);
await check("gate command substitution is rejected", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.command = "scripts/harness.sh --full || true";
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("manifest substitution is rejected", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.manifestSha256 = digestBytes(Buffer.from("different-manifest", "utf8"));
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("a red exit cannot be labelled as a passing execution", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.exit = 1;
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("dirty source tree is not accepted as a clean gate observation", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.dirty = true;
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("missing attestId is refused", async () => {
  const wrong = structuredClone(fluxPointRow);
  delete wrong.attestId;
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("malformed log digest is refused", async () => {
  const wrong = structuredClone(fluxPointRow);
  wrong.logSha256 = "not-a-digest";
  return verifyFluxPointHookRecord(wrong, launch, gateManifest);
}, false);
await check("JEV and Flux Point references bind the same taskRef and attempt", async () =>
  verifyCandidateCrossBinding(statement, savedJevArtifact, fluxPointRow));
await check("in-toto subject digest binds the immutable fixture output bytes", async () =>
  statement.subject.length === 1 && statement.subject[0].digest.sha256 === hashBytes(OUTPUT_BYTES));
await check("one Flux Point attestation cannot be consumed by two proof nodes", async () => {
  const used = new Set();
  return consumeAttestationOnce(fluxPointRow.attestId, used) &&
    !consumeAttestationOnce(fluxPointRow.attestId, used);
});
await check("task or attempt substitution is rejected", async () => {
  const wrong = structuredClone(statement);
  wrong.predicate.attempt = ATTEMPT + 1;
  return verifyCandidateCrossBinding(wrong, savedJevArtifact, fluxPointRow);
}, false);
await check("DSSE verifies the exact in-toto payload under an external assembler-key policy", async () =>
  verifyEnvelope(
    envelope,
    "cormia:evidence-assembler:key-pa04-fixture",
    new Map([["cormia:evidence-assembler:key-pa04-fixture", assemblerKeys.publicKey]])
  ));
await check("DSSE keyid alone cannot select a trusted verifier role", async () =>
  !verifyEnvelope(
    envelope,
    "cormia:task-verifier:key-pa04-fixture",
    new Map([["cormia:evidence-assembler:key-pa04-fixture", assemblerKeys.publicKey]])
  ));
await check("tampered DSSE payload type is rejected", async () => {
  const wrong = structuredClone(envelope);
  wrong.payloadType = "application/json";
  return verifyEnvelope(
    wrong,
    "cormia:evidence-assembler:key-pa04-fixture",
    new Map([["cormia:evidence-assembler:key-pa04-fixture", assemblerKeys.publicKey]])
  );
}, false);
await check("tampered DSSE signature is rejected", async () => {
  const wrong = structuredClone(envelope);
  wrong.signatures[0].sig = Buffer.alloc(64, 7).toString("base64");
  return verifyEnvelope(
    wrong,
    "cormia:evidence-assembler:key-pa04-fixture",
    new Map([["cormia:evidence-assembler:key-pa04-fixture", assemblerKeys.publicKey]])
  );
}, false);
await check("candidate never issues Work Completion acceptance", async () =>
  statement.predicate.acceptance.decision === "not-issued" &&
  savedJevArtifact.status === "advisory_only");
await check("candidate labels Flux Point evidence as local-hook observation, not independent CI", async () =>
  statement.predicate.trustAssessment.fluxpoint === "local-hook-observation" &&
  statement.predicate.trustAssessment.limitations.length === 3);

const result = {
  fixture: "PA-04 JEV / Flux Point evidence cross-binding",
  contract: "research-only compatibility fixture; no runtime or schema adoption",
  passed,
  total: results.length,
  taskRef: TASK_REF,
  attempt: ATTEMPT,
  jevArtifactRef: observerResult?.artifactRef ?? null,
  jevArtifactDigest: observerResult?.artifactDigest ?? null,
  fluxPointWitness: fluxPointRow?.witness ?? null,
  fluxPointAttestId: fluxPointRow?.attestId ?? null,
  acceptance: statement?.predicate?.acceptance?.decision ?? "not-issued",
  results
};
console.log(JSON.stringify(result, null, 2));
await rm(tempDir, { recursive: true, force: true });
if (results.some(item => item.result !== "PASS")) process.exitCode = 1;
