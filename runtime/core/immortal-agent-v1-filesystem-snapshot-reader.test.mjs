import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  rm,
  realpath,
  writeFile,
  symlink,
  link
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createImmortalAgentV1FilesystemSnapshotReader } from "./immortal-agent-v1-filesystem-snapshot-reader.mjs";

const TASK_ID = "TASK-20261129071000-a1b2c3d4";
const ATTEMPT = 2;
const NOW = "2026-11-29T07:10:00.000Z";
const request = { taskId: TASK_ID, attempt: ATTEMPT };

function taskStore(taskOverrides = {}) {
  return {
    version: 1,
    updatedAt: NOW,
    tasks: [{
      id: TASK_ID,
      goal: "Inspect exact persisted task attempt evidence.",
      status: "completed",
      attempts: ATTEMPT,
      createdAt: NOW,
      updatedAt: NOW,
      evidencePath: "data/evidence/" + TASK_ID + "-attempt-" + ATTEMPT + ".json",
      ...taskOverrides
    }]
  };
}
function sidecar(evidenceOverrides = {}) {
  return {
    version: 1,
    taskId: TASK_ID,
    attempt: ATTEMPT,
    updatedAt: NOW,
    evidence: [{
      observedAt: NOW,
      tool: "github_fetch_commit",
      arguments: { repository: "LiberoNuvola/Cormia" },
      isError: false,
      rawResultText: JSON.stringify({ result: "read-only", marker: "source-v1" }),
      ...evidenceOverrides
    }]
  };
}
async function createRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-v1-reader-"));
  await mkdir(path.join(root, "data", "evidence"), { recursive: true });
  await writeFile(path.join(root, "data", "tasks.json"), JSON.stringify(taskStore()));
  await writeFile(
    path.join(root, "data", "evidence", TASK_ID + "-attempt-" + ATTEMPT + ".json"),
    JSON.stringify(sidecar())
  );
  t.after(async () => rm(root, { recursive: true, force: true }));
  // Some Windows runners expose %TEMP% through a path alias/junction.
  // Pass the canonical fixture path to the reader so the test exercises its
  // normal configured-root contract rather than the runner's temp alias.
  return await realpath(root);
}
function safeVerifier() {
  const calls = [];
  return {
    calls,
    async verifyPathSecurity(input) {
      calls.push({ path: input.path, kind: input.kind, phase: input.phase, hasHandle: Boolean(input.handle) });
      return { safe: true };
    }
  };
}

async function createDirectoryLink(target, linkPath) {
  // Directory junctions are reparse points and do not require the per-user
  // symbolic-link privilege on Windows.
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function createFileSymlinkOrSkip(t, target, linkPath) {
  try {
    await symlink(target, linkPath, "file");
    return true;
  } catch (error) {
    if (process.platform === "win32" &&
        ["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
      t.skip("File-symlink test requires Windows symbolic-link privilege or Developer Mode.");
      return false;
    }
    throw error;
  }
}

test("reads only the pinned Task Store and exact task-attempt sidecar, returning a paired snapshot", async t => {
  const root = await createRoot(t);
  const verifier = safeVerifier();
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: verifier.verifyPathSecurity
  });
  const result = await reader.readTaskAttemptSnapshot(request);

  assert.equal(reader.contractVersion, "cormia.immortal-agent-v1-filesystem-snapshot-reader/0.1");
  assert.equal(result.taskStore.tasks[0].id, TASK_ID);
  assert.equal(result.attemptEvidence.taskId, TASK_ID);
  assert.equal(result.attemptEvidence.attempt, ATTEMPT);
  assert.equal(result.attemptEvidence.evidence[0].rawResultText.includes("source-v1"), true);
  assert.equal(verifier.calls.some(x => x.path.endsWith("tasks.json")), true);
  assert.equal(verifier.calls.some(x => x.path.endsWith(TASK_ID + "-attempt-2.json")), true);
  assert.equal(verifier.calls.every(x => !("url" in x)), true);
});

test("uses a host-owned bounded reader when the verifier provides readFile", async t => {
  const root = await createRoot(t);
  const calls = [];
  const verifier = async input => {
    calls.push({ phase: input.phase, path: input.path, hasHandle: Object.hasOwn(input, "handle") });
    return { safe: true };
  };
  verifier.readFile = async (filePath, maxBytes) => {
    calls.push({ readFile: filePath, maxBytes });
    if (filePath.endsWith("tasks.json")) {
      return Buffer.from(JSON.stringify(taskStore()));
    }
    if (filePath.endsWith(TASK_ID + "-attempt-" + ATTEMPT + ".json")) {
      return Buffer.from(JSON.stringify(sidecar()));
    }
    throw new Error("Unexpected host read path.");
  };

  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: verifier
  });
  const result = await reader.readTaskAttemptSnapshot(request);
  assert.equal(result.taskStore.tasks[0].id, TASK_ID);
  assert.equal(result.attemptEvidence.taskId, TASK_ID);
  const reads = calls.filter(item => Object.hasOwn(item, "readFile"));
  assert.equal(reads.length, 4);
  assert.equal(reads.filter(item => item.readFile.endsWith("tasks.json"))
    .every(item => item.maxBytes === 4 * 1024 * 1024), true);
  assert.equal(reads.filter(item => item.readFile.endsWith("-attempt-2.json"))
    .every(item => item.maxBytes === 8 * 1024 * 1024), true);
  assert.equal(calls.filter(item => item.phase === "before" || item.phase === "after")
    .every(item => !item.hasHandle), true);
});

test("requires an absolute pinned Agent root and a trusted path security verifier", async () => {
  await assert.rejects(
    createImmortalAgentV1FilesystemSnapshotReader({
      agentRoot: "relative\\agent-root",
      verifyPathSecurity: async () => ({ safe: true })
    }),
    /absolute host-configured path/
  );
  await assert.rejects(
    createImmortalAgentV1FilesystemSnapshotReader({ agentRoot: path.resolve("agent-root") }),
    /trusted OS path/
  );
});

test("rejects a symlinked Agent root", async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-root-link-"));
  const realRoot = path.join(parent, "real");
  const linkRoot = path.join(parent, "linked");
  await mkdir(path.join(realRoot, "data", "evidence"), { recursive: true });
  await createDirectoryLink(realRoot, linkRoot);
  t.after(async () => rm(parent, { recursive: true, force: true }));
  await assert.rejects(
    createImmortalAgentV1FilesystemSnapshotReader({
      agentRoot: linkRoot,
      verifyPathSecurity: async () => ({ safe: true })
    }),
    error => error.code === "AGENT_ROOT_NOT_CANONICAL"
  );
});

test("rejects a symlinked evidence directory and never reads through it", async t => {
  const root = await createRoot(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-outside-"));
  const evidencePath = path.join(root, "data", "evidence");
  await rm(evidencePath, { recursive: true });
  await createDirectoryLink(outside, evidencePath);
  t.after(async () => rm(outside, { recursive: true, force: true }));

  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "UNSAFE_DIRECTORY"
  );
});

test("rejects a symlinked sidecar file and does not follow it", async t => {
  const root = await createRoot(t);
  const sidecarPath = path.join(root, "data", "evidence", TASK_ID + "-attempt-2.json");
  const outside = path.join(root, "outside.json");
  await writeFile(outside, JSON.stringify(sidecar()));
  await rm(sidecarPath);
  if (!(await createFileSymlinkOrSkip(t, outside, sidecarPath))) return;
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "UNSAFE_EVIDENCE_FILE"
  );
});

test("enforces byte bounds before returning file content", async t => {
  const root = await createRoot(t);
  await writeFile(path.join(root, "data", "tasks.json"), "x".repeat(4 * 1024 * 1024 + 1));
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "EVIDENCE_FILE_TOO_LARGE"
  );
});

test("rejects invalid JSON and stale, running or mismatched attempts", async t => {
  for (const scenario of [
    { task: { status: "running" }, code: "ATTEMPT_IS_RUNNING" },
    { task: { attempts: 1, evidencePath: "data/evidence/" + TASK_ID + "-attempt-1.json" }, code: "ATTEMPT_NOT_CURRENT" },
    { task: { evidencePath: "data/evidence/other.json" }, code: "TASK_STORE_INVALID" }
  ]) {
    const root = await createRoot(t);
    const store = taskStore(scenario.task);
    await writeFile(path.join(root, "data", "tasks.json"), JSON.stringify(store));
    const reader = await createImmortalAgentV1FilesystemSnapshotReader({
      agentRoot: root,
      verifyPathSecurity: async () => ({ safe: true })
    });
    await assert.rejects(
      reader.readTaskAttemptSnapshot(request),
      error => error.code === scenario.code || error.code === "TASK_ATTEMPT_NOT_CURRENT"
    );
  }
});

test("rejects changed snapshots instead of combining different Task Store and sidecar versions", async t => {
  const root = await createRoot(t);
  const sidecarPath = path.join(root, "data", "evidence", TASK_ID + "-attempt-2.json");
  let mutation = 0;
  const verifier = async input => {
    if (input.phase === "after-read" && input.path === sidecarPath) {
      mutation++;
      await writeFile(sidecarPath, JSON.stringify(sidecar({
        rawResultText: JSON.stringify({ result: "changed-" + mutation })
      })));
    }
    return { safe: true };
  };
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: verifier,
    stabilityAttempts: 2
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "SNAPSHOT_CHANGED_DURING_READ"
  );
  assert.equal(mutation >= 2, true);
});

test("rejects a path-security verifier that cannot positively attest a path", async t => {
  const root = await createRoot(t);
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async input => input.phase === "open" ? { safe: false } : { safe: true }
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "PATH_SECURITY_NOT_CONFIRMED"
  );
});

test("rejects a host reader request containing caller paths, URLs or extra selectors", async t => {
  const root = await createRoot(t);
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  for (const bad of [
    { ...request, path: "C:\\outside.json" },
    { ...request, url: "https://example.invalid" },
    { ...request, sourceRef: "arbitrary" }
  ]) {
    await assert.rejects(
      reader.readTaskAttemptSnapshot(bad),
      error => error.code === "SNAPSHOT_REQUEST_INVALID"
    );
  }
});

test("requires an existing exact evidence directory and never creates missing roots", async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "cormia-agent-missing-"));
  const root = path.join(parent, "agent");
  await mkdir(root);
  t.after(async () => rm(parent, { recursive: true, force: true }));
  const canonicalRoot = await realpath(root);
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: canonicalRoot,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "DIRECTORY_UNAVAILABLE"
  );
});

test("rejects malformed Task Store JSON without leaking parser text", async t => {
  const root = await createRoot(t);
  await writeFile(path.join(root, "data", "tasks.json"), "{");
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "TASK_STORE_JSON_INVALID" &&
      !error.message.includes("position")
  );
});

test("does not open a sidecar when the selected task is still running", async t => {
  const root = await createRoot(t);
  await writeFile(
    path.join(root, "data", "tasks.json"),
    JSON.stringify(taskStore({ status: "running" }))
  );
  const sidecarPath = path.join(root, "data", "evidence", TASK_ID + "-attempt-2.json");
  const phases = [];
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async input => {
      if (input.path === sidecarPath) phases.push(input.phase);
      return { safe: true };
    }
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "ATTEMPT_IS_RUNNING"
  );
  assert.deepEqual(phases, []);
});

test("rejects a hard-linked sidecar file rather than accepting an external file alias", async t => {
  const root = await createRoot(t);
  const sidecarPath = path.join(root, "data", "evidence", TASK_ID + "-attempt-2.json");
  const originalPath = path.join(root, "external-sidecar.json");
  await writeFile(originalPath, JSON.stringify(sidecar()));
  await rm(sidecarPath);
  await link(originalPath, sidecarPath);
  const reader = await createImmortalAgentV1FilesystemSnapshotReader({
    agentRoot: root,
    verifyPathSecurity: async () => ({ safe: true })
  });
  await assert.rejects(
    reader.readTaskAttemptSnapshot(request),
    error => error.code === "UNSAFE_EVIDENCE_FILE"
  );
});
