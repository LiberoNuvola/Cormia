import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWindowsAgentV1PathSecurityVerifier } from "./windows-agent-v1-path-security-verifier.mjs";

const windowsOnly = process.platform !== "win32";

async function makeRoot(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-path-verify-"));
  const root = path.join(parent, "agent");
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
  assert.deepEqual(await verify({ path: root, kind: "directory", phase: "configure" }), { safe: true });
  assert.deepEqual(await verify({ path: root, kind: "directory", phase: "pinned" }), { safe: true });
  assert.deepEqual(await verify({
    path: path.join(root, "data"),
    kind: "directory",
    phase: "before"
  }), { safe: true });

  const handle = await open(tasksPath, "r");
  try {
    assert.deepEqual(await verify({
      path: tasksPath,
      kind: "file",
      phase: "open",
      handle
    }), { safe: true });
    assert.deepEqual(await verify({
      path: tasksPath,
      kind: "file",
      phase: "after-read",
      handle
    }), { safe: true });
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
  const command = "mklink /J \"" + junction + "\" \"" + outside + "\"";
  execFileSync("cmd.exe", ["/d", "/c", command], {
    windowsHide: true,
    stdio: "pipe"
  });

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
