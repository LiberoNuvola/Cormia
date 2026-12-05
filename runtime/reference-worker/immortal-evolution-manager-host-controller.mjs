import path from "node:path";
import { createHash } from "node:crypto";
import { EVOLUTION_SOURCE_FILES } from "./immortal-evolution-manager-adapter.mjs";

const RUN_ID_PATTERN = /^EVOL-[0-9]{14}-[0-9a-f]{8}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SNAPSHOT_SCHEMA = "cormia-evolution-candidate-snapshot-v2";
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
  for (const name of ["list", "readCandidateSnapshot", "evaluateIfCandidateSnapshot"]) {
    if (typeof manager[name] !== "function") {
      throw new TypeError("Evolution host controller requires manager." + name + "(); legacy evaluate() is not accepted.");
    }
  }
}

function normalizeSnapshotFiles(files) {
  if (!Array.isArray(files) || files.length < EVOLUTION_SOURCE_FILES.length) {
    throw new Error("Candidate snapshot must contain every candidate file and both implementation modules.");
  }
  const seen = new Set();
  const normalized = files.map(file => {
    if (!file || typeof file.path !== "string" || !file.path ||
        file.path.includes("\\") || path.posix.isAbsolute(file.path) ||
        file.path.split("/").some(part => !part || part === "." || part === "..") ||
        seen.has(file.path) || !Number.isInteger(file.bytes) || file.bytes < 0 ||
        !SHA256_PATTERN.test(String(file.sha256 ?? ""))) {
      throw new Error("Candidate snapshot contains an invalid, duplicate or unsafe file entry.");
    }
    seen.add(file.path);
    return { path: file.path, bytes: file.bytes, sha256: file.sha256 };
  }).sort((a, b) => a.path.localeCompare(b.path));
  if (EVOLUTION_SOURCE_FILES.some(name => !seen.has(name))) {
    throw new Error("Candidate snapshot is missing an implementation module.");
  }
  return normalized;
}

export function computeEvolutionCandidateDigest(runId, sourceMapDigest, files) {
  assertRunId(runId);
  if (!SHA256_PATTERN.test(String(sourceMapDigest ?? ""))) {
    throw new Error("Candidate snapshot source-map digest is invalid.");
  }
  const normalized = normalizeSnapshotFiles(files);
  return sha256(JSON.stringify({
    schema: SNAPSHOT_SCHEMA,
    runId,
    sourceMapDigest,
    files: normalized
  }));
}

function assertHostSnapshot(snapshot, runId) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.schema !== SNAPSHOT_SCHEMA ||
      snapshot.runId !== runId || snapshot.sourceMapDigest !== SOURCE_MAP_DIGEST) {
    throw new Error("Host manager returned a snapshot with the wrong schema, run or source map.");
  }
  const files = normalizeSnapshotFiles(snapshot.files);
  const digest = computeEvolutionCandidateDigest(runId, SOURCE_MAP_DIGEST, files);
  if (snapshot.candidateDigest !== digest) {
    throw new Error("Host manager returned a candidate digest inconsistent with its full file manifest.");
  }
  return {
    schema: SNAPSHOT_SCHEMA,
    runId,
    sourceMapDigest: SOURCE_MAP_DIGEST,
    candidateDigest: digest,
    files
  };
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

  // Read the complete candidate tree through a host-only manager API. The
  // digest includes baseline files and candidate-authored tests as well as
  // implementation files, because the isolated runner mounts that whole tree.
  const candidateSnapshot = assertHostSnapshot(await manager.readCandidateSnapshot(runId), runId);
  const snapshotByPath = new Map(candidateSnapshot.files.map(item => [item.path, item]));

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
    const snapshotFile = snapshotByPath.get(item.path);
    if (!snapshotFile || snapshotFile.sha256 !== item.sha256) {
      throw new Error("workspace_verify SHA does not match the full current candidate snapshot: " + item.path);
    }
    seenPaths.add(item.path);
  }
  if (EVOLUTION_SOURCE_FILES.some(name => !seenPaths.has(name))) {
    throw new Error("workspace_verify is missing an implementation file.");
  }

  if (workspaceVerify.candidateDigest !== candidateSnapshot.candidateDigest ||
      workspaceTest.candidateDigest !== candidateSnapshot.candidateDigest ||
      workspaceTest.sourceMapDigest !== SOURCE_MAP_DIGEST) {
    throw new Error("Syntax and test receipts are not bound to the same full candidate tree.");
  }

  if (workspaceTest.testProfileId !== EVOLUTION_EVALUATION_PROFILE.testProfileId ||
      workspaceTest.image !== EVOLUTION_EVALUATION_PROFILE.image ||
      !IMAGE_DIGEST_PATTERN.test(String(workspaceTest.imageDigest ?? "")) ||
      workspaceTest.network !== EVOLUTION_EVALUATION_PROFILE.network ||
      workspaceTest.workspaceMount !== EVOLUTION_EVALUATION_PROFILE.workspaceMount ||
      workspaceTest.readOnly !== true || workspaceTest.mountDigest !== candidateSnapshot.candidateDigest ||
      workspaceTest.exitCode !== 0 || workspaceTest.timedOut !== false) {
    throw new Error("workspace_test receipt does not match the fixed candidate-only, read-only, no-network profile.");
  }

  const stillOpen = (await manager.list()).find(item => item?.id === runId);
  if (!stillOpen || stillOpen.status !== "candidate_open") {
    throw new Error("Evolution run changed state before evaluation; refusing stale evidence.");
  }
  // This is the only permitted evaluation path. The manager must compare the
  // expected digest and transition the run while holding the same exclusive
  // per-run lock used by writeCandidate/patchCandidate. Never fall back to
  // the legacy read-then-evaluate sequence.
  const committed = await manager.evaluateIfCandidateSnapshot(runId, {
    expectedCandidateDigest: candidateSnapshot.candidateDigest,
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
      committed.candidateDigest !== candidateSnapshot.candidateDigest ||
      !committed.evaluation || typeof committed.evaluation !== "object") {
    throw new Error("Host manager did not confirm an atomic evaluation for the exact candidate snapshot.");
  }

  return committed.evaluation;
}
