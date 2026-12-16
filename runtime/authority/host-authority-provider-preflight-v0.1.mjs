/**
 * Non-activating Host Authority provider readiness evaluator.
 * Metadata-only: no filesystem, process, IPC, key, trust-store, service,
 * session, lease, Catalog or workspace operation is performed.
 * A clear result is a review candidate, never production authorization.
 */
export const HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION = "0.1.0";

export const HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01 = Object.freeze([
  "host.package.integrity", "host.service.identity", "host.service.pipe-acl", "host.trusted-clock",
  "host.installation.scope", "host.operator.identity", "host.operator.consent",
  "host.bootstrap.independent-pin", "host.key.descriptor-store",
  "host.key.cng-signing-provider", "host.revocation.anti-rollback-anchor",
  "project.catalog", "project.registration-verifier", "project.descriptor-store",
  "project.identity.steward", "project.identity.accountability",
  "project.mandate.store", "project.mandate.signature-verifier", "project.mandate.key-provider",
  "project.consent.receipt-verifier", "project.mandate.revocation",
  "project.host-policy", "project.lifecycle-journal", "project.binding.signed-resolver",
  "host-authority.project-binding.independent-verifier", "host-authority.project-binding.key-provider",
  "immortal.pnc.signed-contract-store", "immortal.pnc.key-provider",
  "immortal.pnc.independent-pin-reader", "immortal.gov29.canonical-replay",
  "immortal.application-profile.adoption", "immortal.operation-decision-evidence",
  "task.manifest.catalog", "task.route-provider", "task.planning-context-provider",
  "task.result-verifier", "task.evidence-writer", "resource.independent-lease-provider",
  "workspace.task-worktree-manager", "workspace.operation-context-provider",
  "workspace.native-write-adapter", "host-authority.project-session-provider",
  "runtime.windows-service-host"
]);

const ROLE_SET = new Set(HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SNAPSHOT_KEYS = ["schemaVersion", "generatedAt", "hostContext", "providers"];
const HOST_KEYS = ["platform", "installationScopeRef", "contextDigest", "packageIntegrity", "serviceIdentity", "serviceAcl"];
const PROVIDER_KEYS = [
  "roleId", "providerRef", "contractVersion", "availability", "productionEligible",
  "testOnly", "hostOwned", "identityVerified", "contextDigest", "evidenceStatus", "evidenceRef"
];

function plainDataObject(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some(key => typeof key !== "string" || !keys.includes(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return own.every(key => descriptors[key]?.enumerable === true && Object.hasOwn(descriptors[key], "value"));
}
function text(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}
function blocker(code, roleId = null) {
  return Object.freeze({ code, roleId });
}
function validateSnapshot(snapshot) {
  if (!plainDataObject(snapshot, SNAPSHOT_KEYS) ||
      snapshot.schemaVersion !== HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION ||
      !text(snapshot.generatedAt) || !Number.isFinite(Date.parse(snapshot.generatedAt)) ||
      !plainDataObject(snapshot.hostContext, HOST_KEYS) || !Array.isArray(snapshot.providers)) return false;
  const host = snapshot.hostContext;
  if (host.platform !== "win32" || !text(host.installationScopeRef) ||
      !DIGEST.test(host.contextDigest) ||
      !["verified", "missing", "unverified"].includes(host.packageIntegrity) ||
      !["verified", "missing", "unverified"].includes(host.serviceIdentity) ||
      !["verified", "missing", "unverified"].includes(host.serviceAcl)) return false;
  return snapshot.providers.every(provider =>
    plainDataObject(provider, PROVIDER_KEYS) && text(provider.roleId) &&
    (provider.providerRef === null || text(provider.providerRef)) &&
    (provider.contractVersion === null || text(provider.contractVersion)) &&
    ["available", "missing", "unavailable"].includes(provider.availability) &&
    typeof provider.productionEligible === "boolean" &&
    typeof provider.testOnly === "boolean" &&
    typeof provider.hostOwned === "boolean" &&
    typeof provider.identityVerified === "boolean" &&
    (provider.contextDigest === null || DIGEST.test(provider.contextDigest)) &&
    ["independently-verified", "synthetic", "none"].includes(provider.evidenceStatus) &&
    (provider.evidenceRef === null || text(provider.evidenceRef))
  );
}

/** Evaluates host-supplied metadata only; never invokes provider callbacks. */
export function evaluateHostAuthorityProviderPreflightV01(snapshot) {
  if (!validateSnapshot(snapshot)) return Object.freeze({
    version: HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
    status: "BLOCKED",
    decisionClass: "metadata-only",
    blockers: Object.freeze([blocker("PREFLIGHT_SNAPSHOT_INVALID")]),
    checkedRoleCount: 0,
    requiredRoleCount: HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.length
  });

  const blockers = [];
  const host = snapshot.hostContext;
  if (host.packageIntegrity !== "verified") blockers.push(blocker(
    host.packageIntegrity === "missing" ? "HOST_PACKAGE_PROOF_MISSING" : "HOST_PACKAGE_INTEGRITY_UNVERIFIED"));
  if (host.serviceIdentity !== "verified") blockers.push(blocker(
    host.serviceIdentity === "missing" ? "HOST_SERVICE_IDENTITY_MISSING" : "HOST_SERVICE_IDENTITY_UNVERIFIED"));
  if (host.serviceAcl !== "verified") blockers.push(blocker(
    host.serviceAcl === "missing" ? "HOST_SERVICE_ACL_PROOF_MISSING" : "HOST_SERVICE_ACL_UNVERIFIED"));

  const byRole = new Map();
  for (const provider of snapshot.providers) {
    if (!ROLE_SET.has(provider.roleId)) {
      blockers.push(blocker("PROVIDER_ROLE_UNKNOWN", provider.roleId));
      continue;
    }
    if (byRole.has(provider.roleId)) {
      blockers.push(blocker("PROVIDER_ROLE_DUPLICATE", provider.roleId));
      continue;
    }
    byRole.set(provider.roleId, provider);
  }

  for (const roleId of HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01) {
    const provider = byRole.get(roleId);
    if (!provider) {
      blockers.push(blocker("PROVIDER_ROLE_MISSING", roleId));
      continue;
    }
    if (provider.availability !== "available") blockers.push(blocker(
      provider.availability === "missing" ? "PROVIDER_NOT_IMPLEMENTED" : "PROVIDER_UNAVAILABLE", roleId));
    if (provider.productionEligible !== true) blockers.push(blocker("PROVIDER_NOT_PRODUCTION_ELIGIBLE", roleId));
    if (provider.testOnly === true) blockers.push(blocker("TEST_ONLY_PROVIDER_REJECTED", roleId));
    if (provider.hostOwned !== true) blockers.push(blocker("PROVIDER_NOT_HOST_OWNED", roleId));
    if (provider.identityVerified !== true) blockers.push(blocker("PROVIDER_IDENTITY_UNVERIFIED", roleId));
    if (provider.contextDigest !== host.contextDigest) blockers.push(blocker("PROVIDER_HOST_CONTEXT_MISMATCH", roleId));
    if (provider.evidenceStatus !== "independently-verified" || !text(provider.evidenceRef)) {
      blockers.push(blocker("INDEPENDENT_PROVIDER_EVIDENCE_MISSING", roleId));
    }
    if (!text(provider.providerRef) || !text(provider.contractVersion)) {
      blockers.push(blocker("PROVIDER_IDENTITY_METADATA_INCOMPLETE", roleId));
    }
  }
  const frozen = Object.freeze(blockers);
  return Object.freeze({
    version: HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
    status: frozen.length === 0 ? "READY_FOR_INDEPENDENT_REVIEW" : "BLOCKED",
    decisionClass: "metadata-only",
    blockers: frozen,
    checkedRoleCount: byRole.size,
    requiredRoleCount: HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.length
  });
}
