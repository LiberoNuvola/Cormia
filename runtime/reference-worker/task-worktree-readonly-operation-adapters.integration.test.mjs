import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createTaskWorktreeManager } from "./git-task-worktree-manager.mjs";
import { createTaskWorktreeReadOnlyOperationAdapters } from "./task-worktree-readonly-operation-adapters.mjs";

const execFile = promisify(execFileCallback);
const PROJECT_REF = "project:task-worktree-readonly-integration";
const TASK_REF = "task:readme-integration";
const MANIFEST_DIGEST = "sha256:" + "d".repeat(64);

async function git(args, cwd) {
  return execFile("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
}

test("reads a manifest-allowlisted README through the real host TaskWorktreeManager", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-readonly-real-worktree-"));
  const repositoryPath = path.join(tempRoot, "repository");
  const worktreeBasePath = path.join(tempRoot, "worktrees");
  let manager;
  let workspaceCreated = false;

  try {
    await mkdir(repositoryPath);
    await git(["init", "--initial-branch=main"], repositoryPath);
    await git(["config", "core.autocrlf", "false"], repositoryPath);
    await git(["config", "user.name", "Cormia Test"], repositoryPath);
    await git(["config", "user.email", "cormia-test@example.invalid"], repositoryPath);
    await writeFile(
      path.join(repositoryPath, "README.md"),
      "# Actual Task Worktree\nThis file is read through the task-scoped adapter.\n",
      "utf8"
    );
    await git(["add", "README.md"], repositoryPath);
    await git(["commit", "-m", "task worktree read-only integration fixture"], repositoryPath);

    manager = createTaskWorktreeManager({
      repositoryPath,
      worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: "example/task-worktree-readonly",
      baseRef: "main",
      commandTimeoutMs: 10_000
    });
    const workspace = await manager.createTaskWorkspace({ taskRef: TASK_REF });
    workspaceCreated = true;
    assert.notEqual(workspace.rootPath, repositoryPath);

    const readPolicyProvider = {
      resolveVerifiedReadPolicy({ taskRef }) {
        assert.equal(taskRef, TASK_REF);
        return {
          taskRef: TASK_REF,
          manifestDigest: MANIFEST_DIGEST,
          readableFiles: ["README.md"],
          listableDirectories: ["."]
        };
      }
    };
    const adapters = createTaskWorktreeReadOnlyOperationAdapters({
      worktreeManager: manager,
      readPolicyProvider
    });

    const input = adapters["workspace.read"].validateInput(
      { path: "README.md" },
      {
        phase: "PLAN",
        taskRef: TASK_REF,
        operation: "workspace.read",
        relativePath: "README.md"
      }
    );
    const result = await adapters["workspace.read"].execute({
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      planRef: "plan:integration",
      planDigest: "sha256:" + "e".repeat(64),
      stepRef: "step:1",
      operation: "workspace.read",
      input,
      authorization: {
        allowed: true,
        reason: "integration fixture authorization",
        operation: "workspace.read"
      },
      resourceLease: null,
      assertResourceActive: () => true
    });

    assert.equal(
      result.content,
      "# Actual Task Worktree\nThis file is read through the task-scoped adapter.\n"
    );
    assert.equal(result.taskRef, TASK_REF);
    assert.equal(result.relativePath, "README.md");
    assert.equal("rootPath" in result, false);
    assert.equal("repositoryPath" in result, false);
  } finally {
    if (workspaceCreated && manager) {
      await manager.removeTaskWorkspace({ taskRef: TASK_REF }).catch(() => {});
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
