import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { terminateDockerCliProcess } from "./docker-cli-process-lifecycle.mjs";

const execFile = promisify(execFileCallback);
const IMAGE = "node:22-alpine@sha256:" + "a".repeat(64);
const CONTAINER = "cormia-test-12345678-1234-4234-8234-123456789abc";
const LABELS = Object.freeze({
  "cormia.execution-ref": "12345678-1234-4234-8234-123456789abc",
  "cormia.project-ref": "project:test",
  "cormia.task-ref": "task:test",
  "cormia.manifest-digest": "sha256:" + "b".repeat(64),
  "cormia.attempt": "1",
  "cormia.plan-ref": "plan:test",
  "cormia.plan-digest": "sha256:" + "c".repeat(64),
  "cormia.step-ref": "step:test",
  "cormia.image-digest": IMAGE
});

function argumentsForDocker() {
  return [
    "--context", "default", "run", "--pull=never",
    "--name", CONTAINER,
    ...Object.entries(LABELS).flatMap(([key, value]) => ["--label", key + "=" + value]),
    "--network", "none", IMAGE
  ];
}

function waitForClose(child, timeoutMs = 10000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Docker CLI fixture process did not exit.")), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function makeFakeDockerExecutable(directory) {
  if (process.platform === "linux") {
    const sourcePath = path.join(directory, "docker.c");
    const executablePath = path.join(directory, "docker");
    await writeFile(sourcePath, [
      "#include <unistd.h>",
      "int main(void) { for (;;) pause(); return 0; }"
    ].join("\n"), "utf8");
    await execFile("cc", [sourcePath, "-o", executablePath], {
      encoding: "utf8", shell: false, windowsHide: true
    });
    await chmod(executablePath, 0o700);
    return executablePath;
  }
  if (process.platform === "win32") {
    const executablePath = path.join(directory, "docker.exe");
    const source = "public class FakeDockerCli { public static void Main(string[] args) { System.Threading.Thread.Sleep(600000); } }";
    const ps = "$source = '" + source.replaceAll("'", "''") + "'; " +
      "Add-Type -TypeDefinition $source -OutputType ConsoleApplication -OutputAssembly '" +
      executablePath.replaceAll("'", "''") + "'";
    await execFile("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps
    ], { encoding: "utf8", shell: false, windowsHide: true });
    return executablePath;
  }
  throw new Error("Docker CLI process test supports Linux and Windows only.");
}

test("Docker CLI lifecycle terminates only the process carrying the exact execution identity", async t => {
  if (!["linux", "win32"].includes(process.platform)) {
    t.skip("Supported host process identity implementations are Linux and Windows.");
    return;
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-docker-cli-process-"));
  let child;
  try {
    const executable = await makeFakeDockerExecutable(directory);
    child = spawn(executable, argumentsForDocker(), {
      shell: false, windowsHide: true, stdio: "ignore"
    });
    assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
    await new Promise(resolve => setTimeout(resolve, 300));

    const result = await terminateDockerCliProcess({
      pid: child.pid,
      expectedExecutable: path.basename(executable),
      executionRef: LABELS["cormia.execution-ref"],
      containerName: CONTAINER,
      imageDigest: IMAGE,
      expectedLabels: LABELS,
      graceMs: 500
    });

    assert.equal(result.status, "terminated", result.reasonCode);
    assert.equal(result.reasonCode, "DOCKER_CLI_PROCESS_TERMINATED");
    await waitForClose(child);
    child = null;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
      await waitForClose(child).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
  }
});
