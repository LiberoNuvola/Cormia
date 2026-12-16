import { createHash } from "node:crypto";

import {
  validateLocalAutonomousProjectMandateClaims
} from "./local-autonomous-project-authority.mjs";
import {
  canonicalizeLocalClaims
} from "./local-runtime-capability-grants.mjs";
import {
  verifyLocalEs256CompactJwsAsync
} from "./local-es256-jws-profile-async-v0-1.mjs";

export const LOCAL_AUTONOMOUS_PROJECT_MANDATE_AUTHORITY_VERSION = "0.1.0";
export const LOCAL_AUTONOMOUS_PROJECT_MANDATE_SCHEMA_ID =
  "urn:immortal-aep:schema:local-autonomous-project-mandate:0.1.0";
export const LOCAL_AUTONOMOUS_PROJECT_MANDATE_JWS_TYPE =
  "application/immortal-aep-local-autonomous-project-mandate+jws";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const HOST_CONTEXT_KEYS = [
  "issuerId", "projectRef", "repositoryRef", "workspaceRef", "workerId", "runtimeId"
];
const REQUEST_KEYS = [
  "mandateId", "claimsSchemaId", "expectedClaimsDigest", "expectedHost", "now"
];
const MANDATE_CLAIM_KEYS = [
  "schemaVersion", "mandateId", "issuerId", "operatorPrincipalId", "subject",
  "project", "workspace", "allowedOperations", "gitPolicy", "networkPolicy",
  "resourceBudget", "autonomyPolicy", "protectedActions", "issuedAt", "notBefore",
  "expiresAt", "delegable", "operatorConsentDigest", "executionProfileIds"
];
const MANDATE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROTECTED_ACTIONS = new Set([
  "push-protected-branch", "merge-protected-branch", "release",
  "production-deploy", "read-secret-material", "wallet-signing",
  "fund-transfer", "cardano-settlement", "change-trust-anchor", "widen-mandate"
]);
const HOSTNAME_PATTERN = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

export class LocalAutonomousProjectMandateAuthorityError extends Error {
  constructor(code = "LOCAL_PROJECT_MANDATE_AUTHORITY_UNAVAILABLE") {
    super("The trusted local project mandate could not be verified.");
    this.name = "LocalAutonomousProjectMandateAuthorityError";
    this.code = code;
  }
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, expected) {
  if (!isPlainRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string")) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key =>
    !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key], "value")
  )) return false;
  const actual = keys.sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index]);
}

function validateHostContext(value) {
  if (!hasExactKeys(value, HOST_CONTEXT_KEYS) ||
      HOST_CONTEXT_KEYS.some(key =>
        typeof value[key] !== "string" ||
        value[key].length < 1 ||
        value[key].length > 512 ||
        value[key].trim() !== value[key]
      )) {
    throw new LocalAutonomousProjectMandateAuthorityError(
      "MANDATE_EXPECTED_HOST_INVALID"
    );
  }
  return value;
}

function parseCanonicalTime(value) {
  if (typeof value !== "string") return NaN;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return NaN;
  return new Date(milliseconds).toISOString() === value ? milliseconds : NaN;
}

function isRfc3339DateTime(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    zone, , zoneHourText, zoneMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 1 || month < 1 || month > 12 ||
      hour > 23 || minute > 59 || second > 59) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31, leapYear ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31
  ][month - 1];
  if (day < 1 || day > daysInMonth) return false;
  if (zone !== "Z" &&
      (Number(zoneHourText) > 23 || Number(zoneMinuteText) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}
function claimsDigest(claims) {
  return "sha256:" + createHash("sha256")
    .update(canonicalizeLocalClaims(claims), "utf8")
    .digest("hex");
}

function isBoundedText(value, maximum) {
  return typeof value === "string" && value.length >= 1 &&
    value.length <= maximum;
}

function isSafeIntegerInRange(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function validateSignedMandateClaims(claims) {
  if (!hasExactKeys(claims, MANDATE_CLAIM_KEYS)) {
    return { valid: false, reason: "invalid-mandate-schema-root-or-extra-property" };
  }

  const policyVerdict = validateLocalAutonomousProjectMandateClaims(claims);
  if (!policyVerdict.valid) return policyVerdict;

  if (!MANDATE_ID_PATTERN.test(claims.mandateId) ||
      !isBoundedText(claims.issuerId, 256) ||
      !isBoundedText(claims.operatorPrincipalId, 256) ||
      !isBoundedText(claims.subject.workerId, 256) ||
      !isBoundedText(claims.subject.runtimeId, 256) ||
      !isBoundedText(claims.project.projectRef, 256) ||
      !isBoundedText(claims.project.repositoryRef, 512) ||
      !isBoundedText(claims.project.baseRef, 256) ||
      !isBoundedText(claims.workspace.workspaceRef, 256) ||
      claims.workspace.excludedPaths.length > 128 ||
      !isRfc3339DateTime(claims.issuedAt) ||
      !isRfc3339DateTime(claims.notBefore) ||
      !isRfc3339DateTime(claims.expiresAt) ||
      claims.allowedOperations.length < 1 ||
      claims.allowedOperations.length > 32 ||
      claims.executionProfileIds.length > 64 ||
      !/^sha256:[a-f0-9]{64}$/.test(claims.operatorConsentDigest)) {
    return { valid: false, reason: "invalid-mandate-schema-field-bounds" };
  }

  if (!/^[A-Za-z0-9._/-]{1,64}$/.test(claims.gitPolicy.branchPrefix) ||
      typeof claims.gitPolicy.autoPushFeatureBranch !== "boolean" ||
      typeof claims.gitPolicy.autoCreatePullRequest !== "boolean") {
    return { valid: false, reason: "invalid-mandate-schema-git-policy" };
  }

  if (claims.networkPolicy.allowedHttpsHosts.length > 64 ||
      new Set(claims.networkPolicy.allowedHttpsHosts).size !==
        claims.networkPolicy.allowedHttpsHosts.length ||
      !claims.networkPolicy.allowedHttpsHosts.every(host =>
        typeof host === "string" && HOSTNAME_PATTERN.test(host)
      )) {
    return { valid: false, reason: "invalid-mandate-schema-network-policy" };
  }

  const budget = claims.resourceBudget;
  if (!isSafeIntegerInRange(budget.maxConcurrentTasks, 1, 8) ||
      !isSafeIntegerInRange(budget.maxAttemptsPerTask, 1, 100) ||
      !isSafeIntegerInRange(budget.maxRuntimeMinutes, 1, 10080) ||
      !isSafeIntegerInRange(budget.maxCpuHeavyMinutes, 1, 1440) ||
      !isSafeIntegerInRange(budget.maxMemoryMiB, 256, 1048576)) {
    return { valid: false, reason: "invalid-mandate-schema-resource-budget" };
  }

  if (claims.autonomyPolicy.continueIndependentTasksOnBlock !== true ||
      claims.autonomyPolicy.stopOnTrustFailure !== true) {
    return { valid: false, reason: "invalid-mandate-schema-autonomy-policy" };
  }

  if (claims.protectedActions.length < 1 ||
      new Set(claims.protectedActions).size !== claims.protectedActions.length ||
      !claims.protectedActions.every(action => PROTECTED_ACTIONS.has(action))) {
    return { valid: false, reason: "invalid-mandate-schema-protected-actions" };
  }

  return { valid: true };
}
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function validateRequest(input) {
  if (!hasExactKeys(input, REQUEST_KEYS) ||
      typeof input.mandateId !== "string" ||
      input.mandateId.length < 1 || input.mandateId.length > 256 ||
      input.claimsSchemaId !== LOCAL_AUTONOMOUS_PROJECT_MANDATE_SCHEMA_ID ||
      typeof input.expectedClaimsDigest !== "string" ||
      !DIGEST_PATTERN.test(input.expectedClaimsDigest) ||
      !Number.isFinite(parseCanonicalTime(input.now))) {
    throw new LocalAutonomousProjectMandateAuthorityError(
      "MANDATE_REQUEST_INVALID"
    );
  }
  return {
    ...input,
    expectedHost: validateHostContext(input.expectedHost),
    nowMs: parseCanonicalTime(input.now)
  };
}

function checkHostBinding(claims, expectedHost) {
  return claims.issuerId === expectedHost.issuerId &&
    claims.project.projectRef === expectedHost.projectRef &&
    claims.project.repositoryRef === expectedHost.repositoryRef &&
    claims.workspace.workspaceRef === expectedHost.workspaceRef &&
    claims.subject.workerId === expectedHost.workerId &&
    claims.subject.runtimeId === expectedHost.runtimeId;
}

function statusAt(claims, nowMs) {
  const issuedAt = Date.parse(claims.issuedAt);
  const notBefore = Date.parse(claims.notBefore);
  const expiresAt = Date.parse(claims.expiresAt);
  if (issuedAt > nowMs || notBefore > nowMs) return "pending";
  if (expiresAt <= nowMs) return "expired";
  return "active";
}

/**
 * Implements the existing ADR-0010 mandateAuthority.verifyAndLoad port.
 *
 * The mandate store is a host-owned, read-only source of compact signed JWS
 * records. The key resolver must independently enforce active-key status and
 * the ADR-0009 bootstrap pin. This module verifies ES256, claim schema,
 * canonical claims digest, issuer and immutable project/worker bindings.
 *
 * It does not create mandates, establish the bootstrap pin, authenticate the
 * operator, verify the consent receipt, reconcile revocation, or provide a
 * durable/ACL-protected mandate store. Those remain separate required
 * authorities; this adapter alone cannot authorize autonomous execution.
 */
export function createLocalAutonomousProjectMandateAuthority({
  mandateStore,
  signingProvider,
  clock = () => new Date()
} = {}) {
  if (!mandateStore ||
      typeof mandateStore.readSignedMandateById !== "function") {
    throw new TypeError("A trusted mandateStore.readSignedMandateById port is required.");
  }
  if (!signingProvider ||
      typeof signingProvider.resolvePublicKey !== "function" ||
      typeof signingProvider.getProviderIdentity !== "function") {
    throw new TypeError("A trusted host signing/key-resolution provider is required.");
  }
  if (typeof clock !== "function") throw new TypeError("clock must be a trusted host function.");

  return Object.freeze({
    async verifyAndLoad(input) {
      const request = validateRequest(input);
      const currentTime = clock();
      const clockMs = currentTime instanceof Date ? currentTime.getTime() :
        typeof currentTime === "string" ? parseCanonicalTime(currentTime) :
        typeof currentTime === "number" ? currentTime : NaN;
      if (!Number.isFinite(clockMs) || request.nowMs > clockMs) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_CLOCK_BINDING_MISMATCH"
        );
      }

      let providerIdentity;
      try {
        providerIdentity = await signingProvider.getProviderIdentity();
      } catch {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_KEY_PROVIDER_UNAVAILABLE"
        );
      }
      if (!isPlainRecord(providerIdentity) ||
          typeof providerIdentity.providerId !== "string" ||
          providerIdentity.providerId.length < 1 ||
          providerIdentity.productionEligible !== true ||
          providerIdentity.testOnly === true) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_KEY_PROVIDER_NOT_PRODUCTION_ELIGIBLE"
        );
      }

      let token;
      try {
        token = await mandateStore.readSignedMandateById(request.mandateId);
      } catch {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_STORE_UNAVAILABLE"
        );
      }
      if (token === null) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_NOT_FOUND"
        );
      }
      if (typeof token !== "string") {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_STORE_RECORD_INVALID"
        );
      }

      const verified = await verifyLocalEs256CompactJwsAsync(token, {
        resolveKey: async keyId => {
          const keyInfo = await signingProvider.resolvePublicKey(keyId);
          if (!keyInfo || keyInfo.providerId !== providerIdentity.providerId) return null;
          return keyInfo;
        },
        typ: LOCAL_AUTONOMOUS_PROJECT_MANDATE_JWS_TYPE,
        validateClaims: validateSignedMandateClaims
      });
      if (verified.valid !== true) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_SIGNATURE_OR_CLAIMS_INVALID"
        );
      }

      const claims = verified.claims;
      if (verified.issuerId !== request.expectedHost.issuerId ||
          claims.mandateId !== request.mandateId ||
          !checkHostBinding(claims, request.expectedHost)) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_HOST_OR_ID_BINDING_MISMATCH"
        );
      }

      const actualDigest = claimsDigest(claims);
      if (actualDigest !== request.expectedClaimsDigest) {
        throw new LocalAutonomousProjectMandateAuthorityError(
          "MANDATE_CLAIMS_DIGEST_MISMATCH"
        );
      }

      return Object.freeze({
        verificationStatus: "verified",
        keyStatus: "active",
        mandateStatus: statusAt(claims, clockMs),
        issuerId: verified.issuerId,
        claimsDigest: actualDigest,
        claims: deepFreeze(structuredClone(claims))
      });
    }
  });
}
