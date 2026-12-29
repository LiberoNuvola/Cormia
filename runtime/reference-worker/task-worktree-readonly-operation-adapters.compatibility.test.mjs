import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorktreeReadOnlyOperationAdapters } from "./task-worktree-readonly-operation-adapters.mjs";

const PROJECT_REF = "project:pr6-adapter-compatibility";
const TASK_REF = "task:pr6-adapter-compatibility";
const DIGEST = "sha256:" + "a".repeat(64);

async function makeHarness({ wrongProjectRoot = false } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cormia-pr6-fixture-"));
  const taskRoot = path.join(temp, "task");
  await mkdir(taskRoot, { recursive: true });
  await writeFile(path.join(taskRoot, "README.md"), "PR6 fixture contract is compatible.\n", "utf8");
  const canonicalRoot = await realpath(taskRoot);
  const workspace = {
    projectRef: PROJECT_REF,
    taskRef: TASK_REF,
    state: "ready",
    rootPath: canonicalRoot,
    projectRootRelativePath: ".",
    projectRootPath: wrongProjectRoot ? temp : canonicalRoot
  };
  const worktreeManager = {
    projectRef: PROJECT_REF,
    projectRootRelativePath: ".",
    async resolveTaskWorkspace({ taskRef }) {
      if (taskRef !== TASK_REF) throw new Error("unknown task");
      return workspace;
    },
    async withTaskPathLock({ taskRef, run }) {
      return run(await this.resolveTaskWorkspace({ taskRef }));
    }
  };
  const readPolicyProvider = {
    resolveVerifiedReadPolicy({ taskRef }) {
      return {
        taskRef,
        manifestDigest: DIGEST,
        readableFiles: ["README.md"],
        listableDirectories: ["."]
      };
    }
  };
  return {
    temp,
    worktreeManager,
    workspace,
    adapters: createTaskWorktreeReadOnlyOperationAdapters({ worktreeManager, readPolicyProvider }),
    async close() { await rm(temp, { recursive: true, force: true }); }
  };
}

function context(operation, inputPath = "README.md") {
  return {
    taskRef: TASK_REF,
    manifestDigest: DIGEST,
    planRef: "plan:fixture",
    planDigest: DIGEST,
    stepRef: "step:fixture",
    operation,
    input: { path: inputPath },
    authorization: { allowed: true, reason: "fixture-authorized", operation },
    resourceLease: null,
    assertResourceActive() {}
  };
}

test("accepts the PR6 structural manager contract once the host project-root pin is supplied", async () => {
  const h = await makeHarness();
  try {
    const result = await h.adapters["workspace.read"].execute(context("workspace.read"));
    assert.equal(result.content, "PR6 fixture contract is compatible.\n");
    assert.equal(result.taskRef, TASK_REF);
  } finally {
    await h.close();
  }
});

test("lists only allowlisted entries from the host-pinned project root", async () => {
  const h = await makeHarness();
  try {
    const result = await h.adapters["workspace.list"].execute(context("workspace.list", "."));
    assert.deepEqual(result.entries, [{ name: "README.md", relativePath: "README.md", kind: "file" }]);
  } finally {
    await h.close();
  }
});

test("rejects a workspace whose project root does not match the manager pin", async () => {
  const h = await makeHarness({ wrongProjectRoot: true });
  try {
    await assert.rejects(
      h.adapters["workspace.read"].execute(context("workspace.read")),
      { code: "TASK_WORKSPACE_PROJECT_ROOT_NOT_REAL_OR_WITHIN_WORKTREE" }
    );
  } finally {
    await h.close();
  }
});

test("fails closed when the manager omits the host project-root pin", () => {
  assert.throws(
    () => createTaskWorktreeReadOnlyOperationAdapters({
      worktreeManager: {
        projectRef: PROJECT_REF,
        async resolveTaskWorkspace() {},
        async withTaskPathLock() {}
      },
      readPolicyProvider: { resolveVerifiedReadPolicy() {} }
    }),
    /host-owned project-scoped TaskWorktreeManager/
  );
});
