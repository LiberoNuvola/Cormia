import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

import { PLAN_PROPOSAL_CONTRACT_VERSION } from "../core/plan-execute-capability-broker.mjs";
import { createTaskWorktreeProjectRuntimeComposition } from "./task-worktree-project-runtime-composition.mjs";

const execFile = promisify(execFileCallback);
const PROJECT_REF = "project:g2-monorepo-project-root";
const TASK_REF = "task:g2-monorepo-project-root";
const DIGEST = "sha256:" + "a".repeat(64);

async function git(cwd, ...args) {
  await execFile("git", args, { cwd, windowsHide: true, shell: false });
}

test("factory host-pins ProjectA through the real Project Runtime and cannot read sibling ProjectB", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cormia-g2-project-root-"));
  const repositoryPath = path.join(temp, "repo");
  const worktreeBasePath = path.join(temp, "worktrees");
  try {
    await mkdir(path.join(repositoryPath, "ProjectA"), { recursive: true });
    await mkdir(path.join(repositoryPath, "ProjectB"), { recursive: true });
    await writeFile(path.join(repositoryPath, "ProjectA", "inside.txt"), "A only", "utf8");
    await writeFile(path.join(repositoryPath, "ProjectB", "secret.txt"), "B secret", "utf8");
    await git(repositoryPath, "init", "--initial-branch=main");
    await git(repositoryPath, "config", "user.name", "Cormia G2 Test");
    await git(repositoryPath, "config", "user.email", "cormia-g2-test@example.invalid");
    await git(repositoryPath, "add", "ProjectA/inside.txt", "ProjectB/secret.txt");
    await git(repositoryPath, "commit", "-m", "G2 project-root fixture");

    const task = Object.freeze({
      taskId: TASK_REF,
      manifestDigest: DIGEST,
      requestedOperations: Object.freeze(["workspace.list", "workspace.read"]),
      expiresAt: null
    });
    const composition = createTaskWorktreeProjectRuntimeComposition({
      projectRef: PROJECT_REF,
      repositoryRef: "repo:g2-monorepo",
      repositoryPath,
      worktreeBasePath,
      baseRef: "main",
      projectRootRelativePath: "ProjectA",
      trustedProjectResolver: {
        async createTaskSession(verifiedTask) {
          return {
            authorized: true,
            taskId: verifiedTask.taskId,
            manifestDigest: verifiedTask.manifestDigest,
            async authorizeOperation(request) {
              return { allowed: true, reason: "g2-test-authorized", operation: request.operation };
            }
          };
        }
      },
      taskAuthorityProvider: {
        async loadVerifiedTask() { return task; },
        async revalidateVerifiedTask() { return task; }
      },
      resourceAdmissionProvider: {
        async resolveRequirement() { return { required: false }; }
      },
      readPolicyProvider: {
        resolveVerifiedReadPolicy() {
          return {
            taskRef: TASK_REF,
            manifestDigest: DIGEST,
            readableFiles: ["inside.txt"],
            listableDirectories: ["."]
          };
        }
      }
    });

    const receipt = await composition.prepareTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(receipt.projectRef, PROJECT_REF);
    assert.equal(receipt.taskRef, TASK_REF);
    assert.equal(receipt.projectRootRelativePath, "ProjectA");
    assert.equal(receipt.state, "ready");
    assert.equal(Object.hasOwn(receipt, "rootPath"), false);
    assert.equal(Object.hasOwn(receipt, "projectRootPath"), false);

    const prepared = await composition.runtime.preparePlan({
      taskRef: TASK_REF,
      proposal: {
        contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
        steps: [{
          operation: "workspace.read",
          input: { path: "inside.txt" },
          relativePath: "inside.txt"
        }]
      }
    });
    assert.equal(prepared.accepted, true);
    const executed = await composition.runtime.executePlan({
      taskRef: TASK_REF,
      planRef: prepared.planRef,
      expectedPlanDigest: prepared.planDigest
    });
    assert.equal(executed.executed, true);
    assert.equal(executed.steps[0].result.content, "A only");
    assert.equal(executed.steps[0].result.relativePath, "inside.txt");
    assert.equal(JSON.stringify(executed).includes("B secret"), false);

    const removed = await composition.removeTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(removed.removed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("factory rejects a non-canonical host project root before filesystem activity", () => {
  assert.throws(() => createTaskWorktreeProjectRuntimeComposition({
    projectRef: PROJECT_REF,
    repositoryRef: "repo:g2-monorepo",
    repositoryPath: path.resolve("repo"),
    worktreeBasePath: path.resolve("worktrees"),
    baseRef: "HEAD",
    projectRootRelativePath: "../ProjectB",
    trustedProjectResolver: { createTaskSession() {} },
    taskAuthorityProvider: { loadVerifiedTask() {}, revalidateVerifiedTask() {} },
    resourceAdmissionProvider: { resolveRequirement() {} },
    readPolicyProvider: { resolveVerifiedReadPolicy() {} }
  }), /projectRootRelativePath|canonical host-owned/i);
});