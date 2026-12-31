import test from "node:test";
import { existsSync, renameSync } from "node:fs";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp, mkdir, lstat, rm, writeFile, readFile, symlink
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createTaskWorktreeEffectJournal } from "../core/task-worktree-effect-journal.mjs";
import { createTaskWorktreeEffectReconciler } from "./task-worktree-workspace-operation-adapters.mjs";

import { createTaskWorktreeManager } from "./git-task-worktree-manager.mjs";
import {
  createTaskWorktreeWorkspaceOperationAdapters,
  TaskWorkspaceOperationError
} from "./task-worktree-workspace-operation-adapters.mjs";

const execFile = promisify(execFileCallback);
const PROJECT_REF = "project:workspace-adapter-tests";
const TASK_REF = "task:adapter-one";
const OTHER_TASK_REF = "task:adapter-two";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);

async function git(args, cwd) {
  return execFile("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
}

async function fixture({ maxFileBytes = 256 * 1024, withEffectJournal = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-task-workspace-adapter-"));
  const repositoryPath = path.join(directory, "repository");
  const worktreeBasePath = path.join(directory, "worktrees");
  await mkdir(repositoryPath);
  await git(["init", "--initial-branch=main"], repositoryPath);
  await git(["config", "core.autocrlf", "false"], repositoryPath);
  await git(["config", "user.name", "Cormia Test"], repositoryPath);
  await git(["config", "user.email", "cormia-test@example.invalid"], repositoryPath);
  await mkdir(path.join(repositoryPath, "src"));
  await writeFile(path.join(repositoryPath, "src", "main.mjs"), "export const version = 1;\n", "utf8");
  await git(["add", "src/main.mjs"], repositoryPath);
  await git(["commit", "-m", "fixture baseline"], repositoryPath);

  const manager = createTaskWorktreeManager({
    repositoryPath,
    worktreeBasePath,
    projectRef: PROJECT_REF,
    repositoryRef: "example/adapter-repo",
    baseRef: "main",
    commandTimeoutMs: 10_000
  });
  const workspace = await manager.createTaskWorkspace({ taskRef: TASK_REF });
  const otherWorkspace = await manager.createTaskWorkspace({ taskRef: OTHER_TASK_REF });
  const effectJournal = withEffectJournal
    ? createTaskWorktreeEffectJournal({
        journalPath: path.join(directory, "effects", "workspace-effects.ndjson"),
        projectRef: PROJECT_REF,
        clock: () => new Date("2026-12-30T00:00:00.000Z")
      })
    : undefined;
  const adapters = createTaskWorktreeWorkspaceOperationAdapters({
    worktreeManager: manager,
    ...(effectJournal === undefined ? {} : { effectJournal }),
    maxFileBytes
  });
  const reconcilePendingTaskEffects = effectJournal === undefined
    ? undefined
    : createTaskWorktreeEffectReconciler({ worktreeManager: manager, effectJournal });

  return {
    directory,
    manager,
    workspace,
    otherWorkspace,
    adapters,
    effectJournal,
    reconcilePendingTaskEffects,
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

function planContext(operation, relativePath, taskRef = TASK_REF) {
  return {
    phase: "PLAN",
    taskRef,
    operation,
    relativePath
  };
}

function executeContext(operation, input, overrides = {}) {
  return {
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    operation,
    input,
    authorization: {
      allowed: true,
      reason: "authorized-by-synthetic-test-mandate",
      operation
    },
    resourceLease: { leaseState: "active" },
    assertResourceActive() { return true; },
    ...overrides
  };
}

function digest(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

test("workspace.create writes only inside the selected task worktree and returns content digest", async () => {
  const f = await fixture({ withEffectJournal: true });
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/new/module.mjs", content: "export const added = true;\n" },
      planContext("workspace.create", "src/new/module.mjs")
    );
    const result = await f.adapters["workspace.create"].execute(
      executeContext("workspace.create", input, { attempt: 1, planRef: "plan:write-ahead-test", planDigest: "sha256:" + "c".repeat(64), stepRef: "step:1" })
    );

    assert.equal(result.created, true);
    assert.equal(result.relativePath, "src/new/module.mjs");
    assert.equal(result.sha256, digest("export const added = true;\n"));
    assert.equal(
      await readFile(path.join(f.workspace.rootPath, "src", "new", "module.mjs"), "utf8"),
      "export const added = true;\n"
    );
    await assert.rejects(
      readFile(path.join(f.otherWorkspace.rootPath, "src", "new", "module.mjs"), "utf8"),
      error => error.code === "ENOENT"
    );
    assert.equal(result.manifestDigest, MANIFEST_DIGEST);
    assert.match(result.effectEvidenceRef, /^task-effect:sha256:[a-f0-9]{64}$/);
    assert.equal((await f.effectJournal.getEffect(result.effectRef)).state, "applied");
  } finally {
    await f.cleanup();
  }
});

test("workspace.create records its write-ahead intent before creating missing parent directories", async () => {
  const f = await fixture({ withEffectJournal: true });
  const relativePath = "src/journalled-parent/nested/module.mjs";
  const firstMissingParent = path.join(f.workspace.rootPath, "src", "journalled-parent");
  const journal = f.effectJournal;
  try {
    const orderedJournal = Object.freeze({
      contractVersion: journal.contractVersion,
      projectRef: journal.projectRef,
      async recordIntent(command) {
        await assert.rejects(
          lstat(firstMissingParent),
          error => error.code === "ENOENT"
        );
        return journal.recordIntent(command);
      },
      recordOutcome: command => journal.recordOutcome(command),
      recordReconciliation: command => journal.recordReconciliation(command),
      listPending: command => journal.listPending(command),
      read: () => journal.read()
    });
    const adapters = createTaskWorktreeWorkspaceOperationAdapters({
      worktreeManager: f.manager,
      effectJournal: orderedJournal
    });
    const input = adapters["workspace.create"].validateInput(
      { path: relativePath, content: "export const ordered = true;\n" },
      planContext("workspace.create", relativePath)
    );
    const result = await adapters["workspace.create"].execute(
      executeContext("workspace.create", input, { attempt: 1, planRef: "plan:write-ahead-test", planDigest: "sha256:" + "c".repeat(64), stepRef: "step:1" })
    );

    assert.equal(result.created, true);
    assert.equal(await readFile(
      path.join(f.workspace.rootPath, "src", "journalled-parent", "nested", "module.mjs"),
      "utf8"
    ), "export const ordered = true;\n");
    assert.equal((await journal.getEffect(result.effectRef)).state, "applied");
  } finally {
    await f.cleanup();
  }
});

test("workspace.create keeps a write-ahead receipt when interrupted after parent mkdir", async () => {
  const f = await fixture({ withEffectJournal: true });
  const relativePath = "src/attempted-parent/module.mjs";
  const parentPath = path.join(f.workspace.rootPath, "src", "attempted-parent");
  const targetPath = path.join(parentPath, "module.mjs");
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: relativePath, content: "export const interrupted = true;\\n" },
      planContext("workspace.create", relativePath)
    );
    let parentObserved = false;
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext(
        "workspace.create",
        input,
        {
          attempt: 1,
          planRef: "plan:parent-mkdir-interruption",
          planDigest: "sha256:" + "d".repeat(64),
          stepRef: "step:parent-mkdir",
          assertResourceActive() {
            if (existsSync(parentPath)) {
              if (parentObserved) throw new Error("simulated lease loss after parent mkdir");
              parentObserved = true;
            }
          }
        }
      )),
      error => error.code === "TASK_WORKSPACE_RESOURCE_LEASE_LOST"
    );

    assert.equal(parentObserved, true);
    assert.equal(existsSync(parentPath), true,
      "the single parent directory remains after interruption between mkdir and file open");
    await assert.rejects(
      lstat(targetPath),
      error => error.code === "ENOENT"
    );
    const pending = await f.effectJournal.listPending({ taskRef: TASK_REF });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].operation, "workspace.create");
    assert.equal(pending[0].relativePath, relativePath);

    const reconciled = await f.reconcilePendingTaskEffects({ taskRef: TASK_REF });
    assert.equal(reconciled.reconciledCount, 1);
    assert.equal(reconciled.results[0].classification, "safe_to_retry",
      "the target file is untouched; this is retryability, not a claim that mkdir had no effect");
    assert.equal(existsSync(parentPath), true,
      "reconciliation observes but does not roll back the already-created parent directory");
    await assert.rejects(
      lstat(targetPath),
      error => error.code === "ENOENT"
    );
    assert.equal((await f.effectJournal.getEffect(pending[0].effectRef)).state, "safe_to_retry");
  } finally {
    await f.cleanup();
  }
});

test("workspace.create refuses unjournaled implicit parent-directory mutations", async () => {
  const f = await fixture();
  const relativePath = "src/untracked-parent/nested/module.mjs";
  const parentPath = path.join(f.workspace.rootPath, "src", "untracked-parent");
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: relativePath, content: "must not create parents\n" },
      planContext("workspace.create", relativePath)
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext("workspace.create", input)),
      error => error.code === "TASK_WORKSPACE_PARENT_CREATION_REQUIRES_EFFECT_JOURNAL"
    );
    await assert.rejects(
      lstat(parentPath),
      error => error.code === "ENOENT"
    );
  } finally {
    await f.cleanup();
  }
});

test("workspace.create is create-only and never overwrites an existing file", async () => {
  const f = await fixture({ withEffectJournal: true });
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/main.mjs", content: "export const version = 2;\n" },
      planContext("workspace.create", "src/main.mjs")
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext("workspace.create", input)),
      error => error.code === "TASK_WORKSPACE_FILE_EXISTS"
    );
    assert.equal(
      await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8"),
      "export const version = 1;\n"
    );
    assert.equal((await f.effectJournal.read()).revision, 0,
      "an already-existing target must be rejected before a create intent is appended");
  } finally {
    await f.cleanup();
  }
});

test("workspace.replace requires the exact expected SHA and returns previous/new hashes", async () => {
  const f = await fixture();
  try {
    const original = "export const version = 1;\n";
    const updated = "export const version = 2;\n";
    const input = f.adapters["workspace.replace"].validateInput(
      {
        path: "src/main.mjs",
        expectedSha256: digest(original),
        content: updated
      },
      planContext("workspace.replace", "src/main.mjs")
    );
    const result = await f.adapters["workspace.replace"].execute(
      executeContext("workspace.replace", input)
    );
    assert.equal(result.replaced, true);
    assert.equal(result.previousSha256, digest(original));
    assert.equal(result.sha256, digest(updated));
    assert.equal(
      await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8"),
      updated
    );
    assert.equal(
      await readFile(path.join(f.otherWorkspace.rootPath, "src", "main.mjs"), "utf8"),
      original
    );
  } finally {
    await f.cleanup();
  }
});

test("workspace.replace refuses a stale SHA and preserves the current file bytes", async () => {
  const f = await fixture();
  try {
    const original = "export const version = 1;\n";
    const input = f.adapters["workspace.replace"].validateInput(
      {
        path: "src/main.mjs",
        expectedSha256: "0".repeat(64),
        content: "export const version = 9;\n"
      },
      planContext("workspace.replace", "src/main.mjs")
    );
    await assert.rejects(
      f.adapters["workspace.replace"].execute(executeContext("workspace.replace", input)),
      error => error.code === "TASK_WORKSPACE_EXPECTED_SHA_MISMATCH"
    );
    assert.equal(
      await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8"),
      original
    );
  } finally {
    await f.cleanup();
  }
});

test("PLAN binds exact authorized relativePath and rejects traversal or absolute paths", async () => {
  const f = await fixture();
  try {
    assert.throws(
      () => f.adapters["workspace.create"].validateInput(
        { path: "src/other.mjs", content: "x" },
        planContext("workspace.create", "src/main.mjs")
      ),
      error => error.code === "TASK_WORKSPACE_AUTHORIZED_PATH_MISMATCH"
    );
    for (const badPath of ["../outside.txt", "/etc/passwd", "C:\\Windows\\win.ini", "src//file.mjs"]) {
      assert.throws(
        () => f.adapters["workspace.create"].validateInput(
          { path: badPath, content: "x" },
          planContext("workspace.create", badPath)
        ),
        TaskWorkspaceOperationError
      );
    }
  } finally {
    await f.cleanup();
  }
});

test("execute refuses an unapproved or mismatched Broker authorization context", async () => {
  const f = await fixture();
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/denied.mjs", content: "x" },
      planContext("workspace.create", "src/denied.mjs")
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext(
        "workspace.create",
        input,
        { authorization: { allowed: false, operation: "workspace.create" } }
      )),
      error => error.code === "TASK_WORKSPACE_EXECUTE_CONTEXT_INVALID"
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext(
        "workspace.replace",
        input
      )),
      error => error.code === "TASK_WORKSPACE_EXECUTE_CONTEXT_INVALID"
    );
    await assert.rejects(
      readFile(path.join(f.workspace.rootPath, "src", "denied.mjs"), "utf8"),
      error => error.code === "ENOENT"
    );
  } finally {
    await f.cleanup();
  }
});

test("mutating workspace operations fail closed when the Broker lease guard is absent", async () => {
  const f = await fixture();
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/no-lease.mjs", content: "export const denied = true;\n" },
      planContext("workspace.create", "src/no-lease.mjs")
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext(
        "workspace.create", input, { assertResourceActive: null }
      )),
      error => error.code === "TASK_WORKSPACE_RESOURCE_LEASE_REQUIRED"
    );
    await assert.rejects(
      readFile(path.join(f.workspace.rootPath, "src", "no-lease.mjs"), "utf8"),
      error => error.code === "ENOENT"
    );
  } finally { await f.cleanup(); }
});

test("workspace.create rechecks the resource lease after acquiring the G2 path lock", async () => {
  const f = await fixture();
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/new/lease-lost.mjs", content: "export const denied = true;\n" },
      planContext("workspace.create", "src/new/lease-lost.mjs")
    );
    let checks = 0;
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext("workspace.create", input, {
        assertResourceActive() {
          checks += 1;
          if (checks >= 2) throw new Error("lease expired while waiting for the path lock");
        }
      })),
      error => error.code === "TASK_WORKSPACE_RESOURCE_LEASE_LOST"
    );
    assert.equal(checks, 2);
    await assert.rejects(
      readFile(path.join(f.workspace.rootPath, "src", "new", "lease-lost.mjs"), "utf8"),
      error => error.code === "ENOENT"
    );
    await assert.rejects(
      readFile(path.join(f.workspace.rootPath, "src", "new"), "utf8"),
      error => error.code === "ENOENT" || error.code === "EISDIR"
    );
  } finally { await f.cleanup(); }
});

test("workspace.create rejects symlinked parent directories", async t => {
  const f = await fixture();
  const outsideDirectory = path.join(f.directory, "outside");
  try {
    await mkdir(outsideDirectory);
    const linkPath = path.join(f.workspace.rootPath, "escape");
    try {
      await symlink(outsideDirectory, linkPath, "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit directory junction creation");
        return;
      }
      throw error;
    }

    const createInput = f.adapters["workspace.create"].validateInput(
      { path: "escape/pwned.txt", content: "outside" },
      planContext("workspace.create", "escape/pwned.txt")
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext("workspace.create", createInput)),
      error => error.code === "TASK_WORKSPACE_PARENT_NOT_REAL_DIRECTORY"
    );
    await assert.rejects(
      readFile(path.join(outsideDirectory, "pwned.txt"), "utf8"),
      error => error.code === "ENOENT"
    );
  } finally {
    await f.cleanup();
  }
});

test("workspace.replace rejects a file-symlink target", async t => {
  const f = await fixture();
  const outsideDirectory = path.join(f.directory, "outside");
  try {
    await mkdir(outsideDirectory);
    const outsideTarget = path.join(outsideDirectory, "target.txt");
    await writeFile(outsideTarget, "outside-content", "utf8");
    const targetLink = path.join(f.workspace.rootPath, "src", "linked.txt");
    try {
      await symlink(outsideTarget, targetLink);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit file symbolic-link creation");
        return;
      }
      throw error;
    }
    const replaceInput = f.adapters["workspace.replace"].validateInput(
      {
        path: "src/linked.txt",
        expectedSha256: digest("outside-content"),
        content: "would-be-outside"
      },
      planContext("workspace.replace", "src/linked.txt")
    );
    await assert.rejects(
      f.adapters["workspace.replace"].execute(executeContext("workspace.replace", replaceInput)),
      error => ["TASK_WORKSPACE_TARGET_NOT_REGULAR_FILE", "TASK_WORKSPACE_SYMLINK_DENIED", "TASK_WORKSPACE_PATH_ESCAPE"].includes(error.code)
    );
    assert.equal(await readFile(outsideTarget, "utf8"), "outside-content");
  } finally {
    await f.cleanup();
  }
});

test("workspace adapters reject file content above host size limit", async () => {
  const f = await fixture({ maxFileBytes: 32 });
  try {
    assert.throws(
      () => f.adapters["workspace.create"].validateInput(
        { path: "src/too-large.txt", content: "x".repeat(33) },
        planContext("workspace.create", "src/too-large.txt")
      ),
      error => error.code === "TASK_WORKSPACE_CONTENT_TOO_LARGE"
    );
  } finally {
    await f.cleanup();
  }
});

test("unknown task cannot access another task worktree", async () => {
  const f = await fixture();
  try {
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/isolation.txt", content: "task one" },
      planContext("workspace.create", "src/isolation.txt")
    );
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext(
        "workspace.create",
        input,
        { taskRef: "task:not-registered" }
      )),
      error => error.code === "TASK_WORKTREE_NOT_CREATED"
    );
    await assert.rejects(
      readFile(path.join(f.workspace.rootPath, "src", "isolation.txt"), "utf8"),
      error => error.code === "ENOENT"
    );
    await assert.rejects(
      readFile(path.join(f.otherWorkspace.rootPath, "src", "isolation.txt"), "utf8"),
      error => error.code === "ENOENT"
    );
  } finally {
    await f.cleanup();
  }
});

test("workspace create and replace journal intent before mutation and record independently reread bytes", async () => {
  const f = await fixture({ withEffectJournal: true });
  try {
    const newline = String.fromCharCode(10);
    const createdContent = "export const durable = true;" + newline;
    const createInput = f.adapters["workspace.create"].validateInput(
      { path: "src/journalled.mjs", content: createdContent },
      planContext("workspace.create", "src/journalled.mjs")
    );
    const createResult = await f.adapters["workspace.create"].execute(executeContext(
      "workspace.create",
      createInput,
      {
        attempt: 1,
        planRef: "plan:journalled-create",
        planDigest: "sha256:" + "1".repeat(64),
        stepRef: "step:1"
      }
    ));
    assert.equal(createResult.created, true);
    assert.ok(createResult.effectRef.startsWith("effect:"));
    assert.ok(createResult.effectEvidenceRef.startsWith("task-effect:sha256:"));

    const initial = await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8");
    const replacementContent = "export const version = 2;" + newline;
    const replaceInput = f.adapters["workspace.replace"].validateInput(
      {
        path: "src/main.mjs",
        expectedSha256: digest(initial),
        content: replacementContent
      },
      planContext("workspace.replace", "src/main.mjs")
    );
    const replaceResult = await f.adapters["workspace.replace"].execute(executeContext(
      "workspace.replace",
      replaceInput,
      {
        attempt: 1,
        planRef: "plan:journalled-replace",
        planDigest: "sha256:" + "2".repeat(64),
        stepRef: "step:1"
      }
    ));
    assert.equal(replaceResult.replaced, true);
    assert.ok(replaceResult.effectEvidenceRef.startsWith("task-effect:sha256:"));

    const snapshot = await f.effectJournal.read();
    assert.equal(snapshot.revision, 4);
    assert.equal(snapshot.effects.length, 2);
    assert.deepEqual(snapshot.effects.map(effect => effect.state), ["applied", "applied"]);
    assert.equal(await readFile(path.join(f.workspace.rootPath, "src", "journalled.mjs"), "utf8"),
      createdContent);
    assert.equal(await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8"),
      replacementContent);
  } finally {
    await f.cleanup();
  }
});

test("host reconciliation confirms an already-applied replace without writing again", async () => {
  const f = await fixture({ withEffectJournal: true });
  try {
    const before = "export const version = 1;\\n";
    const after = "export const version = 99;\\n";
    const effectRef = "effect:simulated-crash-after-rename";
    await f.effectJournal.recordIntent({
      effectRef,
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      attempt: 1,
      planRef: "plan:simulated-crash",
      planDigest: "sha256:" + "3".repeat(64),
      stepRef: "step:1",
      operation: "workspace.replace",
      relativePath: "src/main.mjs",
      beforeSha256: digest(before),
      afterSha256: digest(after),
      actorRef: "host:crash-fixture",
      reasonCode: "simulated_crash_after_rename"
    });
    // Model the crash boundary: the rename reached disk, but the outcome
    // receipt was never appended.
    await writeFile(path.join(f.workspace.rootPath, "src", "main.mjs"), after, "utf8");

    const result = await f.reconcilePendingTaskEffects({ taskRef: TASK_REF });
    assert.equal(result.reconciledCount, 1);
    assert.equal(result.results[0].classification, "confirmed_complete");
    assert.equal(await readFile(path.join(f.workspace.rootPath, "src", "main.mjs"), "utf8"), after);
    assert.equal((await f.effectJournal.getEffect(effectRef)).state, "confirmed_complete");
  } finally {
    await f.cleanup();
  }
});

test("host reconciliation blocks unreadable/symlinked targets rather than treating them as absent", async t => {
  const f = await fixture({ withEffectJournal: true });
  try {
    const outsidePath = path.join(f.directory, "outside.txt");
    await writeFile(outsidePath, "outside", "utf8");
    const linkPath = path.join(f.workspace.rootPath, "src", "linked.mjs");
    try {
      await symlink(outsidePath, linkPath);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("Host does not permit file symbolic-link creation");
        return;
      }
      throw error;
    }
    await f.effectJournal.recordIntent({
      effectRef: "effect:unobservable-link",
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      attempt: 1,
      planRef: "plan:unobservable-link",
      planDigest: "sha256:" + "4".repeat(64),
      stepRef: "step:1",
      operation: "workspace.create",
      relativePath: "src/linked.mjs",
      beforeSha256: null,
      afterSha256: digest("expected"),
      actorRef: "host:crash-fixture",
      reasonCode: "simulated_unobservable_target"
    });
    const result = await f.reconcilePendingTaskEffects({ taskRef: TASK_REF });
    assert.equal(result.reconciledCount, 1);
    assert.equal(result.results[0].classification, "blocked");
    assert.equal(result.results[0].observationStatus, "unavailable");
    assert.equal((await f.effectJournal.getEffect("effect:unobservable-link")).state, "blocked");
    assert.equal(await readFile(outsidePath, "utf8"), "outside");
  } finally {
    await f.cleanup();
  }
});



test("workspace.create preserves its target on lease loss, including an atomic replacement where supported", async () => {
  const f = await fixture();
  const targetPath = path.join(f.workspace.rootPath, "src", "lease-race.mjs");
  const replacementPath = path.join(f.workspace.rootPath, "src", "lease-race-replacement.tmp");
  const writerContent = "export const writer = 'cormia';\\n";
  const replacementContent = "export const writer = 'external';\\n";
  try {
    await writeFile(replacementPath, replacementContent, "utf8");
    const input = f.adapters["workspace.create"].validateInput(
      { path: "src/lease-race.mjs", content: writerContent },
      planContext("workspace.create", "src/lease-race.mjs")
    );
    let checks = 0;
    let targetReplaced = false;
    let replacementError = null;
    await assert.rejects(
      f.adapters["workspace.create"].execute(executeContext("workspace.create", input, {
        assertResourceActive() {
          checks += 1;
          if (checks === 7) {
            try {
              // POSIX permits replacing the public pathname while the writer
              // still owns the original inode. Windows may deny delete-sharing
              // for that open handle; there the original target must still be
              // preserved for host reconciliation after lease loss.
              renameSync(replacementPath, targetPath);
              targetReplaced = true;
            } catch (error) {
              if (process.platform !== "win32" ||
                  !["EPERM", "EACCES", "EBUSY"].includes(error.code)) {
                replacementError = error;
              }
            }
            throw new Error("lease lost after file sync");
          }
        }
      })),
      error => error.code === "TASK_WORKSPACE_RESOURCE_LEASE_LOST"
    );

    if (replacementError) throw replacementError;
    assert.equal(checks, 7);
    assert.equal(
      await readFile(targetPath, "utf8"),
      targetReplaced ? replacementContent : writerContent,
      targetReplaced
        ? "cleanup must not unlink the other process's atomic replacement"
        : "an uncertain create target must remain available for host reconciliation"
    );
  } finally {
    await f.cleanup();
  }
});
