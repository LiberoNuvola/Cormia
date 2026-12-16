import { createHash } from "node:crypto";

import {
  verifyLocalEs256CompactJwsAsync
} from "../reference-worker/local-es256-jws-profile-async-v0-1.mjs";

export const SIGNED_TASK_ROUTE_PROVIDER_VERSION = "0.1.0";
export const TASK_ROUTE_RECEIPT_JWS_TYPE =
  "application/cormia-task-route-receipt+jws";

const CLAIM_KEYS = Object.freeze([
  "schemaVersion",
  "recordType",
  "issuerId",
  "routeRef",
  "installationScopeRef",
  "taskRef",
  "projectRef",
  "manifestDigest",
  "projectBindingRef",
  "projectBindingReceiptDigest",
  "issuedAt",
  "expiresAt"
]);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const PROVIDERS = new WeakSet();

export class SignedTaskRouteProviderError extends Error {
  constructor(code) {
    super("The host Task Route receipt could not be verified.");
    this.name = "SignedTaskRouteProviderError";
    this.code = code;
  }
}

function fail(code) {
  throw new SignedTaskRouteProviderError(code);
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, expected) {
  if (!isPlainRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !expected.includes(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !descriptors[key]?.enumerable ||
      !Object.hasOwn(descriptors[key], "value"))) return false;
  return expected.every(key => Object.hasOwn(value, key));
}

function isText(value, maximum = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function isCanonicalTime(value) {
  return typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString() === value;
}

function stableStringify(value) {
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ":" + stableStringify(value[key]))
      .join(",") + "}";
  }
  return JSON.stringify(value);
}

function routeDigest(claims) {
  return "sha256:" + createHash("sha256")
    .update("CORMIA|SIGNED-TASK-ROUTE|v0.1|", "utf8")
    .update(stableStringify(claims), "utf8")
    .digest("hex");
}

function validateClaims(claims, expectedTaskRef) {
  if (!exactDataObject(claims, CLAIM_KEYS) ||
      claims.schemaVersion !== "0.1.0" ||
      claims.recordType !== "cormia.core.task-route-receipt" ||
      !isText(claims.issuerId, 256) ||
      !isText(claims.routeRef, 256) ||
      !isText(claims.installationScopeRef, 256) ||
      !isText(claims.taskRef, 256) ||
      claims.taskRef !== expectedTaskRef ||
      !isText(claims.projectRef, 512) ||
      !DIGEST.test(claims.manifestDigest) ||
      !isText(claims.projectBindingRef, 256) ||
      !DIGEST.test(claims.projectBindingReceiptDigest) ||
      !isCanonicalTime(claims.issuedAt) ||
      !isCanonicalTime(claims.expiresAt) ||
      Date.parse(claims.expiresAt) <= Date.parse(claims.issuedAt)) {
    return { valid: false, reason: "TASK_ROUTE_CLAIMS_INVALID" };
  }
  return { valid: true };
}

async function resolveProviderIdentity(signingProvider, allowTestOnlyProvider) {
  let identity;
  try {
    identity = await signingProvider.getProviderIdentity();
  } catch {
    fail("TASK_ROUTE_KEY_PROVIDER_UNAVAILABLE");
  }
  const production = isPlainRecord(identity) &&
    identity.productionEligible === true &&
    identity.testOnly !== true;
  const testOnly = allowTestOnlyProvider === true &&
    isPlainRecord(identity) &&
    identity.testOnly === true;
  if (!isPlainRecord(identity) || !isText(identity.providerId, 256) ||
      (!production && !testOnly)) {
    fail("TASK_ROUTE_KEY_PROVIDER_NOT_ELIGIBLE");
  }
  return identity;
}

/**
 * Read-only Host Authority adapter for signed task-to-project routes.
 *
 * The source returns only the compact JWS for a host-resolved taskRef. The
 * caller cannot nominate projectRef, manifestDigest, repository or workspace.
 * This adapter verifies a route receipt; it does not issue routes, persist
 * route records, verify Task Manifest contents, or create project authority.
 */
export function createSignedTaskRouteProvider({
  routeSource,
  signingProvider,
  clock = () => new Date(),
  allowTestOnlyProvider = false
} = {}) {
  if (!routeSource ||
      typeof routeSource.readSignedTaskRouteByTaskRef !== "function") {
    throw new TypeError("TASK_ROUTE_SOURCE_PORT_REQUIRED");
  }
  if (!signingProvider ||
      typeof signingProvider.resolvePublicKey !== "function" ||
      typeof signingProvider.getProviderIdentity !== "function") {
    throw new TypeError("TASK_ROUTE_TRUSTED_KEY_RESOLVER_REQUIRED");
  }
  if (typeof clock !== "function" ||
      typeof allowTestOnlyProvider !== "boolean") {
    throw new TypeError("TASK_ROUTE_PROVIDER_CONFIGURATION_INVALID");
  }

  const provider = Object.freeze({
    version: SIGNED_TASK_ROUTE_PROVIDER_VERSION,
    testOnly: allowTestOnlyProvider === true,
    productionEligible: routeSource.productionEligible === true &&
      routeSource.testOnly !== true &&
      signingProvider.productionEligible === true &&
      signingProvider.testOnly !== true &&
      allowTestOnlyProvider === false,

    async resolveVerifiedTaskRoute(input) {
      if (!exactDataObject(input, ["taskRef"]) || !isText(input.taskRef, 256)) {
        fail("TASK_ROUTE_LOOKUP_INPUT_INVALID");
      }

      let token;
      try {
        token = await routeSource.readSignedTaskRouteByTaskRef(input.taskRef);
      } catch {
        fail("TASK_ROUTE_SOURCE_UNAVAILABLE");
      }
      if (token === null) return null;
      if (typeof token !== "string" || token.length < 10 || token.length > 131072) {
        fail("TASK_ROUTE_SOURCE_RECORD_INVALID");
      }

      const identity = await resolveProviderIdentity(signingProvider, allowTestOnlyProvider);
      const verified = await verifyLocalEs256CompactJwsAsync(token, {
        typ: TASK_ROUTE_RECEIPT_JWS_TYPE,
        resolveKey: async keyId => {
          let keyInfo;
          try {
            keyInfo = await signingProvider.resolvePublicKey(keyId);
          } catch {
            return null;
          }
          if (!keyInfo ||
              keyInfo.providerId !== identity.providerId ||
              keyInfo.issuerId !== identity.issuerId) return null;
          return keyInfo;
        },
        validateClaims: claims => validateClaims(claims, input.taskRef)
      });
      if (verified.valid !== true) {
        fail("TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID");
      }

      const claims = verified.claims;
      if (verified.issuerId !== claims.issuerId) {
        fail("TASK_ROUTE_ISSUER_MISMATCH");
      }
      const nowValue = clock();
      const nowMs = nowValue instanceof Date ? nowValue.getTime() : NaN;
      if (!Number.isFinite(nowMs)) fail("TASK_ROUTE_HOST_CLOCK_INVALID");
      if (Date.parse(claims.issuedAt) > nowMs ||
          Date.parse(claims.expiresAt) <= nowMs) {
        fail("TASK_ROUTE_OUTSIDE_VALIDITY_WINDOW");
      }

      return Object.freeze({
        schemaVersion: claims.schemaVersion,
        status: "verified",
        taskRef: claims.taskRef,
        projectRef: claims.projectRef,
        manifestDigest: claims.manifestDigest,
        routeDigest: routeDigest(claims)
      });
    }
  });
  PROVIDERS.add(provider);
  return provider;
}

export function isSignedTaskRouteProvider(value) {
  return value !== null && typeof value === "object" && PROVIDERS.has(value);
}
