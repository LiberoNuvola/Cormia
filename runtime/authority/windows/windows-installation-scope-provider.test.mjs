import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createWindowsInstallationScopeProvider,
  WindowsInstallationScopeProviderError
} from "./windows-installation-scope-provider.mjs";

const MACHINE_GUID = "f1a2b3c4-d5e6-4789-8abc-0123456789ab";
const USER_SID = "S-1-5-21-3989075295-761617282-3857359512-1001";

function principal(sid = USER_SID) {
  return {
    sid,
    authenticated: true,
    principalClass: "windows-account"
  };
}

async function makeRoot(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cormia-install-scope-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function providerFor(stateRoot, {
  sid = USER_SID,
  machineGuid = MACHINE_GUID,
  principalFailure,
  machineFailure,
  platform = "win32"
} = {}) {
  return createWindowsInstallationScopeProvider({
    stateRoot,
    platform,
    processPrincipalProvider: {
      async resolveCurrentPrincipal() {
        if (principalFailure) throw new Error("synthetic process principal failure");
        return principal(sid);
      }
    },
    async readMachineGuid() {
      if (machineFailure) throw new Error("synthetic machine identity failure");
      return machineGuid;
    }
  });
}

test("derives a stable local installation scope from OS principal, MachineGuid and canonical root", async t => {
  const root = await makeRoot(t);
  const provider = providerFor(root);

  const first = await provider.resolveInstallationScope();
  const second = await provider.resolveInstallationScope();

  assert.deepEqual(first, second);
  assert.equal(first.status, "verified");
  assert.match(first.installationScopeRef, /^installation:windows:sha256:[a-f0-9]{64}$/);
  assert.equal(first.scopeRevision, "cormia.windows-installation-scope-provider/0.1");
  assert.equal(Object.keys(first).sort().join(","), "installationScopeRef,scopeRevision,status");
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.installationScopeRef.includes(USER_SID), false);
  assert.equal(first.installationScopeRef.includes(MACHINE_GUID), false);
});

test("separates different OS account principals", async t => {
  const root = await makeRoot(t);
  const first = await providerFor(root).resolveInstallationScope();
  const second = await providerFor(root, {
    sid: "S-1-5-21-3989075295-761617282-3857359512-1002"
  }).resolveInstallationScope();

  assert.notEqual(first.installationScopeRef, second.installationScopeRef);
});

test("separates different machine identities", async t => {
  const root = await makeRoot(t);
  const first = await providerFor(root).resolveInstallationScope();
  const second = await providerFor(root, {
    machineGuid: "a1b2c3d4-e5f6-4789-8abc-0123456789ab"
  }).resolveInstallationScope();

  assert.notEqual(first.installationScopeRef, second.installationScopeRef);
});

test("separates different Cormia state roots", async t => {
  const firstRoot = await makeRoot(t);
  const secondRoot = await makeRoot(t);

  const first = await providerFor(firstRoot).resolveInstallationScope();
  const second = await providerFor(secondRoot).resolveInstallationScope();

  assert.notEqual(first.installationScopeRef, second.installationScopeRef);
});

test("rejects a missing state root", async () => {
  const provider = providerFor("C:\\Cormia\\missing-root");
  await assert.rejects(
    () => provider.resolveInstallationScope(),
    error => error instanceof WindowsInstallationScopeProviderError &&
      error.code === "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_UNAVAILABLE"
  );
});

test("rejects a relative state root", async () => {
  const provider = providerFor("Cormia");
  await assert.rejects(
    () => provider.resolveInstallationScope(),
    error => error instanceof WindowsInstallationScopeProviderError &&
      error.code === "WINDOWS_INSTALLATION_SCOPE_STATE_ROOT_INVALID"
  );
});

test("rejects malformed machine identity", async t => {
  const root = await makeRoot(t);
  const provider = providerFor(root, { machineGuid: "not-a-machine-guid" });

  await assert.rejects(
    () => provider.resolveInstallationScope(),
    error => error instanceof WindowsInstallationScopeProviderError &&
      error.code === "WINDOWS_INSTALLATION_SCOPE_MACHINE_ID_INVALID"
  );
});

test("rejects a malformed process SID or unauthenticated principal", async t => {
  const root = await makeRoot(t);
  const malformed = createWindowsInstallationScopeProvider({
    stateRoot: root,
    platform: "win32",
    processPrincipalProvider: {
      async resolveCurrentPrincipal() {
        return { sid: "not-a-sid", authenticated: true, principalClass: "windows-account" };
      }
    },
    readMachineGuid: async () => MACHINE_GUID
  });
  await assert.rejects(() => malformed.resolveInstallationScope(),
    WindowsInstallationScopeProviderError);

  const unauthenticated = createWindowsInstallationScopeProvider({
    stateRoot: root,
    platform: "win32",
    processPrincipalProvider: {
      async resolveCurrentPrincipal() {
        return { sid: USER_SID, authenticated: false, principalClass: "windows-account" };
      }
    },
    readMachineGuid: async () => MACHINE_GUID
  });
  await assert.rejects(() => unauthenticated.resolveInstallationScope(),
    WindowsInstallationScopeProviderError);
});

test("fails closed when the OS principal source is unavailable", async t => {
  const root = await makeRoot(t);
  const provider = providerFor(root, { principalFailure: true });
  await assert.rejects(() => provider.resolveInstallationScope(),
    error => error instanceof WindowsInstallationScopeProviderError &&
      error.code === "WINDOWS_INSTALLATION_SCOPE_UNAVAILABLE");
});

test("fails closed when the machine identity source is unavailable", async t => {
  const root = await makeRoot(t);
  const provider = providerFor(root, { machineFailure: true });
  await assert.rejects(() => provider.resolveInstallationScope(),
    error => error instanceof WindowsInstallationScopeProviderError &&
      error.code === "WINDOWS_INSTALLATION_SCOPE_UNAVAILABLE");
});

test("requires Windows by default unless host identity sources are explicitly injected", () => {
  assert.throws(
    () => createWindowsInstallationScopeProvider({
      stateRoot: "C:\\Cormia",
      platform: "linux"
    }),
    /requires Windows/
  );
});

test("validates the bounded PowerShell timeout", () => {
  assert.throws(
    () => createWindowsInstallationScopeProvider({
      stateRoot: "C:\\Cormia",
      platform: "win32",
      processPrincipalProvider: { async resolveCurrentPrincipal() { return principal(); } },
      readMachineGuid: async () => MACHINE_GUID,
      timeoutMs: 999
    }),
    /timeoutMs/
  );
});
