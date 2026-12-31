import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createProjectTaskStore } from "./project-task-store.mjs";
import { createTaskAttemptActivityJournal } from "./task-attempt-activity-journal.mjs";
import { createProjectSupervisor } from "./project-supervisor.mjs";

const PROJECT_A = "project:alpha";
const PROJECT_B = "project:beta";
const TASK_A1 = "task:alpha-1";
const TASK_A2 = "task:alpha-2";
const TASK_B1 = "task:beta-1";
const MANIFEST_A = "sha256:" + "a".repeat(64);
const MANIFEST_B = "sha256:" + "b".repeat(64);
const ROUTE_A1 = "sha256:" + "1".repeat(64);
const ROUTE_A2 = "sha256:" + "2".repeat(64);
const ROUTE_B1 = "sha256:" + "3".repeat(64);
const NOW = "2026-11-08T06:00:00.000Z";

async function makeEnvironment() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-supervisor-"));
  const stores = new Map([
    [PROJECT_A, createProjectTaskStore({
      journalPath: path.join(directory, "alpha", "tasks.ndjson"),
      projectRef: PROJECT_A,
      clock: () => new Date(NOW)
    })],
    [PROJECT_B, createProjectTaskStore({
      journalPath: path.join(directory, "beta", "tasks.ndjson"),
      projectRef: PROJECT_B,
      clock: () => new Date(NOW)
    })]
  ]);
  const routeMap = new Map();
  const routeByTask = new Map([
    [TASK_A1, { projectRef: PROJECT_A, manifestDigest: MANIFEST_A, routeDigest: ROUTE_A1 }],
    [TASK_A2, { projectRef: PROJECT_A, manifestDigest: MANIFEST_A, routeDigest: ROUTE_A2 }],
    [TASK_B1, { projectRef: PROJECT_B, manifestDigest: MANIFEST_B, routeDigest: ROUTE_B1 }]
  ]);
  for (const [taskRef, fields] of routeByTask) {
    routeMap.set(taskRef, {
      schemaVersion: "0.1.0",
      status: "verified",
      taskRef,
      ...fields
    });
  }

  const registryCalls = [];
  const runtimeFences = new Map();
  const runtimeAttemptActivityJournals = new Map();
  let runtimeFenceSequence = 0;
  function runtimeFenceKey(projectRef, taskRef) {
    return JSON.stringify([projectRef, taskRef]);
  }
  const runtimeRegistry = {
    listRegisteredProjects() { return [PROJECT_B, PROJECT_A]; },
    matchesAttemptActivityJournal(projectRef, journal) {
      return (runtimeAttemptActivityJournals.get(projectRef) ?? null) === journal;
    },
    async prepareTaskPlan(command) {
      registryCalls.push({ method: "prepare", command });
      const projectRef = routeMap.get(command.taskRef)?.projectRef;
      if (projectRef && runtimeFences.has(runtimeFenceKey(projectRef, command.taskRef))) {
        return {
          accepted: false,
          state: "BLOCKED",
          reason: "PROJECT_RUNTIME_TASK_RECOVERY_FENCED"
        };
      }
      return {
        accepted: true,
        state: "READY",
        taskRef: command.taskRef,
        planRef: "plan:" + command.taskRef,
        planDigest: "sha256:" + "9".repeat(64),
        stepCount: 1
      };
    },
    async executeTaskPlan(command) {
      registryCalls.push({ method: "execute", command });
      const projectRef = routeMap.get(command.taskRef)?.projectRef;
      if (projectRef && runtimeFences.has(runtimeFenceKey(projectRef, command.taskRef))) {
        return {
          executed: false,
          state: "BLOCKED",
          reason: "PROJECT_RUNTIME_TASK_RECOVERY_FENCED"
        };
      }
      return { executed: true, state: "COMPLETED", completedStepCount: 1 };
    },
    async releaseTaskPlan(command) {
      registryCalls.push({ method: "release", command });
      return { retired: true };
    },
    async acquireTaskExecutionFence(command) {
      const key = runtimeFenceKey(command.projectRef, command.taskRef);
      if (runtimeFences.has(key)) {
        const error = new Error("Runtime task already fenced.");
        error.code = "PROJECT_RUNTIME_TASK_FENCE_BUSY";
        throw error;
      }
      const token = {};
      runtimeFences.set(key, token);
      let released = false;
      return Object.freeze({
        contractVersion: "cormia.project-runtime-task-execution-fence-lease/0.1",
        projectRef: command.projectRef,
        taskRef: command.taskRef,
        attempt: command.attempt,
        quiescent: true,
        evidenceRef: "evidence:runtime-fence:" + (++runtimeFenceSequence),
        async release() {
          if (released || runtimeFences.get(key) !== token) {
            const error = new Error("Runtime fence lease ownership mismatch.");
            error.code = "PROJECT_RUNTIME_TASK_FENCE_OWNERSHIP_CHANGED";
            throw error;
          }
          runtimeFences.delete(key);
          released = true;
        }
      });
    }
  };

  return {
    directory,
    stores,
    routeMap,
    registryCalls,
    runtimeRegistry,
    runtimeAttemptActivityJournals,
    supervisorLockPath: path.join(directory, "supervisor.lock"),
    async cleanup() { await rm(directory, { recursive: true, force: true }); }
  };
}

function routeProvider(env, override) {
  return {
    async resolveVerifiedTaskRoute({ taskRef }) {
      if (override) return override(taskRef);
      return env.routeMap.get(taskRef) ?? null;
    }
  };
}

function makeSupervisor(env, {
  taskExecutor,
  maxGlobalConcurrency = 2,
  perProjectConcurrency = { [PROJECT_A]: 1, [PROJECT_B]: 1 },
  routeOverride,
  lockPath = env.supervisorLockPath,
  effectReceiptVerifier,
  effectRecovery,
  dockerExecutionRecovery,
  attemptActivityJournal,
  runtimeAttemptActivityJournal = attemptActivityJournal,
  taskStore = env.stores.get(PROJECT_A)
} = {}) {
  env.runtimeAttemptActivityJournals.set(
    PROJECT_A,
    runtimeAttemptActivityJournal ?? null
  );
  return createProjectSupervisor({
    projectStores: [
      {
        projectRef: PROJECT_A,
        taskStore,
        maxConcurrency: perProjectConcurrency[PROJECT_A] ?? 1,
        ...(effectReceiptVerifier === undefined ? {} : { effectReceiptVerifier }),
        ...(effectRecovery === undefined ? {} : { effectRecovery }),
        ...(dockerExecutionRecovery === undefined ? {} : { dockerExecutionRecovery }),
        ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal })
      },
      {
        projectRef: PROJECT_B,
        taskStore: env.stores.get(PROJECT_B),
        maxConcurrency: perProjectConcurrency[PROJECT_B] ?? 1
      }
    ],
    runtimeRegistry: env.runtimeRegistry,
    taskRoutingProvider: routeProvider(env, routeOverride),
    taskExecutor: taskExecutor ?? {
      async executeTask() {
        return { state: "completed", evidenceRefs: ["evidence:task-complete"] };
      }
    },
    supervisorLockPath: lockPath,
    maxGlobalConcurrency,
    clock: () => new Date(NOW),
    workerRefFactory: (() => {
      let index = 0;
      return () => "worker:supervisor:" + (++index);
    })(),
    eventIdFactory: (() => {
      let index = 0;
      return () => "event:supervisor:" + (++index);
    })()
  });
}

function fakeAttemptActivityJournal(projectRef = PROJECT_A) {
  const noop = async () => ({ appended: true });
  return Object.freeze({
    contractVersion: "cormia.task-attempt-activity-journal/0.1",
    projectRef,
    recordAttemptOpened: noop,
    recordAttemptInterrupted: noop,
    recordAttemptClosed: noop,
    recordInvocationIntent: noop,
    recordInvocationDispatched: noop,
    recordInvocationSettled: noop,
    recordActivityReconciliation: noop,
    async read() { return { projectRef, revision: 0, attempts: [] }; },
    async getAttempt() { return null; },
    async listOpenAttempts() { return []; },
    async listOutstandingActivities() { return []; }
  });
}

async function enqueue(store, taskRef, manifestDigest, expectedRevision) {
  return store.enqueue({
    taskRef,
    manifestDigest,
    goal: "Complete " + taskRef + " within the registered project's mandate.",
    sourceRef: "source:operator",
    maxAttempts: 3,
    dependsOn: [],
    expectedRevision,
    actorRef: "actor:operator",
    reasonCode: "operator_requested"
  });
}

test("Supervisor requires the exact same host Attempt Activity Journal instance as the Runtime Registry", async () => {
  const env = await makeEnvironment();
  try {
    const journal = fakeAttemptActivityJournal(PROJECT_A);
    const supervisor = makeSupervisor(env, { attemptActivityJournal: journal });
    assert.equal(typeof supervisor.start, "function");
    assert.equal(env.runtimeAttemptActivityJournals.get(PROJECT_A), journal);

    const otherJournal = fakeAttemptActivityJournal(PROJECT_A);
    assert.throws(
      () => makeSupervisor(env, {
        attemptActivityJournal: journal,
        runtimeAttemptActivityJournal: otherJournal
      }),
      /exact same Attempt Activity Journal instance/
    );
    assert.throws(
      () => makeSupervisor(env, {
        attemptActivityJournal: fakeAttemptActivityJournal(PROJECT_B),
        runtimeAttemptActivityJournal: fakeAttemptActivityJournal(PROJECT_B)
      }),
      /bound to its project/
    );
  } finally {
    await env.cleanup();
  }
});

test("Supervisor composes one durable store per project and runs tasks to evidenced completion", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const supervisor = makeSupervisor(env, {
      taskExecutor: {
        async executeTask(context) {
          assert.equal(context.projectRef, PROJECT_A);
          const plan = await context.preparePlan({
            contractVersion: "cormia.plan-proposal/0.1",
            steps: [{ operation: "workspace.list", input: {} }]
          });
          assert.equal(plan.accepted, true);
          assert.equal(Object.hasOwn(plan, "projectRef"), false);
          const executed = await context.executePlan(plan.planRef, plan.planDigest);
          assert.equal(executed.executed, true);
          return { state: "completed", evidenceRefs: ["evidence:" + context.task.taskRef] };
        }
      }
    });

    const started = await supervisor.start();
    assert.equal(started.started, true);
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 1);
    assert.equal(cycle.results[0].state, "completed");
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state, "completed");
    assert.equal((await env.stores.get(PROJECT_B).read()).tasks.length, 0);
    assert.deepEqual(env.registryCalls.map(call => ({
      method: call.method,
      keys: Object.keys(call.command).sort()
    })), [
      { method: "prepare", keys: ["attempt", "proposal", "taskRef"] },
      { method: "execute", keys: ["attempt", "expectedPlanDigest", "planRef", "taskRef"] }
    ]);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("round-robin scheduling interleaves projects while respecting global and per-project caps", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    await enqueue(env.stores.get(PROJECT_A), TASK_A2, MANIFEST_A, 1);
    await enqueue(env.stores.get(PROJECT_B), TASK_B1, MANIFEST_B, 0);

    const startOrder = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let allStarted;
    const started = new Promise(resolve => { allStarted = resolve; });

    const supervisor = makeSupervisor(env, {
      maxGlobalConcurrency: 3,
      perProjectConcurrency: { [PROJECT_A]: 2, [PROJECT_B]: 1 },
      taskExecutor: {
        async executeTask(context) {
          startOrder.push(context.projectRef + "/" + context.task.taskRef);
          if (startOrder.length === 3) allStarted();
          await gate;
          return { state: "completed", evidenceRefs: ["evidence:" + context.task.taskRef] };
        }
      }
    });
    await supervisor.start();
    const cyclePromise = supervisor.runCycle();
    await started;
    release();
    const cycle = await cyclePromise;

    assert.deepEqual(startOrder, [
      PROJECT_A + "/" + TASK_A1,
      PROJECT_B + "/" + TASK_B1,
      PROJECT_A + "/" + TASK_A2
    ]);
    assert.equal(cycle.scheduledCount, 3);
    assert.equal(cycle.results.every(item => item.state === "completed"), true);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("per-project concurrency cap leaves excess tasks queued for the next cycle", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    await enqueue(env.stores.get(PROJECT_A), TASK_A2, MANIFEST_A, 1);
    await enqueue(env.stores.get(PROJECT_B), TASK_B1, MANIFEST_B, 0);

    const supervisor = makeSupervisor(env, {
      maxGlobalConcurrency: 2,
      perProjectConcurrency: { [PROJECT_A]: 1, [PROJECT_B]: 1 }
    });
    await supervisor.start();

    const first = await supervisor.runCycle();
    assert.equal(first.scheduledCount, 2);
    assert.equal(first.remainingRunnableCount, 1);
    const aStates = (await env.stores.get(PROJECT_A).read()).tasks;
    assert.deepEqual(aStates.map(task => task.state), ["completed", "queued"]);

    const second = await supervisor.runCycle();
    assert.equal(second.scheduledCount, 1);
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks.every(task => task.state === "completed"), true);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor startup recovers interrupted attempts and never auto-replays them", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:crashed",
      expectedRevision: 1,
      actorRef: "actor:old-supervisor",
      reasonCode: "claim_before_crash"
    });

    let executions = 0;
    let reconciliations = 0;
    const supervisor = makeSupervisor(env, {
      effectRecovery: {
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskEffects({ taskRef, actorRef, reasonCode }) {
          reconciliations += 1;
          assert.equal(taskRef, TASK_A1);
          assert.equal(actorRef, "actor:cormia-supervisor");
          assert.equal(reasonCode, "supervisor_startup_effect_reconciliation");
          const beforeRecovery = (await store.read()).tasks[0];
          assert.equal(beforeRecovery.state, "running",
            "effect reconciliation precedes the Task Store interrupted transition");
          assert.equal(beforeRecovery.attempt, 1);
          return {
            projectRef: PROJECT_A,
            taskRef,
            reconciledCount: 1,
            results: [{
              effectRef: "effect:simulated-crash",
              relativePath: "generated/module.mjs",
              classification: "safe_to_retry",
              observationStatus: "absent",
              observedSha256: null,
              evidenceRef: "task-effect:sha256:" + "f".repeat(64)
            }]
          };
        }
      },
      taskExecutor: {
        async executeTask() {
          executions += 1;
          return { state: "completed", evidenceRefs: ["evidence:must-not-run"] };
        }
      }
    });
    const started = await supervisor.start();
    assert.deepEqual(started.recovered[0].taskRefs, [TASK_A1]);
    assert.equal(reconciliations, 1);
    assert.deepEqual(started.recovered[0].effectRecovery.map(item => ({
      taskRef: item.taskRef, attempt: item.attempt,
      classification: item.results[0].classification
    })), [{ taskRef: TASK_A1, attempt: 1, classification: "safe_to_retry" }]);
    assert.equal((await store.read()).tasks[0].state, "recovery_required");
    assert.equal((await supervisor.runCycle()).scheduledCount, 0);
    assert.equal(executions, 0);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("proven pre-dispatch resource denial persists blocked, not recovery_required", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const supervisor = makeSupervisor(env, {
      taskExecutor: {
        async executeTask(context) {
          await context.checkpoint({
            checkpointRef: "checkpoint:resource-denied:plan",
            effectBoundary: "no_external_effects",
            evidenceRefs: [],
            reasonCode: "resource_admission_denied_before_dispatch"
          });
          return {
            state: "blocked",
            reasonCode: "RESOURCE_ADMISSION_DENIED",
            evidenceRefs: []
          };
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    const stored = (await env.stores.get(PROJECT_A).read()).tasks[0];

    assert.equal(cycle.results[0].state, "blocked");
    assert.equal(stored.state, "blocked");
    assert.equal(stored.lastEffectBoundary, "no_external_effects");
    assert.equal(stored.reasonCode, "RESOURCE_ADMISSION_DENIED");
    assert.equal((await env.stores.get(PROJECT_A).listRunnable()).length, 0);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("executor exception immediately persists recovery_required instead of requeueing", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const supervisor = makeSupervisor(env, {
      taskExecutor: {
        async executeTask() {
          throw new Error("untrusted details are not persisted");
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.results[0].state, "recovery_required");
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state, "recovery_required");
    assert.equal((await env.stores.get(PROJECT_A).listRunnable()).length, 0);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("unverified or cross-project task route leaves task queued and dispatches nothing", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    let executions = 0;
    const supervisor = makeSupervisor(env, {
      routeOverride: async () => ({
        schemaVersion: "0.1.0",
        status: "verified",
        taskRef: TASK_A1,
        projectRef: PROJECT_B,
        manifestDigest: MANIFEST_A,
        routeDigest: ROUTE_A1
      }),
      taskExecutor: {
        async executeTask() {
          executions += 1;
          return { state: "completed", evidenceRefs: ["evidence:should-not-run"] };
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 0);
    assert.equal(cycle.skipped[0].reason, "TASK_ROUTE_UNVERIFIED_OR_MISMATCHED");
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state, "queued");
    assert.equal(executions, 0);
    assert.equal((await supervisor.runUntilIdle()).idle, false);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("only one local Supervisor can hold the configured process lock", async () => {
  const env = await makeEnvironment();
  try {
    const first = makeSupervisor(env);
    const second = makeSupervisor(env);
    await first.start();
    await assert.rejects(
      second.start(),
      error => error.code === "PROJECT_SUPERVISOR_LOCKED"
    );
    await first.stop();
    const restarted = await second.start();
    assert.equal(restarted.started, true);
    await second.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor validates store/runtime project registry equality and unique journal paths", async () => {
  const env = await makeEnvironment();
  try {
    const storeA = env.stores.get(PROJECT_A);
    assert.throws(() => createProjectSupervisor({
      projectStores: [{ projectRef: PROJECT_A, taskStore: storeA }],
      runtimeRegistry: env.runtimeRegistry,
      taskRoutingProvider: routeProvider(env),
      taskExecutor: { async executeTask() { return { state: "completed", evidenceRefs: ["evidence:x"] }; } },
      supervisorLockPath: env.supervisorLockPath
    }), /must register the same projects/);

    assert.throws(() => createProjectSupervisor({
      projectStores: [
        { projectRef: PROJECT_A, taskStore: storeA },
        { projectRef: PROJECT_B, taskStore: { ...storeA, projectRef: PROJECT_B } }
      ],
      runtimeRegistry: env.runtimeRegistry,
      taskRoutingProvider: routeProvider(env),
      taskExecutor: { async executeTask() { return { state: "completed", evidenceRefs: ["evidence:x"] }; } },
      supervisorLockPath: env.supervisorLockPath
    }), /own durable Project Task Store|share one task journal/);
  } finally {
    await env.cleanup();
  }
});

test("invalid runner outcomes cannot falsely complete tasks", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const supervisor = makeSupervisor(env, {
      taskExecutor: {
        async executeTask() {
          return { state: "completed", evidenceRefs: [] };
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.results[0].state, "recovery_required");
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state, "recovery_required");
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor refuses plan retirement when Task Store evidence is not backed by the matching journal receipt", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const receiptRef = "task-effect:sha256:" + "e".repeat(64);
    let verifierCalls = 0;
    let registryReleaseCalls = 0;
    env.runtimeRegistry.releaseTaskPlan = async command => {
      registryReleaseCalls += 1;
      env.registryCalls.push({ method: "release", command });
      return { retired: true };
    };
    const effectReceiptVerifier = {
      contractVersion: "cormia.task-worktree-effect-receipt-verifier/0.1",
      projectRef: PROJECT_A,
      async verifyTaskEffectEvidence(command) {
        verifierCalls += 1;
        assert.equal(command.taskRef, TASK_A1);
        assert.equal(command.attempt, 1);
        assert.equal(command.planRef, "plan:" + TASK_A1);
        assert.equal(command.planDigest, "sha256:" + "9".repeat(64));
        assert.equal(command.effectBoundary, "idempotent_or_reconciled");
        assert.deepEqual(command.evidenceRefs, [receiptRef]);
        return { verified: false, reason: "TASK_EFFECT_RECEIPT_SET_MISMATCH" };
      }
    };
    const supervisor = makeSupervisor(env, {
      effectReceiptVerifier,
      effectRecovery: {
      contractVersion: "cormia.task-worktree-effect-recovery/0.1",
      projectRef: PROJECT_A,
      async reconcileTaskEffects({ taskRef }) {
        return {
          projectRef: PROJECT_A,
          taskRef,
          reconciledCount: 0,
          results: []
        };
      }
    },
      taskExecutor: {
        async executeTask(context) {
          const prepared = await context.preparePlan({ contractVersion: "fixture", steps: [] });
          assert.equal(prepared.accepted, true);
          const checkpointRef = "checkpoint:receipt-check:" + TASK_A1;
          const evidenceRefs = [receiptRef];
          await context.checkpoint({
            checkpointRef,
            effectBoundary: "idempotent_or_reconciled",
            evidenceRefs,
            reasonCode: "receipt_verification_fixture"
          });
          await assert.rejects(
            context.releaseTaskPlan({
              planRef: prepared.planRef,
              expectedPlanDigest: prepared.planDigest,
              checkpointRef,
              effectBoundary: "idempotent_or_reconciled",
              evidenceRefs
            }),
            { code: "PROJECT_SUPERVISOR_EFFECT_RECEIPT_INVALID" }
          );
          return { state: "completed", evidenceRefs: ["evidence:task-complete"] };
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.results[0].state, "completed");
    assert.equal(verifierCalls, 1);
    assert.equal(registryReleaseCalls, 0);
    assert.equal(env.registryCalls.some(call => call.method === "release"), false);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor preserves read-only plan retirement through a no_external_effects checkpoint", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const verificationCalls = [];
    const effectReceiptVerifier = {
      contractVersion: "cormia.task-worktree-effect-receipt-verifier/0.1",
      projectRef: PROJECT_A,
      async verifyTaskEffectEvidence(command) {
        verificationCalls.push(command);
        return { verified: command.effectBoundary === "no_external_effects" };
      }
    };
    const supervisor = makeSupervisor(env, {
      effectReceiptVerifier,
      effectRecovery: {
      contractVersion: "cormia.task-worktree-effect-recovery/0.1",
      projectRef: PROJECT_A,
      async reconcileTaskEffects({ taskRef }) {
        return {
          projectRef: PROJECT_A,
          taskRef,
          reconciledCount: 0,
          results: []
        };
      }
    },
      taskExecutor: {
        async executeTask(context) {
          const prepared = await context.preparePlan({ contractVersion: "fixture", steps: [] });
          const checkpointRef = "checkpoint:readonly:" + TASK_A1;
          const evidenceRefs = ["evidence:read-only-plan:" + TASK_A1];
          await context.checkpoint({
            checkpointRef,
            effectBoundary: "no_external_effects",
            evidenceRefs,
            reasonCode: "read_only_plan_checkpointed"
          });
          const retired = await context.releaseTaskPlan({
            planRef: prepared.planRef,
            expectedPlanDigest: prepared.planDigest,
            checkpointRef,
            effectBoundary: "no_external_effects",
            evidenceRefs
          });
          assert.equal(retired.retired, true);
          return { state: "completed", evidenceRefs: ["evidence:read-only-task-complete"] };
        }
      }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.results[0].state, "completed");
    assert.equal(verificationCalls.length, 1);
    assert.equal(verificationCalls[0].effectBoundary, "no_external_effects");
    assert.deepEqual(verificationCalls[0].evidenceRefs, ["evidence:read-only-plan:" + TASK_A1]);
    assert.equal(env.registryCalls.some(call => call.method === "release"), true);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor startup fails closed when host effect reconciliation cannot inspect a pending effect", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:crashed-before-effect-recovery",
      expectedRevision: 1,
      actorRef: "actor:old-supervisor",
      reasonCode: "claim_before_crash"
    });

    const failed = makeSupervisor(env, {
      effectRecovery: {
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskEffects() {
          throw Object.assign(new Error("workspace cannot be observed"), {
            code: "TASK_WORKSPACE_RUNTIME_BINDING_MISMATCH"
          });
        }
      }
    });
    await assert.rejects(
      failed.start(),
      { code: "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED" }
    );
    assert.equal((await store.read()).tasks[0].state, "running",
      "Task Store transition is not written until effect reconciliation succeeds");

    const recovered = makeSupervisor(env, {
      effectRecovery: {
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskEffects({ taskRef }) {
          return { projectRef: PROJECT_A, taskRef, reconciledCount: 0, results: [] };
        }
      }
    });
    const started = await recovered.start();
    assert.deepEqual(started.recovered[0].taskRefs, [TASK_A1]);
    assert.equal((await store.read()).tasks[0].state, "recovery_required");
    assert.equal((await recovered.runCycle()).scheduledCount, 0);
    await recovered.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor startup reconciles Docker executions before Task Store recovery and never retries unknown outcomes", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:docker-interrupted",
      expectedRevision: 1,
      actorRef: "actor:previous-supervisor",
      reasonCode: "docker_task_interrupted"
    });

    let dockerCalls = 0;
    const supervisor = makeSupervisor(env, {
      effectRecovery: {
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskEffects({ taskRef }) {
          assert.equal(dockerCalls, 1,
            "Docker containers are reconciled before workspace filesystem effects.");
          assert.equal(taskRef, TASK_A1);
          const beforeRecovery = await store.read();
          assert.equal(beforeRecovery.tasks[0].state, "running");
          return { projectRef: PROJECT_A, taskRef, reconciledCount: 0, results: [] };
        }
      },
      dockerExecutionRecovery: {
        contractVersion: "cormia.docker-task-execution-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskExecutions({ taskRef, attempt }) {
          dockerCalls += 1;
          assert.equal(taskRef, TASK_A1);
          assert.equal(attempt, 1);
          const beforeRecovery = await store.read();
          assert.equal(beforeRecovery.tasks[0].state, "running",
            "Docker recovery runs before the Supervisor changes Task Store state");
          return {
            projectRef: PROJECT_A,
            taskRef,
            attempt,
            reconciledCount: 1,
            results: [{
              executionRef: "execution:docker-interrupted",
              quiescent: true,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT"
            }]
          };
        }
      },
      taskExecutor: {
        async executeTask() {
          throw new Error("An interrupted Docker task must not be replayed automatically.");
        }
      }
    });

    const started = await supervisor.start();
    assert.equal(dockerCalls, 1);
    assert.deepEqual(started.recovered[0].taskRefs, [TASK_A1]);
    assert.deepEqual(
      started.recovered[0].dockerExecutionRecovery[0].results.map(item => ({
        classification: item.classification,
        outcomeKnown: item.outcomeKnown,
        quiescent: item.quiescent
      })),
      [{ classification: "blocked", outcomeKnown: false, quiescent: true }]
    );
    assert.equal((await store.read()).tasks[0].state, "recovery_required");
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 0);
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor does not reconcile filesystem effects when a Docker container is not proven quiescent", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:docker-still-active",
      expectedRevision: 1,
      actorRef: "actor:previous-supervisor",
      reasonCode: "docker_execution_may_still_be_active"
    });
    let filesystemRecoveryCalls = 0;
    const supervisor = makeSupervisor(env, {
      dockerExecutionRecovery: {
        contractVersion: "cormia.docker-task-execution-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskExecutions({ taskRef, attempt }) {
          return {
            projectRef: PROJECT_A,
            taskRef,
            attempt,
            reconciledCount: 0,
            results: [{
              executionRef: "execution:docker-not-quiescent",
              quiescent: false,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: "DOCKER_CONTAINER_STOP_NOT_CONFIRMED"
            }]
          };
        }
      },
      effectRecovery: {
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskEffects() {
          filesystemRecoveryCalls += 1;
          return {
            projectRef: PROJECT_A,
            taskRef: TASK_A1,
            reconciledCount: 0,
            results: []
          };
        }
      }
    });

    await assert.rejects(
      supervisor.start(),
      error => error.code === "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED"
    );
    assert.equal(filesystemRecoveryCalls, 0,
      "filesystem effect inspection must not race an unquiescent Docker execution");
    assert.equal((await store.read()).tasks[0].state, "running");
  } finally {
    await env.cleanup();
  }
});

test("Supervisor startup fails closed when Docker execution recovery cannot establish daemon state", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:docker-daemon-unavailable",
      expectedRevision: 1,
      actorRef: "actor:previous-supervisor",
      reasonCode: "docker_daemon_unavailable_after_interruption"
    });
    const supervisor = makeSupervisor(env, {
      dockerExecutionRecovery: {
        contractVersion: "cormia.docker-task-execution-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskExecutions() {
          throw Object.assign(new Error("daemon state unavailable"), {
            code: "DOCKER_RECOVERY_DAEMON_UNAVAILABLE"
          });
        }
      }
    });

    await assert.rejects(
      supervisor.start(),
      error => error.code === "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED"
    );
    assert.equal((await store.read()).tasks[0].state, "running",
      "Task Store transition is not written when Docker state cannot be reconciled.");
  } finally {
    await env.cleanup();
  }
});

test("Supervisor rejects a receipt verifier without its matching startup effect recovery port", async () => {
  const env = await makeEnvironment();
  try {
    assert.throws(() => makeSupervisor(env, {
      effectReceiptVerifier: {
        contractVersion: "cormia.task-worktree-effect-receipt-verifier/0.1",
        projectRef: PROJECT_A,
        async verifyTaskEffectEvidence() { return { verified: true, effectCount: 0 }; }
      }
    }), /requires startup effect recovery/);
  } finally {
    await env.cleanup();
  }
});


test("Supervisor and Project Runtime Registry hold a task recovery fence until the decision is committed", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:interrupted-before-fence",
      expectedRevision: 1,
      actorRef: "actor:old-supervisor",
      reasonCode: "claim_before_interruption"
    });
    await store.recoverInterruptedTasks({
      expectedRevision: 2,
      actorRef: "actor:supervisor-recovery",
      reasonCode: "interrupted_attempt_detected"
    });

    const supervisor = makeSupervisor(env);
    await supervisor.start();
    const provider = supervisor.createTaskRecoveryExecutionFenceProvider(PROJECT_A);
    const acquireRuntimeFence = env.runtimeRegistry.acquireTaskExecutionFence;
    let quarantineFirstAttempt = true;
    env.runtimeRegistry.acquireTaskExecutionFence = async command => {
      if (quarantineFirstAttempt) {
        quarantineFirstAttempt = false;
        const error = new Error("Synthetic in-flight Registry operation did not drain before timeout.");
        error.code = "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED";
        throw error;
      }
      return acquireRuntimeFence(command);
    };

    await assert.rejects(
      provider.acquireTaskRecoveryFence({ projectRef: PROJECT_A, taskRef: TASK_A1 }),
      error => error.code === "PROJECT_SUPERVISOR_TASK_FENCE_QUARANTINED"
    );
    assert.equal(supervisor.getStatus().fencedTaskCount, 1,
      "Supervisor must retain its scheduling barrier after a Registry quarantine.");
    await assert.rejects(
      supervisor.stop(),
      error => error.code === "PROJECT_SUPERVISOR_BUSY"
    );

    const lease = await provider.acquireTaskRecoveryFence({
      projectRef: PROJECT_A,
      taskRef: TASK_A1
    });

    assert.equal(lease.contractVersion, "cormia.task-recovery-execution-fence-lease/0.1");
    assert.equal(lease.projectRef, PROJECT_A);
    assert.equal(lease.taskRef, TASK_A1);
    assert.equal(lease.attempt, 1);
    assert.equal(lease.quiescent, true);
    assert.equal(supervisor.getStatus().fencedTaskCount, 1);

    const reconciled = await store.reconcileInterrupted({
      taskRef: TASK_A1,
      decision: "safe_to_retry",
      expectedRevision: 3,
      actorRef: "actor:operator",
      reasonCode: "operator_decided_retry_after_fence",
      evidenceRefs: [lease.evidenceRef]
    });
    assert.equal(reconciled.task.state, "queued");

    const whileFenced = await supervisor.runCycle();
    assert.equal(whileFenced.scheduledCount, 0);
    assert.equal(whileFenced.skipped[0].reason, "SUPERVISOR_TASK_RECOVERY_FENCED");
    assert.equal((await store.read()).tasks[0].state, "queued");
    await assert.rejects(
      supervisor.stop(),
      error => error.code === "PROJECT_SUPERVISOR_BUSY"
    );

    await lease.release();
    assert.equal(supervisor.getStatus().fencedTaskCount, 0);
    const afterRelease = await supervisor.runCycle();
    assert.equal(afterRelease.scheduledCount, 1);
    assert.equal((await store.read()).tasks[0].state, "completed");
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});

test("Supervisor refuses recovery fencing while a task is still running", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    let releaseWorker;
    let workerStarted;
    const started = new Promise(resolve => { workerStarted = resolve; });
    const workerGate = new Promise(resolve => { releaseWorker = resolve; });
    const supervisor = makeSupervisor(env, {
      taskExecutor: {
        async executeTask() {
          workerStarted();
          await workerGate;
          throw new Error("interrupted worker");
        }
      }
    });
    await supervisor.start();
    const cyclePromise = supervisor.runCycle();
    await started;

    await assert.rejects(
      supervisor.acquireTaskRecoveryFence({
        projectRef: PROJECT_A,
        taskRef: TASK_A1
      }),
      error => error.code === "PROJECT_SUPERVISOR_TASK_STILL_RUNNING"
    );

    releaseWorker();
    const cycle = await cyclePromise;
    assert.equal(cycle.results[0].state, "recovery_required");
    const lease = await supervisor.acquireTaskRecoveryFence({
      projectRef: PROJECT_A,
      taskRef: TASK_A1
    });
    assert.equal(lease.quiescent, true);
    await lease.release();
    await supervisor.stop();
  } finally {
    await env.cleanup();
  }
});


test("task recovery fence requires Docker quiescence proof in the same session", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:docker-fence-interrupted",
      expectedRevision: 1,
      actorRef: "actor:previous-supervisor",
      reasonCode: "docker_execution_interrupted"
    });

    let dockerCalls = 0;
    const supervisor = makeSupervisor(env, {
      dockerExecutionRecovery: {
        contractVersion: "cormia.docker-task-execution-recovery/0.1",
        projectRef: PROJECT_A,
        async reconcileTaskExecutions({ taskRef, attempt }) {
          dockerCalls += 1;
          assert.equal(taskRef, TASK_A1);
          assert.equal(attempt, 1);
          if (dockerCalls === 1) {
            return {
              projectRef: PROJECT_A,
              taskRef,
              attempt,
              reconciledCount: 0,
              results: []
            };
          }
          return {
            projectRef: PROJECT_A,
            taskRef,
            attempt,
            reconciledCount: 0,
            results: [{
              executionRef: "execution:docker-may-still-run",
              quiescent: false,
              outcomeKnown: false,
              classification: "blocked",
              reasonCode: "DOCKER_CONTAINER_STOP_NOT_CONFIRMED"
            }]
          };
        }
      }
    });

    await supervisor.start();
    assert.equal((await store.read()).tasks[0].state, "recovery_required");
    await assert.rejects(
      supervisor.acquireTaskRecoveryFence({ projectRef: PROJECT_A, taskRef: TASK_A1 }),
      error => error.code === "PROJECT_SUPERVISOR_DOCKER_RECOVERY_NOT_QUIESCENT"
    );
    assert.equal(dockerCalls, 2);
    assert.equal(supervisor.getStatus().fencedTaskCount, 1,
      "the Supervisor keeps the task quarantined while Docker quiescence remains unproven");
    await assert.rejects(
      supervisor.stop(),
      error => error.code === "PROJECT_SUPERVISOR_BUSY"
    );
  } finally {
    await env.cleanup();
  }
});

test("Supervisor closes recovery-fence admission synchronously before releasing its lock", async () => {
  const env = await makeEnvironment();
  try {
    const supervisor = makeSupervisor(env);
    await supervisor.start();

    const stopping = supervisor.stop();
    await assert.rejects(
      supervisor.acquireTaskRecoveryFence({ projectRef: PROJECT_A, taskRef: TASK_A1 }),
      error => error.code === "PROJECT_SUPERVISOR_STOPPING"
    );
    await stopping;

    assert.equal(supervisor.getStatus().stopped, true);
    assert.equal(supervisor.getStatus().stopping, false);
  } finally {
    await env.cleanup();
  }
});

function observedTaskStore(store, order) {
  const observe = (method, label) => async (...args) => {
    const result = await store[method](...args);
    order.push(label);
    return result;
  };
  return Object.freeze({
    projectRef: store.projectRef, journalPath: store.journalPath,
    read: (...args) => store.read(...args),
    listRunnable: (...args) => store.listRunnable(...args),
    enqueue: (...args) => store.enqueue(...args),
    claim: observe("claim", "task_store:claim"),
    checkpoint: (...args) => store.checkpoint(...args),
    complete: observe("complete", "task_store:complete"),
    fail: observe("fail", "task_store:fail"),
    block: observe("block", "task_store:block"),
    interrupt: observe("interrupt", "task_store:interrupt"),
    recoverInterruptedTasks: (...args) => store.recoverInterruptedTasks(...args)
  });
}

function observedAttemptActivityJournal(journal, {
  order = null, failOpened = 0, failInterrupted = 0, failClosed = 0
} = {}) {
  let openedFailures = failOpened, interruptedFailures = failInterrupted, closedFailures = failClosed;
  const fail = code => { throw Object.assign(new Error("Synthetic " + code), { code }); };
  return Object.freeze({
    ...journal,
    async recordAttemptOpened(command) {
      if (openedFailures-- > 0) fail("TEST_ATTEMPT_OPEN_APPEND_FAILED");
      const result = await journal.recordAttemptOpened(command);
      order?.push("activity:opened"); return result;
    },
    async recordAttemptInterrupted(command) {
      if (interruptedFailures-- > 0) fail("TEST_ATTEMPT_INTERRUPTED_APPEND_FAILED");
      const result = await journal.recordAttemptInterrupted(command);
      order?.push("activity:interrupted"); return result;
    },
    async recordAttemptClosed(command) {
      if (closedFailures-- > 0) fail("TEST_ATTEMPT_CLOSED_APPEND_FAILED");
      const result = await journal.recordAttemptClosed(command);
      order?.push("activity:closed"); return result;
    }
  });
}

test("Supervisor records exact open/close order and binds closure to Task Store event digest", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const order = [];
    const raw = createTaskAttemptActivityJournal({
      journalPath: path.join(env.directory, "alpha", "attempt-activity.ndjson"),
      projectRef: PROJECT_A, clock: () => new Date(NOW)
    });
    const journal = observedAttemptActivityJournal(raw, { order });
    const store = observedTaskStore(env.stores.get(PROJECT_A), order);
    const supervisor = makeSupervisor(env, {
      taskStore: store, attemptActivityJournal: journal,
      taskExecutor: { async executeTask(context) {
        order.push("executor");
        const attempt = await journal.getAttempt({ taskRef: context.task.taskRef, attempt: context.task.attempt });
        assert.equal(attempt.status, "open");
        assert.equal(attempt.workerRef, context.workerRef);
        return { state: "completed", evidenceRefs: ["evidence:attempt-order"] };
      } }
    });
    await supervisor.start();
    const cycle = await supervisor.runCycle();
    assert.equal(cycle.results[0].state, "completed");
    assert.deepEqual(order, ["task_store:claim","activity:opened","executor","task_store:complete","activity:closed"]);
    const attempt = await journal.getAttempt({taskRef:TASK_A1,attempt:1});
    const completion = (await env.stores.get(PROJECT_A).read()).events.find(e=>e.taskRef===TASK_A1&&e.eventType==="task_completed");
    assert.equal(attempt.status,"closed");
    assert.equal(attempt.closed.taskState,"completed");
    assert.equal(attempt.closed.taskStoreRevision,completion.sequence);
    assert.equal(attempt.closed.taskStoreEventDigest,completion.recordDigest);
    const duplicate = await journal.recordAttemptOpened({
      taskRef:TASK_A1,manifestDigest:MANIFEST_A,attempt:1,workerRef:attempt.workerRef,
      executorArtifactDigest:null,capabilityCatalogDigest:null,
      actorRef:"actor:cormia-supervisor",reasonCode:"SUPERVISOR_TASK_ATTEMPT_OPENED"
    });
    assert.equal(duplicate.duplicate,true);
    await supervisor.stop();
  } finally { await env.cleanup(); }
});

test("Supervisor closes failed and blocked task outcomes with exact Task Store transition receipts", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A),TASK_A1,MANIFEST_A,0);
    await enqueue(env.stores.get(PROJECT_A),TASK_A2,MANIFEST_A,1);
    const journal = createTaskAttemptActivityJournal({
      journalPath:path.join(env.directory,"alpha","attempt-activity.ndjson"),
      projectRef:PROJECT_A,clock:()=>new Date(NOW)
    });
    const supervisor = makeSupervisor(env,{
      attemptActivityJournal:journal,
      taskExecutor:{async executeTask(context){
        return context.task.taskRef===TASK_A1
          ? {state:"failed",reasonCode:"FIXTURE_FAILED",evidenceRefs:["evidence:failure-reconciled"]}
          : {state:"blocked",reasonCode:"FIXTURE_BLOCKED",evidenceRefs:[]};
      }}
    });
    await supervisor.start();
    assert.equal((await supervisor.runCycle()).results[0].state,"failed");
    assert.equal((await supervisor.runCycle()).results[0].state,"blocked");
    const activity=await journal.read(), tasks=await env.stores.get(PROJECT_A).read();
    for(const [taskRef,state,eventType] of [[TASK_A1,"failed","task_failed"],[TASK_A2,"blocked","task_blocked"]]){
      const attempt=activity.attempts.find(a=>a.taskRef===taskRef&&a.attempt===1);
      const ev=tasks.events.find(e=>e.taskRef===taskRef&&e.eventType===eventType);
      assert.equal(attempt.status,"closed");
      assert.equal(attempt.closed.taskState,state);
      assert.equal(attempt.closed.taskStoreRevision,ev.sequence);
      assert.equal(attempt.closed.taskStoreEventDigest,ev.recordDigest);
    }
    await supervisor.stop();
  } finally { await env.cleanup(); }
});

test("Supervisor records Task Store interruption before Attempt Activity interruption and close", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A),TASK_A1,MANIFEST_A,0);
    const order=[];
    const raw=createTaskAttemptActivityJournal({
      journalPath:path.join(env.directory,"alpha","attempt-activity.ndjson"),
      projectRef:PROJECT_A,clock:()=>new Date(NOW)
    });
    const journal=observedAttemptActivityJournal(raw,{order});
    const store=observedTaskStore(env.stores.get(PROJECT_A),order);
    const supervisor=makeSupervisor(env,{
      taskStore:store,attemptActivityJournal:journal,
      taskExecutor:{async executeTask(){order.push("executor");throw Object.assign(new Error("interrupted"),{code:"TEST_INTERRUPTED"});}}
    });
    await supervisor.start();
    const cycle=await supervisor.runCycle();
    assert.equal(cycle.results[0].state,"recovery_required");
    assert.deepEqual(order,["task_store:claim","activity:opened","executor","task_store:interrupt","activity:interrupted","activity:closed"]);
    const attempt=await journal.getAttempt({taskRef:TASK_A1,attempt:1});
    const interrupted=(await env.stores.get(PROJECT_A).read()).events.find(e=>e.taskRef===TASK_A1&&e.eventType==="task_interrupted");
    assert.equal(attempt.status,"closed");
    assert.equal(attempt.interrupted.reasonCode,"TEST_INTERRUPTED");
    assert.equal(attempt.closed.taskState,"recovery_required");
    assert.equal(attempt.closed.taskStoreRevision,interrupted.sequence);
    assert.equal(attempt.closed.taskStoreEventDigest,interrupted.recordDigest);
    await supervisor.stop();
  } finally { await env.cleanup(); }
});

test("Failed attempt_opened append never invokes executor and does not fabricate activity during recovery", async () => {
  const env=await makeEnvironment();
  try{
    await enqueue(env.stores.get(PROJECT_A),TASK_A1,MANIFEST_A,0);
    const raw=createTaskAttemptActivityJournal({journalPath:path.join(env.directory,"alpha","attempt-activity.ndjson"),projectRef:PROJECT_A,clock:()=>new Date(NOW)});
    const journal=observedAttemptActivityJournal(raw,{failOpened:1});
    let calls=0;
    const supervisor=makeSupervisor(env,{attemptActivityJournal:journal,taskExecutor:{async executeTask(){calls++;return {state:"completed",evidenceRefs:["evidence:no-run"]};}}});
    await supervisor.start();
    const result=(await supervisor.runCycle()).results[0];
    assert.equal(result.state,"running");
    assert.equal(result.recoveryRequiredOnNextStartup,true);
    assert.equal(result.attemptActivityJournalUnresolved,true);
    assert.equal(calls,0);
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state,"running");
    assert.equal((await raw.listOpenAttempts()).length,0);
    await supervisor.stop();
    const restarted=makeSupervisor(env,{attemptActivityJournal:journal});
    const started=await restarted.start();
    assert.deepEqual(started.recovered[0].taskRefs,[TASK_A1]);
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state,"recovery_required");
    assert.equal((await raw.read()).attempts.length,0);
    await restarted.stop();
  }finally{await env.cleanup();}
});

test("Failed attempt_interrupted append is reconciled from exact Task Store history on startup", async () => {
  const env=await makeEnvironment();
  try{
    await enqueue(env.stores.get(PROJECT_A),TASK_A1,MANIFEST_A,0);
    const raw=createTaskAttemptActivityJournal({journalPath:path.join(env.directory,"alpha","attempt-activity.ndjson"),projectRef:PROJECT_A,clock:()=>new Date(NOW)});
    const journal=observedAttemptActivityJournal(raw,{failInterrupted:1});
    const supervisor=makeSupervisor(env,{attemptActivityJournal:journal,taskExecutor:{async executeTask(){throw Object.assign(new Error("interrupted"),{code:"TEST_INTERRUPTED"});}}});
    await supervisor.start();
    const result=(await supervisor.runCycle()).results[0];
    assert.equal(result.state,"recovery_required");
    assert.equal(result.attemptActivityJournalUnresolved,true);
    assert.equal(result.attemptActivityJournalReason,"TEST_ATTEMPT_INTERRUPTED_APPEND_FAILED");
    assert.equal((await raw.getAttempt({taskRef:TASK_A1,attempt:1})).status,"open");
    await supervisor.stop();
    const restarted=makeSupervisor(env,{attemptActivityJournal:journal});
    await restarted.start();
    const attempt=await raw.getAttempt({taskRef:TASK_A1,attempt:1});
    assert.equal(attempt.status,"closed");
    assert.equal(attempt.interrupted.reasonCode,"TEST_INTERRUPTED");
    assert.equal(attempt.closed.taskState,"recovery_required");
    await restarted.stop();
  }finally{await env.cleanup();}
});

test("Failed attempt_closed append is never reported as closed and startup reconciles committed Task Store outcome", async () => {
  const env=await makeEnvironment();
  try{
    await enqueue(env.stores.get(PROJECT_A),TASK_A1,MANIFEST_A,0);
    const raw=createTaskAttemptActivityJournal({journalPath:path.join(env.directory,"alpha","attempt-activity.ndjson"),projectRef:PROJECT_A,clock:()=>new Date(NOW)});
    const journal=observedAttemptActivityJournal(raw,{failClosed:1});
    const supervisor=makeSupervisor(env,{attemptActivityJournal:journal,taskExecutor:{async executeTask(){return {state:"completed",evidenceRefs:["evidence:commit-before-close"]};}}});
    await supervisor.start();
    await assert.rejects(supervisor.runCycle(),e=>e.code==="PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_CLOSE_FAILED");
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state,"completed");
    assert.equal((await raw.getAttempt({taskRef:TASK_A1,attempt:1})).status,"open");
    await supervisor.stop();
    const restarted=makeSupervisor(env,{attemptActivityJournal:journal});
    await restarted.start();
    const attempt=await raw.getAttempt({taskRef:TASK_A1,attempt:1});
    assert.equal(attempt.status,"closed");
    assert.equal(attempt.closed.taskState,"completed");
    const completion=(await env.stores.get(PROJECT_A).read()).events.find(e=>e.taskRef===TASK_A1&&e.eventType==="task_completed");
    assert.equal(attempt.closed.taskStoreRevision,completion.sequence);
    assert.equal(attempt.closed.taskStoreEventDigest,completion.recordDigest);
    await restarted.stop();
  }finally{await env.cleanup();}
});


test("startup keeps a dispatched activity unresolved until explicit unknown reconciliation", async () => {
  const env = await makeEnvironment();
  try {
    const store = env.stores.get(PROJECT_A);
    await enqueue(store, TASK_A1, MANIFEST_A, 0);
    const claim = await store.claim({
      taskRef: TASK_A1,
      workerRef: "worker:crashed-after-dispatch",
      expectedRevision: 1,
      actorRef: "actor:supervisor-test",
      reasonCode: "test_claim_before_interruption"
    });

    const journal = createTaskAttemptActivityJournal({
      journalPath: path.join(env.directory, "alpha", "attempt-activity.ndjson"),
      projectRef: PROJECT_A,
      clock: () => new Date(NOW)
    });
    await journal.recordAttemptOpened({
      taskRef: TASK_A1,
      manifestDigest: MANIFEST_A,
      attempt: claim.task.attempt,
      workerRef: claim.task.workerRef,
      executorArtifactDigest: null,
      capabilityCatalogDigest: null,
      actorRef: "actor:cormia-project-supervisor",
      reasonCode: "SUPERVISOR_TASK_ATTEMPT_OPENED"
    });

    const activity = {
      taskRef: TASK_A1,
      manifestDigest: MANIFEST_A,
      attempt: claim.task.attempt,
      activityRef: "activity:crash-boundary:plan-1:step-1",
      planRef: "plan:crash-boundary",
      planDigest: "sha256:" + "9".repeat(64),
      stepRef: "step:1",
      capabilityRef: "operation-adapter:workspace.create",
      operation: "workspace.create",
      effectClass: "workspace_mutation",
      actorRef: "actor:cormia-plan-execute-capability-broker"
    };
    await journal.recordInvocationIntent({
      ...activity,
      reasonCode: "BROKER_CAPABILITY_INVOCATION_INTENDED"
    });
    await journal.recordInvocationDispatched({
      taskRef: TASK_A1,
      manifestDigest: MANIFEST_A,
      attempt: claim.task.attempt,
      activityRef: activity.activityRef,
      actorRef: activity.actorRef,
      reasonCode: "BROKER_CAPABILITY_INVOCATION_DISPATCHED"
    });

    const crashed = makeSupervisor(env, { attemptActivityJournal: journal });
    await assert.rejects(
      crashed.start(),
      error => error.code === "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED"
    );

    const unresolved = await journal.getAttempt({ taskRef: TASK_A1, attempt: 1 });
    const unresolvedSnapshot = await journal.read();
    assert.equal(unresolved.status, "interrupted");
    assert.equal(unresolved.closed, null);
    assert.equal(unresolved.activities[0].executionState, "dispatched");
    assert.equal(unresolvedSnapshot.outstandingActivityCount, 1);
    assert.equal((await store.read()).tasks[0].state, "recovery_required");

    await journal.recordActivityReconciliation({
      taskRef: TASK_A1,
      manifestDigest: MANIFEST_A,
      attempt: 1,
      activityRef: activity.activityRef,
      dispatchStatus: "dispatched",
      effectDisposition: "unknown",
      evidenceRefs: [],
      actorRef: "actor:cormia-host-recovery",
      reasonCode: "RECOVERY_OUTCOME_REMAINS_UNKNOWN"
    });

    const restarted = makeSupervisor(env, { attemptActivityJournal: journal });
    const startup = await restarted.start();
    assert.equal(startup.started, true);

    const reconciled = await journal.getAttempt({ taskRef: TASK_A1, attempt: 1 });
    const finalSnapshot = await journal.read();
    assert.equal(reconciled.status, "closed");
    assert.equal(reconciled.closed.taskState, "recovery_required");
    assert.equal(reconciled.activities[0].effectDisposition, "unknown");
    assert.equal(finalSnapshot.outstandingActivityCount, 0);
    assert.equal(finalSnapshot.unknownEffectDispositionCount, 1);
    assert.equal((await store.read()).tasks[0].state, "recovery_required");
    await restarted.stop();
  } finally {
    await env.cleanup();
  }
});

test("startup does not close an activity attempt whose manifest disagrees with the Task Store", async () => {
  const env = await makeEnvironment();
  try {
    await enqueue(env.stores.get(PROJECT_A), TASK_A1, MANIFEST_A, 0);
    const journal = createTaskAttemptActivityJournal({
      journalPath: path.join(env.directory, "alpha", "attempt-activity.ndjson"),
      projectRef: PROJECT_A,
      clock: () => new Date(NOW)
    });
    await journal.recordAttemptOpened({
      taskRef: TASK_A1,
      manifestDigest: MANIFEST_B,
      attempt: 1,
      workerRef: "worker:wrong-manifest",
      executorArtifactDigest: null,
      capabilityCatalogDigest: null,
      actorRef: "actor:cormia-project-supervisor",
      reasonCode: "SUPERVISOR_TASK_ATTEMPT_OPENED"
    });

    const supervisor = makeSupervisor(env, { attemptActivityJournal: journal });
    await assert.rejects(
      supervisor.start(),
      error => error.code === "PROJECT_SUPERVISOR_STARTUP_RECOVERY_FAILED"
    );

    const attempt = await journal.getAttempt({ taskRef: TASK_A1, attempt: 1 });
    assert.equal(attempt.manifestDigest, MANIFEST_B);
    assert.equal(attempt.status, "open");
    assert.equal(attempt.closed, null);
    assert.equal((await env.stores.get(PROJECT_A).read()).tasks[0].state, "queued");
  } finally {
    await env.cleanup();
  }
});
