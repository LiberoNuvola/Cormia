import test from "node:test";
import assert from "node:assert/strict";
import {
  createImmortalAgentV1EvidenceAdapter,
  IMMORTAL_AGENT_V1_EVIDENCE_ADAPTER_VERSION,
  IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF,
  toImmortalAgentV1TaskRef
} from "./immortal-agent-task-store-v1-evidence-adapter.mjs";
import { createModelEvidenceSnapshotResolver } from "./model-evidence-snapshot-resolver.mjs";

const TASK_ID = "TASK-20261129071000-a1b2c3d4";
const TASK_REF = "immortal-agent-v1:" + TASK_ID;
const ATTEMPT = 2;
const NOW = "2026-11-29T07:10:00.000Z";

function evidenceItem(overrides = {}) {
  return {
    observedAt: NOW,
    tool: "github_fetch_commit",
    arguments: { repository: "LiberoNuvola/Cormia" },
    isError: false,
    rawResultText: JSON.stringify({ status: "success", api_token: "secret-sidecar-token" }),
    ...overrides
  };
}

function taskStore(overrides = {}) {
  return {
    version: 1,
    updatedAt: NOW,
    tasks: [{
      id: TASK_ID,
      goal: "Inspect the exact persisted attempt evidence.",
      status: "completed",
      attempts: ATTEMPT,
      createdAt: NOW,
      updatedAt: NOW,
      evidencePath: "data/evidence/" + TASK_ID + "-attempt-" + ATTEMPT + ".json"
    }],
    ...overrides
  };
}

function attemptEvidence(overrides = {}) {
  return {
    version: 1,
    taskId: TASK_ID,
    attempt: ATTEMPT,
    updatedAt: NOW,
    evidence: [evidenceItem(), evidenceItem({
      tool: "github_fetch_workflow_run",
      rawResultText: JSON.stringify({ conclusion: "success" })
    })],
    ...overrides
  };
}

function fixture(overrides = {}) {
  return {
    taskStore: taskStore(),
    attemptEvidence: attemptEvidence(),
    ...overrides
  };
}

function makeAdapter(snapshot = fixture(), onRead = () => {}) {
  return createImmortalAgentV1EvidenceAdapter({
    async readTaskAttemptSnapshot(request) {
      onRead(request);
      return structuredClone(snapshot);
    }
  });
}

test("exposes a stable Task Store v1 reference and fixed adapter contract", async () => {
  const calls = [];
  const adapter = makeAdapter(fixture(), request => calls.push(request));
  const index = await adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
    taskRef: TASK_REF,
    attempt: ATTEMPT
  });

  assert.equal(adapter.contractVersion, IMMORTAL_AGENT_V1_EVIDENCE_ADAPTER_VERSION);
  assert.equal(adapter.sourceAdapter.sourceRef, IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF);
  assert.equal(toImmortalAgentV1TaskRef(TASK_ID), TASK_REF);
  assert.deepEqual(calls, [{ taskId: TASK_ID, attempt: ATTEMPT }]);
  assert.equal(index.taskRef, TASK_REF);
  assert.equal(index.attempt, ATTEMPT);
  assert.equal(index.goal, "Inspect the exact persisted attempt evidence.");
  assert.equal(index.evidenceRefs.length, 2);
  assert.equal(index.evidenceRefs[0].sourceRef, IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF);
  assert.equal(index.evidenceRefs[0].evidenceRef,
    "immortal-agent-v1:" + TASK_ID + ":attempt:2:item:1");
});

test("reads only an indexed item from the exact task attempt and preserves source identity", async () => {
  const adapter = makeAdapter();
  const index = await adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
    taskRef: TASK_REF,
    attempt: ATTEMPT
  });
  const item = await adapter.sourceAdapter.readEvidence({
    taskRef: TASK_REF,
    attempt: ATTEMPT,
    evidenceRef: index.evidenceRefs[0].evidenceRef
  });

  assert.equal(item.taskRef, TASK_REF);
  assert.equal(item.attempt, ATTEMPT);
  assert.equal(item.sourceRef, IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF);
  assert.equal(item.observedAt, NOW);
  assert.equal(JSON.parse(item.content).tool, "github_fetch_commit");
  assert.equal(item.content.includes("secret-sidecar-token"), true);
});

test("rejects malformed task references before invoking the host reader", async () => {
  let reads = 0;
  const adapter = makeAdapter(fixture(), () => reads++);
  await assert.rejects(
    adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
      taskRef: "C:\\private\\tasks.json",
      attempt: ATTEMPT
    }),
    error => error.code === "TASK_REF_INVALID"
  );
  assert.equal(reads, 0);
});

test("rejects invalid Task Store snapshots without disclosing validation details", async () => {
  for (const snapshot of [
    fixture({ taskStore: { version: 2, tasks: [] } }),
    fixture({ taskStore: { version: 1, tasks: "not-an-array" } })
  ]) {
    const adapter = makeAdapter(snapshot);
    await assert.rejects(
      adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
        taskRef: TASK_REF,
        attempt: ATTEMPT
      }),
      error => error.code === "TASK_STORE_INVALID"
    );
  }
});

test("rejects missing task, stale attempt and non-canonical evidence path", async () => {
  const cases = [
    { snapshot: fixture({ taskStore: { version: 1, tasks: [] } }), code: "TASK_NOT_FOUND" },
    {
      snapshot: fixture({ taskStore: taskStore({ tasks: [{
        ...taskStore().tasks[0], attempts: 1, evidencePath: "data/evidence/" + TASK_ID + "-attempt-1.json"
      }] }) }),
      code: "TASK_ATTEMPT_NOT_CURRENT"
    },
    {
      snapshot: fixture({ taskStore: taskStore({ tasks: [{
        ...taskStore().tasks[0], evidencePath: "../outside.json"
      }] }) }),
      code: "TASK_STORE_INVALID"
    }
  ];

  for (const entry of cases) {
    const adapter = makeAdapter(entry.snapshot);
    await assert.rejects(
      adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
        taskRef: TASK_REF,
        attempt: ATTEMPT
      }),
      error => error.code === entry.code
    );
  }
});

test("refuses to read sidecars while the Agent task is running", async () => {
  const adapter = makeAdapter({
    taskStore: taskStore({ tasks: [{ ...taskStore().tasks[0], status: "running" }] }),
    attemptEvidence: attemptEvidence()
  });
  await assert.rejects(
    adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
      taskRef: TASK_REF,
      attempt: ATTEMPT
    }),
    error => error.code === "ATTEMPT_IS_RUNNING"
  );
});

test("rejects sidecar task/attempt mismatch, empty evidence and evidence overflow", async () => {
  const cases = [
    { snapshot: fixture({ attemptEvidence: attemptEvidence({ taskId: "TASK-20261129071000-ffffffff" }) }), code: "ATTEMPT_SIDECAR_INVALID" },
    { snapshot: fixture({ attemptEvidence: attemptEvidence({ attempt: ATTEMPT + 1 }) }), code: "ATTEMPT_SIDECAR_INVALID" },
    { snapshot: fixture({ attemptEvidence: attemptEvidence({ evidence: [] }) }), code: "ATTEMPT_EVIDENCE_EMPTY" },
    { snapshot: fixture({ attemptEvidence: attemptEvidence({ evidence: Array.from({ length: 17 }, () => evidenceItem()) }) }), code: "ATTEMPT_EVIDENCE_LIMIT_EXCEEDED" }
  ];

  for (const entry of cases) {
    const adapter = makeAdapter(entry.snapshot);
    await assert.rejects(
      adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
        taskRef: TASK_REF,
        attempt: ATTEMPT
      }),
      error => error.code === entry.code
    );
  }
});

test("rejects oversized host snapshots and individual raw evidence items", async () => {
  const hugeStore = fixture({
    taskStore: taskStore({ hugeLegacyField: "x".repeat(4 * 1024 * 1024 + 1) })
  });
  const storeAdapter = makeAdapter(hugeStore);
  await assert.rejects(
    storeAdapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
      taskRef: TASK_REF,
      attempt: ATTEMPT
    }),
    error => error.code === "HOST_SNAPSHOT_TOO_LARGE"
  );

  const hugeItem = makeAdapter(fixture({
    attemptEvidence: attemptEvidence({ evidence: [evidenceItem({
      rawResultText: "x".repeat(512_001)
    })] })
  }));
  await assert.rejects(
    hugeItem.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
      taskRef: TASK_REF,
      attempt: ATTEMPT
    }),
    error => error.code === "ATTEMPT_ITEM_TOO_LARGE"
  );
});

test("requires host snapshot reader results to contain only the paired snapshot fields", async () => {
  const adapter = createImmortalAgentV1EvidenceAdapter({
    async readTaskAttemptSnapshot() {
      return { ...fixture(), path: "C:\\private\\agent" };
    }
  });
  await assert.rejects(
    adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex({
      taskRef: TASK_REF,
      attempt: ATTEMPT
    }),
    error => error.code === "HOST_SNAPSHOT_INVALID"
  );
});

test("allows one active snapshot per attempt and explicitly releases sensitive in-memory data", async () => {
  const adapter = makeAdapter();
  const request = { taskRef: TASK_REF, attempt: ATTEMPT };
  const index = await adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex(request);

  await assert.rejects(
    adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex(request),
    error => error.code === "ATTEMPT_SNAPSHOT_ALREADY_ACTIVE"
  );

  assert.equal(await adapter.taskEvidenceIndexProvider.releaseTaskAttemptEvidenceIndex(request), true);
  await assert.rejects(
    adapter.sourceAdapter.readEvidence({
      ...request,
      evidenceRef: index.evidenceRefs[0].evidenceRef
    }),
    error => error.code === "ATTEMPT_SNAPSHOT_NOT_ACTIVE"
  );
});

test("composes with the generic resolver and sanitizes raw sidecar output before model exposure", async () => {
  const adapter = makeAdapter();
  const resolver = createModelEvidenceSnapshotResolver({
    taskEvidenceIndexProvider: adapter.taskEvidenceIndexProvider,
    sourceAdapters: [adapter.sourceAdapter],
    contentSanitizer: {
      async sanitizeEvidenceContent(record) {
        const parsed = JSON.parse(record.content);
        parsed.rawResultText = parsed.rawResultText.replace(
          "secret-sidecar-token", "[REDACTED]"
        );
        parsed.arguments = { repository: "LiberoNuvola/Cormia" };
        return { safeForModel: true, content: JSON.stringify(parsed) };
      }
    }
  });

  const snapshot = await resolver.resolveAnalysisSnapshot({
    taskRef: TASK_REF,
    attempt: ATTEMPT
  });
  assert.equal(snapshot.evidence.length, 2);
  assert.equal(snapshot.evidence[0].content.includes("secret-sidecar-token"), false);
  assert.equal(snapshot.evidence[0].content.includes("[REDACTED]"), true);
  assert.equal(snapshot.evidence[0].sourceRef, IMMORTAL_AGENT_V1_EVIDENCE_SOURCE_REF);
});
test("reserves an attempt while the host reader is pending and fences duplicate concurrent reads", async () => {
  let started;
  const startedReading = new Promise(resolve => { started = resolve; });
  let release;
  const readerGate = new Promise(resolve => { release = resolve; });
  let readCount = 0;
  const adapter = createImmortalAgentV1EvidenceAdapter({
    async readTaskAttemptSnapshot() {
      readCount++;
      started();
      await readerGate;
      return fixture();
    }
  });
  const request = { taskRef: TASK_REF, attempt: ATTEMPT };
  const first = adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex(request);
  await startedReading;

  await assert.rejects(
    adapter.taskEvidenceIndexProvider.resolveTaskAttemptEvidenceIndex(request),
    error => error.code === "ATTEMPT_SNAPSHOT_ALREADY_ACTIVE"
  );
  assert.equal(readCount, 1);

  release();
  await first;
  assert.equal(readCount, 1);
});
