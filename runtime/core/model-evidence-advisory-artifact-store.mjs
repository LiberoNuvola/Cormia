/**
 * Separate append-only persistence for Model Evidence Observer advisory reports.
 * Independent from ProjectTaskStore and verifier evidence.
 */
import { createHash, randomUUID } from "node:crypto";
import { open, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

export const MODEL_EVIDENCE_ADVISORY_STORE_VERSION =
  "cormia.core.model-evidence-advisory-store/0.1";

const ARTIFACT_VERSION = "cormia.model-evidence-advisory-artifact/0.1";
const REPORT_VERSION = "cormia.model-evidence-analysis/0.1";
const RECORD_TYPE = "cormia.core.model-evidence-advisory-record";
const SCHEMA_VERSION = "0.1.0";
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const DEFAULT_LOCK_TIMEOUT_MS = 2500;
const LOCK_RETRY_MS = 20;
const MAX_EVIDENCE_ITEMS = 16;
const MAX_JOURNAL_RECORDS = 10_000;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_ARTIFACT_BYTES = MAX_RECORD_BYTES / 2;
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;

export class ModelEvidenceAdvisoryStoreError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ModelEvidenceAdvisoryStoreError";
    this.code = code;
  }
}

export class ModelEvidenceAdvisoryStoreCorruptionError extends ModelEvidenceAdvisoryStoreError {
  constructor(message, details = undefined) {
    super("ADVISORY_STORE_CORRUPT", message);
    this.name = "ModelEvidenceAdvisoryStoreCorruptionError";
    if (details !== undefined) this.details = details;
  }
}

export class ModelEvidenceAdvisoryStoreLockError extends ModelEvidenceAdvisoryStoreError {
  constructor() {
    super("ADVISORY_STORE_LOCKED",
      "Advisory store lock is held. A stale lock must be inspected and removed by the trusted host.");
    this.name = "ModelEvidenceAdvisoryStoreLockError";
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyDataKeys(value, required, optional = []) {
  if (!isPlainObject(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function isText(value, max = 512) {
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value && value.length <= max &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function isIsoTimestamp(value) {
  return isText(value, 64) && /^\d{4}-\d{2}-\d{2}T/.test(value) &&
    Number.isFinite(Date.parse(value));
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

function sha256(value) {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
}

function digestRecord(record) {
  const { recordDigest: _ignored, ...unsigned } = record;
  return sha256(stableStringify(unsigned));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function invalidArtifact(message) {
  throw new ModelEvidenceAdvisoryStoreError("ADVISORY_ARTIFACT_INVALID", message);
}

function validateRefs(value, knownRefs, { min = 1, max = knownRefs.size } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max ||
      value.some(ref => !isText(ref, 256) || !knownRefs.has(ref)) ||
      new Set(value).size !== value.length) {
    invalidArtifact("Advisory report contains invalid or unknown evidence references.");
  }
}

function validateNotes(value, knownRefs, label) {
  if (!Array.isArray(value) || value.length > 32) {
    invalidArtifact("Advisory report " + label + " must be a bounded array.");
  }
  for (const item of value) {
    if (!hasOnlyDataKeys(item, ["text", "evidenceRefs"]) || !isText(item.text, 4_000)) {
      invalidArtifact("Advisory report " + label + " contains an invalid note.");
    }
    validateRefs(item.evidenceRefs, knownRefs);
  }
}

function validateReport(value, knownRefs) {
  if (!hasOnlyDataKeys(value, [
    "contractVersion", "summary", "findings", "limitations",
    "openQuestions", "nextChecks", "nonConclusions"
  ]) || value.contractVersion !== REPORT_VERSION ||
      !hasOnlyDataKeys(value.summary, ["text", "evidenceRefs"]) ||
      !isText(value.summary.text, 4_000)) {
    invalidArtifact("Advisory report shape or contract version is invalid.");
  }
  validateRefs(value.summary.evidenceRefs, knownRefs);

  if (!Array.isArray(value.findings) || value.findings.length < 1 || value.findings.length > 32) {
    invalidArtifact("Advisory findings must be a non-empty bounded array.");
  }
  const findingIds = new Set();
  for (const finding of value.findings) {
    if (!hasOnlyDataKeys(finding, [
      "findingId", "classification", "statement", "evidenceRefs", "basis"
    ]) || !isText(finding.findingId, 64) || !ID_PATTERN.test(finding.findingId) ||
        findingIds.has(finding.findingId) ||
        !["observed", "inference", "unknown"].includes(finding.classification) ||
        !isText(finding.statement, 4_000) || !isText(finding.basis, 2_000)) {
      invalidArtifact("Advisory report contains an invalid finding.");
    }
    validateRefs(finding.evidenceRefs, knownRefs, {
      min: finding.classification === "unknown" ? 0 : 1
    });
    findingIds.add(finding.findingId);
  }

  validateNotes(value.limitations, knownRefs, "limitations");
  validateNotes(value.openQuestions, knownRefs, "openQuestions");
  validateNotes(value.nonConclusions, knownRefs, "nonConclusions");

  if (!Array.isArray(value.nextChecks) || value.nextChecks.length > 16) {
    invalidArtifact("Advisory nextChecks must be a bounded array.");
  }
  const checkIds = new Set();
  for (const check of value.nextChecks) {
    if (!hasOnlyDataKeys(check, ["checkId", "description", "requiredInputs"]) ||
        !isText(check.checkId, 64) || !ID_PATTERN.test(check.checkId) ||
        checkIds.has(check.checkId) || !isText(check.description, 2_000) ||
        !Array.isArray(check.requiredInputs) || check.requiredInputs.length > 8 ||
        check.requiredInputs.some(item => !isText(item, 512))) {
      invalidArtifact("Advisory report contains an invalid next check.");
    }
    checkIds.add(check.checkId);
  }
}

function validateArtifact(value) {
  const required = [
    "contractVersion", "artifactRef", "status", "taskRef", "attempt",
    "operatorRef", "consentRef", "requestedAt", "completedAt",
    "providerInstanceRef", "observedModelId", "evidenceSetDigest",
    "evidenceIndex", "responseDigest", "analysisDigest", "report"
  ];
  if (!hasOnlyDataKeys(value, required) || value.contractVersion !== ARTIFACT_VERSION ||
      !isText(value.artifactRef, 256) || !/^advisory:[A-Za-z0-9._:-]{1,240}$/.test(value.artifactRef) ||
      value.status !== "advisory_only" || !isText(value.taskRef, 256) ||
      !Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > 1_000_000 ||
      !isText(value.operatorRef, 512) || !isText(value.consentRef, 512) ||
      !isIsoTimestamp(value.requestedAt) || !isIsoTimestamp(value.completedAt) ||
      Date.parse(value.completedAt) < Date.parse(value.requestedAt) ||
      !isText(value.providerInstanceRef, 256) || !isText(value.observedModelId, 256) ||
      !DIGEST_PATTERN.test(value.evidenceSetDigest) ||
      !DIGEST_PATTERN.test(value.responseDigest) ||
      !DIGEST_PATTERN.test(value.analysisDigest) ||
      !Array.isArray(value.evidenceIndex) ||
      value.evidenceIndex.length < 1 || value.evidenceIndex.length > MAX_EVIDENCE_ITEMS) {
    invalidArtifact("Artifact identity, advisory status, bounds or digest fields are invalid.");
  }

  const evidenceRefs = new Set();
  const evidenceIndex = value.evidenceIndex.map(item => {
    if (!hasOnlyDataKeys(item, [
      "evidenceRef", "sourceRef", "observedAt", "contentDigest"
    ]) || !isText(item.evidenceRef, 256) || !isText(item.sourceRef, 512) ||
        !isIsoTimestamp(item.observedAt) || !DIGEST_PATTERN.test(item.contentDigest) ||
        evidenceRefs.has(item.evidenceRef)) {
      invalidArtifact("Artifact evidence index is invalid.");
    }
    evidenceRefs.add(item.evidenceRef);
    return {
      evidenceRef: item.evidenceRef,
      sourceRef: item.sourceRef,
      observedAt: item.observedAt,
      contentDigest: item.contentDigest
    };
  });

  if (sha256(stableStringify(evidenceIndex)) !== value.evidenceSetDigest) {
    invalidArtifact("Artifact evidence-set digest does not match its evidence index.");
  }
  validateReport(value.report, evidenceRefs);

  let normalized;
  try {
    normalized = JSON.parse(stableStringify(value));
  } catch {
    invalidArtifact("Artifact is not safely serializable JSON data.");
  }
  if (Buffer.byteLength(stableStringify(normalized), "utf8") > MAX_ARTIFACT_BYTES) {
    throw new ModelEvidenceAdvisoryStoreError("ADVISORY_ARTIFACT_TOO_LARGE");
  }
  return normalized;
}

function validateStoreRecord(record, expectedSequence, previousDigest) {
  if (!hasOnlyDataKeys(record, [
    "schemaVersion", "recordType", "sequence", "artifactRef",
    "artifactDigest", "artifact", "previousRecordDigest", "recordDigest"
  ]) || record.schemaVersion !== SCHEMA_VERSION ||
      record.recordType !== RECORD_TYPE || record.sequence !== expectedSequence ||
      !isText(record.artifactRef, 256) || !DIGEST_PATTERN.test(record.artifactDigest) ||
      record.previousRecordDigest !== previousDigest || !DIGEST_PATTERN.test(record.recordDigest) ||
      digestRecord(record) !== record.recordDigest) {
    throw new ModelEvidenceAdvisoryStoreCorruptionError(
      "Advisory journal record identity, sequence or digest chain is invalid.",
      { sequence: expectedSequence }
    );
  }

  let artifact;
  try {
    artifact = validateArtifact(record.artifact);
  } catch (error) {
    throw new ModelEvidenceAdvisoryStoreCorruptionError(
      "Advisory journal contains an invalid artifact.",
      { sequence: expectedSequence, code: error?.code ?? "ADVISORY_ARTIFACT_INVALID" }
    );
  }
  if (record.artifactRef !== artifact.artifactRef ||
      record.artifactDigest !== sha256(stableStringify(artifact))) {
    throw new ModelEvidenceAdvisoryStoreCorruptionError(
      "Advisory journal artifact reference or digest does not match its payload.",
      { sequence: expectedSequence }
    );
  }
  return record;
}

async function syncDirectoryBestEffort(directoryPath) {
  let handle;
  try {
    handle = await open(directoryPath, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "EPERM", "EISDIR", "ENOTSUP", "EACCES"].includes(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function ensureJournalDirectory(journalPath) {
  await mkdir(path.dirname(journalPath), { recursive: true });
}

async function assertSafeJournalFile(journalPath) {
  try {
    const info = await lstat(journalPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new ModelEvidenceAdvisoryStoreError(
        "ADVISORY_STORE_UNSAFE_PATH",
        "Advisory journal must be a regular file and cannot be a symbolic link."
      );
    }
    if (info.size > MAX_JOURNAL_BYTES) {
      throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_CAPACITY_REACHED");
    }
    return { exists: true, size: info.size };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, size: 0 };
    throw error;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireLock(journalPath, timeoutMs) {
  const lockPath = journalPath + ".lock";
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString()
        }) + "\n", "utf8");
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw error;
      }
      return async () => {
        await handle.close();
        await unlink(lockPath);
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new ModelEvidenceAdvisoryStoreLockError();
      await sleep(LOCK_RETRY_MS);
    }
  }
}

async function readRecordsUnlocked(journalPath) {
  const file = await assertSafeJournalFile(journalPath);
  if (!file.exists || file.size === 0) return { records: [], size: 0 };

  const bytes = await readFile(journalPath);
  let decoded;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ModelEvidenceAdvisoryStoreCorruptionError("Advisory journal is not valid UTF-8.");
  }
  if (!decoded.endsWith("\n")) {
    throw new ModelEvidenceAdvisoryStoreError(
      "ADVISORY_STORE_TORN_TAIL",
      "Advisory journal has an incomplete final record; inspect and explicitly repair the tail."
    );
  }

  const lines = decoded.slice(0, -1).split("\n");
  if (lines.length > MAX_JOURNAL_RECORDS) {
    throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_CAPACITY_REACHED");
  }
  const records = [];
  const artifactRefs = new Set();
  let previousDigest = null;
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]) {
      throw new ModelEvidenceAdvisoryStoreCorruptionError(
        "Advisory journal contains an empty line.", { line: index + 1 }
      );
    }
    let record;
    try {
      record = JSON.parse(lines[index]);
    } catch {
      throw new ModelEvidenceAdvisoryStoreCorruptionError(
        "Advisory journal contains malformed JSON.", { line: index + 1 }
      );
    }
    if (Buffer.byteLength(lines[index], "utf8") > MAX_RECORD_BYTES) {
      throw new ModelEvidenceAdvisoryStoreCorruptionError(
        "Advisory journal record exceeds its byte limit.", { line: index + 1 }
      );
    }
    validateStoreRecord(record, index + 1, previousDigest);
    if (artifactRefs.has(record.artifactRef)) {
      throw new ModelEvidenceAdvisoryStoreCorruptionError(
        "Advisory journal contains a duplicate artifact reference.", { line: index + 1 }
      );
    }
    records.push(record);
    artifactRefs.add(record.artifactRef);
    previousDigest = record.recordDigest;
  }
  return { records, size: bytes.length };
}

function validateQuery(query) {
  if (!hasOnlyDataKeys(query, ["taskRef", "attempt"]) || !isText(query.taskRef, 256) ||
      !Number.isSafeInteger(query.attempt) || query.attempt < 1 || query.attempt > 1_000_000) {
    throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_QUERY_INVALID");
  }
  return { taskRef: query.taskRef, attempt: query.attempt };
}

export function createModelEvidenceAdvisoryArtifactStore({
  journalPath,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
} = {}) {
  if (typeof journalPath !== "string" || !path.isAbsolute(journalPath)) {
    throw new TypeError("journalPath must be an absolute host-resolved path.");
  }
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 60_000) {
    throw new TypeError("lockTimeoutMs must be an integer between 1 and 60000.");
  }
  const absolutePath = path.resolve(journalPath);

  async function withLock(run) {
    await ensureJournalDirectory(absolutePath);
    const release = await acquireLock(absolutePath, lockTimeoutMs);
    try {
      return await run();
    } finally {
      await release();
    }
  }

  return Object.freeze({
    contractVersion: MODEL_EVIDENCE_ADVISORY_STORE_VERSION,
    journalPath: absolutePath,

    async writeAdvisoryArtifact(input) {
      const artifact = validateArtifact(input);
      const artifactDigest = sha256(stableStringify(artifact));
      const serializedArtifact = stableStringify(artifact);

      return withLock(async () => {
        const loaded = await readRecordsUnlocked(absolutePath);
        const existing = loaded.records.find(record => record.artifactRef === artifact.artifactRef);
        if (existing) {
          if (existing.artifactDigest !== artifactDigest) {
            throw new ModelEvidenceAdvisoryStoreError(
              "ADVISORY_STORE_IDEMPOTENCY_CONFLICT",
              "artifactRef was already used for a different advisory artifact."
            );
          }
          return deepFreeze({
            artifactRef: existing.artifactRef,
            artifactDigest: existing.artifactDigest,
            duplicate: true,
            sequence: existing.sequence
          });
        }
        if (loaded.records.length >= MAX_JOURNAL_RECORDS) {
          throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_CAPACITY_REACHED");
        }

        const sequence = loaded.records.length + 1;
        const unsigned = {
          schemaVersion: SCHEMA_VERSION,
          recordType: RECORD_TYPE,
          sequence,
          artifactRef: artifact.artifactRef,
          artifactDigest,
          artifact: JSON.parse(serializedArtifact),
          previousRecordDigest: loaded.records.at(-1)?.recordDigest ?? null
        };
        const record = { ...unsigned, recordDigest: digestRecord(unsigned) };
        const line = JSON.stringify(record) + "\n";
        const lineBytes = Buffer.byteLength(line, "utf8");
        if (lineBytes > MAX_RECORD_BYTES) {
          throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_RECORD_TOO_LARGE");
        }
        if (loaded.size + lineBytes > MAX_JOURNAL_BYTES) {
          throw new ModelEvidenceAdvisoryStoreError("ADVISORY_STORE_CAPACITY_REACHED");
        }

        const fileBefore = await assertSafeJournalFile(absolutePath);
        const handle = await open(absolutePath, "a", 0o600);
        try {
          await handle.writeFile(line, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (!fileBefore.exists) await syncDirectoryBestEffort(path.dirname(absolutePath));

        return deepFreeze({
          artifactRef: artifact.artifactRef,
          artifactDigest,
          duplicate: false,
          sequence
        });
      });
    },

    async readForTaskAttempt(input) {
      const query = validateQuery(input);
      return withLock(async () => {
        const loaded = await readRecordsUnlocked(absolutePath);
        const artifacts = loaded.records
          .filter(record => record.artifact.taskRef === query.taskRef &&
            record.artifact.attempt === query.attempt)
          .map(record => ({
            sequence: record.sequence,
            artifactRef: record.artifactRef,
            artifactDigest: record.artifactDigest,
            artifact: JSON.parse(stableStringify(record.artifact))
          }));
        return deepFreeze({ taskRef: query.taskRef, attempt: query.attempt, artifacts });
      });
    },

    async recover({ repairTornTail = false } = {}) {
      if (typeof repairTornTail !== "boolean") {
        throw new TypeError("repairTornTail must be boolean.");
      }
      return withLock(async () => {
        const file = await assertSafeJournalFile(absolutePath);
        if (!file.exists) return { repaired: false, truncatedBytes: 0, recordCount: 0 };
        const bytes = await readFile(absolutePath);
        let truncatedBytes = 0;
        if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
          if (!repairTornTail) {
            throw new ModelEvidenceAdvisoryStoreError(
              "ADVISORY_STORE_TORN_TAIL",
              "Advisory journal has an incomplete final record. Explicit tail repair is required."
            );
          }
          const lastNewline = bytes.lastIndexOf(0x0a);
          const safeLength = lastNewline < 0 ? 0 : lastNewline + 1;
          truncatedBytes = bytes.length - safeLength;
          const handle = await open(absolutePath, "r+");
          try {
            await handle.truncate(safeLength);
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
        const loaded = await readRecordsUnlocked(absolutePath);
        return { repaired: truncatedBytes > 0, truncatedBytes, recordCount: loaded.records.length };
      });
    }
  });
}
