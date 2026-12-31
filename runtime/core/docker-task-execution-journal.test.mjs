import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createDockerTaskExecutionJournal } from "./docker-task-execution-journal.mjs";
import { createDockerDaemonIdentity } from "./docker-daemon-identity.mjs";

const PROJECT_REF = "project:docker-journal";
const TASK_REF = "task:docker-journal:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const PLAN_DIGEST = "sha256:" + "b".repeat(64);
const IMAGE_DIGEST = "ghcr.io/cormia/node-test@sha256:" + "c".repeat(64);
const CONTAINER_ID = "d".repeat(64);
const EXECUTION_REF = "execution:docker-journal:1";
const CONTAINER_NAME = "cormia-test-12345678-1234-4234-8234-123456789abc";

const DAEMON_IDENTITY = createDockerDaemonIdentity({
  endpoint: "unix:///var/run/docker.sock",
  info: {
    ID: "daemon:cormia-journal-test",
    Name: "cormia-journal-test",
    DockerRootDir: "/var/lib/docker",
    OperatingSystem: "Docker Engine",
    OSType: "linux",
    Architecture: "x86_64"
  }
});

async function makeJournal({ maxEvents = undefined, idFactory = undefined } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-docker-execution-journal-"));
  const journalPath = path.join(directory, "executions.ndjson");
  let nextId = 0;
  const journal = createDockerTaskExecutionJournal({
    journalPath,
    projectRef: PROJECT_REF,
    clock: () => new Date("2026-12-30T00:00:00.000Z"),
    idFactory: idFactory ?? (() => "event:docker-journal:" + (++nextId)),
    ...(maxEvents === undefined ? {} : { maxEvents })
  });
  return { directory, journal, journalPath, async cleanup() {
    await rm(directory, { recursive: true, force: true });
  } };
}

function intent(overrides = {}) {
  return {
    executionRef: EXECUTION_REF,
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    attempt: 2,
    planRef: "plan:docker-journal",
    planDigest: PLAN_DIGEST,
    stepRef: "step:workspace-test",
    containerName: CONTAINER_NAME,
    imageDigest: IMAGE_DIGEST,
    daemonIdentity: DAEMON_IDENTITY,
    actorRef: "actor:docker-runner",
    reasonCode: "docker_execution_requested",
    ...overrides
  };
}

test("new Docker intents require a complete local daemon identity", async () => {
  const h = await makeJournal();
  try {
    const invalid = { ...intent() };
    delete invalid.daemonIdentity;
    await assert.rejects(
      h.journal.recordIntent(invalid),
      error => error instanceof TypeError
    );
    assert.equal((await h.journal.listPending()).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("durable Docker lifecycle journal records intent, CLI start, terminal observation and removal", async () => {
  const h = await makeJournal();
  try {
    const first = await h.journal.recordIntent(intent());
    assert.equal(first.appended, true);
    assert.equal(first.event.eventType, "execution_intended");
    assert.deepEqual(first.event.daemonIdentity, DAEMON_IDENTITY);

    await h.journal.recordStartRequested({
      executionRef: EXECUTION_REF,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_start_requested"
    });

    const started = await h.journal.recordCliStarted({
      executionRef: EXECUTION_REF,
      dockerCliPid: 4321,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_spawned"
    });
    assert.equal(started.appended, true);

    await assert.rejects(
      h.journal.recordContainerRemoved({
        executionRef: EXECUTION_REF,
        containerId: CONTAINER_ID,
        removalStatus: "removed"
      }),
      error => error.code === "DOCKER_EXECUTION_QUIESCENCE_REQUIRED"
    );

    const terminal = await h.journal.recordTerminal({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      containerStatus: "exited",
      exitCode: 0,
      signal: null,
      terminalReason: null,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_container_exit_observed"
    });
    assert.equal(terminal.appended, true);

    const removed = await h.journal.recordContainerRemoved({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      removalStatus: "removed",
      actorRef: "actor:docker-runner",
      reasonCode: "docker_container_removed"
    });
    assert.equal(removed.appended, true);

    const snapshot = await h.journal.read();
    assert.equal(snapshot.revision, 5);
    assert.equal(snapshot.executions.length, 1);
    assert.equal(snapshot.executions[0].state, "closed");
    assert.equal(snapshot.executions[0].quiescent, true);
    assert.equal(snapshot.executions[0].terminal.exitCode, 0);
    assert.equal((await h.journal.listPending({ taskRef: TASK_REF })).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("reopening a journal replays the hash chain and retains pending external execution identity", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await h.journal.recordStartRequested({
      executionRef: EXECUTION_REF,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_start_requested"
    });
    await h.journal.recordCliStarted({
      executionRef: EXECUTION_REF,
      dockerCliPid: 4322
    });

    const reopened = createDockerTaskExecutionJournal({
      journalPath: h.journalPath,
      projectRef: PROJECT_REF,
      clock: () => new Date("2026-12-30T00:00:01.000Z")
    });
    const pending = await reopened.listPending({ taskRef: TASK_REF, attempt: 2 });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].state, "start_attempted");
    assert.equal(pending[0].intent.containerName, CONTAINER_NAME);
    assert.equal(pending[0].intent.planDigest, PLAN_DIGEST);
    assert.equal(pending[0].cliStarted.dockerCliPid, 4322);
  } finally {
    await h.cleanup();
  }
});

test("an absent container is not silently reconciled from an intent-only execution", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await assert.rejects(
      h.journal.recordReconciliation({
        executionRef: EXECUTION_REF,
        containerId: null,
        containerStatus: "created",
        resolution: "not_started",
        evidenceRef: "evidence:docker-recovery",
        actorRef: "actor:recovery",
        reasonCode: "container_not_started"
      }),
      error => error.code === "DOCKER_EXECUTION_START_NOT_RECORDED"
    );
    assert.equal((await h.journal.listPending()).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("a started execution can be reconciled only to a quiescent observed state", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await h.journal.recordStartRequested({
      executionRef: EXECUTION_REF,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_start_requested"
    });
    await h.journal.recordCliStarted({
      executionRef: EXECUTION_REF,
      dockerCliPid: 5001
    });
    await h.journal.recordCliReconciled({
      executionRef: EXECUTION_REF,
      dockerCliPid: 5001,
      processStatus: "terminated",
      evidenceRef: "evidence:docker-cli-process:terminated",
      actorRef: "actor:recovery",
      reasonCode: "docker_cli_process_exit_verified"
    });
    const result = await h.journal.recordReconciliation({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      containerStatus: "exited",
      resolution: "stopped_after_cli_exit",
      evidenceRef: "evidence:docker-recovery:stopped",
      actorRef: "actor:recovery",
      reasonCode: "orphan_container_stopped"
    });
    assert.equal(result.appended, true);
    const repeatedProcessCheck = await h.journal.recordCliReconciled({
      executionRef: EXECUTION_REF,
      dockerCliPid: 5001,
      processStatus: "already_exited",
      evidenceRef: "evidence:docker-cli-process:already-exited-on-restart",
      actorRef: "actor:recovery-restart",
      reasonCode: "docker_cli_process_already_exited_on_restart"
    });
    assert.equal(repeatedProcessCheck.appended, false);
    assert.equal(repeatedProcessCheck.duplicate, true);
    assert.equal(repeatedProcessCheck.event.processStatus, "terminated");
    const pending = await h.journal.listPending();
    assert.equal(pending[0].state, "quiescent_cleanup_pending");
    assert.equal(pending[0].quiescent, true);
    assert.equal(pending[0].cliReconciled.processStatus, "terminated");
    assert.equal(pending[0].cliReconciled.dockerCliPid, 5001);
    assert.equal(pending[0].reconciled.resolution, "stopped_after_cli_exit");
  } finally {
    await h.cleanup();
  }
});

test("a task cannot reuse an execution reference with a different plan or container name", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await assert.rejects(
      h.journal.recordIntent({ ...intent(), containerName: "cormia-test-12345678-1234-4234-8234-abcdefabcdef" }),
      error => error.code === "DOCKER_EXECUTION_IDEMPOTENCY_CONFLICT"
    );
    const otherDaemon = createDockerDaemonIdentity({
      endpoint: "unix:///var/run/other-docker.sock",
      info: {
        ID: "daemon:cormia-other",
        Name: "cormia-other",
        DockerRootDir: "/var/lib/docker-other",
        OperatingSystem: "Docker Engine",
        OSType: "linux",
        Architecture: "x86_64"
      }
    });
    await assert.rejects(
      h.journal.recordIntent({ ...intent(), daemonIdentity: otherDaemon }),
      error => error.code === "DOCKER_EXECUTION_IDEMPOTENCY_CONFLICT"
    );
    await assert.rejects(
      h.journal.recordCliStarted({ executionRef: "execution:unknown", dockerCliPid: 1 }),
      error => error.code === "DOCKER_EXECUTION_NOT_FOUND"
    );
  } finally {
    await h.cleanup();
  }
});

test("tampered Docker execution journal fails closed before it can return a pending snapshot", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    const bytes = await readFile(h.journalPath, "utf8");
    await writeFile(h.journalPath, bytes.replace("docker_execution_requested", "docker_execution_tampered"), "utf8");
    await assert.rejects(
      h.journal.read(),
      error => error.code === "DOCKER_TASK_EXECUTION_JOURNAL_CORRUPT"
    );
  } finally {
    await h.cleanup();
  }
});

test("a journal lock collision is not treated as an empty execution registry", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await writeFile(h.journalPath + ".lock", "{\"pid\":123}\n", "utf8");
    await assert.rejects(
      h.journal.listPending(),
      error => error.code === "DOCKER_EXECUTION_JOURNAL_LOCKED"
    );
  } finally {
    await h.cleanup();
  }
});


test("a started Docker CLI must have durable exit evidence before a created container can be reconciled", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    await h.journal.recordStartRequested({
      executionRef: EXECUTION_REF,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_start_requested"
    });
    await h.journal.recordCliStarted({
      executionRef: EXECUTION_REF,
      dockerCliPid: 5010,
      actorRef: "actor:docker-runner",
      reasonCode: "docker_cli_spawned"
    });

    await assert.rejects(
      h.journal.recordReconciliation({
        executionRef: EXECUTION_REF,
        containerId: CONTAINER_ID,
        containerStatus: "created",
        resolution: "created_after_cli_exit",
        evidenceRef: "evidence:docker-recovery:created",
        actorRef: "actor:recovery",
        reasonCode: "created_after_cli_launch"
      }),
      error => error.code === "DOCKER_EXECUTION_CLI_PROCESS_RECEIPT_REQUIRED"
    );

    await h.journal.recordCliReconciled({
      executionRef: EXECUTION_REF,
      dockerCliPid: 5010,
      processStatus: "already_exited",
      evidenceRef: "evidence:docker-cli-process:already-exited",
      actorRef: "actor:recovery",
      reasonCode: "docker_cli_process_already_exited"
    });
    const result = await h.journal.recordReconciliation({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      containerStatus: "created",
      resolution: "created_after_cli_exit",
      evidenceRef: "evidence:docker-recovery:created",
      actorRef: "actor:recovery",
      reasonCode: "created_after_cli_launch"
    });
    assert.equal(result.appended, true);
    const pending = await h.journal.listPending();
    assert.equal(pending[0].cliReconciled.processStatus, "already_exited");
    assert.equal(pending[0].reconciled.resolution, "created_after_cli_exit");
    assert.equal(pending[0].quiescent, true);
  } finally {
    await h.cleanup();
  }
});


test("legacy journal intent without daemon identity remains readable but is not upgraded implicitly", async () => {
  const h = await makeJournal();
  try {
    await h.journal.recordIntent(intent());
    const [raw] = (await readFile(h.journalPath, "utf8")).trim().split("\n");
    const event = JSON.parse(raw);
    delete event.daemonIdentity;
    delete event.recordDigest;
    const stableJson = value => {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
      return "{" + Object.keys(value).sort()
        .map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
    };
    const { createHash } = await import("node:crypto");
    event.recordDigest = "sha256:" + createHash("sha256").update(stableJson(event)).digest("hex");
    await writeFile(h.journalPath, JSON.stringify(event) + "\n", "utf8");

    const reopened = createDockerTaskExecutionJournal({
      journalPath: h.journalPath,
      projectRef: PROJECT_REF
    });
    const pending = await reopened.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].intent.daemonIdentity, undefined);
  } finally {
    await h.cleanup();
  }
});


test("Docker journal validates the full next replay before appending", async () => {
  const h = await makeJournal({ idFactory: () => "event:duplicate" });
  try {
    await h.journal.recordIntent(intent());
    await assert.rejects(
      h.journal.recordStartRequested({ executionRef: EXECUTION_REF }),
      error => /Duplicate Docker execution eventId/.test(error.message)
    );
    const snapshot = await h.journal.read();
    assert.equal(snapshot.revision, 1);
    assert.equal(snapshot.executions.length, 1);
    assert.equal(snapshot.executions[0].startRequested, null);
  } finally {
    await h.cleanup();
  }
});

test("Docker journal reserves lifecycle receipts before admitting an execution", async () => {
  const h = await makeJournal({ maxEvents: 6 });
  try {
    await h.journal.recordIntent(intent());
    await h.journal.recordStartRequested({ executionRef: EXECUTION_REF });
    await h.journal.recordCliStarted({
      executionRef: EXECUTION_REF,
      dockerCliPid: 12345
    });
    await h.journal.recordTerminal({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      containerStatus: "exited",
      exitCode: 0,
      signal: null,
      terminalReason: null
    });
    await h.journal.recordContainerRemoved({
      executionRef: EXECUTION_REF,
      containerId: CONTAINER_ID,
      removalStatus: "removed"
    });

    await assert.rejects(
      h.journal.recordIntent(intent({
        executionRef: "execution:docker-journal:2",
        containerName: "cormia-test-22345678-1234-4234-8234-123456789abc"
      })),
      error => error.code === "DOCKER_EXECUTION_JOURNAL_CAPACITY_REACHED"
    );
    const snapshot = await h.journal.read();
    assert.equal(snapshot.revision, 5);
    assert.equal(snapshot.executions[0].state, "closed");
  } finally {
    await h.cleanup();
  }
});
