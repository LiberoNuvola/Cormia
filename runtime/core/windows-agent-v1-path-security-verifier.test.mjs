import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, link, rm, symlink, writeFile } from "node:fs/promises";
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

  // The fixture directory is created by the current user and is already
  // owned by that SID. Avoid /setowner: non-elevated users may lack
  // WRITE_OWNER even though they own the fixture and can update its DACL.
  const commands = [
    [root, "/inheritance:r"],
    [root, "/grant:r", "*" + currentSid + ":(OI)(CI)F"],
    [root, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
    [root, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"]
  ];
  for (const args of commands) {
    execFileSync("icacls.exe", args, { windowsHide: true, stdio: "pipe" });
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

test("Windows verifier pins the root and reads through its own verified Win32 handle", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  const tasksPath = path.join(root, "data", "tasks.json");

  assert.deepEqual(await verify({
    path: root, kind: "directory", phase: "configure"
  }), { safe: true });
  assert.deepEqual(await verify({
    path: root, kind: "directory", phase: "pinned"
  }), { safe: true });
  assert.deepEqual(await verify({
    path: path.join(root, "data"), kind: "directory", phase: "before"
  }), { safe: true });

  const bytes = await verify.readFile(tasksPath, 64 * 1024);
  assert.equal(bytes.toString("utf8"), "{\"version\":1}");
});

test("Windows verifier rejects hard-linked evidence files", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const source = path.join(root, "data", "tasks.json");
  const hardLink = path.join(root, "data", "hardlink.json");
  await link(source, hardLink);

  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  await assert.rejects(
    verify.readFile(hardLink, 64 * 1024),
    error => error?.code === "UNSAFE_EVIDENCE_FILE"
  );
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
    path: junction, kind: "directory", phase: "before"
  }), { safe: false });
});

test("Windows verifier rejects an untrusted Everyone write grant on the pinned root", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  execFileSync("icacls.exe", [
    root, "/grant", "*S-1-1-0:(OI)(CI)M", "/T", "/C"
  ], { windowsHide: true, stdio: "pipe" });

  assert.throws(
    () => createWindowsAgentV1PathSecurityVerifier({ agentRoot: root }),
    /could not be pinned securely/i
  );
});

test("Windows verifier rejects unsupported phases, forged handles and paths outside the pinned root", {
  skip: windowsOnly
}, async t => {
  const { parent, root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  assert.deepEqual(await verify({
    path: root, kind: "directory", phase: "write"
  }), { safe: false });
  assert.deepEqual(await verify({
    path: path.join(parent, "outside.json"), kind: "file", phase: "before"
  }), { safe: false });
  assert.deepEqual(await verify({
    path: root, kind: "directory", phase: "configure", handle: { fd: 1 }
  }), { safe: false });
});


test("Windows verifier rechecks the pinned root ACL on every native read", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  execFileSync("icacls.exe", [
    root, "/grant", "*S-1-1-0:(OI)(CI)M", "/T", "/C"
  ], { windowsHide: true, stdio: "pipe" });

  await assert.rejects(
    verify.readFile(path.join(root, "data", "tasks.json"), 64 * 1024),
    error => error?.code === "PATH_SECURITY_NOT_CONFIRMED"
  );
});

test("Windows verifier rejects a file whose DACL becomes writable by Everyone", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  const tasksPath = path.join(root, "data", "tasks.json");
  execFileSync("icacls.exe", [
    tasksPath, "/grant", "*S-1-1-0:M"
  ], { windowsHide: true, stdio: "pipe" });

  await assert.rejects(
    verify.readFile(tasksPath, 64 * 1024),
    error => error?.code === "PATH_SECURITY_NOT_CONFIRMED"
  );
});

test("Windows verifier rejects file reparse points and UNC roots", {
  skip: windowsOnly
}, async t => {
  const { parent, root } = await makeRoot(t);
  const outside = path.join(parent, "outside.json");
  const linkPath = path.join(root, "data", "linked.json");
  await writeFile(outside, "{\"outside\":true}");
  let fileSymlinkAvailable = true;
  try {
    await symlink(outside, linkPath, "file");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
      fileSymlinkAvailable = false;
      t.diagnostic(
        "File-symlink reparse-point assertion not run: this Windows account lacks symbolic-link creation privilege."
      );
    } else {
      throw error;
    }
  }

  const verify = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  if (fileSymlinkAvailable) {
    await assert.rejects(
      verify.readFile(linkPath, 64 * 1024),
      error => error?.code === "PATH_SECURITY_NOT_CONFIRMED"
    );
  }
  assert.throws(
    () => createWindowsAgentV1PathSecurityVerifier({
      agentRoot: "\\\\server\\share\\agent"
    }),
    /could not be pinned securely/i
  );
});


test("Windows native verifier composes with the bounded Agent snapshot reader on a temporary fixture", {
  skip: windowsOnly
}, async t => {
  const { root } = await makeRoot(t);
  const taskId = "TASK-20261130010000-c0a1b2c3";
  const attempt = 1;
  const observedAt = "2026-11-30T01:00:00.000Z";
  const taskStore = {
    version: 1,
    updatedAt: observedAt,
    tasks: [{
      id: taskId,
      goal: "Verify isolated Windows native reader composition.",
      status: "completed",
      attempts: attempt,
      createdAt: observedAt,
      updatedAt: observedAt,
      evidencePath: "data/evidence/" + taskId + "-attempt-" + attempt + ".json"
    }]
  };
  const sidecar = {
    version: 1,
    taskId,
    attempt,
    updatedAt: observedAt,
    evidence: [{
      observedAt,
      tool: "isolated_windows_preflight",
      arguments: { fixture: true },
      isError: false,
      rawResultText: "synthetic temporary fixture only"
    }]
  };
  await writeFile(
    path.join(root, "data", "tasks.json"),
    JSON.stringify(taskStore)
  );
  await writeFile(
    path.join(root, "data", "evidence", taskId + "-attempt-" + attempt + ".json"),
    JSON.stringify(sidecar)
  );

  const { createImmortalAgentV1FilesystemSnapshotReader } =
    await import("./immortal-agent-v1-filesystem-snapshot-reader.mjs");
  const verifyPathSecurity = createWindowsAgentV1PathSecurityVerifier({ agentRoot: root });
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity
  });
  const snapshot = await reader.readTaskAttemptSnapshot({ taskId, attempt });

  assert.equal(snapshot.taskStore.tasks[0].id, taskId);
  assert.equal(snapshot.attemptEvidence.taskId, taskId);
  assert.equal(snapshot.attemptEvidence.attempt, attempt);
  assert.equal(snapshot.attemptEvidence.evidence[0].rawResultText,
    "synthetic temporary fixture only");
});
