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
const sourceFiles = {
  "resource-manager.mjs": "/workspace/self-improvement/resource-manager.mjs",
  "evolution-manager.mjs": "/workspace/self-improvement/evolution-manager.mjs",
  "resource-manager.test.mjs": "/workspace/self-improvement/self-improvement.test.mjs",
  "evolution-manager.test.mjs": "/workspace/self-improvement/self-improvement.test.mjs"
};
const seed = {
  "resource-manager.mjs": "export const a = 1;\n",
  "evolution-manager.mjs": "export const b = 2;\n"
};
const sha = value => createHash("sha256").update(value, "utf8").digest("hex");

function fakeManager() {
  const state = { status: "candidate_open", files: { ...seed }, evaluated: [] };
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
    async evaluate(id, evidence) {
      state.evaluated.push({ id, evidence });
      return { eligibleForHumanReview: true };
    }
  };
}

async function validEvidence(manager) {
  const files = [];
  for (const path of EVOLUTION_SOURCE_FILES) {
    const current = await manager.readCandidate(runId, path);
    files.push({ path, ok: true, sha256: current.sha256 });
  }
  const candidateDigest = computeEvolutionCandidateDigest(runId, files);
  const common = {
    runId,
    sourceMapDigest: EVOLUTION_EVALUATION_PROFILE.sourceMapDigest,
    candidateDigest,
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
      imageDigest: "sha256:" + "c".repeat(64),
      network: EVOLUTION_EVALUATION_PROFILE.network,
      workspaceMount: EVOLUTION_EVALUATION_PROFILE.workspaceMount,
      readOnly: true,
      mountDigest: candidateDigest,
      exitCode: 0,
      timedOut: false
    }
  };
}

test("accepts only receipts bound to the exact current candidate snapshot", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  const result = await evaluateEvolutionRunFromTrustedHost(manager, runId, evidence);
  assert.equal(result.eligibleForHumanReview, true);
  assert.equal(manager.state.evaluated.length, 1);
  assert.equal(manager.state.evaluated[0].evidence.candidateSnapshot.candidateDigest, evidence.workspaceTest.candidateDigest);
});

test("rejects duplicate paths even when file count is two", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files[1] = { ...evidence.workspaceVerify.files[0] };
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /without duplicates/);
});

test("rejects missing and extra verification paths", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files.pop();
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /exactly the two/);
  const other = await validEvidence(manager);
  other.workspaceVerify.files[1] = { ...other.workspaceVerify.files[1], path: "unexpected.mjs" };
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, other), /without duplicates/);
});

test("rejects stale hashes and a candidate changed after evidence creation", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.files[0].sha256 = "a".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /does not match the current candidate/);
  const other = await validEvidence(manager);
  manager.state.files["resource-manager.mjs"] += "// changed\n";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, other), /does not match the current candidate/);
});

test("rejects receipts bound to another run or source map", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceVerify.runId = "EVOL-20261102143000-deadbeef";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /different run or source map/);
  const other = await validEvidence(manager);
  other.workspaceTest.sourceMapDigest = "0".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, other), /different run or source map/);
});

test("rejects mismatched candidate digests between syntax, test and live candidate", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.candidateDigest = "0".repeat(64);
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /same current candidate snapshot/);
});

test("requires candidate-only read-only no-network profile and an image digest", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.network = "bridge";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /fixed candidate-only/);
  const other = await validEvidence(manager);
  other.workspaceTest.imageDigest = "node:22-alpine";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, other), /fixed candidate-only/);
});

test("rejects invalid receipt identities or time windows", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  evidence.workspaceTest.runnerId = "";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /runnerId/);
  const other = await validEvidence(manager);
  other.workspaceVerify.finishedAt = "2026-12-05T06:59:59.000Z";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, other), /invalid time window/);
});

test("refuses evaluation after a run is closed", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.state.status = "eligible_for_human_review";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /not open for evaluation/);
});

test("rejects a redirected source map", async () => {
  const manager = fakeManager();
  const evidence = await validEvidence(manager);
  manager.sourceFiles["resource-manager.mjs"] = "/workspace/elsewhere/resource-manager.mjs";
  await assert.rejects(() => evaluateEvolutionRunFromTrustedHost(manager, runId, evidence), /outside the fixed/);
});
