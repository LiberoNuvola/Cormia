/**
 * Host-side, operator-triggered observer around the Model Evidence Reasoner.
 *
 * This component has no task-store, Supervisor, planner, Broker, executor,
 * workspace, shell, MCP or dispatch dependency. Host ports authorize an
 * explicit opted-in request, resolve an allowlisted evidence snapshot and
 * persist a separate advisory artifact.
 */
import { randomUUID } from "node:crypto";

export const MODEL_EVIDENCE_ADVISORY_ARTIFACT_VERSION =
  "cormia.model-evidence-advisory-artifact/0.1";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_EVIDENCE_ITEMS = 16;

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
  // The reasoner performs the complete evidence-item validation, content
  // digesting, duplicate-reference check and byte-size bounds.
  return value;
}

function validateReasonerResult(value, request) {
  if (!isPlainObject(value) ||
      value.taskRef !== request.taskRef ||
      value.attempt !== request.attempt ||
      !isText(value.providerInstanceRef, 256) ||
      !isText(value.observedModelId, 256) ||
      !DIGEST_PATTERN.test(value.evidenceSetDigest) ||
      !DIGEST_PATTERN.test(value.responseDigest) ||
      !DIGEST_PATTERN.test(value.analysisDigest) ||
      !Array.isArray(value.evidenceIndex) ||
      !isPlainObject(value.report) ||
      value.report.contractVersion !== "cormia.model-evidence-analysis/0.1") {
    throw new ModelEvidenceObserverError("MODEL_ANALYSIS_RESULT_INVALID");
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
          request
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
        evidenceSetDigest: analysis.evidenceSetDigest,
        evidenceIndex: structuredClone(analysis.evidenceIndex),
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
