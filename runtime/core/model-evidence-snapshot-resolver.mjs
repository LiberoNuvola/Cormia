/**
 * Host-side allowlisted and redacted evidence snapshot resolver.
 *
 * This module never accepts caller/model-supplied paths or URLs. A trusted
 * task-attempt index provider selects opaque evidence references; a fixed
 * source adapter registry resolves those references; and a mandatory
 * host-configured sanitizer must mark every returned payload safe for model
 * exposure. The resolver returns only the bounded snapshot consumed by the
 * Model Evidence Observer.
 */
export const MODEL_EVIDENCE_SNAPSHOT_RESOLVER_VERSION =
  "cormia.model-evidence-snapshot-resolver/0.1";

const SOURCE_REF_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const MAX_SOURCE_ADAPTERS = 32;
const MAX_EVIDENCE_ITEMS = 16;
const MAX_RAW_EVIDENCE_ITEM_BYTES = 512_000;
const MAX_EVIDENCE_ITEM_BYTES = 64_000;
const MAX_EVIDENCE_TOTAL_BYTES = 160_000;

export class ModelEvidenceSnapshotResolverError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ModelEvidenceSnapshotResolverError";
    this.code = code;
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
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= max &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function isIsoTimestamp(value) {
  return isText(value, 64) &&
    /^\d{4}-\d{2}-\d{2}T/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function validateRequest(value) {
  if (!hasOnlyDataKeys(value, ["taskRef", "attempt"]) ||
      !isText(value.taskRef, 256) ||
      !Number.isSafeInteger(value.attempt) ||
      value.attempt < 1 ||
      value.attempt > 1_000_000) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_REQUEST_INVALID");
  }
  return Object.freeze({ taskRef: value.taskRef, attempt: value.attempt });
}

function validateIndex(value, request) {
  if (!hasOnlyDataKeys(value, ["taskRef", "attempt", "goal", "evidenceRefs"])) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_INDEX_INVALID");
  }
  if (value.taskRef !== request.taskRef || value.attempt !== request.attempt) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_INDEX_BINDING_MISMATCH");
  }
  if (!isText(value.goal, 8_192) ||
      !Array.isArray(value.evidenceRefs) ||
      value.evidenceRefs.length < 1 ||
      value.evidenceRefs.length > MAX_EVIDENCE_ITEMS) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_INDEX_INVALID");
  }

  const seen = new Set();
  const references = value.evidenceRefs.map(item => {
    if (!hasOnlyDataKeys(item, ["evidenceRef", "sourceRef"]) ||
        !isText(item.evidenceRef, 256) ||
        !EVIDENCE_REF_PATTERN.test(item.evidenceRef) ||
        !isText(item.sourceRef, 64) ||
        !SOURCE_REF_PATTERN.test(item.sourceRef) ||
        seen.has(item.evidenceRef)) {
      throw new ModelEvidenceSnapshotResolverError("EVIDENCE_INDEX_INVALID");
    }
    seen.add(item.evidenceRef);
    return Object.freeze({
      evidenceRef: item.evidenceRef,
      sourceRef: item.sourceRef
    });
  });

  return Object.freeze({
    taskRef: value.taskRef,
    attempt: value.attempt,
    goal: value.goal,
    evidenceRefs: Object.freeze(references)
  });
}

function validateSourceRecord(value, expected, sourceRef) {
  if (!hasOnlyDataKeys(value, [
    "taskRef",
    "attempt",
    "evidenceRef",
    "sourceRef",
    "observedAt",
    "content"
  ]) ||
      value.taskRef !== expected.taskRef ||
      value.attempt !== expected.attempt ||
      value.evidenceRef !== expected.evidenceRef ||
      value.sourceRef !== sourceRef ||
      !isIsoTimestamp(value.observedAt) ||
      typeof value.content !== "string" ||
      value.content.trim().length === 0) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SOURCE_RECORD_INVALID");
  }

  if (Buffer.byteLength(value.content, "utf8") > MAX_RAW_EVIDENCE_ITEM_BYTES) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SOURCE_RECORD_TOO_LARGE");
  }

  return Object.freeze({
    taskRef: value.taskRef,
    attempt: value.attempt,
    evidenceRef: value.evidenceRef,
    sourceRef: value.sourceRef,
    observedAt: value.observedAt,
    content: value.content
  });
}

function validateSanitizedContent(value) {
  if (!hasOnlyDataKeys(value, ["safeForModel", "content"]) ||
      value.safeForModel !== true ||
      typeof value.content !== "string" ||
      value.content.trim().length === 0) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_REDACTION_UNCONFIRMED");
  }

  const bytes = Buffer.byteLength(value.content, "utf8");
  if (bytes > MAX_EVIDENCE_ITEM_BYTES) {
    throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SNAPSHOT_TOO_LARGE");
  }
  return value.content;
}

export function createModelEvidenceSnapshotResolver({
  taskEvidenceIndexProvider,
  sourceAdapters,
  contentSanitizer
} = {}) {
  if (!taskEvidenceIndexProvider ||
      typeof taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex !== "function") {
    throw new TypeError("A trusted task-attempt evidence index provider is required.");
  }
  if (!Array.isArray(sourceAdapters) ||
      sourceAdapters.length < 1 ||
      sourceAdapters.length > MAX_SOURCE_ADAPTERS) {
    throw new TypeError("A bounded host-configured evidence source adapter list is required.");
  }
  if (!contentSanitizer ||
      typeof contentSanitizer.sanitizeEvidenceContent !== "function") {
    throw new TypeError("A mandatory host-configured evidence content sanitizer is required.");
  }

  const adaptersBySource = new Map();
  for (const adapter of sourceAdapters) {
    if (!hasOnlyDataKeys(adapter, ["sourceRef", "readEvidence"]) ||
        !isText(adapter.sourceRef, 64) ||
        !SOURCE_REF_PATTERN.test(adapter.sourceRef) ||
        typeof adapter.readEvidence !== "function" ||
        adaptersBySource.has(adapter.sourceRef)) {
      throw new TypeError("Evidence source adapters must have unique fixed source IDs and readEvidence ports.");
    }
    adaptersBySource.set(adapter.sourceRef, adapter.readEvidence);
  }

  async function resolveAnalysisSnapshot(input) {
    const request = validateRequest(input);

    let suppliedIndex;
    try {
      suppliedIndex = await taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex(request);
    } catch {
      throw new ModelEvidenceSnapshotResolverError("EVIDENCE_INDEX_PROVIDER_FAILED");
    }

    async function releaseSnapshotIndex() {
      if (typeof taskEvidenceIndexProvider.releaseTaskAttemptEvidenceIndex === "function") {
        try {
          await taskEvidenceIndexProvider.releaseTaskAttemptEvidenceIndex(request);
        } catch {
          // Cleanup must not mask the primary result.
        }
      }
    }

    let index;
    try {
      index = validateIndex(suppliedIndex, request);
    } catch (error) {
      await releaseSnapshotIndex();
      throw error;
    }

    try {
      // Preflight the complete source allowlist before the first read.
      for (const reference of index.evidenceRefs) {
        if (!adaptersBySource.has(reference.sourceRef)) {
          throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SOURCE_NOT_ALLOWLISTED");
        }
      }

      const evidence = [];
      let totalBytes = 0;
      for (const reference of index.evidenceRefs) {
        const readEvidence = adaptersBySource.get(reference.sourceRef);
        let rawRecord;
        try {
          rawRecord = await readEvidence(Object.freeze({
            taskRef: request.taskRef,
            attempt: request.attempt,
            evidenceRef: reference.evidenceRef
          }));
        } catch {
          throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SOURCE_READ_FAILED");
        }

        const sourceRecord = validateSourceRecord(
          rawRecord,
          {
            taskRef: request.taskRef,
            attempt: request.attempt,
            evidenceRef: reference.evidenceRef
          },
          reference.sourceRef
        );

        let sanitized;
        try {
          sanitized = await contentSanitizer.sanitizeEvidenceContent(sourceRecord);
        } catch {
          throw new ModelEvidenceSnapshotResolverError("EVIDENCE_REDACTION_FAILED");
        }

        const content = validateSanitizedContent(sanitized);
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > MAX_EVIDENCE_TOTAL_BYTES) {
          throw new ModelEvidenceSnapshotResolverError("EVIDENCE_SNAPSHOT_TOO_LARGE");
        }

        evidence.push(Object.freeze({
          evidenceRef: sourceRecord.evidenceRef,
          sourceRef: sourceRecord.sourceRef,
          observedAt: sourceRecord.observedAt,
          content
        }));
      }

      return deepFreeze({
        taskRef: request.taskRef,
        attempt: request.attempt,
        goal: index.goal,
        evidence
      });
    } finally {
      await releaseSnapshotIndex();
    }
  }

  return Object.freeze({
    contractVersion: MODEL_EVIDENCE_SNAPSHOT_RESOLVER_VERSION,
    resolveAnalysisSnapshot
  });
}
