/**
 * Host-side, operator-triggered observer around the Model Evidence Reasoner.
 *
 * This component has no task-store, Supervisor, planner, Broker, executor,
 * workspace, shell, MCP or dispatch dependency. Host ports authorize an
 * explicit opted-in request, resolve an allowlisted evidence snapshot and
 * persist a separate advisory artifact.
 */
import { createHash, randomUUID } from "node:crypto";

export const MODEL_EVIDENCE_ADVISORY_ARTIFACT_VERSION =
  "cormia.model-evidence-advisory-artifact/0.1";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_EVIDENCE_ITEMS = 16;
const MAX_EVIDENCE_ITEM_BYTES = 64_000;
const MAX_EVIDENCE_TOTAL_BYTES = 160_000;

export class ModelEvidenceObserverError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ModelEvidenceObserverError";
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
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value && value.length <= max &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function hostTime(clock) {
  const value = clock();
  const milliseconds = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new ModelEvidenceObserverError("HOST_CLOCK_INVALID");
  }
  return new Date(milliseconds);
}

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

function isIsoTimestamp(value) {
  return isText(value, 64) && /^\\d{4}-\\d{2}-\\d{2}T/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function validateRequest(input) {
  if (!hasOnlyDataKeys(input, ["taskRef", "attempt"]) ||
      !isText(input.taskRef, 256) ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      input.attempt > 1_000_000) {
    throw new ModelEvidenceObserverError("ANALYSIS_REQUEST_INVALID");
  }
  return { taskRef: input.taskRef, attempt: input.attempt };
}

function validateAuthorization(value) {
  if (!hasOnlyDataKeys(value, [
    "authorized",
    "analysisOptIn",
    "operatorRef",
    "consentRef"
  ]) ||
      value.authorized !== true ||
      value.analysisOptIn !== true ||
      !isText(value.operatorRef, 512) ||
      !isText(value.consentRef, 512)) {
    throw new ModelEvidenceObserverError("ANALYSIS_NOT_AUTHORIZED");
  }
  return {
    operatorRef: value.operatorRef,
    consentRef: value.consentRef
  };
}

function validateSnapshot(value, request) {
  if (!hasOnlyDataKeys(value, ["taskRef", "attempt", "goal", "evidence"]) ||
      value.taskRef !== request.taskRef ||
      value.attempt !== request.attempt ||
      !isText(value.goal, 8_192) ||
      !Array.isArray(value.evidence) ||
      value.evidence.length < 1 ||
      value.evidence.length > MAX_EVIDENCE_ITEMS) {
    throw new ModelEvidenceObserverError("EVIDENCE_SNAPSHOT_INVALID");
  }

  const evidenceRefs = new Set();
  let totalBytes = 0;
  const evidenceIndex = value.evidence.map(item => {
    if (!hasOnlyDataKeys(item, ["evidenceRef", "sourceRef", "observedAt", "content"]) ||
        !isText(item.evidenceRef, 256) ||
        !isText(item.sourceRef, 512) ||
        !isIsoTimestamp(item.observedAt) ||
        typeof item.content !== "string" ||
        item.content.length === 0 ||
        evidenceRefs.has(item.evidenceRef)) {
      throw new ModelEvidenceObserverError("EVIDENCE_SNAPSHOT_INVALID");
    }
    evidenceRefs.add(item.evidenceRef);
    const contentBytes = Buffer.byteLength(item.content, "utf8");
    if (contentBytes > MAX_EVIDENCE_ITEM_BYTES) {
      throw new ModelEvidenceObserverError("EVIDENCE_SNAPSHOT_INVALID");
    }
    totalBytes += contentBytes;
    if (totalBytes > MAX_EVIDENCE_TOTAL_BYTES) {
      throw new ModelEvidenceObserverError("EVIDENCE_SNAPSHOT_INVALID");
    }
    return {
      evidenceRef: item.evidenceRef,
      sourceRef: item.sourceRef,
      observedAt: item.observedAt,
      contentDigest: sha256(item.content)
    };
  });
  return {
    taskRef: value.taskRef,
    attempt: value.attempt,
    goal: value.goal,
    evidence: value.evidence,
    evidenceIndex,
    evidenceSetDigest: sha256(stableStringify(evidenceIndex))
  };
}

function validateReasonerResult(value, request, expectedSnapshot) {
  if (!isPlainObject(value) ||
      value.taskRef !== request.taskRef ||
      value.attempt !== request.attempt ||
      !isText(value.requestRef, 256) ||
      !isText(value.attemptRef, 256) ||
      !isIsoTimestamp(value.analyzedAt) ||
      !isText(value.providerInstanceRef, 256) ||
      !isText(value.observedModelId, 256) ||
      value.evidenceSetDigest !== expectedSnapshot.evidenceSetDigest ||
      !DIGEST_PATTERN.test(value.responseDigest) ||
      !DIGEST_PATTERN.test(value.analysisDigest) ||
      !Array.isArray(value.evidenceIndex) ||
      !isPlainObject(value.report) ||
      value.report.contractVersion !== "cormia.model-evidence-analysis/0.1") {
    throw new ModelEvidenceObserverError("MODEL_ANALYSIS_RESULT_INVALID");
  }

  const normalizedIndex = value.evidenceIndex.map(item => {
    if (!hasOnlyDataKeys(item, ["evidenceRef", "sourceRef", "observedAt", "contentDigest"]) ||
        !isText(item.evidenceRef, 256) ||
        !isText(item.sourceRef, 512) ||
        !isIsoTimestamp(item.observedAt) ||
        !DIGEST_PATTERN.test(item.contentDigest)) {
      throw new ModelEvidenceObserverError("MODEL_ANALYSIS_RESULT_INVALID");
    }
    return {
      evidenceRef: item.evidenceRef,
      sourceRef: item.sourceRef,
      observedAt: item.observedAt,
      contentDigest: item.contentDigest
    };
  });
  if (stableStringify(normalizedIndex) !== stableStringify(expectedSnapshot.evidenceIndex)) {
    throw new ModelEvidenceObserverError("MODEL_ANALYSIS_EVIDENCE_SNAPSHOT_MISMATCH");
  }
  return value;
}

function validateStoreReceipt(value, expectedArtifactRef) {
  if (!hasOnlyDataKeys(value, ["artifactRef", "artifactDigest"]) ||
      value.artifactRef !== expectedArtifactRef ||
      !DIGEST_PATTERN.test(value.artifactDigest)) {
    throw new ModelEvidenceObserverError("ADVISORY_STORE_RECEIPT_INVALID");
  }
  return value;
}

export function createModelEvidenceObserver({
  reasoner,
  requestAuthorizationProvider,
  evidenceSnapshotProvider,
  advisoryArtifactStore,
  artifactRefFactory = () => "advisory:" + randomUUID(),
  clock = () => new Date()
} = {}) {
  if (!reasoner || typeof reasoner.analyze !== "function") {
    throw new TypeError("A host-configured Model Evidence Reasoner is required.");
  }
  if (!requestAuthorizationProvider ||
      typeof requestAuthorizationProvider.authorizeAnalysisRequest !== "function") {
    throw new TypeError("A host authorization and opt-in provider is required.");
  }
  if (!evidenceSnapshotProvider ||
      typeof evidenceSnapshotProvider.resolveAnalysisSnapshot !== "function") {
    throw new TypeError("A host allowlisted Evidence Snapshot Resolver is required.");
  }
  if (!advisoryArtifactStore ||
      typeof advisoryArtifactStore.writeAdvisoryArtifact !== "function") {
    throw new TypeError("A separate Advisory Analysis Artifact Store is required.");
  }
  if (typeof artifactRefFactory !== "function" || typeof clock !== "function") {
    throw new TypeError("Host artifact ID factory and clock are required.");
  }

  const inFlight = new Set();

  async function analyzeTaskAttempt(input) {
    const request = validateRequest(input);
    const inFlightKey = request.taskRef + "\u0000" + request.attempt;
    if (inFlight.has(inFlightKey)) {
      throw new ModelEvidenceObserverError("ANALYSIS_ALREADY_IN_PROGRESS");
    }
    inFlight.add(inFlightKey);

    try {
      const requestedAt = hostTime(clock).toISOString();

      let authorization;
      try {
        authorization = validateAuthorization(
          await requestAuthorizationProvider.authorizeAnalysisRequest(request)
        );
      } catch (error) {
        if (error instanceof ModelEvidenceObserverError) throw error;
        throw new ModelEvidenceObserverError("ANALYSIS_AUTHORIZATION_FAILED");
      }

      // Opt-in and operator authorization are checked before evidence is read
      // or exported to the ModelProvider.
      let snapshot;
      try {
        snapshot = validateSnapshot(
          await evidenceSnapshotProvider.resolveAnalysisSnapshot(request),
          request
        );
      } catch (error) {
        if (error instanceof ModelEvidenceObserverError) throw error;
        throw new ModelEvidenceObserverError("EVIDENCE_SNAPSHOT_RESOLUTION_FAILED");
      }

      let analysis;
      try {
        analysis = validateReasonerResult(
          await reasoner.analyze({
            taskRef: request.taskRef,
            attempt: request.attempt,
            goal: snapshot.goal,
            evidence: snapshot.evidence
          }),
          request,
          snapshot
        );
      } catch (error) {
        if (error instanceof ModelEvidenceObserverError) throw error;
        const code = typeof error?.code === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(error.code)
          ? error.code
          : "MODEL_ANALYSIS_FAILED";
        throw new ModelEvidenceObserverError(code);
      }

      const artifactRef = artifactRefFactory();
      if (!isText(artifactRef, 256)) {
        throw new ModelEvidenceObserverError("ADVISORY_ARTIFACT_ID_INVALID");
      }

      const artifact = deepFreeze({
        contractVersion: MODEL_EVIDENCE_ADVISORY_ARTIFACT_VERSION,
        artifactRef,
        status: "advisory_only",
        taskRef: request.taskRef,
        attempt: request.attempt,
        operatorRef: authorization.operatorRef,
        consentRef: authorization.consentRef,
        requestedAt,
        completedAt: hostTime(clock).toISOString(),
        providerInstanceRef: analysis.providerInstanceRef,
        observedModelId: analysis.observedModelId,
        evidenceSetDigest: snapshot.evidenceSetDigest,
        evidenceIndex: structuredClone(snapshot.evidenceIndex),
        responseDigest: analysis.responseDigest,
        analysisDigest: analysis.analysisDigest,
        report: structuredClone(analysis.report)
      });

      // The artifact deliberately contains only the evidence index and report,
      // never the raw evidence payload. This store must be physically/logically
      // separate from task state, verifier evidence and completion receipts.
      let storeReceipt;
      try {
        storeReceipt = validateStoreReceipt(
          await advisoryArtifactStore.writeAdvisoryArtifact(artifact),
          artifactRef
        );
      } catch (error) {
        if (error instanceof ModelEvidenceObserverError) throw error;
        throw new ModelEvidenceObserverError("ADVISORY_ARTIFACT_PERSISTENCE_FAILED");
      }

      return deepFreeze({
        contractVersion: "cormia.model-evidence-observer-result/0.1",
        status: "advisory_only",
        artifactRef: storeReceipt.artifactRef,
        artifactDigest: storeReceipt.artifactDigest,
        taskRef: request.taskRef,
        attempt: request.attempt,
        evidenceSetDigest: analysis.evidenceSetDigest,
        analysisDigest: analysis.analysisDigest
      });
    } finally {
      inFlight.delete(inFlightKey);
    }
  }

  return Object.freeze({
    contractVersion: "cormia.model-evidence-observer/0.1",
    analyzeTaskAttempt
  });
}
