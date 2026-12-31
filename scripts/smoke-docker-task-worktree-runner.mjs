/**
 * Real-Docker smoke test for Cormia's fixed workspace.test runner.
 *
 * Run from the repository root with CORMIA_DOCKER_TEST_IMAGE set to an
 * already-present, digest-qualified Node image (no pull is ever requested).
 * This exercises the real Docker CLI path, not the fake process port in tests.
 * The temporary workspace is created under the repository to exercise the
 * repository-local bind-mount boundary used by real project worktrees.
 */

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { existsSync } from "node:fs";
import path from "node:path";

import {
  createDockerTaskWorktreeTestRunner
} from "../runtime/reference-worker/task-worktree-test-operation-adapter.mjs";
import { createDockerTaskExecutionJournal } from "../runtime/core/docker-task-execution-journal.mjs";

const IMAGE_DIGEST = /^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/;
const hasHostNonRootIdentity = typeof process.getuid === "function" &&
  process.getuid() > 0 &&
  typeof process.getgid === "function" && process.getgid() > 0;
const expectedContainerUid = hasHostNonRootIdentity ? process.getuid() : 1000;
const expectedContainerGid = hasHostNonRootIdentity ? process.getgid() : 1000;

const smokeTestSource = `import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";

test("host-pinned image provides Node 22", () => {
  assert.equal(process.versions.node.split(".")[0], "22");
});

test("container runs as the host-selected non-root UID", () => {
  assert.equal(typeof process.getuid, "function");
  assert.equal(process.getuid(), ${expectedContainerUid});
  assert.notEqual(process.getuid(), 0);
});

test("container runs with the host-selected non-root GID", () => {
  assert.equal(typeof process.getgid, "function");
  assert.equal(process.getgid(), ${expectedContainerGid});
  assert.notEqual(process.getgid(), 0);
});

test("task worktree bind mount is readable and writable", () => {
  const target = path.join(process.cwd(), ".cormia-smoke-write-check");
  writeFileSync(target, "workspace-write-ok", "utf8");
  assert.equal(readFileSync(target, "utf8"), "workspace-write-ok");
  unlinkSync(target);
});

test("bounded tmpfs is writable", () => {
  const target = path.join("/tmp", ".cormia-smoke-tmpfs-" + process.pid);
  writeFileSync(target, "tmpfs-write-ok", "utf8");
  assert.equal(readFileSync(target, "utf8"), "tmpfs-write-ok");
  unlinkSync(target);
});

test("container root filesystem is read-only", () => {
  const target = "/.cormia-smoke-root-write-" + process.pid;
  assert.throws(
    () => writeFileSync(target, "must-not-be-written", "utf8"),
    error => ["EROFS", "EACCES"].includes(error.code)
  );
});
`;

async function main() {
  const root = process.cwd();
  if (!existsSync(path.join(root, "runtime", "reference-worker", "task-worktree-test-operation-adapter.mjs"))) {
    throw new Error("Run this script from the Cormia repository root.");
  }

  const imageDigest = process.env.CORMIA_DOCKER_TEST_IMAGE;
  if (typeof imageDigest !== "string" || !IMAGE_DIGEST.test(imageDigest)) {
    throw new Error("CORMIA_DOCKER_TEST_IMAGE must be an exact repository@sha256:<64-hex> reference.");
  }

  const workspaceRoot = await mkdtemp(path.join(root, ".cormia-docker-runner-smoke-"));
  // GitHub-hosted runners and local hosts can use different numeric UIDs.
  // The runner passes the host UID into the container; make this isolated
  // temporary workspace writable by that UID without broadening the repo ACL.
  await chmod(workspaceRoot, 0o777);
  // Keep the durable journal outside the writable bind mount exposed to Docker.
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-docker-runner-state-"));
  const projectRef = "project:cormia-docker-runner-smoke";
  const taskRef = "task:cormia-docker-runner-smoke";
  const manifestDigest = "sha256:" + "b".repeat(64);
  const planRef = "plan:cormia-docker-runner-smoke";
  const planDigest = "sha256:" + "c".repeat(64);
  const stepRef = "step:workspace-test";
  const executionJournal = createDockerTaskExecutionJournal({
    journalPath: path.join(stateRoot, "docker-executions.ndjson"),
    projectRef
  });
  let cleanupSafe = false;
  try {
    await writeFile(path.join(workspaceRoot, "docker-runner-smoke.test.mjs"), smokeTestSource, "utf8");

    const profile = Object.freeze({
      executionProfileId: "node22-alpine-docker-smoke-v1",
      runner: "node-test",
      imageDigest,
      testFiles: ["docker-runner-smoke.test.mjs"],
      maxRuntimeMs: 30_000,
      memoryMiB: 512,
      cpus: 1,
      pidsLimit: 64,
      tmpfsMiB: 64,
      maxOutputBytes: 65_536
    });

    console.log("[Cormia Docker smoke] image:", imageDigest);
    console.log("[Cormia Docker smoke] workspace:", workspaceRoot);
    const runner = createDockerTaskWorktreeTestRunner({ executionJournal });
    const result = await runner.run({
      profile,
      workspace: { rootPath: workspaceRoot },
      projectRef,
      taskRef,
      manifestDigest,
      attempt: 1,
      planRef,
      planDigest,
      stepRef,
      // This smoke test exercises the real runner boundary only. It does not
      // claim a production Broker or ResourceManager lease.
      assertResourceActive() { return true; }
    });

    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    console.log("[Cormia Docker smoke] result:", JSON.stringify({
      passed: result.passed,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      imageDigest: result.imageDigest,
      testFiles: result.testFiles
    }));
    if (!result.passed || result.exitCode !== 0) {
      throw new Error("The real Docker test runner returned a non-zero test result.");
    }
  } finally {
    try {
      const snapshot = await executionJournal.read();
      cleanupSafe = snapshot.executions.every(item => item.state === "closed");
    } catch {
      cleanupSafe = false;
    }
    if (cleanupSafe) {
      await rm(workspaceRoot, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true, force: true });
    } else {
      console.error(
        "[Cormia Docker smoke] unresolved Docker lifecycle; preserving workspace and journal for host recovery:",
        workspaceRoot,
        stateRoot
      );
    }
  }
}

main().catch(error => {
  console.error("[Cormia Docker smoke] FAILED:", error.code ?? error.name, error.message);
  process.exitCode = 1;
});
