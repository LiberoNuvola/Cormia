import { spawn } from "node:child_process";
import path from "node:path";

export const WINDOWS_PROCESS_PRINCIPAL_PROVIDER_CONTRACT_VERSION =
  "cormia.windows-process-principal-provider/0.1";
export const WINDOWS_PROCESS_PRINCIPAL_SCHEMA_VERSION =
  "cormia.windows-process-principal/0.1";

const SID_PATTERN = /^S-1-\d+(?:-\d+){1,14}$/;
const MAX_OUTPUT_CHARS = 8192;

export class WindowsProcessPrincipalProviderError extends Error {
  constructor(code = "WINDOWS_PROCESS_PRINCIPAL_UNAVAILABLE") {
    super("Could not resolve the current Windows process security principal.");
    this.name = "WindowsProcessPrincipalProviderError";
    this.code = code;
  }
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateRawIdentity(value) {
  const keys = [
    "schemaVersion", "sid", "name", "authenticationType",
    "isAuthenticated", "isSystem"
  ];
  if (!isPlainRecord(value)) {
    throw new WindowsProcessPrincipalProviderError("WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE");
  }
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length ||
      actual.some(key => typeof key !== "string" || !keys.includes(key)) ||
      keys.some(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
      }) ||
      value.schemaVersion !== WINDOWS_PROCESS_PRINCIPAL_SCHEMA_VERSION ||
      typeof value.sid !== "string" || !SID_PATTERN.test(value.sid) ||
      typeof value.name !== "string" || value.name.length < 1 ||
      value.name.length > 512 || value.name.trim() !== value.name ||
      typeof value.authenticationType !== "string" ||
      value.authenticationType.length > 128 ||
      typeof value.isAuthenticated !== "boolean" || value.isAuthenticated !== true ||
      typeof value.isSystem !== "boolean") {
    throw new WindowsProcessPrincipalProviderError("WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE");
  }

  return Object.freeze({
    providerRef: "windows-process-principal:current-token-v0.1",
    principalRef: "windows-sid:" + value.sid,
    sid: value.sid,
    accountName: value.name,
    authenticationType: value.authenticationType,
    authenticated: true,
    principalClass: value.isSystem ? "system" : "windows-account",
    isSystem: value.isSystem
  });
}

function createPowerShellIdentityInvoker({ powershellPath, timeoutMs }) {
  const executable = powershellPath || path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );

  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "if ($null -eq $identity -or $null -eq $identity.User) { throw 'principal-unavailable' }",
    "$record = [ordered]@{",
    "  schemaVersion = '" + WINDOWS_PROCESS_PRINCIPAL_SCHEMA_VERSION + "'",
    "  sid = [string]$identity.User.Value",
    "  name = [string]$identity.Name",
    "  authenticationType = [string]$identity.AuthenticationType",
    "  isAuthenticated = [bool]$identity.IsAuthenticated",
    "  isSystem = [bool]$identity.IsSystem",
    "}",
    "$record | ConvertTo-Json -Compress"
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
      finish(new WindowsProcessPrincipalProviderError());
      return;
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > MAX_OUTPUT_CHARS) {
        try { child.kill(); } catch {}
        finish(new WindowsProcessPrincipalProviderError(
          "WINDOWS_PROCESS_PRINCIPAL_OUTPUT_TOO_LARGE"
        ));
        return;
      }
      stdout += chunk;
    });
    child.once("error", () => finish(new WindowsProcessPrincipalProviderError()));
    child.once("close", code => {
      if (code !== 0 || !stdout.trim()) {
        finish(new WindowsProcessPrincipalProviderError());
        return;
      }
      try {
        finish(null, JSON.parse(stdout.trim()));
      } catch {
        finish(new WindowsProcessPrincipalProviderError(
          "WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE"
        ));
      }
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new WindowsProcessPrincipalProviderError(
        "WINDOWS_PROCESS_PRINCIPAL_TIMEOUT"
      ));
    }, timeoutMs);
  });
}

/**
 * Read the Windows security principal attached to the current process token.
 *
 * This identifies an OS account only. It does not prove a human is present,
 * map that account to a project steward, establish consent, verify a mandate,
 * or grant project/task capabilities.
 */
export function createWindowsProcessPrincipalProvider({
  platform = process.platform,
  invokeIdentity,
  powershellPath,
  timeoutMs = 5000
} = {}) {
  if (platform !== "win32" && typeof invokeIdentity !== "function") {
    throw new TypeError("Windows process principal provider requires Windows.");
  }
  if (invokeIdentity !== undefined && typeof invokeIdentity !== "function") {
    throw new TypeError("invokeIdentity must be a host-supplied function.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw new TypeError("timeoutMs must be between 1000 and 30000.");
  }

  const readIdentity = invokeIdentity ??
    createPowerShellIdentityInvoker({ powershellPath, timeoutMs });

  return Object.freeze({
    contractVersion: WINDOWS_PROCESS_PRINCIPAL_PROVIDER_CONTRACT_VERSION,

    async resolveCurrentPrincipal() {
      let raw;
      try {
        raw = await readIdentity();
      } catch (error) {
        if (error instanceof WindowsProcessPrincipalProviderError) throw error;
        throw new WindowsProcessPrincipalProviderError();
      }
      return validateRawIdentity(raw);
    }
  });
}
