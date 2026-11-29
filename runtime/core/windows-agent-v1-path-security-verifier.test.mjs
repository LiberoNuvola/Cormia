import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWindowsAgentV1PathSecurityVerifier } from "./windows-agent-v1-path-security-verifier.mjs";

const windowsOnly = process.platform !== "win32";

async function applyStrictFixtureAcl(root) {
  const currentSid = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command",
      "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"],
    { windowsHide: true, encoding: "utf8" }
  ).trim();
  if (!/^S-1-[0-9-]+$/.test(currentSid)) {
    throw new Error("Could not resolve the current Windows test-user SID.");
  }

  const commands = [
    [root, "/inheritance:r"],
    [root, "/setowner", "*" + currentSid],
    [root, "/grant:r", "*" + currentSid + ":(OI)(CI)F"],
    [root, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
    [root, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"]
  ];
  for (const args of commands) {
    execFileSync("icacls.exe", args, {
      windowsHide: true,
      stdio: "pipe"
    });
  }
}

async function makeRoot(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-path-verify-"));
  const root = path.join(parent, "agent");
  await mkdir(root);
  if (!windowsOnly) await applyStrictFixtureAcl(root);
  await mkdir(path.join(root, "data", "evidence"), { recursive: true });
  await writeFile(path.join(root, "data", "tasks.json"), "{\"version\":1}");
  t.after(async () => rm(parent, { recursive: true, force: true }));
  return { parent, root };
}

test("Windows verifier pins the configured root and accepts a matching Node file handle", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  const tasksPath = path.join(root, "data", "tasks.json");
  console.error("[CORMIA-TEST] configure:start");
  const rootApproval = await verify({ path: root, kind: "directory", phase: "configure" });
  console.error("[CORMIA-TEST] configure:done");
  assert.deepEqual(rootApproval, { safe: true }, "native failure code " + verify.lastFailureCode());
  console.error("[CORMIA-TEST] pinned:start");
  const pinnedApproval = await verify({ path: root, kind: "directory", phase: "pinned" });
  console.error("[CORMIA-TEST] pinned:done");
  assert.deepEqual(pinnedApproval, { safe: true }, "native failure code " + verify.lastFailureCode());
  console.error("[CORMIA-TEST] data:start");
  assert.deepEqual(await verify({
    path: path.join(root, "data"),
    kind: "directory",
    phase: "before"
  }), { safe: true });
  console.error("[CORMIA-TEST] data:done");

  const handle = await open(tasksPath, "r");
  try {
    console.error("[CORMIA-TEST] node-file-handle:start");
    assert.deepEqual(await verify({
      path: tasksPath,
      kind: "file",
      phase: "open",
      handle
    }), { safe: true });
    console.error("[CORMIA-TEST] node-file-handle:done");
    assert.deepEqual(await verify({
      path: tasksPath,
      kind: "file",
      phase: "after-read",
      handle
    }), { safe: true });
    console.error("[CORMIA-TEST] after-read:done");
  } finally {
    await handle.close();
  }
});

test("Windows verifier rejects a handle that does not identify the requested path", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const one = path.join(root, "data", "tasks.json");
  const two = path.join(root, "data", "other.json");
  await writeFile(two, "{\"other\":true}");
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  const handle = await open(two, "r");
  try {
    assert.deepEqual(await verify({
      path: one,
      kind: "file",
      phase: "open",
      handle
    }), { safe: false });
  } finally {
    await handle.close();
  }
});

test("Windows verifier rejects an in-root junction that resolves outside the pinned root", {
  skip: windowsOnly
}, async t => {
  const { parent, root } = await makeRoot(t);
  const outside = path.join(parent, "outside");
  const junction = path.join(root, "junction");
  await mkdir(outside);
  await symlink(outside, junction, "junction");

  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  assert.deepEqual(await verify({
    path: junction,
    kind: "directory",
    phase: "before"
  }), { safe: false });
});

test("Windows verifier rejects an untrusted Everyone write grant on the Agent root", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  execFileSync("icacls.exe", [
    root,
    "/grant",
    "*S-1-1-0:(OI)(CI)M",
    "/T",
    "/C"
  ], { windowsHide: true, stdio: "pipe" });

  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  assert.deepEqual(await verify({
    path: root,
    kind: "directory",
    phase: "configure"
  }), { safe: false });
});

test("Windows verifier rejects unsupported request phases and extra selectors without native access", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  assert.deepEqual(await verify({
    path: root,
    kind: "directory",
    phase: "write",
    extra: true
  }), { safe: false });
  assert.deepEqual(await verify({
    path: root,
    kind: "directory",
    phase: "configure",
    handle: { fd: 1 }
  }), { safe: false });
});
