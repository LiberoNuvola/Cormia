/**
 * Cormia Host Authority IPC contract v0.1.0.
 * Transport-neutral and deliberately non-authoritative: this module validates
 * envelopes only. It never signs, verifies grants, loads keys or trusts payload
 * fields as caller identity.
 */
export const HOST_AUTHORITY_IPC_VERSION = "0.1.0";
export const HOST_AUTHORITY_IPC_MAX_FRAME_BYTES = 16 * 1024;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{7,127}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/;
const ALLOWED_CAPABILITIES = new Set([
  "workspace.list",
  "workspace.read",
  "workspace.diff",
  "workspace.verify"
]);

const REQUEST_KEYS = ["schemaVersion", "requestId", "operation", "payload"];

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isWellFormedString(value) {
  return typeof value === "string" &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

/** Restricted deterministic JSON encoder used for IPC framing, not JWS. */
export function canonicalizeIpcJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    if (!isWellFormedString(value)) throw new TypeError("invalid-unicode-string");
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("ipc-number-must-be-safe-integer");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1 || ownKeys.some(key =>
      key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)
    )) throw new TypeError("invalid-ipc-array-properties");
    const items = [];
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
        throw new TypeError("invalid-ipc-array-element");
      }
      items.push(canonicalizeIpcJson(descriptor.value));
    }
    return `[${items.join(",")}]`;
  }
  if (isPlainObject(value)) {
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some(key => typeof key !== "string")) throw new TypeError("invalid-ipc-symbol-property");
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = ownKeys.sort();
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!isWellFormedString(key) || !descriptor || !descriptor.enumerable ||
          !Object.hasOwn(descriptor, "value")) throw new TypeError("invalid-ipc-object-property");
    }
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalizeIpcJson(descriptors[key].value)}`).join(",")}}`;
  }
  throw new TypeError("unsupported-ipc-json-value");
}

export function isCanonicalRelativePath(value, { allowRoot = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || !isWellFormedString(value)) return false;
  if (allowRoot && value === ".") return true;
  if (value === "." || value.includes("\\") || value.startsWith("/") ||
      /^[A-Za-z]:/.test(value) || /[<>:"|?*\u0000-\u001f]/.test(value)) return false;
  const segments = value.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== ".." &&
    !segment.endsWith(" ") && !segment.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment));
}

function exactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string")) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key], "value"))) return false;
  const actual = keys.sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function validOpaqueRef(value) {
  return typeof value === "string" && OPAQUE_REF_PATTERN.test(value);
}

function validIdentifier(value) {
  return typeof value === "string" && IDENTIFIER_PATTERN.test(value);
}

export function validateHostAuthorityIpcRequest(request) {
  if (!exactKeys(request, REQUEST_KEYS)) return { valid: false, reason: "invalid-request-envelope" };
  if (request.schemaVersion !== HOST_AUTHORITY_IPC_VERSION) return { valid: false, reason: "unsupported-ipc-version" };
  if (typeof request.requestId !== "string" || !UUID_PATTERN.test(request.requestId)) return { valid: false, reason: "invalid-request-id" };
  if (typeof request.operation !== "string") return { valid: false, reason: "invalid-operation" };
  if (!isPlainObject(request.payload)) return { valid: false, reason: "invalid-payload" };

  switch (request.operation) {
    case "authority.status.read":
      if (!exactKeys(request.payload, [])) return { valid: false, reason: "invalid-status-payload" };
      break;
    case "task.session.open":
      if (!exactKeys(request.payload, ["projectRef", "taskRef"]) ||
          !validIdentifier(request.payload.projectRef) || !validIdentifier(request.payload.taskRef)) {
        return { valid: false, reason: "invalid-session-open-payload" };
      }
      break;
    case "task.session.close":
      if (!exactKeys(request.payload, ["sessionRef"]) || !validOpaqueRef(request.payload.sessionRef)) {
        return { valid: false, reason: "invalid-session-close-payload" };
      }
      break;
    case "operation.authorize": {
      const payload = request.payload;
      if (!exactKeys(payload, ["sessionRef", "capability", "path"]) ||
          !validOpaqueRef(payload.sessionRef) ||
          typeof payload.capability !== "string" || !ALLOWED_CAPABILITIES.has(payload.capability) ||
          !isCanonicalRelativePath(payload.path, { allowRoot: payload.capability === "workspace.list" })) {
        return { valid: false, reason: "invalid-operation-authorization-payload" };
      }
      break;
    }
    default:
      return { valid: false, reason: "unsupported-operation" };
  }
  return { valid: true };
}

export function encodeHostAuthorityIpcFrame(value) {
  const json = canonicalizeIpcJson(value);
  const payload = Buffer.from(json, "utf8");
  if (payload.length < 1 || payload.length > HOST_AUTHORITY_IPC_MAX_FRAME_BYTES) {
    throw new RangeError("ipc-frame-size-out-of-range");
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function decodeHostAuthorityIpcFrame(frame) {
  if (!Buffer.isBuffer(frame) && !(frame instanceof Uint8Array)) throw new TypeError("ipc-frame-must-be-bytes");
  const bytes = Buffer.from(frame);
  if (bytes.length < 5) throw new TypeError("ipc-frame-truncated");
  const declaredLength = bytes.readUInt32BE(0);
  if (declaredLength < 1 || declaredLength > HOST_AUTHORITY_IPC_MAX_FRAME_BYTES) {
    throw new RangeError("ipc-frame-size-out-of-range");
  }
  if (bytes.length !== declaredLength + 4) throw new TypeError("ipc-frame-length-mismatch");
  const jsonBytes = bytes.subarray(4);
  const json = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  const value = JSON.parse(json);
  if (canonicalizeIpcJson(value) !== json) throw new TypeError("ipc-json-not-canonical");
  return value;
}

export function createHostAuthorityIpcRequest(operation, payload, requestId) {
  const request = {
    schemaVersion: HOST_AUTHORITY_IPC_VERSION,
    requestId,
    operation,
    payload
  };
  const verdict = validateHostAuthorityIpcRequest(request);
  if (!verdict.valid) throw new TypeError(verdict.reason);
  return request;
}

export const HOST_AUTHORITY_IPC_ALLOWED_CAPABILITIES = Object.freeze([...ALLOWED_CAPABILITIES]);
