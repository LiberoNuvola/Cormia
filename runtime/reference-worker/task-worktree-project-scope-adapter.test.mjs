import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorktreeReadOnlyOperationAdapters } from "./task-worktree-readonly-operation-adapters.mjs";

const DIGEST = "sha256:" + "a".repeat(64);

async function fixture({ projectRootRelativePath = "ProjectA", pointWorkspaceTo = "ProjectA" } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cormia-pr6-scope-"));
  const worktreeRoot = path.join(temp, "worktree");
  const projectA = path.join(worktreeRoot, "ProjectA");
  const projectB = path.join(worktreeRoot, "ProjectB");
  await mkdir(projectA, { recursive: true });
  await mkdir(projectB, { recursive: true });
  await writeFile(path.join(projectA, "visible.txt"), "A-SCOPE-SECRET", "utf8");
  await writeFile(path.join(projectB, "visible.txt"), "B-SCOPE-SECRET", "utf8");

  const projectRootPath = path.join(worktreeRoot, pointWorkspaceTo);
  // The host Manager contract returns canonical real paths. On Windows, the
  // temp root may contain an 8.3 alias, so fixtures must model that contract.
  const canonicalWorktreeRoot = await realpath(worktreeRoot);
  const canonicalProjectRootPath = await realpath(projectRootPath);
  const workspace = {
    projectRef: "project:test",
    taskRef: "task:test",
    state: "ready",
    rootPath: canonicalWorktreeRoot,
    projectRootRelativePath,
    projectRootPath: canonicalProjectRootPath
  };
  const manager = {
    projectRef: "project:test",
    projectRootRelativePath,
    async resolveTaskWorkspace() { return workspace; },
    async withTaskPathLock({ run }) { return run(workspace); }
  };
  const readPolicyProvider = {
    resolveVerifiedReadPolicy({ taskRef }) {
      return {
        taskRef,
        manifestDigest: DIGEST,
        readableFiles: ["visible.txt"],
        listableDirectories: ["."]
      };
    }
  };
  const adapters = createTaskWorktreeReadOnlyOperationAdapters({
    worktreeManager: manager,
    readPolicyProvider
  });
  return {
    temp, worktreeRoot, projectA, projectB, workspace, manager, adapters,
    async close() { await rm(temp, { recursive: true, force: true }); }
  };
}

function executeContext(operation, pathValue) {
  return {
    taskRef: "task:test",
    manifestDigest: DIGEST,
    planRef: "plan:test",
    planDigest: DIGEST,
    stepRef: "step:test",
    operation,
    input: { path: pathValue },
    authorization: { allowed: true, reason: "test", operation },
    resourceLease: {},
    assertResourceActive() {}
  };
}

test("workspace.read is anchored to the configured project subpath", async () => {
  const f = await fixture();
  try {
    const result = await f.adapters["workspace.read"].execute(
      executeContext("workspace.read", "visible.txt")
    );
    assert.equal(result.content, "A-SCOPE-SECRET");
    assert.equal(result.relativePath, "visible.txt");
    assert.equal("rootPath" in result, false);
    assert.equal("projectRootPath" in result, false);
  } finally {
    await f.close();
  }
});

test("workspace.list at project root cannot expose sibling project files", async () => {
  const f = await fixture();
  try {
    const result = await f.adapters["workspace.list"].execute(
      executeContext("workspace.list", ".")
    );
    assert.deepEqual(result.entries.map(entry => entry.name), ["visible.txt"]);
    assert.equal(result.entries.some(entry => entry.name === "ProjectB"), false);
  } finally {
    await f.close();
  }
});

test("workspace.read rejects a sibling project traversal", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.adapters["workspace.read"].execute(
        executeContext("workspace.read", "../ProjectB/visible.txt")
      ),
      error => error?.code === "TASK_WORKSPACE_PATH_NON_CANONICAL"
    );
  } finally {
    await f.close();
  }
});

test("adapter rejects a workspace whose project path does not match the manager pin", async () => {
  const f = await fixture({ projectRootRelativePath: "ProjectA", pointWorkspaceTo: "ProjectB" });
  try {
    await assert.rejects(
      f.adapters["workspace.read"].execute(executeContext("workspace.read", "visible.txt")),
      error => error?.code === "TASK_WORKSPACE_PROJECT_ROOT_CHANGED"
    );
  } finally {
    await f.close();
  }
});

test("adapter refuses a project root replaced by a symlink", async t => {
  const f = await fixture();
  try {
    await rm(f.projectA, { recursive: true, force: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    try {
      await symlink(f.projectB, f.projectA, linkType);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip(`Host does not permit ${linkType} creation for the symlink security test`);
        return;
      }
      throw error;
    }
    f.workspace.projectRootPath = f.projectA;
    await assert.rejects(
      f.adapters["workspace.read"].execute(executeContext("workspace.read", "visible.txt")),
      error => error?.code === "TASK_WORKSPACE_PROJECT_ROOT_NOT_REAL_OR_WITHIN_WORKTREE"
    );
  } finally {
    await f.close();
  }
});
