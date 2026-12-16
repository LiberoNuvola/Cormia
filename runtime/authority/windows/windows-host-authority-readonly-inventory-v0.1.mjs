/**
 * Windows Host Authority read-only inventory collector — candidate v0.1.
 * Reads fixed source artifacts and bounded Windows service/process metadata.
 * It never imports the protected provider graph or performs activation.
 */
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateHostAuthorityProviderPreflightV01,
  HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
  HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01
} from "../host-authority-provider-preflight-v0.1.mjs";
import { createWindowsProcessPrincipalProvider } from "./windows-process-principal-provider.mjs";
import { createWindowsInstallationScopeProvider } from "./windows-installation-scope-provider.mjs";

export const WINDOWS_HOST_AUTHORITY_READONLY_INVENTORY_VERSION = "0.1.0";
export const ProductionEligible = false;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPOSITORY_ROOT = resolve(MODULE_DIR, "../../..");
const MAX_SOURCE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_POWERSHELL_OUTPUT_BYTES = 32768;
const SERVICE_NAMES = Object.freeze(["CormiaHostAuthority", "CormiaRuntime"]);

export const HOST_AUTHORITY_SOURCE_ARTIFACTS_V01 = Object.freeze({
  "host.package.integrity": ["runtime/authority/windows/native/windows-host-authority-package-verifier-v0.1.cs"],
  "host.service.identity": [
    "runtime/authority/windows/native/windows-host-authority-service-host-v0.1.cs",
    "runtime/authority/windows/native/windows-named-pipe-peer-token-authenticator-v0.1.cs"
  ],
  "host.service.pipe-acl": [
    "runtime/authority/windows/native/windows-named-pipe-peer-token-authenticator-v0.1.cs",
    "runtime/authority/windows/native/windows-named-pipe-ipc-server-v0.1.cs"
  ],
  "host.installation.scope": ["runtime/authority/windows/windows-installation-scope-provider.mjs"],
  "host.operator.identity": ["runtime/authority/windows/windows-process-principal-provider.mjs"],
  "host.trusted-clock": ["runtime/authority/windows/windows-host-clock-provider-v0.1.mjs"],
  "host.bootstrap.independent-pin": ["runtime/authority/windows/windows-persistent-host-trust-stores-v0.1.mjs"],
  "host.key.descriptor-store": ["runtime/authority/windows/windows-persistent-host-trust-stores-v0.1.mjs"],
  "host.key.cng-signing-provider": ["runtime/reference-worker/windows/windows-cng-local-host-signing-provider.mjs"],
  "host.revocation.anti-rollback-anchor": [
    "runtime/reference-worker/local-revocation-anchor-model.mjs",
    "runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs",
    "runtime/host/persistent-local-revocation-store.mjs",
    "runtime/host/windows-tpm-nv-dual-index-anchor-controller.mjs"
  ],
  "project.catalog": ["runtime/core/project-catalog.mjs"],
  "project.descriptor-store": ["runtime/core/project-catalog.mjs"],
  "project.identity.steward": ["runtime/core/trusted-project-context-resolver.mjs"],
  "project.identity.accountability": ["runtime/core/trusted-project-context-resolver.mjs"],
  "project.lifecycle-journal": ["runtime/core/project-lifecycle-journal.mjs"],
  "project.mandate.store": [
    "runtime/authority/windows/windows-native-project-mandate-store-v0.1.mjs",
    "runtime/authority/windows/windows-native-project-mandate-store-io-client-v0.1.mjs",
    "runtime/authority/windows/native/windows-project-mandate-store-native-io-v0.1.cs"
  ],
  "project.mandate.signature-verifier": ["runtime/reference-worker/local-autonomous-project-mandate-authority.mjs"],
  "project.mandate.key-provider": ["runtime/reference-worker/windows/windows-cng-local-host-signing-provider.mjs"],
  "project.binding.signed-resolver": ["runtime/host/signed-project-binding-resolver.mjs"],
  "host-authority.project-binding.independent-verifier": ["runtime/host/signed-project-binding-resolver.mjs"],
  "host-authority.project-binding.key-provider": ["runtime/reference-worker/windows/windows-cng-local-host-signing-provider.mjs"],
  "immortal.pnc.signed-contract-store": ["runtime/authority/immortal-pnc-verification-provider.mjs"],
  "immortal.pnc.key-provider": ["runtime/reference-worker/windows/windows-cng-local-host-signing-provider.mjs"],
  "immortal.pnc.independent-pin-reader": ["runtime/authority/windows/windows-persistent-host-trust-stores-v0.1.mjs"],
  "immortal.application-profile.adoption": ["runtime/authority/cormia-application-profile-policy-evaluator.mjs"],
  "task.manifest.catalog": ["runtime/core/project-task-store.mjs"],
  "task.route-provider": [
    "runtime/host/signed-task-route-provider.mjs",
    "runtime/host/persistent-task-route-catalog.mjs",
    "runtime/host/authenticated-task-route-issuer.mjs",
    "runtime/reference-worker/local-es256-jws-profile-async-v0-1.mjs"
  ],
  "task.planning-context-provider": ["runtime/host/llama-cpp-model-task-composition.mjs"],
  "workspace.task-worktree-manager": ["runtime/reference-worker/git-task-worktree-manager.mjs"],
  "workspace.operation-context-provider": ["runtime/reference-worker/git-worktree-operation-context-provider.mjs"],
  "workspace.native-write-adapter": ["runtime/reference-worker/windows-native-git-task-worktree-write-adapter.mjs"],
  "host-authority.project-session-provider": ["runtime/authority/windows/windows-host-authority-project-session-provider-v0.1.mjs"],
  "runtime.windows-service-host": ["runtime/authority/windows/native/windows-host-authority-service-host-v0.1.cs"]
});
const SOURCE_MAP = new Map(HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.map(roleId => [
  roleId, Object.freeze([...(HOST_AUTHORITY_SOURCE_ARTIFACTS_V01[roleId] ?? [])])
]));

function sha256(value) {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}
function safeErrorCode(error, fallback) {
  return typeof error?.code === "string" && /^[A-Z0-9_:-]{1,96}$/.test(error.code)
    ? error.code : fallback;
}
function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}
async function observeSourceArtifact(repositoryRoot, relativePath) {
  const fullPath = path.resolve(repositoryRoot, relativePath);
  if (!isWithin(repositoryRoot, fullPath)) {
    return Object.freeze({ path: relativePath, status: "rejected-path", sha256: null, bytes: null });
  }
  try {
    const info = await lstat(fullPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SOURCE_FILE_BYTES) {
      return Object.freeze({
        path: relativePath,
        status: info.isSymbolicLink() ? "reparse-point-rejected" : "not-regular-or-oversized",
        sha256: null, bytes: null
      });
    }
    const canonical = await realpath(fullPath);
    if (!isWithin(repositoryRoot, canonical) || path.resolve(canonical) !== fullPath) {
      return Object.freeze({ path: relativePath, status: "canonical-path-mismatch", sha256: null, bytes: null });
    }
    const bytes = await readFile(fullPath);
    if (bytes.length !== info.size || bytes.length > MAX_SOURCE_FILE_BYTES) {
      return Object.freeze({ path: relativePath, status: "source-changed-during-read", sha256: null, bytes: null });
    }
    return Object.freeze({ path: relativePath, status: "source-present", sha256: sha256(bytes), bytes: bytes.length });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return Object.freeze({ path: relativePath, status: "source-missing", sha256: null, bytes: null });
    }
    return Object.freeze({
      path: relativePath, status: "source-unreadable", sha256: null, bytes: null,
      errorCode: safeErrorCode(error, "SOURCE_READ_FAILED")
    });
  }
}
async function readWindowsServiceObservation({ repositoryRoot = DEFAULT_REPOSITORY_ROOT, powershellPath, timeoutMs = 10000 } = {}) {
  if (process.platform !== "win32") {
    throw Object.assign(new Error("WINDOWS_ONLY"), { code: "WINDOWS_ONLY" });
  }
  const scriptPath = path.join(repositoryRoot, "scripts", "probe-windows-host-authority-service-identities-v0.1.1.ps1");
  const scriptInfo = await lstat(scriptPath);
  const canonicalScript = await realpath(scriptPath);
  if (!scriptInfo.isFile() || scriptInfo.isSymbolicLink() || path.resolve(canonicalScript) !== path.resolve(scriptPath)) {
    throw Object.assign(new Error("SERVICE_IDENTITY_PROBE_NOT_CANONICAL"), { code: "SERVICE_IDENTITY_PROBE_NOT_CANONICAL" });
  }
  const executable = powershellPath || path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe"
  );
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-File", canonicalScript
    ], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (Buffer.byteLength(stdout + chunk, "utf8") > MAX_POWERSHELL_OUTPUT_BYTES) {
        try { child.kill(); } catch {}
        finish(Object.assign(new Error("SERVICE_OBSERVATION_OUTPUT_TOO_LARGE"), { code: "SERVICE_OBSERVATION_OUTPUT_TOO_LARGE" }));
        return;
      }
      stdout += chunk;
    });
    child.once("error", error => finish(Object.assign(new Error("SERVICE_IDENTITY_PROBE_UNAVAILABLE"), {
      code: safeErrorCode(error, "SERVICE_IDENTITY_PROBE_UNAVAILABLE")
    })));
    child.once("close", code => {
      if (code !== 0 || !stdout.trim()) {
        finish(Object.assign(new Error("SERVICE_IDENTITY_PROBE_FAILED"), { code: "SERVICE_IDENTITY_PROBE_FAILED" }));
        return;
      }
      try {
        const value = JSON.parse(stdout.trim());
        if (value?.schemaVersion !== "cormia-windows-service-identity-preflight-v0.1.1" ||
            value.probeMode !== "read-only-scm-sid-and-native-named-pipe-api-discovery" ||
            !Array.isArray(value.identities) || value.identities.length !== SERVICE_NAMES.length ||
            value.identities.some((item, index) =>
              item?.serviceName !== SERVICE_NAMES[index] ||
              typeof item.serviceRegistered !== "boolean" ||
              typeof item.serviceState !== "string" ||
              typeof item.sidResolution !== "string" ||
              typeof item.serviceSidType !== "string" ||
              typeof item.candidateIsVerified !== "boolean")) {
          throw new Error("SERVICE_IDENTITY_PROBE_INVALID");
        }
        finish(null, value);
      } catch {
        finish(Object.assign(new Error("SERVICE_IDENTITY_PROBE_INVALID"), { code: "SERVICE_IDENTITY_PROBE_INVALID" }));
      }
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(Object.assign(new Error("SERVICE_IDENTITY_PROBE_TIMEOUT"), { code: "SERVICE_IDENTITY_PROBE_TIMEOUT" }));
    }, timeoutMs);
  });
}
async function defaultReadPrincipal() {
  const principal = await createWindowsProcessPrincipalProvider().resolveCurrentPrincipal();
  return {
    providerRef: principal.providerRef, principalClass: principal.principalClass,
    authenticated: principal.authenticated, isSystem: principal.isSystem
  };
}
async function defaultReadInstallationScope() {
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length < 1) {
    throw Object.assign(new Error("LOCALAPPDATA_UNAVAILABLE"), { code: "LOCALAPPDATA_UNAVAILABLE" });
  }
  const scope = await createWindowsInstallationScopeProvider({
    stateRoot: path.join(localAppData, "Cormia")
  }).resolveInstallationScope();
  return { status: scope.status, installationScopeRef: scope.installationScopeRef, scopeRevision: scope.scopeRevision };
}
function summarizeServiceObservation(value) {
  const services = value.identities;
  const allMissing = services.every(item => item.serviceRegistered === false);
  return {
    serviceNames: services.map(item => item.serviceName),
    registeredCount: services.filter(item => item.serviceRegistered).length,
    allRegistered: services.every(item => item.serviceRegistered === true),
    serviceIdentity: allMissing ? "missing" : "unverified",
    serviceAcl: allMissing ? "missing" : "unverified",
    packageIntegrity: allMissing ? "missing" : "unverified",
    probeMode: value.probeMode,
    services: services.map(item => ({
      serviceName: item.serviceName,
      registered: item.serviceRegistered,
      state: item.serviceState,
      sidResolution: item.sidResolution,
      serviceSidType: item.serviceSidType,
      candidateIsVerified: item.candidateIsVerified
    }))
  };
}function buildProviderSnapshot(sourceInventory) {
  return HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01.map(roleId => {
    const source = sourceInventory.find(item => item.roleId === roleId);
    const status = source?.sourceStatus;
    const availability = status === "source-absent" ? "missing" : "unavailable";
    return {
      roleId, providerRef: null, contractVersion: null,
      availability,
      productionEligible: false, testOnly: false, hostOwned: false,
      identityVerified: false, contextDigest: null,
      evidenceStatus: "none", evidenceRef: null
    };
  });
}

/**
 * Collects a local diagnostic inventory. Alternate roots/dependencies are
 * accepted only behind an explicit test-only seam.
 */
export async function collectWindowsHostAuthorityReadOnlyInventoryV01({
  repositoryRoot = DEFAULT_REPOSITORY_ROOT,
  platform = process.platform,
  readPrincipal = defaultReadPrincipal,
  readInstallationScope = defaultReadInstallationScope,
  readServices = readWindowsServiceObservation,
  allowTestOnlyDependencies = false
} = {}) {
  const overridden = repositoryRoot !== DEFAULT_REPOSITORY_ROOT ||
    platform !== process.platform || readPrincipal !== defaultReadPrincipal ||
    readInstallationScope !== defaultReadInstallationScope ||
    readServices !== readWindowsServiceObservation;
  if (overridden && allowTestOnlyDependencies !== true) {
    throw new TypeError("READONLY_INVENTORY_TEST_SEAM_REQUIRES_EXPLICIT_OPT_IN");
  }
  if (platform !== "win32") {
    throw Object.assign(new Error("WINDOWS_ONLY"), { code: "WINDOWS_ONLY" });
  }
  const requestedRoot = path.resolve(repositoryRoot);
  const rootInfo = await lstat(requestedRoot);
  const canonicalRoot = await realpath(requestedRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || path.resolve(canonicalRoot) !== requestedRoot) {
    throw Object.assign(new Error("REPOSITORY_ROOT_NOT_CANONICAL"), { code: "REPOSITORY_ROOT_NOT_CANONICAL" });
  }

  const [principalResult, installationResult, serviceResult] = await Promise.allSettled([
    readPrincipal(), readInstallationScope(), readServices({ repositoryRoot: canonicalRoot })
  ]);
  const principal = principalResult.status === "fulfilled"
    ? principalResult.value
    : { authenticated: false, errorCode: safeErrorCode(principalResult.reason, "PROCESS_PRINCIPAL_UNAVAILABLE") };
  const installation = installationResult.status === "fulfilled"
    ? installationResult.value
    : { status: "unavailable", errorCode: safeErrorCode(installationResult.reason, "INSTALLATION_SCOPE_UNAVAILABLE") };
  const serviceObservation = serviceResult.status === "fulfilled"
    ? summarizeServiceObservation(serviceResult.value)
    : {
        serviceNames: [...SERVICE_NAMES], registeredCount: 0, allRegistered: false,
        serviceIdentity: "unverified", serviceAcl: "unverified", packageIntegrity: "unverified",
        services: [], errorCode: safeErrorCode(serviceResult.reason, "SERVICE_OBSERVATION_UNAVAILABLE")
      };

  const sourceInventory = [];
  for (const roleId of HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01) {
    const relativePaths = SOURCE_MAP.get(roleId) ?? [];
    const artifacts = [];
    for (const relativePath of relativePaths) {
      artifacts.push(await observeSourceArtifact(canonicalRoot, relativePath));
    }
    const sourceStatus = artifacts.length === 0 ? "not-mapped" :
      artifacts.every(item => item.status === "source-present") ? "source-present" :
      artifacts.some(item => item.status === "source-present") ? "partially-present" : "source-absent";
    sourceInventory.push(Object.freeze({
      roleId, sourceStatus, sourceArtifacts: Object.freeze(artifacts)
    }));
  }

  const installationScopeRef = typeof installation.installationScopeRef === "string" &&
      installation.installationScopeRef.length > 0
    ? installation.installationScopeRef : "installation:windows:unresolved";
  const protectedGraphArtifact = await observeSourceArtifact(
    canonicalRoot, "runtime/authority/windows/host-authority-provider-composition.mjs"
  );
  const hostObservation = {
    platform,
    processPrincipal: {
      resolved: principal.authenticated === true,
      principalClass: principal.principalClass ?? null,
      authenticated: principal.authenticated === true,
      isSystem: principal.isSystem === true,
      humanIdentityProven: false, projectAuthorityGranted: false,
      errorCode: principal.errorCode ?? null
    },
    installationScope: {
      resolved: installation.status === "verified" &&
        typeof installation.installationScopeRef === "string",
      status: installation.status ?? "unavailable",
      scopeRevision: installation.scopeRevision ?? null,
      errorCode: installation.errorCode ?? null,
      isTrustAnchor: false
    },
    services: serviceObservation,
    protectedProviderGraph: {
      expectedModule: "runtime/authority/windows/host-authority-provider-composition.mjs",
      sourcePresentInCandidateRepository: protectedGraphArtifact.status === "source-present",
      importedOrExecuted: false
    },
    sourceInventory
  };
  const contextDigest = sha256(JSON.stringify({
    platform, installationScopeRef,
    processPrincipal: hostObservation.processPrincipal,
    installationScope: hostObservation.installationScope,
    services: hostObservation.services,
    sourceInventory: sourceInventory.map(item => ({
      roleId: item.roleId, sourceStatus: item.sourceStatus, sourceArtifacts: item.sourceArtifacts
    }))
  }));
  const snapshot = {
    schemaVersion: HOST_AUTHORITY_PROVIDER_PREFLIGHT_VERSION,
    generatedAt: new Date().toISOString(),
    hostContext: {
      platform, installationScopeRef, contextDigest,
      packageIntegrity: serviceObservation.packageIntegrity,
      serviceIdentity: serviceObservation.serviceIdentity,
      serviceAcl: serviceObservation.serviceAcl
    },
    providers: buildProviderSnapshot(sourceInventory)
  };
  const preflight = evaluateHostAuthorityProviderPreflightV01(snapshot);

  return Object.freeze({
    schemaVersion: "cormia.windows-host-authority-readonly-inventory/0.1.0",
    generatedAt: snapshot.generatedAt,
    inventoryStatus: "observed-untrusted-candidate",
    authorityStatus: "not-authorized",
    productionEligible: false,
    repositoryRoot: canonicalRoot,
    hostObservation: Object.freeze(hostObservation),
    providerSourceInventory: Object.freeze(sourceInventory),
    preflight, snapshot,
    readOnlyAssertions: Object.freeze({
      sourceFilesReadOnly: true, windowsServiceQueriesReadOnly: true,
      serviceConfigurationChanged: false, servicesStarted: false,
      keysCreated: false, pinsCreated: false, projectsRegistered: false,
      taskSessionsOpened: false, resourceLeasesAcquired: false,
      providerGraphImported: false, workspaceFilesWritten: false
    })
  });
}
