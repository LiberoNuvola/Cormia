import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  symlink,
  realpath
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  TASK_WORKTREE_READ_ONLY_OPERATIONS,
  createTaskWorktreeReadOnlyOperationAdapters
} from "./task-worktree-readonly-operation-adapters.mjs";

const PROJECT_REF = "project:readonly-tests";
const TASK_REF = "task:readme";
const OTHER_TASK_REF = "task:other";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function makeHarness({
  policyOverrides = {},
  maxFileBytes = 256 * 1024,
  maxDirectoryEntries = 256
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-task-readonly-"));
  const taskRoot = path.join(directory, "task-one");
  const otherTaskRoot = path.join(directory, "task-two");
  await mkdir(path.join(taskRoot, "src"), { recursive: true });
  await mkdir(otherTaskRoot, { recursive: true });
  const canonicalTaskRoot = await realpath(taskRoot);
  const canonicalOtherTaskRoot = await realpath(otherTaskRoot);
  await writeFile(path.join(taskRoot, "README.md"), "# Task README\nSafe local content.\n", "utf8");
  await writeFile(path.join(taskRoot, "src", "main.mjs"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(taskRoot, "src", "private.mjs"), "must not be listed\n", "utf8");
  await writeFile(path.join(otherTaskRoot, "README.md"), "other task\n", "utf8");

  const workspaces = new Map([
    [TASK_REF, {
      projectRef: PROJECT_REF,
      taskRef: TASK_REF,
      state: "ready",
      rootPath: canonicalTaskRoot,
      projectRootRelativePath: ".",
      projectRootPath: canonicalTaskRoot
    }],
    [OTHER_TASK_REF, {
      projectRef: PROJECT_REF,
      taskRef: OTHER_TASK_REF,
      state: "ready",
      rootPath: canonicalOtherTaskRoot,
      projectRootRelativePath: ".",
      projectRootPath: canonicalOtherTaskRoot
    }]
  ]);
  const locks = new Set();
  const worktreeManager = {
    projectRef: PROJECT_REF,
    projectRootRelativePath: ".",
    async resolveTaskWorkspace({ taskRef }) {
      const workspace = workspaces.get(taskRef);
      if (!workspace) {
        const error = new Error("not found");
        error.code = "TASK_WORKTREE_NOT_CREATED";
        throw error;
      }
      return workspace;
    },
    async withTaskPathLock({ taskRef, relativePath, run }) {
      const key = taskRef + "\0" + relativePath;
      if (locks.has(key)) {
        const error = new Error("locked");
        error.code = "TASK_WORKTREE_PATH_LOCKED";
        throw error;
      }
      locks.add(key);
      try {
        return await run(await this.resolveTaskWorkspace({ taskRef }));
      } finally {
        locks.delete(key);
      }
    }
  };

  const mutablePolicy = {
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    readableFiles: ["README.md", "src/main.mjs"],
    listableDirectories: [".", "src"],
    ...policyOverrides
  };
  const readPolicyProvider = {
    resolveVerifiedReadPolicy({ taskRef }) {
      if (taskRef !== mutablePolicy.taskRef) {
        const error = new Error("policy unavailable");
        error.code = "TASK_AUTHORITY_NOT_FOUND";
        throw error;
      }
      return mutablePolicy;
    }
  };
  const adapters = createTaskWorktreeReadOnlyOperationAdapters({
    worktreeManager,
    readPolicyProvider,
    maxFileBytes,
    maxDirectoryEntries
  });

  return {
    directory,
    taskRoot,
    otherTaskRoot,
    worktreeManager,
    mutablePolicy,
    readPolicyProvider,
    adapters,
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

function planContext(operation, relativePath, taskRef = TASK_REF) {
  return { phase: "PLAN", taskRef, operation, relativePath };
}

function executeContext(operation, input, overrides = {}) {
  return {
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    planRef: "plan:readonly-test",
    planDigest: "sha256:" + "b".repeat(64),
    stepRef: "step:1",
    operation,
    input,
    authorization: { allowed: true, reason: "authorized-test", operation },
    resourceLease: null,
    assertResourceActive: () => true,
    ...overrides
  };
}

test("exposes exactly list and read; no mutation or command surface", () => {
  assert.deepEqual(TASK_WORKTREE_READ_ONLY_OPERATIONS, ["workspace.list", "workspace.read"]);
  const adapters = createTaskWorktreeReadOnlyOperationAdapters({
    worktreeManager: {
      projectRef: PROJECT_REF,
      projectRootRelativePath: ".",
      resolveTaskWorkspace() {},
      withTaskPathLock() {}
    },
    readPolicyProvider: { resolveVerifiedReadPolicy() {} }
  });
  assert.deepEqual(Object.keys(adapters).sort(), ["workspace.list", "workspace.read"]);
  for (const forbidden of ["workspace.create", "workspace.replace", "workspace.test", "shell", "git"]) {
    assert.equal(Object.hasOwn(adapters, forbidden), false);
  }
});

test("reads only an explicitly allowlisted file from the task worktree", async () => {
  const h = await makeHarness();
  try {
    const input = h.adapters["workspace.read"].validateInput(
      { path: "README.md" },
      planContext("workspace.read", "README.md")
    );
    const result = await h.adapters["workspace.read"].execute(
      executeContext("workspace.read", input)
    );
    assert.equal(result.content, "# Task README\nSafe local content.\n");
    assert.equal(result.relativePath, "README.md");
    assert.equal(result.byteLength, Buffer.byteLength(result.content, "utf8"));
    assert.equal(result.sha256, digest(result.content));
    assert.equal(result.taskRef, TASK_REF);
    assert.equal(result.manifestDigest, MANIFEST_DIGEST);
    assert.equal("rootPath" in result, false);
    assert.equal("repositoryPath" in result, false);
  } finally {
    await h.cleanup();
  }
});

test("lists only host/manifest-allowlisted children and does not reveal other filenames", async () => {
  const h = await makeHarness();
  try {
    const input = h.adapters["workspace.list"].validateInput(
      { path: "src" },
      planContext("workspace.list", "src")
    );
    const result = await h.adapters["workspace.list"].execute(
      executeContext("workspace.list", input)
    );
    assert.equal(result.relativePath, "src");
    assert.deepEqual(result.entries, [
      { name: "main.mjs", relativePath: "src/main.mjs", kind: "file" }
    ]);
    assert.equal(JSON.stringify(result).includes("private.mjs"), false);

    const rootInput = h.adapters["workspace.list"].validateInput(
      { path: "." },
      planContext("workspace.list", ".")
    );
    const rootResult = await h.adapters["workspace.list"].execute(
      executeContext("workspace.list", rootInput)
    );
    assert.deepEqual(rootResult.entries, [
      { name: "README.md", relativePath: "README.md", kind: "file" },
      { name: "src", relativePath: "src", kind: "directory" }
    ]);
  } finally {
    await h.cleanup();
  }
});

test("rejects traversal, absolute, drive, UNC, ADS, reserved-device and non-canonical paths", async () => {
  const h = await makeHarness();
  try {
    for (const value of [
      "../outside.txt", "src/../../outside.txt", "/etc/passwd", "C:/Windows/win.ini",
      "//server/share/file", "src/file.txt:stream", "src/CON.txt", "src//main.mjs",
      "src/./main.mjs", "src\\main.mjs", "src/trailing."
    ]) {
      assert.throws(
        () => h.adapters["workspace.read"].validateInput(
          { path: value },
          planContext("workspace.read", value)
        ),
        { name: "TaskWorktreeReadOnlyError" }
      );
    }
  } finally {
    await h.cleanup();
  }
});

test("binds the plan relativePath exactly and rejects files outside the read allowlist", async () => {
  const h = await makeHarness();
  try {
    assert.throws(
      () => h.adapters["workspace.read"].validateInput(
        { path: "README.md" },
        planContext("workspace.read", "src/main.mjs")
      ),
      { code: "TASK_WORKSPACE_AUTHORIZED_PATH_MISMATCH" }
    );
    assert.throws(
      () => h.adapters["workspace.read"].validateInput(
        { path: "src/private.mjs" },
        planContext("workspace.read", "src/private.mjs")
      ),
      { code: "TASK_WORKSPACE_READ_NOT_ALLOWLISTED" }
    );
  } finally {
    await h.cleanup();
  }
});

test("revalidates the manifest digest and path policy immediately before file access", async () => {
  const h = await makeHarness();
  try {
    const input = h.adapters["workspace.read"].validateInput(
      { path: "README.md" },
      planContext("workspace.read", "README.md")
    );
    h.mutablePolicy.manifestDigest = "sha256:" + "c".repeat(64);
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext("workspace.read", input)),
      { code: "TASK_WORKSPACE_READ_POLICY_CHANGED" }
    );
  } finally {
    await h.cleanup();
  }
});

test("fails closed when the provider is asynchronous or the policy is malformed", async () => {
  const h = await makeHarness();
  try {
    h.readPolicyProvider.resolveVerifiedReadPolicy = async () => h.mutablePolicy;
    assert.throws(
      () => h.adapters["workspace.read"].validateInput(
        { path: "README.md" },
        planContext("workspace.read", "README.md")
      ),
      { code: "TASK_WORKSPACE_READ_POLICY_MUST_BE_SYNCHRONOUS" }
    );
    h.readPolicyProvider.resolveVerifiedReadPolicy = () => ({
      ...h.mutablePolicy,
      readableFiles: ["README.md", "README.md"]
    });
    assert.throws(
      () => h.adapters["workspace.read"].validateInput(
        { path: "README.md" },
        planContext("workspace.read", "README.md")
      ),
      { code: "TASK_WORKSPACE_READ_POLICY_DUPLICATE_PATH" }
    );
  } finally {
    await h.cleanup();
  }
});

test("consumes rejected asynchronous read-policy providers before failing closed", async () => {
  const h = await makeHarness();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    h.readPolicyProvider.resolveVerifiedReadPolicy = () =>
      Promise.reject(new Error("policy provider rejected"));
    assert.throws(
      () => h.adapters["workspace.read"].validateInput(
        { path: "README.md" },
        planContext("workspace.read", "README.md")
      ),
      { code: "TASK_WORKSPACE_READ_POLICY_MUST_BE_SYNCHRONOUS" }
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await h.cleanup();
  }
});

test("fails closed for missing worktrees and cross-task access", async () => {
  const h = await makeHarness();
  try {
    const input = h.adapters["workspace.read"].validateInput(
      { path: "README.md" },
      planContext("workspace.read", "README.md")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext(
        "workspace.read", input, { taskRef: "task:not-created" }
      )),
      { code: "TASK_WORKSPACE_READ_POLICY_UNAVAILABLE" }
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext(
        "workspace.read", input, { taskRef: OTHER_TASK_REF }
      )),
      { code: "TASK_WORKSPACE_READ_POLICY_UNAVAILABLE" }
    );
  } finally {
    await h.cleanup();
  }
});

test("requires Broker-approved operation at execute time", async () => {
  const h = await makeHarness();
  try {
    const input = h.adapters["workspace.read"].validateInput(
      { path: "README.md" },
      planContext("workspace.read", "README.md")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext(
        "workspace.read", input,
        { authorization: { allowed: false, reason: "denied", operation: "workspace.read" } }
      )),
      { code: "TASK_WORKSPACE_EXECUTE_CONTEXT_INVALID" }
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects files larger than the host-configured byte limit", async () => {
  const h = await makeHarness({ maxFileBytes: 8 });
  try {
    const input = h.adapters["workspace.read"].validateInput(
      { path: "README.md" },
      planContext("workspace.read", "README.md")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext("workspace.read", input)),
      { code: "TASK_WORKSPACE_FILE_TOO_LARGE" }
    );
  } finally {
    await h.cleanup();
  }
});

test("reports raw-byte metadata when UTF-8 decoding omits a leading BOM", async () => {
  const h = await makeHarness({ policyOverrides: { readableFiles: ["bom.txt"] } });
  try {
    const rawBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("hello", "utf8")
    ]);
    await writeFile(path.join(h.taskRoot, "bom.txt"), rawBytes);
    const input = h.adapters["workspace.read"].validateInput(
      { path: "bom.txt" },
      planContext("workspace.read", "bom.txt")
    );
    const result = await h.adapters["workspace.read"].execute(
      executeContext("workspace.read", input)
    );

    assert.equal(result.content, "hello");
    assert.equal(result.byteLength, rawBytes.length);
    assert.equal(result.sha256, createHash("sha256").update(rawBytes).digest("hex"));
    assert.notEqual(result.byteLength, Buffer.byteLength(result.content, "utf8"));
    assert.notEqual(result.sha256, digest(result.content));
  } finally {
    await h.cleanup();
  }
});

test("rejects invalid UTF-8 rather than returning replacement characters", async () => {
  const h = await makeHarness({ policyOverrides: { readableFiles: ["binary.dat"] } });
  try {
    await writeFile(path.join(h.taskRoot, "binary.dat"), Buffer.from([0xff, 0xfe, 0x00]));
    const input = h.adapters["workspace.read"].validateInput(
      { path: "binary.dat" },
      planContext("workspace.read", "binary.dat")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext("workspace.read", input)),
      { code: "TASK_WORKSPACE_FILE_NOT_UTF8" }
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects symlinked files and symlinked parent directories", async t => {
  const h = await makeHarness({
    policyOverrides: {
      readableFiles: ["README.md", "src/main.mjs", "link.md", "escape/secret.txt"],
      listableDirectories: [".", "src", "escape"]
    }
  });
  try {
    const outside = path.join(h.directory, "outside.txt");
    await writeFile(outside, "outside secret\n", "utf8");
    try {
      await symlink(outside, path.join(h.taskRoot, "link.md"));
      await symlink(h.directory, path.join(h.taskRoot, "escape"), "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit the required symbolic link or junction creation");
        return;
      }
      throw error;
    }
    const fileInput = h.adapters["workspace.read"].validateInput(
      { path: "link.md" },
      planContext("workspace.read", "link.md")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext("workspace.read", fileInput)),
      { code: "TASK_WORKSPACE_TARGET_NOT_REGULAR_FILE" }
    );

    const parentInput = h.adapters["workspace.read"].validateInput(
      { path: "escape/secret.txt" },
      planContext("workspace.read", "escape/secret.txt")
    );
    await assert.rejects(
      h.adapters["workspace.read"].execute(executeContext("workspace.read", parentInput)),
      { code: "TASK_WORKSPACE_SYMLINK_OR_DIRECTORY_TYPE_DENIED" }
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects symlink entries while listing, even when the target is not allowlisted", async t => {
  const h = await makeHarness();
  try {
    const outside = path.join(h.directory, "outside.txt");
    await writeFile(outside, "outside\n", "utf8");
    try {
      await symlink(outside, path.join(h.taskRoot, "not-allowlisted-link"));
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit symbolic link creation");
        return;
      }
      throw error;
    }
    const input = h.adapters["workspace.list"].validateInput(
      { path: "." },
      planContext("workspace.list", ".")
    );
    await assert.rejects(
      h.adapters["workspace.list"].execute(executeContext("workspace.list", input)),
      { code: "TASK_WORKSPACE_SYMLINK_DENIED" }
    );
  } finally {
    await h.cleanup();
  }
});

test("bounds the number of directory entries inspected", async () => {
  const h = await makeHarness({ maxDirectoryEntries: 2 });
  try {
    await writeFile(path.join(h.taskRoot, "one.txt"), "1", "utf8");
    await writeFile(path.join(h.taskRoot, "two.txt"), "2", "utf8");
    await writeFile(path.join(h.taskRoot, "three.txt"), "3", "utf8");
    const input = h.adapters["workspace.list"].validateInput(
      { path: "." },
      planContext("workspace.list", ".")
    );
    await assert.rejects(
      h.adapters["workspace.list"].execute(executeContext("workspace.list", input)),
      { code: "TASK_WORKSPACE_DIRECTORY_TOO_LARGE" }
    );
  } finally {
    await h.cleanup();
  }
});
