import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateHostAuthorityProviderPreflightV01,
  HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
  HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01
} from "./host-authority-provider-preflight-v0.1.mjs";

const digest = "sha256:" + "a".repeat(64);
function snapshot(overrides = {}) {
  const hostContext = {
    platform: "win32", installationScopeRef: "installation:windows:test-scope",
    contextDigest: digest, packageIntegrity: "verified", serviceIdentity: "verified",
    serviceAcl: "verified", ...overrides.hostContext
  };
  const providers = HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.map(roleId => ({
    roleId, providerRef: "host-provider:" + roleId, contractVersion: "0.1.0",
    availability: "available", productionEligible: true, testOnly: false,
    hostOwned: true, identityVerified: true, contextDigest: hostContext.contextDigest,
    evidenceStatus: "independently-verified", evidenceRef: "sha256:" + "b".repeat(64)
  }));
  for (const [roleId, patch] of Object.entries(overrides.providers ?? {})) {
    const target = providers.find(item => item.roleId === roleId);
    if (target) Object.assign(target, patch);
  }
  return { schemaVersion: HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
    generatedAt: "2026-12-13T10:00:00.000Z", hostContext, providers };
}

test("all roles yield independent-review state, never production-ready", () => {
  const result = evaluateHostAuthorityProviderPreflightV01(snapshot());
  assert.equal(result.status, "READY_FOR_INDEPENDENT_REVIEW");
  assert.equal(result.decisionClass, "metadata-only");
  assert.equal(result.requiredRoleCount, HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.length);
});
test("missing provider role fails closed with exact blocker", () => {
  const input = snapshot();
  input.providers = input.providers.filter(item => item.roleId !== "project.consent.receipt-verifier");
  const result = evaluateHostAuthorityProviderPreflightV01(input);
  assert.equal(result.status, "BLOCKED");
  assert.ok(result.blockers.some(item => item.code === "PROVIDER_ROLE_MISSING" &&
    item.roleId === "project.consent.receipt-verifier"));
});
test("test-only, ineligible, unowned and synthetic providers are rejected", () => {
  const result = evaluateHostAuthorityProviderPreflightV01(snapshot({ providers: {
    "host.key.cng-signing-provider": { productionEligible: false, testOnly: true, evidenceStatus: "synthetic" },
    "host.bootstrap.independent-pin": { hostOwned: false, identityVerified: false }
  }}));
  const codes = result.blockers.map(item => item.code);
  for (const code of ["PROVIDER_NOT_PRODUCTION_ELIGIBLE", "TEST_ONLY_PROVIDER_REJECTED",
    "INDEPENDENT_PROVIDER_EVIDENCE_MISSING", "PROVIDER_NOT_HOST_OWNED", "PROVIDER_IDENTITY_UNVERIFIED"]) {
    assert.ok(codes.includes(code), code);
  }
});
test("host context substitution is rejected", () => {
  const result = evaluateHostAuthorityProviderPreflightV01(snapshot({ providers: {
    "workspace.native-write-adapter": { contextDigest: "sha256:" + "c".repeat(64) }
  }}));
  assert.ok(result.blockers.some(item => item.code === "PROVIDER_HOST_CONTEXT_MISMATCH" &&
    item.roleId === "workspace.native-write-adapter"));
});
test("duplicate and unknown roles are rejected", () => {
  const input = snapshot();
  input.providers.push({ ...input.providers[0] });
  input.providers.push({ ...input.providers[0], roleId: "invented.provider" });
  const result = evaluateHostAuthorityProviderPreflightV01(input);
  assert.ok(result.blockers.some(item => item.code === "PROVIDER_ROLE_DUPLICATE"));
  assert.ok(result.blockers.some(item => item.code === "PROVIDER_ROLE_UNKNOWN"));
});
test("package, service identity and ACL blockers remain distinct", () => {
  const result = evaluateHostAuthorityProviderPreflightV01(snapshot({ hostContext: {
    packageIntegrity: "missing", serviceIdentity: "unverified", serviceAcl: "missing"
  }}));
  const codes = result.blockers.map(item => item.code);
  assert.ok(codes.includes("HOST_PACKAGE_PROOF_MISSING"));
  assert.ok(codes.includes("HOST_SERVICE_IDENTITY_UNVERIFIED"));
  assert.ok(codes.includes("HOST_SERVICE_ACL_PROOF_MISSING"));
});
test("malformed snapshots reject callbacks without invoking them", () => {
  let invoked = false;
  const input = snapshot();
  input.providers[0].productionEligible = () => { invoked = true; return true; };
  const result = evaluateHostAuthorityProviderPreflightV01(input);
  assert.equal(result.status, "BLOCKED");
  assert.equal(invoked, false);
  assert.equal(result.blockers[0].code, "PREFLIGHT_SNAPSHOT_INVALID");
});

test("mandate, Project Binding and PNC key authorities remain distinct roles", () => {
  const roles = HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01;
  for (const role of ["project.mandate.key-provider", "host-authority.project-binding.key-provider", "immortal.pnc.key-provider"]) {
    assert.ok(roles.includes(role), role);
  }
  assert.equal(new Set(roles).size, roles.length);
});
