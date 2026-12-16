import test from "node:test";
import assert from "node:assert/strict";

import {
  createWindowsProcessPrincipalProvider,
  WindowsProcessPrincipalProviderError,
  WINDOWS_PROCESS_PRINCIPAL_PROVIDER_CONTRACT_VERSION,
  WINDOWS_PROCESS_PRINCIPAL_SCHEMA_VERSION
} from "./windows-process-principal-provider.mjs";

const USER_SID = "S-1-5-21-3989075295-761617282-3857359512-1001";

function identity(overrides = {}) {
  return {
    schemaVersion: WINDOWS_PROCESS_PRINCIPAL_SCHEMA_VERSION,
    sid: USER_SID,
    name: "DESKTOP\\operator",
    authenticationType: "Negotiate",
    isAuthenticated: true,
    isSystem: false,
    ...overrides
  };
}

test("resolves the current process Windows account as an OS principal", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => identity()
  });

  assert.equal(provider.contractVersion, WINDOWS_PROCESS_PRINCIPAL_PROVIDER_CONTRACT_VERSION);
  const result = await provider.resolveCurrentPrincipal();

  assert.deepEqual(result, {
    providerRef: "windows-process-principal:current-token-v0.1",
    principalRef: "windows-sid:" + USER_SID,
    sid: USER_SID,
    accountName: "DESKTOP\\operator",
    authenticationType: "Negotiate",
    authenticated: true,
    principalClass: "windows-account",
    isSystem: false
  });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.hasOwn(result, "token"), false);
  assert.equal(Object.hasOwn(result, "password"), false);
});

test("classifies LocalSystem separately and does not call it a human", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => identity({
      sid: "S-1-5-18",
      name: "NT AUTHORITY\\SYSTEM",
      isSystem: true
    })
  });

  const result = await provider.resolveCurrentPrincipal();
  assert.equal(result.principalClass, "system");
  assert.equal(result.isSystem, true);
});

test("rejects a malformed SID", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => identity({ sid: "not-a-sid" })
  });

  await assert.rejects(
    () => provider.resolveCurrentPrincipal(),
    error => error instanceof WindowsProcessPrincipalProviderError &&
      error.code === "WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE"
  );
});

test("rejects an unauthenticated process identity", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => identity({ isAuthenticated: false })
  });

  await assert.rejects(
    () => provider.resolveCurrentPrincipal(),
    error => error instanceof WindowsProcessPrincipalProviderError &&
      error.code === "WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE"
  );
});

test("rejects an empty or unbounded account name", async () => {
  for (const name of ["", "  ", "x".repeat(513)]) {
    const provider = createWindowsProcessPrincipalProvider({
      platform: "win32",
      invokeIdentity: async () => identity({ name })
    });
    await assert.rejects(() => provider.resolveCurrentPrincipal(),
      WindowsProcessPrincipalProviderError);
  }
});

test("rejects undeclared fields instead of returning token-shaped data", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => ({ ...identity(), token: "must-not-escape" })
  });

  await assert.rejects(
    () => provider.resolveCurrentPrincipal(),
    error => error instanceof WindowsProcessPrincipalProviderError &&
      error.code === "WINDOWS_PROCESS_PRINCIPAL_INVALID_RESPONSE"
  );
});

test("rejects accessor-backed identity properties", async () => {
  const raw = identity();
  Object.defineProperty(raw, "sid", {
    enumerable: true,
    get() { return USER_SID; }
  });
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => raw
  });

  await assert.rejects(() => provider.resolveCurrentPrincipal(),
    WindowsProcessPrincipalProviderError);
});

test("normalizes host resolver failures without leaking exception messages", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "win32",
    invokeIdentity: async () => { throw new Error("sensitive provider detail"); }
  });

  await assert.rejects(
    () => provider.resolveCurrentPrincipal(),
    error => error instanceof WindowsProcessPrincipalProviderError &&
      error.code === "WINDOWS_PROCESS_PRINCIPAL_UNAVAILABLE" &&
      !error.message.includes("sensitive")
  );
});

test("requires Windows when no host identity invoker is injected", () => {
  assert.throws(
    () => createWindowsProcessPrincipalProvider({ platform: "linux" }),
    /requires Windows/
  );
});

test("allows a test invoker on non-Windows without weakening production defaults", async () => {
  const provider = createWindowsProcessPrincipalProvider({
    platform: "linux",
    invokeIdentity: async () => identity()
  });
  assert.equal((await provider.resolveCurrentPrincipal()).sid, USER_SID);
});

test("validates the bounded PowerShell timeout", () => {
  assert.throws(
    () => createWindowsProcessPrincipalProvider({
      platform: "win32", timeoutMs: 999
    }),
    /timeoutMs/
  );
  assert.throws(
    () => createWindowsProcessPrincipalProvider({
      platform: "win32", timeoutMs: 30001
    }),
    /timeoutMs/
  );
});
