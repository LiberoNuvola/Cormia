import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectWindowsHostAuthorityReadOnlyInventoryV01,
  HOST_AUTHORITY_SOURCE_ARTIFACTS_V01,
  WINDOWS_HOST_AUTHORITY_READONLY_INVENTORY_VERSION
} from "./windows-host-authority-readonly-inventory-v0.1.mjs";
import { HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01 } from "../host-authority-provider-preflight-v0.1.mjs";

const principal = async () => ({
  providerRef: "test-principal", principalClass: "windows-account",
  authenticated: true, isSystem: false
});
const installation = async () => ({
  status: "verified", installationScopeRef: "installation:windows:test",
  scopeRevision: "test/0.1"
});
const servicesMissing = async () => ({
  schemaVersion: "cormia-windows-service-identity-preflight-v0.1.1",
  probeMode: "read-only-scm-sid-and-native-named-pipe-api-discovery",
  identities: ["CormiaHostAuthority", "CormiaRuntime"].map(serviceName => ({
    serviceName, serviceRegistered: false, serviceState: "not-registered",
    sidResolution: "not-registered-or-unresolved", serviceSidType: "not-registered",
    candidateIsVerified: false
  }))
});async function makeRoot(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cormia-host-authority-inventory-")));
  t.after(async () => rm(root, { recursive: true, force: true }));
  for (const relative of [
    HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.operator.identity"][0],
    HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.trusted-clock"][0],
    ...HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["project.mandate.store"],
    ...HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["task.route-provider"]
  ]) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "export const testFixture = true;\n", "utf8");
  }
  return root;
}
function testOptions(repositoryRoot) {
  return {
    repositoryRoot, platform: "win32", readPrincipal: principal,
    readInstallationScope: installation, readServices: servicesMissing,
    allowTestOnlyDependencies: true
  };
}

test("collects all fixed roles and keeps source presence separate from provider authority", async t => {
  const root = await makeRoot(t);
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(root));
  assert.equal(result.schemaVersion, "cormia.windows-host-authority-readonly-inventory/0.1.0");
  assert.equal(result.authorityStatus, "not-authorized");
  assert.equal(result.productionEligible, false);
  assert.equal(result.providerSourceInventory.length, 43);
  assert.equal(new Set(result.providerSourceInventory.map(item => item.roleId)).size, 43);
  const identity = result.providerSourceInventory.find(item => item.roleId === "host.operator.identity");
  assert.equal(identity.sourceStatus, "source-present");
  const provider = result.snapshot.providers.find(item => item.roleId === "host.operator.identity");
  assert.equal(provider.availability, "unavailable");
  assert.equal(provider.productionEligible, false);
  assert.equal(provider.hostOwned, false);
  assert.equal(result.preflight.status, "BLOCKED");
});
test("the clock candidate source is mapped without fabricating provider availability", async t => {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(await makeRoot(t)));
  const clock = result.providerSourceInventory.find(item => item.roleId === "host.trusted-clock");
  assert.equal(clock.sourceStatus, "source-present");
  const clockProvider = result.snapshot.providers.find(item => item.roleId === "host.trusted-clock");
  assert.equal(clockProvider.availability, "unavailable");
  assert.equal(clockProvider.productionEligible, false);
  assert.equal(clockProvider.hostOwned, false);
  const stillUnmapped = result.providerSourceInventory.find(item => item.roleId === "host.operator.consent");
  assert.equal(stillUnmapped.sourceStatus, "not-mapped");
  assert.equal(result.snapshot.providers.find(item => item.roleId === "host.operator.consent").availability, "unavailable");
});
test("maps the dedicated native Mandate Store candidate without granting provider availability", async t => {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(await makeRoot(t)));
  const store = result.providerSourceInventory.find(item => item.roleId === "project.mandate.store");
  assert.equal(store.sourceStatus, "source-present");
  assert.deepEqual(
    store.sourceArtifacts.map(item => item.path),
    HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["project.mandate.store"]
  );
  const provider = result.snapshot.providers.find(item => item.roleId === "project.mandate.store");
  assert.equal(provider.availability, "unavailable");
  assert.equal(provider.productionEligible, false);
  assert.equal(provider.hostOwned, false);
  assert.equal(provider.identityVerified, false);
  assert.equal(provider.evidenceStatus, "none");
  assert.equal(result.preflight.status, "BLOCKED");
});
test("maps the signed Task Route verifier, persistent catalog and authenticated issuer without granting provider availability", async t => {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(await makeRoot(t)));
  const route = result.providerSourceInventory.find(item => item.roleId === "task.route-provider");
  assert.equal(route.sourceStatus, "source-present");
  assert.deepEqual(
    route.sourceArtifacts.map(item => item.path),
    HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["task.route-provider"]
  );
  const provider = result.snapshot.providers.find(item => item.roleId === "task.route-provider");
  assert.equal(provider.availability, "unavailable");
  assert.equal(provider.productionEligible, false);
  assert.equal(provider.hostOwned, false);
  assert.equal(provider.identityVerified, false);
  assert.equal(provider.evidenceStatus, "none");
  assert.equal(result.preflight.status, "BLOCKED");
});
test("maps persistent revocation journal and TPM anchor sources without granting provider authority", async t => {
  const root = await makeRoot(t);
  for (const relative of HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.revocation.anti-rollback-anchor"]) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "export const testFixture = true;\\n", "utf8");
  }
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(root));
  const revocation = result.providerSourceInventory.find(item =>
    item.roleId === "host.revocation.anti-rollback-anchor");
  assert.equal(revocation.sourceStatus, "source-present");
  assert.deepEqual(
    revocation.sourceArtifacts.map(item => item.path),
    HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.revocation.anti-rollback-anchor"]
  );
  const provider = result.snapshot.providers.find(item =>
    item.roleId === "host.revocation.anti-rollback-anchor");
  assert.equal(provider.availability, "unavailable");
  assert.equal(provider.productionEligible, false);
  assert.equal(provider.hostOwned, false);
  assert.equal(provider.identityVerified, false);
  assert.equal(provider.evidenceStatus, "none");
  assert.equal(result.preflight.status, "BLOCKED");
});
test("service absence produces separate package, identity and ACL blockers", async t => {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(await makeRoot(t)));
  assert.equal(result.snapshot.hostContext.packageIntegrity, "missing");
  assert.equal(result.snapshot.hostContext.serviceIdentity, "missing");
  assert.equal(result.snapshot.hostContext.serviceAcl, "missing");
  assert.equal(result.hostObservation.services.registeredCount, 0);
});
test("principal and installation scope are reduced to non-authorizing observations", async t => {
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(await makeRoot(t)));
  assert.equal(result.hostObservation.processPrincipal.authenticated, true);
  assert.equal(result.hostObservation.processPrincipal.humanIdentityProven, false);
  assert.equal(result.hostObservation.processPrincipal.projectAuthorityGranted, false);
  assert.equal(result.hostObservation.installationScope.resolved, true);
  assert.equal(result.hostObservation.installationScope.isTrustAnchor, false);
  assert.equal("sid" in result.hostObservation.processPrincipal, false);
});
test("collector leaves source tree byte-for-byte unchanged", async t => {
  const root = await makeRoot(t);
  const relative = HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.operator.identity"][0];
  const target = path.join(root, relative);
  const before = await readFile(target);
  const entriesBefore = await readdir(path.dirname(target));
  await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(root));
  assert.deepEqual(await readFile(target), before);
  assert.deepEqual(await readdir(path.dirname(target)), entriesBefore);
});
test("dependency overrides require explicit test-only opt-in", async t => {
  const root = await makeRoot(t);
  await assert.rejects(() => collectWindowsHostAuthorityReadOnlyInventoryV01({
    repositoryRoot: root, platform: "win32", readPrincipal: principal,
    readInstallationScope: installation, readServices: servicesMissing
  }), /READONLY_INVENTORY_TEST_SEAM_REQUIRES_EXPLICIT_OPT_IN/);
});
test("non-canonical repository roots are rejected before observation", async t => {
  const root = await makeRoot(t);
  const alias = path.join(path.dirname(root), "alias-" + path.basename(root));
  await symlink(root, alias, "junction");
  t.after(async () => rm(alias, { force: true }));
  await assert.rejects(() => collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(alias)),
    error => error?.code === "REPOSITORY_ROOT_NOT_CANONICAL");
});
test("source mappings are bounded to the authoritative fixed role set", () => {
  for (const roleId of Object.keys(HOST_AUTHORITY_SOURCE_ARTIFACTS_V01)) {
    assert.ok(HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.includes(roleId), roleId);
    assert.ok(HOST_AUTHORITY_SOURCE_ARTIFACTS_V01[roleId].length > 0);
  }
  assert.equal(WINDOWS_HOST_AUTHORITY_READONLY_INVENTORY_VERSION, "0.1.0");
});

test("mapped source absence is distinct from an unmapped role", async t => {
  const root = await makeRoot(t);
  const source = HOST_AUTHORITY_SOURCE_ARTIFACTS_V01["host.operator.identity"][0];
  await rm(path.join(root, source));
  const result = await collectWindowsHostAuthorityReadOnlyInventoryV01(testOptions(root));
  assert.equal(result.providerSourceInventory.find(item => item.roleId === "host.operator.identity").sourceStatus, "source-absent");
  assert.equal(result.snapshot.providers.find(item => item.roleId === "host.operator.identity").availability, "missing");
  assert.equal(result.providerSourceInventory.find(item => item.roleId === "host.trusted-clock").sourceStatus, "source-present");
  assert.equal(result.snapshot.providers.find(item => item.roleId === "host.trusted-clock").availability, "unavailable");
});
