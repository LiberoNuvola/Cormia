import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn as spawnChild } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp, mkdir, rm, writeFile, readFile, symlink, lstat, readdir, unlink, realpath
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  createTaskWorktreeManager,
  TaskWorktreeManagerError
} from "./git-task-worktree-manager.mjs";

const execFile = promisify(execFileCallback);
const PROJECT_REF = "project:worktree-tests";
const REPOSITORY_REF = "example/isolated-repo";

async function git(args, cwd) {
  return execFile("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
}

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-task-worktree-"));
  const repositoryPath = path.join(directory, "repository");
  const worktreeBasePath = path.join(directory, "worktrees");
  await mkdir(repositoryPath);
  await git(["init", "--initial-branch=main"], repositoryPath);
  await git(["config", "core.autocrlf", "false"], repositoryPath);
  await git(["config", "user.name", "Cormia Test"], repositoryPath);
  await git(["config", "user.email", "cormia-test@example.invalid"], repositoryPath);
  await mkdir(path.join(repositoryPath, "src"));
  await mkdir(path.join(repositoryPath, "PRE-RICH"));
  await writeFile(path.join(repositoryPath, "src", "main.mjs"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(repositoryPath, "PRE-RICH", "README.md"), "# PRE-RICH scope fixture\n", "utf8");
  await git(["add", "src/main.mjs", "PRE-RICH/README.md"], repositoryPath);
  await git(["commit", "-m", "fixture baseline"], repositoryPath);
  const { stdout } = await git(["rev-parse", "HEAD"], repositoryPath);
  const baseCommit = stdout.trim();

  const manager = createTaskWorktreeManager({
    repositoryPath,
    worktreeBasePath,
    projectRef: PROJECT_REF,
    repositoryRef: REPOSITORY_REF,
    baseRef: "main",
    commandTimeoutMs: 10_000
  });

  return {
    directory,
    repositoryPath,
    worktreeBasePath,
    baseCommit,
    manager,
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

test("creates deterministic detached worktrees separately for different tasks", async () => {
  const f = await fixture();
  try {
    const first = await f.manager.createTaskWorkspace({ taskRef: "task:one" });
    const second = await f.manager.createTaskWorkspace({ taskRef: "task:two" });
    const firstAgain = await f.manager.createTaskWorkspace({ taskRef: "task:one" });

    assert.notEqual(first.rootPath, f.repositoryPath);
    assert.notEqual(first.rootPath, second.rootPath);
    assert.equal(first.rootPath, firstAgain.rootPath);
    assert.equal(first.baseCommit, f.baseCommit);
    assert.equal(second.baseCommit, f.baseCommit);
    assert.equal(first.projectRef, PROJECT_REF);
    assert.equal(second.projectRef, PROJECT_REF);
    assert.match(first.workspaceRef, /^workspace:/);
    assert.equal(path.relative(await realpath(f.worktreeBasePath), first.rootPath).startsWith(".."), false);

    const firstTop = (await git(["rev-parse", "--show-toplevel"], first.rootPath)).stdout.trim();
    const secondTop = (await git(["rev-parse", "--show-toplevel"], second.rootPath)).stdout.trim();
    assert.equal(path.resolve(firstTop), first.rootPath);
    assert.equal(path.resolve(secondTop), second.rootPath);
    const firstHead = (await git(["rev-parse", "HEAD"], first.rootPath)).stdout.trim();
    assert.equal(firstHead, f.baseCommit);
  } finally {
    await f.cleanup();
  }
});

test("host hashes task refs into paths; task text cannot influence filesystem layout", async () => {
  const f = await fixture();
  try {
    const workspace = await f.manager.createTaskWorkspace({
      taskRef: "../../outside/drive:C:/wallet"
    });
    assert.equal(path.relative(await realpath(f.worktreeBasePath), workspace.rootPath).startsWith(".."), false);
    assert.equal(workspace.rootPath.includes("outside"), false);
    assert.equal(workspace.rootPath.includes("wallet"), false);
    assert.ok((await lstat(workspace.rootPath)).isDirectory());
  } finally {
    await f.cleanup();
  }
});

test("host-pins a project subpath inside the task worktree without changing the Git root", async () => {
  const f = await fixture();
  try {
    const scopedManager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: "project:pre-rich",
      repositoryRef: REPOSITORY_REF,
      baseRef: "main",
      projectRootRelativePath: "PRE-RICH"
    });
    const workspace = await scopedManager.createTaskWorkspace({ taskRef: "task:scoped" });
    assert.equal(workspace.projectRootRelativePath, "PRE-RICH");
    assert.equal(workspace.projectRootPath, path.join(workspace.rootPath, "PRE-RICH"));
    assert.equal(path.resolve((await git(["rev-parse", "--show-toplevel"], workspace.projectRootPath)).stdout.trim()), workspace.rootPath);
    assert.equal(path.relative(workspace.projectRootPath, path.join(workspace.rootPath, "src", "main.mjs")).startsWith(".."), true);
    assert.equal((await readFile(path.join(workspace.projectRootPath, "README.md"), "utf8")).includes("PRE-RICH"), true);
  } finally {
    await f.cleanup();
  }
});

test("rejects a symlinked project subpath instead of following it", async () => {
  const f = await fixture();
  try {
    const scopedManager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: "project:pre-rich",
      repositoryRef: REPOSITORY_REF,
      baseRef: "main",
      projectRootRelativePath: "PRE-RICH"
    });
    const workspace = await scopedManager.createTaskWorkspace({ taskRef: "task:symlink-scope" });
    await rm(workspace.projectRootPath, { recursive: true, force: true });
    await symlink(path.join(workspace.rootPath, "src"), workspace.projectRootPath, "junction");
    await assert.rejects(
      scopedManager.resolveTaskWorkspace({ taskRef: "task:symlink-scope" }),
      error => error.code === "TASK_WORKTREE_PROJECT_ROOT_UNSAFE"
    );
  } finally {
    await f.cleanup();
  }
});

test("allows safe cleanup of a clean checkout when the configured project root is unavailable", async () => {
  const f = await fixture();
  const projectRef = "project:missing-project-root";
  const taskRef = "task:missing-project-root";
  try {
    const manager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef,
      repositoryRef: REPOSITORY_REF,
      baseRef: "main",
      projectRootRelativePath: "MISSING"
    });
    const projectToken = createHash("sha256").update(projectRef, "utf8").digest("hex").slice(0, 32);
    const taskToken = createHash("sha256").update(projectRef + "\\0" + taskRef, "utf8").digest("hex").slice(0, 32);
    const expectedWorktreePath = path.join(
      f.worktreeBasePath,
      "project-" + projectToken,
      "task-" + taskToken
    );

    await assert.rejects(
      manager.createTaskWorkspace({ taskRef }),
      error => error instanceof TaskWorktreeManagerError &&
        error.code === "TASK_WORKTREE_PROJECT_ROOT_UNAVAILABLE"
    );
    assert.ok((await lstat(expectedWorktreePath)).isDirectory());

    const removed = await manager.removeTaskWorkspace({ taskRef });
    assert.equal(removed.removed, true);
    await assert.rejects(lstat(expectedWorktreePath), { code: "ENOENT" });
  } finally {
    await f.cleanup();
  }
});

test("rejects a worktree base that overlaps the source repository", async () => {
  const f = await fixture();
  try {
    const invalid = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: path.join(f.repositoryPath, "worktrees"),
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "main"
    });
    await assert.rejects(
      invalid.initialize(),
      error => error.code === "TASK_WORKTREE_BASE_OVERLAP"
    );
  } finally {
    await f.cleanup();
  }
});

test("refuses to adopt an existing symlink at the deterministic task directory", async () => {
  const f = await fixture();
  const outside = path.join(f.directory, "outside");
  try {
    await f.manager.initialize();
    const projectToken = createHash("sha256").update(PROJECT_REF, "utf8").digest("hex").slice(0, 32);
    const taskToken = createHash("sha256").update(PROJECT_REF + "\0task:symlink", "utf8").digest("hex").slice(0, 32);
    const projectDirectory = path.join(f.worktreeBasePath, "project-" + projectToken);
    const taskDirectory = path.join(projectDirectory, "task-" + taskToken);
    await mkdir(projectDirectory, { recursive: true });
    await mkdir(outside);
    try {
      await symlink(outside, taskDirectory, "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        return;
      }
      throw error;
    }

    await assert.rejects(
      f.manager.createTaskWorkspace({ taskRef: "task:symlink" }),
      error => error.code === "TASK_WORKTREE_PATH_UNSAFE"
    );
  } finally {
    await f.cleanup();
  }
});

test("never removes a dirty task worktree; removes only an empty clean worktree", async () => {
  const f = await fixture();
  try {
    const dirty = await f.manager.createTaskWorkspace({ taskRef: "task:dirty" });
    await writeFile(path.join(dirty.rootPath, "new-file.txt"), "uncommitted\n", "utf8");
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:dirty" }),
      error => error.code === "TASK_WORKTREE_DIRTY"
    );

    const clean = await f.manager.createTaskWorkspace({ taskRef: "task:clean" });
    const removed = await f.manager.removeTaskWorkspace({ taskRef: "task:clean" });
    assert.equal(removed.removed, true);
    await assert.rejects(
      f.manager.resolveTaskWorkspace({ taskRef: "task:clean" }),
      error => error.code === "TASK_WORKTREE_NOT_CREATED"
    );
    assert.ok((await lstat(dirty.rootPath)).isDirectory());
    assert.equal(clean.rootPath !== dirty.rootPath, true);
  } finally {
    await f.cleanup();
  }
});

test("path lock serializes operations across manager instances and leaves stale locks closed", async () => {
  const f = await fixture();
  try {
    await f.manager.createTaskWorkspace({ taskRef: "task:lock" });
    const otherManager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "main"
    });
    let release;
    let notifyStarted;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const pending = f.manager.withTaskPathLock({
      taskRef: "task:lock",
      relativePath: "src/main.mjs",
      async run(workspace) {
        assert.equal(workspace.taskRef, "task:lock");
        notifyStarted();
        await gate;
        return "done";
      }
    });
    await started;
    await assert.rejects(
      otherManager.withTaskPathLock({
        taskRef: "task:lock",
        relativePath: "src/main.mjs",
        async run() { return "must-not-run"; }
      }),
      error => error.code === "TASK_WORKTREE_PATH_LOCKED"
    );
    release();
    assert.equal(await pending, "done");
    assert.equal(await otherManager.withTaskPathLock({
      taskRef: "task:lock",
      relativePath: "src/main.mjs",
      async run() { return "released"; }
    }), "released");
  } finally {
    await f.cleanup();
  }
});

test("unknown base ref and malformed references fail without arbitrary Git commands", async () => {
  const f = await fixture();
  try {
    assert.throws(() => createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "-c core.sshCommand=evil"
    }), TypeError);

    const missing = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "refs/heads/does-not-exist"
    });
    await assert.rejects(
      missing.initialize(),
      error => error instanceof TaskWorktreeManagerError &&
        error.code === "GIT_COMMAND_FAILED"
    );
  } finally {
    await f.cleanup();
  }
});


test("rejects Windows DOS device names even when they have extensions", () => {
  const names = [
    "CON", "CON.txt", "con.TXT", "PRN.log", "AUX.json", "NUL.data",
    "COM1.txt", "COM9.dll", "LPT1.foo", "LPT9.bar", "COM¹.txt", "LPT³.log"
  ];
  for (const projectRootRelativePath of names) {
    assert.throws(() => createTaskWorktreeManager({
      repositoryPath: path.join(os.tmpdir(), "not-created-repository"),
      worktreeBasePath: path.join(os.tmpdir(), "not-created-worktrees"),
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "HEAD",
      projectRootRelativePath
    }), TypeError, projectRootRelativePath);
  }
  for (const projectRootRelativePath of ["PRE-RICH", "CONSOLE", "COM10", "LPT0", "src/worker.mjs"]) {
    assert.doesNotThrow(() => createTaskWorktreeManager({
      repositoryPath: path.join(os.tmpdir(), "not-created-repository"),
      worktreeBasePath: path.join(os.tmpdir(), "not-created-worktrees"),
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "HEAD",
      projectRootRelativePath
    }), projectRootRelativePath);
  }
});

test("refuses worktree removal while any path operation lease is active", async () => {
  const f = await fixture();
  let release;
  try {
    const workspace = await f.manager.createTaskWorkspace({ taskRef: "task:active-remove" });
    const gate = new Promise(resolve => { release = resolve; });
    let notifyStarted;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    const operation = f.manager.withTaskPathLock({
      taskRef: "task:active-remove",
      relativePath: "PRE-RICH/README.md",
      async run(currentWorkspace) {
        assert.equal(currentWorkspace.rootPath, workspace.rootPath);
        notifyStarted();
        await gate;
        assert.ok((await lstat(workspace.rootPath)).isDirectory());
        return "operation-completed";
      }
    });
    await started;
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:active-remove" }),
      error => error instanceof TaskWorktreeManagerError && error.code === "TASK_WORKTREE_ACTIVE"
    );
    assert.ok((await lstat(workspace.rootPath)).isDirectory());
    release();
    assert.equal(await operation, "operation-completed");
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:active-remove" })).removed, true);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test("tracks multiple active operations independently and releases each lease", async () => {
  const f = await fixture();
  let releaseOne;
  let releaseTwo;
  try {
    const workspace = await f.manager.createTaskWorkspace({ taskRef: "task:multi-path" });
    const gateOne = new Promise(resolve => { releaseOne = resolve; });
    const gateTwo = new Promise(resolve => { releaseTwo = resolve; });
    let startedOne;
    let startedTwo;
    const oneStarted = new Promise(resolve => { startedOne = resolve; });
    const twoStarted = new Promise(resolve => { startedTwo = resolve; });
    const one = f.manager.withTaskPathLock({
      taskRef: "task:multi-path", relativePath: "src/main.mjs",
      async run() { startedOne(); await gateOne; return "one"; }
    });
    const two = f.manager.withTaskPathLock({
      taskRef: "task:multi-path", relativePath: "PRE-RICH/README.md",
      async run() { startedTwo(); await gateTwo; return "two"; }
    });
    await Promise.all([oneStarted, twoStarted]);
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:multi-path" }),
      error => error.code === "TASK_WORKTREE_ACTIVE"
    );
    releaseOne();
    assert.equal(await one, "one");
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:multi-path" }),
      error => error.code === "TASK_WORKTREE_ACTIVE"
    );
    releaseTwo();
    assert.equal(await two, "two");
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:multi-path" })).removed, true);
    await assert.rejects(lstat(workspace.rootPath), error => error.code === "ENOENT");
  } finally {
    releaseOne?.();
    releaseTwo?.();
    await f.cleanup();
  }
});

test("removal fails closed on an unreconciled operation lease", async () => {
  const f = await fixture();
  try {
    await f.manager.createTaskWorkspace({ taskRef: "task:stale-lease" });
    const projectToken = createHash("sha256").update(PROJECT_REF, "utf8").digest("hex").slice(0, 32);
    const taskToken = createHash("sha256").update(PROJECT_REF + "\0task:stale-lease", "utf8").digest("hex").slice(0, 32);
    const activeDirectory = path.join(
      f.worktreeBasePath,
      ".cormia-task-lifecycle",
      "project-" + projectToken,
      "task-" + taskToken,
      "active"
    );
    const staleLease = path.join(activeDirectory, "unreconciled.lease");
    await writeFile(staleLease, JSON.stringify({ processId: 999999, acquiredAt: "stale" }), "utf8");
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:stale-lease" }),
      error => error.code === "TASK_WORKTREE_ACTIVE"
    );
    await unlink(staleLease);
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:stale-lease" })).removed, true);
  } finally {
    await f.cleanup();
  }
});

test("lifecycle gate excludes a concurrent create, lock registration and removal", async () => {
  const f = await fixture();
  try {
    await f.manager.createTaskWorkspace({ taskRef: "task:gate" });
    const projectToken = createHash("sha256").update(PROJECT_REF, "utf8").digest("hex").slice(0, 32);
    const taskToken = createHash("sha256").update(PROJECT_REF + "\0task:gate", "utf8").digest("hex").slice(0, 32);
    const taskDirectory = path.join(
      f.worktreeBasePath,
      ".cormia-task-lifecycle",
      "project-" + projectToken,
      "task-" + taskToken
    );
    const gatePath = path.join(taskDirectory, "gate.lock");
    await writeFile(gatePath, "held-by-test", "utf8");
    await assert.rejects(
      f.manager.withTaskPathLock({
        taskRef: "task:gate", relativePath: "src/main.mjs", run: async () => "no"
      }),
      error => error.code === "TASK_WORKTREE_LIFECYCLE_BUSY"
    );
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:gate" }),
      error => error.code === "TASK_WORKTREE_LIFECYCLE_BUSY"
    );
    await unlink(gatePath);
    assert.equal(await f.manager.withTaskPathLock({
      taskRef: "task:gate", relativePath: "src/main.mjs", run: async () => "released"
    }), "released");
  } finally {
    await f.cleanup();
  }
});

test("releases active operation lease when callback fails", async () => {
  const f = await fixture();
  try {
    await f.manager.createTaskWorkspace({ taskRef: "task:callback-error" });
    await assert.rejects(
      f.manager.withTaskPathLock({
        taskRef: "task:callback-error", relativePath: "src/main.mjs",
        run: async () => { throw new Error("expected callback failure"); }
      }),
      /expected callback failure/
    );
    const projectToken = createHash("sha256").update(PROJECT_REF, "utf8").digest("hex").slice(0, 32);
    const taskToken = createHash("sha256").update(PROJECT_REF + "\0task:callback-error", "utf8").digest("hex").slice(0, 32);
    const activeDirectory = path.join(
      f.worktreeBasePath,
      ".cormia-task-lifecycle",
      "project-" + projectToken,
      "task-" + taskToken,
      "active"
    );
    assert.deepEqual(await readdir(activeDirectory), []);
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:callback-error" })).removed, true);
  } finally {
    await f.cleanup();
  }
});

test("coordinates lifecycle leases across independent manager instances", async () => {
  const f = await fixture();
  let release;
  try {
    const otherManager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "main",
      commandTimeoutMs: 10_000
    });
    const workspace = await f.manager.createTaskWorkspace({ taskRef: "task:cross-manager" });
    const gate = new Promise(resolve => { release = resolve; });
    let notifyStarted;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    const operation = otherManager.withTaskPathLock({
      taskRef: "task:cross-manager",
      relativePath: "src/main.mjs",
      async run() {
        notifyStarted();
        await gate;
        assert.ok((await lstat(workspace.rootPath)).isDirectory());
      }
    });
    await started;
    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:cross-manager" }),
      error => error.code === "TASK_WORKTREE_ACTIVE"
    );
    release();
    await operation;
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:cross-manager" })).removed, true);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test("serializes concurrent deterministic worktree creation for one task", async () => {
  const f = await fixture();
  try {
    const otherManager = createTaskWorktreeManager({
      repositoryPath: f.repositoryPath,
      worktreeBasePath: f.worktreeBasePath,
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      baseRef: "main",
      commandTimeoutMs: 10_000
    });
    const [first, second] = await Promise.all([
      f.manager.createTaskWorkspace({ taskRef: "task:concurrent-create" }),
      otherManager.createTaskWorkspace({ taskRef: "task:concurrent-create" })
    ]);
    assert.equal(first.rootPath, second.rootPath);
    assert.equal(first.baseCommit, second.baseCommit);
  } finally {
    await f.cleanup();
  }
});


test("coordinates active operation leases across separate Node processes", async () => {
  const f = await fixture();
  let child;
  try {
    await f.manager.createTaskWorkspace({ taskRef: "task:cross-process" });
    const moduleUrl = new URL("./git-task-worktree-manager.mjs", import.meta.url).href;
    const childCode = `
      import { createTaskWorktreeManager } from ${JSON.stringify(moduleUrl)};
      const [repositoryPath, worktreeBasePath] = process.argv.slice(1);
      const manager = createTaskWorktreeManager({
        repositoryPath, worktreeBasePath,
        projectRef: ${JSON.stringify(PROJECT_REF)},
        repositoryRef: ${JSON.stringify(REPOSITORY_REF)},
        baseRef: "main", commandTimeoutMs: 10000
      });
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      process.stdin.setEncoding("utf8");
      process.stdin.once("data", () => release());
      await manager.withTaskPathLock({
        taskRef: "task:cross-process", relativePath: "src/main.mjs",
        run: async () => { process.stdout.write("LEASE_READY\\n"); await gate; }
      });
      process.stdout.write("CHILD_DONE\\n");
    `;
    child = spawnChild(process.execPath, ["--input-type=module", "-e", childCode,
      f.repositoryPath, f.worktreeBasePath], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child operation lease did not become ready")), 10_000);
      const poll = () => {
        if (stdout.includes("LEASE_READY")) { clearTimeout(timer); resolve(); return; }
        if (child.exitCode !== null) { clearTimeout(timer); reject(new Error(`child exited ${child.exitCode}: ${stderr}`)); return; }
        setTimeout(poll, 10);
      };
      poll();
    });

    await assert.rejects(
      f.manager.removeTaskWorkspace({ taskRef: "task:cross-process" }),
      error => error.code === "TASK_WORKTREE_ACTIVE"
    );
    child.stdin.end("release\\n");
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${stderr}`)));
    });
    child = null;
    assert.equal((await f.manager.removeTaskWorkspace({ taskRef: "task:cross-process" })).removed, true);
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await f.cleanup();
  }
});
