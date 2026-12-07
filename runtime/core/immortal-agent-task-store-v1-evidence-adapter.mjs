/**
 * Read-only bridge from IMMORTAL Agent Task Store v1 attempt sidecars to the
 * generic Cormia Model Evidence Snapshot Resolver.
 *
 * The host supplies one bounded, coherent pair of Task Store + sidecar data.
 * This module performs no filesystem I/O and accepts no paths or URLs. The
 * source adapter exposes only selected evidence-item fields, and the generic
 * resolver still requires a separate source-specific sanitizer.
 */
import {
  inspectAttemptEvidenceV1,
  inspectTaskStoreV1
} from "../reference-worker/immortal-agent-task-store-v1-adapter.mjs";

export const IMMORTAL_AGENT_V1_EVIDENCE_ADAPTER_VERSION =
  "cormia.immortal-agent-task-store-v1-evidence-adapter/0.1";
export const IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF =
  "immortal-agent-task-sidecar-v1";

const TASK_ID_PATTERN = /^TASK-[0-9]{14}-[0-9a-f]{8}$/;
const TASK_REF_PREFIX = "immortal-agent-v1:";
const MAX_ACTIVE_SNAPSHOTS = 16;
const MAX_TASK_STORE_BYTES = 4 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_ITEMS = 16;
const MAX_RAW_ITEM_BYTES = 512_000;

export class ImmortalAgentV1EvidenceAdapterError extends Error {
  constructor(code) {
    super(code);
    this.name = "ImmortalAgentV1EvidenceAdapterError";
    this.code = code;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyDataKeys(value, required) {
  if (!isPlainObject(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !required.includes(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function serializedBytes(value) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new ImmortalAgentV1EvidenceAdapterError("SNAPSHOT_NOT_JSON_SERIALIZABLE");
  }
  if (typeof encoded !== "string") {
    throw new ImmortalAgentV1EvidenceAdapterError("SNAPSHOT_NOT_JSON_SERIALIZABLE");
  }
  return Buffer.byteLength(encoded, "utf8");
}

function parseTaskRef(value) {
  if (typeof value !== "string" || !value.startsWith(TASK_REF_PREFIX)) {
    throw new ImmortalAgentV1EvidenceAdapterError("TASK_REF_INVALID");
  }
  const taskId = value.slice(TASK_REF_PREFIX.length);
  if (!TASK_ID_PATTERN.test(taskId)) {
    throw new ImmortalAgentV1EvidenceAdapterError("TASK_REF_INVALID");
  }
  return taskId;
}

function validateRequest(value) {
  if (!hasOnlyDataKeys(value, ["taskRef", "attempt"]) ||
      !Number.isSafeInteger(value.attempt) ||
      value.attempt < 1 ||
      value.attempt > 1_000_000) {
    throw new ImmortalAgentV1EvidenceAdapterError("EVIDENCE_REQUEST_INVALID");
  }
  const taskId = parseTaskRef(value.taskRef);
  return Object.freeze({
    taskRef: value.taskRef,
    taskId,
    attempt: value.attempt,
    cacheKey: value.taskRef + "\u0000" + value.attempt
  });
}

function makeEvidenceRef(taskId, attempt, index) {
  return "immortal-agent-v1:" + taskId + ":attempt:" + attempt + ":item:" + (index + 1);
}

export function toImmortalAgentV1TaskRef(taskId) {
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new TypeError("A valid IMMORTAL Agent v1 task ID is required.");
  }
  return TASK_REF_PREFIX + taskId;
}

/**
 * readTaskAttemptSnapshot({ taskId, attempt }) is a trusted host port. It must
 * return one coherent read of the Agent's tasks.json snapshot and the exact
 * attempt sidecar already selected by that task record. It must pin its root,
 * generate the exact relative filename itself, reject symlinks/path escapes,
 * enforce byte limits and avoid exposing arbitrary file access.
 */
export function createImmortalAgentV1EvidenceAdapter({
  readTaskAttemptSnapshot
} = {}) {
  if (typeof readTaskAttemptSnapshot !== "function") {
    throw new TypeError("A trusted readTaskAttemptSnapshot host port is required.");
  }

  const snapshots = new Map();
  const pendingSnapshots = new Set();

  async function resolveTaskAttemptEvidenceIndex(input) {
    const request = validateRequest(input);
    if (snapshots.has(request.cacheKey) || pendingSnapshots.has(request.cacheKey)) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_SNAPSHOT_ALREADY_ACTIVE");
    }
    if (snapshots.size + pendingSnapshots.size >= MAX_ACTIVE_SNAPSHOTS) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_SNAPSHOT_CAPACITY");
    }

    // Reserve before awaiting the host reader. This fences duplicate concurrent
    // requests and counts in-flight reads against the same memory bound.
    pendingSnapshots.add(request.cacheKey);
    try {
      return await buildTaskAttemptEvidenceIndex(request);
    } finally {
      pendingSnapshots.delete(request.cacheKey);
    }
  }

  async function buildTaskAttemptEvidenceIndex(request) {
    let supplied;
    try {
      supplied = await readTaskAttemptSnapshot(Object.freeze({
        taskId: request.taskId,
        attempt: request.attempt
      }));
    } catch {
      throw new ImmortalAgentV1EvidenceAdapterError("HOST_SNAPSHOT_READ_FAILED");
    }

    if (!hasOnlyDataKeys(supplied, ["taskStore", "attemptEvidence"])) {
      throw new ImmortalAgentV1EvidenceAdapterError("HOST_SNAPSHOT_INVALID");
    }
    if (serializedBytes(supplied.taskStore) > MAX_TASK_STORE_BYTES ||
        serializedBytes(supplied.attemptEvidence) > MAX_SIDECAR_BYTES) {
      throw new ImmortalAgentV1EvidenceAdapterError("HOST_SNAPSHOT_TOO_LARGE");
    }

    const taskStoreCheck = inspectTaskStoreV1(supplied.taskStore);
    if (!taskStoreCheck.valid) {
      throw new ImmortalAgentV1EvidenceAdapterError("TASK_STORE_INVALID");
    }

    const task = supplied.taskStore.tasks.find(item => item.id === request.taskId);
    if (!task) {
      throw new ImmortalAgentV1EvidenceAdapterError("TASK_NOT_FOUND");
    }
    if (task.status === "running") {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_IS_RUNNING");
    }
    if (task.attempts !== request.attempt) {
      throw new ImmortalAgentV1EvidenceAdapterError("TASK_ATTEMPT_NOT_CURRENT");
    }

    const expectedPath = "data/evidence/" + request.taskId +
      "-attempt-" + request.attempt + ".json";
    if (task.evidencePath !== expectedPath) {
      throw new ImmortalAgentV1EvidenceAdapterError("TASK_EVIDENCE_PATH_MISMATCH");
    }

    const sidecarCheck = inspectAttemptEvidenceV1(supplied.attemptEvidence, {
      taskId: request.taskId,
      attempt: request.attempt
    });
    if (!sidecarCheck.valid) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_SIDECAR_INVALID");
    }

    const entries = supplied.attemptEvidence.evidence;
    if (entries.length < 1) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_EVIDENCE_EMPTY");
    }
    if (entries.length > MAX_EVIDENCE_ITEMS) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_EVIDENCE_LIMIT_EXCEEDED");
    }

    const indexed = [];
    const records = new Map();
    for (let index = 0; index < entries.length; index++) {
      const item = entries[index];
      const evidenceRef = makeEvidenceRef(request.taskId, request.attempt, index);
      let content;
      try {
        // Only the v1 compatibility fields are exported. Unknown sidecar
        // properties are deliberately not copied into the model snapshot.
        content = JSON.stringify({
          tool: item.tool,
          arguments: item.arguments,
          isError: item.isError,
          rawResultText: item.rawResultText
        });
      } catch {
        throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_ITEM_INVALID");
      }
      if (typeof content !== "string" ||
          Buffer.byteLength(content, "utf8") > MAX_RAW_ITEM_BYTES) {
        throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_ITEM_TOO_LARGE");
      }

      indexed.push(Object.freeze({
        evidenceRef,
        sourceRef: IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF
      }));
      records.set(evidenceRef, Object.freeze({
        observedAt: item.observedAt,
        content
      }));
    }

    const goal = task.goal;
    if (typeof goal !== "string" || goal.trim().length === 0 || goal.length > 5_000) {
      throw new ImmortalAgentV1EvidenceAdapterError("TASK_GOAL_INVALID");
    }

    snapshots.set(request.cacheKey, {
      taskRef: request.taskRef,
      attempt: request.attempt,
      records
    });

    return Object.freeze({
      taskRef: request.taskRef,
      attempt: request.attempt,
      goal,
      evidenceRefs: Object.freeze(indexed)
    });
  }

  async function readEvidence(input) {
    if (!hasOnlyDataKeys(input, ["taskRef", "attempt", "evidenceRef"]) ||
        typeof input.evidenceRef !== "string" ||
        input.evidenceRef.length === 0 ||
        input.evidenceRef.length > 256) {
      throw new ImmortalAgentV1EvidenceAdapterError("EVIDENCE_REFERENCE_INVALID");
    }
    const request = validateRequest({
      taskRef: input.taskRef,
      attempt: input.attempt
    });
    const snapshot = snapshots.get(request.cacheKey);
    if (!snapshot || snapshot.taskRef !== request.taskRef ||
        snapshot.attempt !== request.attempt) {
      throw new ImmortalAgentV1EvidenceAdapterError("ATTEMPT_SNAPSHOT_NOT_ACTIVE");
    }
    const record = snapshot.records.get(input.evidenceRef);
    if (!record) {
      throw new ImmortalAgentV1EvidenceAdapterError("EVIDENCE_REFERENCE_NOT_INDEXED");
    }
    return Object.freeze({
      taskRef: request.taskRef,
      attempt: request.attempt,
      evidenceRef: input.evidenceRef,
      sourceRef: IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF,
      observedAt: record.observedAt,
      content: record.content
    });
  }

  async function releaseTaskAttemptEvidenceIndex(input) {
    let request;
    try {
      request = validateRequest(input);
    } catch {
      return false;
    }
    return snapshots.delete(request.cacheKey);
  }

  return Object.freeze({
    contractVersion: IMMORTAL_AGENT_V1_EVIDENCE_ADAPTER_VERSION,
    taskEvidenceIndexProvider: Object.freeze({
      resolveTaskAttemptEvidenceIndex,
      releaseTaskAttemptEvidenceIndex
    }),
    sourceAdapter: Object.freeze({
      sourceRef: IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF,
      readEvidence
    })
  });
}
