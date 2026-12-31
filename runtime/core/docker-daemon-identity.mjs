/**
 * Stable, journalable identity for a local Docker Engine.
 *
 * The context endpoint and daemon metadata are captured before an execution
 * intent is persisted. Recovery recomputes this value from the selected
 * context and Engine; a context name alone is never treated as identity.
 */
import { createHash } from "node:crypto";

const IDENTITY_FIELDS = Object.freeze([
  "endpoint",
  "daemonId",
  "name",
  "dockerRootDir",
  "operatingSystem",
  "osType",
  "architecture"
]);

function isText(value, max = 2_048) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= max &&
    !value.includes("\\0");
}

function exactDataObject(value, required) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !required.includes(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function stablePayload(identity) {
  return IDENTITY_FIELDS.map(field => identity[field]);
}

function fingerprint(identity) {
  return createHash("sha256")
    .update(JSON.stringify(stablePayload(identity)), "utf8")
    .digest("hex");
}

export function isDockerDaemonIdentity(value) {
  if (!exactDataObject(value, [...IDENTITY_FIELDS, "fingerprint"])) return false;
  if (!IDENTITY_FIELDS.every(field => isText(value[field]))) return false;
  if (!(value.endpoint.startsWith("unix://") || value.endpoint.startsWith("npipe://"))) {
    return false;
  }
  return /^[a-f0-9]{64}$/.test(value.fingerprint) &&
    value.fingerprint === fingerprint(value);
}

export function createDockerDaemonIdentity({ endpoint, info } = {}) {
  if (!isText(endpoint) ||
      !(endpoint.startsWith("unix://") || endpoint.startsWith("npipe://")) ||
      !info || typeof info !== "object" || Array.isArray(info)) {
    throw new TypeError("Docker Engine identity input is invalid.");
  }

  const identity = {
    endpoint,
    daemonId: info.ID,
    name: info.Name,
    dockerRootDir: info.DockerRootDir,
    operatingSystem: info.OperatingSystem,
    osType: info.OSType,
    architecture: info.Architecture
  };

  if (!IDENTITY_FIELDS.every(field => isText(identity[field]))) {
    throw new TypeError("Docker Engine did not return a complete stable identity.");
  }

  const result = Object.freeze({
    ...identity,
    fingerprint: fingerprint(identity)
  });
  if (!isDockerDaemonIdentity(result)) {
    throw new TypeError("Docker Engine identity could not be normalized.");
  }
  return result;
}

export function sameDockerDaemonIdentity(left, right) {
  return isDockerDaemonIdentity(left) &&
    isDockerDaemonIdentity(right) &&
    left.fingerprint === right.fingerprint &&
    IDENTITY_FIELDS.every(field => left[field] === right[field]);
}
