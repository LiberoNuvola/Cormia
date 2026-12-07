import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  computeEvolutionCandidateDigest,
  evaluateEvolutionRunFromTrustedHost,
  EVOLUTION_EVALUATION_PROFILE
} from "./immortal-evolution-manager-host-controller.mjs";
import { EVOLUTION_SOURCE_FILES } from "./immortal-evolution-manager-adapter.mjs";

const runId = "EVOL-20261102143000-a1b2c3d4";
const EXPECTED_IMAGE_DIGEST = "sha256:" + "c".repeat(64);
const sourceFiles = {
  "resource-manager.mjs": "/workspace/self-improvement/resource-manager.mjs",
  "evolution-manager.mjs": "/workspace/self-improvement/evolution-manager.mjs",
  "resource-manager.test.mjs": "/workspace/self-improvement/self-improvement.test.mjs",
  "evolution-manager.test.mjs": "/workspace/self-improvement/self-improvement.test.mjs"
};
const seed = {
  "resource-manager.mjs": "export const a = 1;\n",
  "evolution-manager.mjs": "export const b = 2;\n",
  "resource-manager.test.mjs": "export const resourceBaseline = true;\n",
  "evolution-manager.test.mjs": "export const evolutionBaseline = true;\n",
  "candidate-evolution.test.mjs": "export const candidateTestVersion = 1;\n"
};
const sha = value => createHash("sha256").update(value, "utf8").digest("hex");

function fakeManager() {
  const state = {
    status: "candidate_open",
    files: { ...seed },
    evaluated: [],
    atomicCalls: [],
    legacyEvaluateCalls: 0,
    beforeAtomicEvaluate: null
  };
  return {
    workspaceRoot: "/workspace",
    sourceFiles: { ...sourceFiles },
    state,
    async list() { return [{ id: runId, status: state.status }]; },
    async readCandidate(id, file) {
      assert.equal(id, runId);
      const content = state.files[file];
      if (content === undefined) throw new Error("missing file");
      return { runId: id, path: file, content, sha256: sha(content), bytes: Buffer.byteLength(content) };
    },
    async readCandidateSnapshot(id) {
      assert.equal(id, runId);
      const files = Object.entries(state.files).map(([path, content]) => ({
        path,
        bytes: Buffer.byteLength(content),
        sha256: sha(content)
      })).sort((a, b) => a.path.localeCompare(b.path));
      return {
        schema: "cormia-evolution-candidate-snapshot-v2",
        runId: id,
        sourceMapDigest: EVOLUTION_EVALUATION_PROFILE.sourceMapDigest,
        candidateDigest: computeEvolutionCandidateDigest(
          id,
          EVOLUTION_EVALUATION_PROFILE.sourceMapDigest,
          files
        ),
        files
      };
    },
    // Legacy method is deliberately present so tests can prove it is never used.
    async evaluate() {
      state.legacyEvaluateCalls += 1;
      throw new Error("legacy evaluate must not be used");
    },
    // Test double for the required host-side compare-and-set transaction.
    // The production implementation must run this whole check/transition
    // under the same exclusive per-run lock as every candidate mutator.
    async evaluateIfCandidateSnapshot(id, { expectedCandidateDigest, candidateSnapshot, evidence }) {
      assert.equal(id, runId);
      if (state.beforeAtomicEvaluate) {
        const hook = state.beforeAtomicEvaluate;
        state.beforeAtomicEvaluate = null;
        await hook();
      }
      if (state.status !== "candidate_open") {
        throw new Error("run is no longer candidate_open");
      }
      const actualFiles = Object.entries(state.files).map(([path, content]) => ({
        path,
        bytes: Buffer.byteLength(content),
        sha256: sha(content)
      })).sort((a, b) => a.path.localeCompare(b.path));
      const actualDigest = computeEvolutionCandidateDigest(
        id,
        EVOLUTION_EVALUATION_PROFILE.sourceMapDigest,
        actualFiles
      );
      if (actualDigest !== expectedCandidateDigest ||
          candidateSnapshot?.candidateDigest !== actualDigest ||
          JSON.stringify(candidateSnapshot?.files) !== JSON.stringify(actualFiles)) {
        throw new Error("Candidate snapshot compare-and-set precondition failed.");
      }
      const evaluation = { eligibleForHumanReview: true };
      state.atomicCalls.push({ id, expectedCandidateDigest, candidateSnapshot, evidence });
      state.evaluated.push({ id, evidence: { ...evidence, candidateSnapshot } });
      return { runId: id, candidateDigest: actualDigest, evaluation };
    }
  };
}

async function validEvidence(manager) {
  const snapshot = await manager.readCandidateSnapshot(runId);
  const files = [];
  for (const path of EVOLUTION_SOURCE_FILES) {
    const item = snapshot.files.find(candidate => candidate.path === path);
    assert.ok(item, "missing implementation path " + path);
    files.push({ path, ok: true, sha256: item.sha256 });
  }
  const common = {
    runId,
    sourceMapDigest: EVOLUTION_EVALUATION_PROFILE.sourceMapDigest,
    candidateDigest: snapshot.candidateDigest,
    runnerId: "cormia-host-runner-01",
    jobId: "evolution-job-20261205-001",
    startedAt: "2026-12-05T07:00:00.000Z",
    finishedAt: "2026-12-05T07:00:03.000Z"
  };
  return {
    workspaceVerify: { tool: "workspace_verify", ok: true, ...common, receiptId: "syntax-receipt-01", files },
    workspaceTest: {
      tool: "workspace_test", ok: true, ...common, receiptId: "test-receipt-01",
      testProfileId: EVOLUTION_EVALUATION_PROFILE.testProfileId,
      image: EVOLUTION_EVALUATION_PROFILE.image,
      imageDigest: EXPECTED_IMAGE_DIGEST,
      network: EVOLUTION_EVALUATION_PROFILE.network,
      workspaceMount: EVOLUTION_EVALUATION_PROFILE.workspaceMount,
      readOnly: true,
      mountDigest: snapshot.candidateDigest,
      exitCode: 0,
      timedOut: false
    }
  };
}

test("commits evaluation through the atomic snapshot compare-and-set port", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  const result = await evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST });
  assert.equal(result.eligibleForHumanReview, true);
  assert.equal(manager.state.evaluated.length, 1);
  assert.equal(manager.state.atomicCalls.length, 1);
  assert.equal(manager.state.atomicCalls[0].expectedCandidateDigest, evidence.workspaceTest.candidateDigest);
  assert.equal(manager.state.evaluated[0].evidence.candidateSnapshot.candidateDigest, evidence.workspaceTest.candidateDigest);
  assert.equal(manager.state.legacyEvaluateCalls, 0);
});

test("fails closed when the manager exposes only the legacy evaluate method", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.readCandidateSnapshot = undefined;
  await assert.rejects(
    () => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }),
    /requires manager.readCandidateSnapshot/
  );
  assert.equal(manager.state.legacyEvaluateCalls, 0);
});

test("the manager compare-and-set rejects a candidate drift after controller pre-read", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.state.beforeAtomicEvaluate = async () => {
    manager.state.files["resource-manager.mjs"] += "// concurrent candidate drift\\n";
  };
  await assert.rejects(
    () => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }),
    /compare-and-set precondition failed/
  );
  assert.equal(manager.state.evaluated.length, 0);
  assert.equal(manager.state.atomicCalls.length, 0);
  assert.equal(manager.state.legacyEvaluateCalls, 0);
});


test("candidate test-only drift after controller pre-read is also rejected", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.state.beforeAtomicEvaluate = async () => {
    manager.state.files["candidate-evolution.test.mjs"] += "// test changed after Docker run\\n";
  };
  await assert.rejects(
    () => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }),
    /compare-and-set precondition failed/
  );
  assert.equal(manager.state.evaluated.length, 0);
  assert.equal(manager.state.atomicCalls.length, 0);
});

test("rejects duplicate paths even when file count is two", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files[1] = { ...evidence.workspaceVerify.files[0] };
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /without duplicates/);
});

test("rejects missing and extra verification paths", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files.pop();
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /exactly the two/);
  const other = await validEvidence(manager);
  other.workspaceVerify.files[1] = { ...other.workspaceVerify.files[1], path: "unexpected.mjs" };
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...other, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /without duplicates/);
});

test("rejects stale hashes and a candidate changed after evidence creation", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files[0].sha256 = "a".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /does not match the full current candidate snapshot/);
  const other = await validEvidence(manager);
  manager.state.files["resource-manager.mjs"] += "// changed\n";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...other, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /does not match the full current candidate snapshot/);
});

test("rejects receipts bound to another run or source map", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.runId = "EVOL-20261102143000-deadbeef";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /different run or source map/);
  const other = await validEvidence(manager);
  other.workspaceTest.sourceMapDigest = "0".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...other, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /different run or source map/);
});

test("rejects mismatched candidate digests between syntax, test and live candidate", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.candidateDigest = "0".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /same full candidate tree/);
});

test("requires candidate-only read-only no-network profile and an image digest", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.network = "bridge";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /fixed candidate-only/);
  const other = await validEvidence(manager);
  other.workspaceTest.imageDigest = "node:22-alpine";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...other, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /fixed candidate-only/);
  const validButUnapproved = await validEvidence(manager);
  validButUnapproved.workspaceTest.imageDigest = "sha256:" + "d".repeat(64);
  await assert.rejects(
    () => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...validButUnapproved, expectedImageDigest: EXPECTED_IMAGE_DIGEST }),
    /fixed candidate-only/
  );
});

test("rejects invalid receipt identities or time windows", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.runnerId = "";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /runnerId/);
  const other = await validEvidence(manager);
  other.workspaceVerify.finishedAt = "2026-12-05T06:59:59.000Z";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...other, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /invalid time window/);
});

test("refuses evaluation after a run is closed", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.state.status = "eligible_for_human_review";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /not open for evaluation/);
});

test("rejects a redirected source map", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.sourceFiles["resource-manager.mjs"] = "/workspace/elsewhere/resource-manager.mjs";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, { ...evidence, expectedImageDigest: EXPECTED_IMAGE_DIGEST }), /outside the fixed/);
});
