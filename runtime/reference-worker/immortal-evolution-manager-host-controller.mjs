import path from "node:path";
import { createHash } from "node:crypto";
import { EVOLUTION_SOURCE_FILES } from "./immortal-evolution-manager-adapter.mjs";

const RUN_ID_PATTERN = /^EVOL-[0-9]{14}-[0-9a-f]{8}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SOURCE_SET = new Set(EVOLUTION_SOURCE_FILES);
const SOURCE_MAP_SPEC = Object.freeze([
  ["evolution-manager.mjs", "implementation"],
  ["evolution-manager.test.mjs", "baseline-test:self-improvement.test.mjs"],
  ["resource-manager.mjs", "implementation"],
  ["resource-manager.test.mjs", "baseline-test:self-improvement.test.mjs"]
]);
const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
const SOURCE_MAP_DIGEST = sha256(JSON.stringify({
  schema: "cormia-evolution-source-map-v1",
  entries: SOURCE_MAP_SPEC
}));

export const EVOLUTION_EVALUATION_PROFILE = Object.freeze({
  id: "cormia-evolution-evaluation-v1",
  sourceMapDigest: SOURCE_MAP_DIGEST,
  testProfileId: "evolution-candidate-node22-no-network-readonly-v1",
  image: "node:22-alpine",
  network: "none",
  workspaceMount: "candidate-only-read-only"
});

function assertRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) throw new Error("Invalid evolution run ID.");
}

function assertFixedSourceMap(manager) {
  if (!manager || typeof manager.workspaceRoot !== "string" || !path.isAbsolute(manager.workspaceRoot)) {
    throw new Error("Evolution manager workspaceRoot must be absolute.");
  }
  if (!manager.sourceFiles || typeof manager.sourceFiles !== "object" || Array.isArray(manager.sourceFiles)) {
    throw new Error("Evolution manager sourceFiles must be an explicit map.");
  }
  const root = path.join(path.resolve(manager.workspaceRoot), "self-improvement");
  const expected = {
    "resource-manager.mjs": path.join(root, "resource-manager.mjs"),
    "evolution-manager.mjs": path.join(root, "evolution-manager.mjs"),
    "resource-manager.test.mjs": path.join(root, "self-improvement.test.mjs"),
    "evolution-manager.test.mjs": path.join(root, "self-improvement.test.mjs")
  };
  if (JSON.stringify(Object.keys(manager.sourceFiles).sort()) !== JSON.stringify(Object.keys(expected).sort())) {
    throw new Error("Evolution source map does not match the fixed four-entry profile.");
  }
  for (const [name, expectedPath] of Object.entries(expected)) {
    if (path.resolve(manager.sourceFiles[name]) !== path.resolve(expectedPath)) {
      throw new Error("Evolution source path is outside the fixed self-improvement allowlist: " + name);
    }
  }
}

function requireHostManager(manager) {
  assertFixedSourceMap(manager);
  for (const name of ["list", "readCandidate", "evaluateIfCandidateSnapshot"]) {
    if (typeof manager[name] !== "function") {
      throw new TypeError("Evolution host controller requires manager." + name + "(); legacy evaluate() is not accepted.");
    }
  }
}

function assertReceiptWindow(receipt, label) {
  const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  if (typeof receipt.startedAt !== "string" || !isoUtc.test(receipt.startedAt) ||
      typeof receipt.finishedAt !== "string" || !isoUtc.test(receipt.finishedAt)) {
    throw new Error(label + " receipt must include UTC startedAt and finishedAt timestamps.");
  }
  const start = Date.parse(receipt.startedAt);
  const end = Date.parse(receipt.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error(label + " receipt has an invalid time window.");
  }
}

function assertReceiptIdentity(receipt, label, runId) {
  if (!receipt || typeof receipt !== "object" || receipt.tool !== label || receipt.ok !== true) {
    throw new Error(label + " receipt must be a successful host receipt.");
  }
  if (receipt.runId !== runId || receipt.sourceMapDigest !== SOURCE_MAP_DIGEST) {
    throw new Error(label + " receipt is bound to a different run or source map.");
  }
  for (const field of ["receiptId", "runnerId", "jobId"]) {
    if (typeof receipt[field] !== "string" || !receipt[field].trim() || receipt[field].length > 200) {
      throw new Error(label + " receipt must include a bounded " + field + ".");
    }
  }
  assertReceiptWindow(receipt, label);
}

export function computeEvolutionCandidateDigest(runId, files) {
  assertRunId(runId);
  if (!Array.isArray(files) || files.length !== EVOLUTION_SOURCE_FILES.length) {
    throw new Error("Candidate snapshot must contain exactly the two implementation files.");
  }
  const seen = new Set();
  const normalized = files.map(file => {
    if (!file || typeof file.path !== "string" || !SOURCE_SET.has(file.path) || seen.has(file.path)) {
      throw new Error("Candidate snapshot paths must be the exact two implementation files, without duplicates.");
    }
    if (!SHA256_PATTERN.test(String(file.sha256 ?? ""))) throw new Error("Candidate snapshot contains an invalid SHA-256 digest.");
    seen.add(file.path);
    return { path: file.path, sha256: file.sha256 };
  }).sort((a, b) => a.path.localeCompare(b.path));
  if (EVOLUTION_SOURCE_FILES.some(name => !seen.has(name))) throw new Error("Candidate snapshot is missing an implementation file.");
  return sha256(JSON.stringify({
    schema: "cormia-evolution-candidate-snapshot-v1",
    runId,
    sourceMapDigest: SOURCE_MAP_DIGEST,
    files: normalized
  }));
}

/** Host-only controller. Never register this module or function as a model tool. */
export async function evaluateEvolutionRunFromTrustedHost(
  manager,
  runId,
  { workspaceVerify, workspaceTest, benchmark = null, capabilityEvidence = null } = {}
) {
  requireHostManager(manager);
  assertRunId(runId);
  const run = (await manager.list()).find(item => item?.id === runId);
  if (!run || run.status !== "candidate_open") throw new Error("Evolution run is missing, corrupt, or not open for evaluation.");

  assertReceiptIdentity(workspaceVerify, "workspace_verify", runId);
  assertReceiptIdentity(workspaceTest, "workspace_test", runId);
  if (workspaceVerify.receiptId === workspaceTest.receiptId) {
    throw new Error("Syntax and test evidence must use distinct receipt IDs.");
  }

  const verifyFiles = workspaceVerify.files;
  if (!Array.isArray(verifyFiles) || verifyFiles.length !== EVOLUTION_SOURCE_FILES.length) {
    throw new Error("workspace_verify must contain exactly the two implementation files.");
  }
  const seenPaths = new Set();
  for (const item of verifyFiles) {
    if (!item || typeof item.path !== "string" || !SOURCE_SET.has(item.path) || seenPaths.has(item.path)) {
      throw new Error("workspace_verify paths must be the exact two implementation files, without duplicates.");
    }
    if (item.ok !== true || !SHA256_PATTERN.test(String(item.sha256 ?? ""))) {
      throw new Error("workspace_verify contains an unsuccessful file or invalid SHA-256 digest.");
    }
    seenPaths.add(item.path);
  }

  const snapshotFiles = [];
  for (const sourcePath of EVOLUTION_SOURCE_FILES) {
    const evidenceFile = verifyFiles.find(item => item.path === sourcePath);
    if (!evidenceFile) throw new Error("workspace_verify is missing " + sourcePath + ".");
    const current = await manager.readCandidate(runId, sourcePath);
    if (!current || (current.runId !== undefined && current.runId !== runId) ||
        (current.path !== undefined && current.path !== sourcePath) ||
        !SHA256_PATTERN.test(String(current.sha256 ?? "")) || current.sha256 !== evidenceFile.sha256) {
      throw new Error("workspace_verify SHA does not match the current candidate snapshot: " + sourcePath);
    }
    snapshotFiles.push({ path: sourcePath, sha256: current.sha256 });
  }

  const candidateDigest = computeEvolutionCandidateDigest(runId, snapshotFiles);
  if (workspaceVerify.candidateDigest !== candidateDigest ||
      workspaceTest.candidateDigest !== candidateDigest ||
      workspaceTest.sourceMapDigest !== SOURCE_MAP_DIGEST) {
    throw new Error("Syntax and test receipts are not bound to the same current candidate snapshot.");
  }

  if (workspaceTest.testProfileId !== EVOLUTION_EVALUATION_PROFILE.testProfileId ||
      workspaceTest.image !== EVOLUTION_EVALUATION_PROFILE.image ||
      !IMAGE_DIGEST_PATTERN.test(String(workspaceTest.imageDigest ?? "")) ||
      workspaceTest.network !== EVOLUTION_EVALUATION_PROFILE.network ||
      workspaceTest.workspaceMount !== EVOLUTION_EVALUATION_PROFILE.workspaceMount ||
      workspaceTest.readOnly !== true || workspaceTest.mountDigest !== candidateDigest ||
      workspaceTest.exitCode !== 0 || workspaceTest.timedOut !== false) {
    throw new Error("workspace_test receipt does not match the fixed candidate-only, read-only, no-network profile.");
  }

  const stillOpen = (await manager.list()).find(item => item?.id === runId);
  if (!stillOpen || stillOpen.status !== "candidate_open") {
    throw new Error("Evolution run changed state before evaluation; refusing stale evidence.");
  }
  const candidateSnapshot = {
    schema: "cormia-evolution-candidate-snapshot-v1",
    runId,
    sourceMapDigest: SOURCE_MAP_DIGEST,
    candidateDigest,
    files: snapshotFiles
  };
  // This is the only permitted evaluation path. The manager must compare the
  // expected digest and transition the run while holding the same exclusive
  // per-run lock used by writeCandidate/patchCandidate. Never fall back to
  // the legacy read-then-evaluate sequence.
  const committed = await manager.evaluateIfCandidateSnapshot(runId, {
    expectedCandidateDigest: candidateDigest,
    candidateSnapshot,
    evidence: {
      workspaceVerify,
      workspaceTest,
      benchmark,
      capabilityEvidence,
      evaluationProfileId: EVOLUTION_EVALUATION_PROFILE.id
    }
  });

  if (!committed || committed.runId !== runId ||
      committed.candidateDigest !== candidateDigest ||
      !committed.evaluation || typeof committed.evaluation !== "object") {
    throw new Error("Host manager did not confirm an atomic evaluation for the exact candidate snapshot.");
  }

  return committed.evaluation;
}
