import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { createWindowsProcessPrincipalProvider } from "./windows-process-principal-provider.mjs";

export const WINDOWS_INSTALLATION_SCOPE_PROVIDER_CONTRACT_VERSION =
  "cormia.windows-installation-scope-provider/0.1";

const MACHINE_GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class WindowsInstallationScopeProviderError extends Error {
  constructor(code = "WINDOWS_INSTALLATION_SCOPE_UNAVAILABLE") {
    super("Could not resolve the Windows Cormia installation scope.");
    this.name = "WindowsInstallationScopeProviderError";
    this.code = code;
  }
}

function normalizeWindowsPath(value) {
  let normalized = path.win32.normalize(value);
  normalized = normalized.replace(/^\\\\\?\\/, "");
  return normalized.replace(/[\\/]+$/, "").toLowerCase();
}

async function resolveCanonicalStateRoot(stateRoot) {
  if (typeof stateRoot !== "string" || !path.win32.isAbsolute(stateRoot)) {
    throw new WindowsInstallationScopeProviderError(
      "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_INVALID"
    );
  }

  let info;
  let actual;
  try {
    info = await lstat(stateRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new WindowsInstallationScopeProviderError(
        "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_UNSAFE"
      );
    }
    actual = await realpath(stateRoot);
  } catch (error) {
    if (error instanceof WindowsInstallationScopeProviderError) throw error;
    throw new WindowsInstallationScopeProviderError(
      "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_UNAVAILABLE"
    );
  }

  const requestedPath = normalizeWindowsPath(path.win32.resolve(stateRoot));
  const actualPath = normalizeWindowsPath(actual);
  if (!actualPath || requestedPath !== actualPath) {
    throw new WindowsInstallationScopeProviderError(
      "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_REPARSE"
    );
  }
  return actualPath;
}

function createPowerShellMachineGuidReader({ powershellPath, timeoutMs }) {
  const executable = powershellPath || path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );

  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.RegistryKey]::OpenBaseKey(",
    "  [Microsoft.Win32.RegistryHive]::LocalMachine,",
    "  [Microsoft.Win32.RegistryView]::Registry64",
    ")",
    "$cryptography = $key.OpenSubKey('SOFTWARE\\Microsoft\\Cryptography', $false)",
    "if ($null -eq $cryptography) { throw 'machine-identity-unavailable' }",
    "$value = [string]$cryptography.GetValue('MachineGuid', '')",
    "if ([string]::IsNullOrWhiteSpace($value)) { throw 'machine-identity-unavailable' }",
    "[ordered]@{ machineGuid = $value } | ConvertTo-Json -Compress"
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");

  return () => new Promise((resolve, reject) => {
    let child;
    let stdout = "";
    let settled = false;
    let timer;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    try {
      child = spawn(executable, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded
      ], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch {
      finish(new WindowsInstallationScopeProviderError());
      return;
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > 4096) {
        try { child.kill(); } catch {}
        finish(new WindowsInstallationScopeProviderError(
          "WINDOWS_INSTALLATION_SCOPE_MACHINE_ID_RESPONSE_INVALID"
        ));
        return;
      }
      stdout += chunk;
    });
    child.once("error", () => finish(new WindowsInstallationScopeProviderError()));
    child.once("close", code => {
      if (code !== 0 || !stdout.trim()) {
        finish(new WindowsInstallationScopeProviderError(
          "WINDOWS_INSTALLATION_SCOPE_MACHINE_ID_UNAVAILABLE"
        ));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        finish(null, parsed.machineGuid);
      } catch {
        finish(new WindowsInstallationScopeProviderError(
          "WINDOWS_INSTALLATION_SCOPE_MACHINE_ID_RESPONSE_INVALID"
        ));
      }
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new WindowsInstallationScopeProviderError(
        "WINDOWS_INSTALLATION_SCOPE_TIMEOUT"
      ));
    }, timeoutMs);
  });
}

function validatePrincipal(principal) {
  if (!principal || typeof principal !== "object" || Array.isArray(principal) ||
      typeof principal.sid !== "string" ||
      !/^S-1-\d+(?:-\d+){1,14}$/.test(principal.sid) ||
      principal.authenticated !== true ||
      !["windows-account", "system"].includes(principal.principalClass)) {
    throw new WindowsInstallationScopeProviderError(
      "WINDOWS_INSTALLATION_SCOPE_PROCESS_PRINCIPAL_INVALID"
    );
  }
  return principal.sid;
}

/**
 * Resolve a stable, single-user Windows installation scope.
 *
 * The scope binds an OS process principal, the read-only Windows MachineGuid
 * and the canonical Cormia state root. It is an installation identifier, not
 * a trust anchor, tenant identity service, user-presence proof or mandate.
 */
export function createWindowsInstallationScopeProvider({
  stateRoot,
  platform = process.platform,
  processPrincipalProvider = createWindowsProcessPrincipalProvider({ platform }),
  readMachineGuid,
  powershellPath,
  timeoutMs = 5000
} = {}) {
  if (platform !== "win32" && typeof readMachineGuid !== "function") {
    throw new TypeError("Windows installation scope provider requires Windows.");
  }
  if (!processPrincipalProvider ||
      typeof processPrincipalProvider.resolveCurrentPrincipal !== "function") {
    throw new TypeError("A Windows process principal provider is required.");
  }
  if (readMachineGuid !== undefined && typeof readMachineGuid !== "function") {
    throw new TypeError("readMachineGuid must be a host-supplied function.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw new TypeError("timeoutMs must be between 1000 and 30000.");
  }

  const machineGuidReader = readMachineGuid ??
    createPowerShellMachineGuidReader({ powershellPath, timeoutMs });

  return Object.freeze({
    contractVersion: WINDOWS_INSTALLATION_SCOPE_PROVIDER_CONTRACT_VERSION,

    async resolveInstallationScope() {
      const canonicalStateRoot = await resolveCanonicalStateRoot(stateRoot);
      let principal;
      let machineGuid;
      try {
        [principal, machineGuid] = await Promise.all([
          processPrincipalProvider.resolveCurrentPrincipal(),
          machineGuidReader()
        ]);
      } catch (error) {
        if (error instanceof WindowsInstallationScopeProviderError) throw error;
        throw new WindowsInstallationScopeProviderError();
      }

      const principalSid = validatePrincipal(principal);
      if (typeof machineGuid !== "string" ||
          !MACHINE_GUID_PATTERN.test(machineGuid)) {
        throw new WindowsInstallationScopeProviderError(
          "WINDOWS_INSTALLATION_SCOPE_MACHINE_ID_INVALID"
        );
      }

      const binding = JSON.stringify({
        schemaVersion: WINDOWS_INSTALLATION_SCOPE_PROVIDER_CONTRACT_VERSION,
        machineGuid: machineGuid.toLowerCase(),
        processPrincipalSid: principalSid,
        stateRoot: canonicalStateRoot
      });
      const digest = createHash("sha256").update(binding, "utf8").digest("hex");

      return Object.freeze({
        status: "verified",
        installationScopeRef: "installation:windows:sha256:" + digest,
        scopeRevision: WINDOWS_INSTALLATION_SCOPE_PROVIDER_CONTRACT_VERSION
      });
    }
  });
}
