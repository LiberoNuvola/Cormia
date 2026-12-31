import test from "node:test";
import assert from "node:assert/strict";

import {
  createProjectRuntime,
  createProjectRuntimeRegistry
} from "./project-runtime-registry.mjs";

const CONTRACT_VERSION = "cormia.plan-proposal/0.1";
const NOW = "2026-11-08T05:30:00.000Z";
const TASK_A = "task:immortal-a";
const TASK_B = "task:project-b";
const PROJECT_A = "project:immortal";
const PROJECT_B = "project:independent-b";
const DIGEST_A = "sha256:" + "a".repeat(64);
const DIGEST_B = "sha256:" + "b".repeat(64);
const ROUTE_A = "sha256:" + "c".repeat(64);
const ROUTE_B = "sha256:" + "d".repeat(64);

function route(taskRef, projectRef, manifestDigest, routeDigest) {
  return {
    schemaVersion: "0.1.0",
    status: "verified",
    taskRef,
    projectRef,
    manifestDigest,
    routeDigest
  };
}

function proposal() {
  return {
    contractVersion: CONTRACT_VERSION,
    steps: [{
      operation: "workspace.list",
      input: {}
    }]
  };
}

function makeRuntime({
  projectRef,
  taskRef,
  manifestDigest,
  planRef,
  dispatches,
  rejectOtherTasks = true,
  maxPlanRecords = 10_000,
  idFactory = undefined,
  attemptActivityJournal = undefined
}) {
  const task = Object.freeze({
    taskId: taskRef,
    manifestDigest,
    requestedOperations: ["workspace.list"],
    expiresAt: null
  });

  const taskAuthorityProvider = {
    async loadVerifiedTask(requestedTaskRef) {
      if (requestedTaskRef !== taskRef && rejectOtherTasks) {
        throw new Error("task not bound to this project runtime");
      }
      if (requestedTaskRef !== taskRef) {
        return Object.freeze({
          taskId: requestedTaskRef,
          manifestDigest,
          requestedOperations: ["workspace.list"],
          expiresAt: null
        });
      }
      return task;
    },
    async revalidateVerifiedTask({ taskRef: requestedTaskRef }) {
      if (requestedTaskRef !== taskRef && rejectOtherTasks) {
        throw new Error("task not bound to this project runtime");
      }
      if (requestedTaskRef !== taskRef) {
        return Object.freeze({
          taskId: requestedTaskRef,
          manifestDigest,
          requestedOperations: ["workspace.list"],
          expiresAt: null
        });
      }
      return task;
    }
  };

  const trustedProjectResolver = {
    async createTaskSession(verifiedTask) {
      if (verifiedTask.taskId !== taskRef ||
          verifiedTask.manifestDigest !== manifestDigest) {
        return { authorized: false, reason: "TASK_PROJECT_BINDING_MISMATCH" };
      }
      return Object.freeze({
        authorized: true,
        taskId: taskRef,
        manifestDigest,
        async authorizeOperation(request) {
          return request.operation === "workspace.list"
            ? { allowed: true, reason: "TEST_HOST_AUTHORIZED", operation: request.operation }
            : { allowed: false, reason: "OPERATION_NOT_IN_TEST_PROFILE" };
        }
      });
    }
  };

  return createProjectRuntime({
    projectRef,
    trustedProjectResolver,
    taskAuthorityProvider,
    resourceAdmissionProvider: {
      async resolveRequirement() { return { required: false }; }
    },
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    operationAdapters: {
      "workspace.list": {
        validateInput(input) { return input; },
        async execute(context) {
          dispatches.push({
            projectRef,
            taskRef: context.taskRef,
            operation: context.operation
          });
          return { executedByProject: projectRef };
        }
      }
    },
    clock: () => new Date(NOW),
    ...(idFactory === undefined ? { idFactory: () => planRef } : { idFactory }),
    maxPlanRecords
  });
}

function makeRegistry({ routeMap, runtimes, resolveRouteOverride, maxPlanBindings = 10_000 } = {}) {
  return createProjectRuntimeRegistry({
    projectRuntimes: runtimes,
    taskRoutingProvider: {
      async resolveVerifiedTaskRoute({ taskRef }) {
        if (resolveRouteOverride) return resolveRouteOverride(taskRef);
        return routeMap.get(taskRef) ?? null;
      }
    },
    maxPlanBindings
  });
}

function makeAttemptActivityJournal(projectRef = PROJECT_A) {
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
    async read() { return { projectRef, revision: 0, lastEventDigest: null, attempts: [] }; },
    async getAttempt() { return null; },
    async listOpenAttempts() { return []; },
    async listOutstandingActivities() { return []; }
  });
}

test("Project Runtime and Registry retain the exact host Attempt Activity Journal binding", () => {
  const journal = makeAttemptActivityJournal(PROJECT_A);
  const runtime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:activity-journal-bound",
    dispatches: [],
    attemptActivityJournal: journal
  });
  const routes = new Map([
    [TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]
  ]);
  const registry = makeRegistry({
    routeMap: routes,
    runtimes: [{ projectRef: PROJECT_A, runtime }]
  });

  assert.equal(runtime.attemptActivityJournal, journal);
  assert.equal(registry.matchesAttemptActivityJournal(PROJECT_A, journal), true);
  assert.equal(registry.matchesAttemptActivityJournal(PROJECT_A, null), false);
  assert.equal(registry.matchesAttemptActivityJournal(PROJECT_A, makeAttemptActivityJournal()), false);
  assert.equal(registry.matchesAttemptActivityJournal(PROJECT_B, journal), false);

  assert.throws(() => makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:wrong-project-journal",
    dispatches: [],
    attemptActivityJournal: makeAttemptActivityJournal(PROJECT_B)
  }), /bound to this Project Runtime/);
});

test("one registry routes tasks to isolated project runtimes without caller-selected project identity", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:immortal-a", dispatches
  });
  const runtimeB = makeRuntime({
    projectRef: PROJECT_B, taskRef: TASK_B, manifestDigest: DIGEST_B,
    planRef: "plan:project-b", dispatches
  });
  const routes = new Map([
    [TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)],
    [TASK_B, route(TASK_B, PROJECT_B, DIGEST_B, ROUTE_B)]
  ]);
  const registry = makeRegistry({
    routeMap: routes,
    runtimes: [
      { projectRef: PROJECT_A, runtime: runtimeA },
      { projectRef: PROJECT_B, runtime: runtimeB }
    ]
  });

  assert.deepEqual(registry.listRegisteredProjects(), [PROJECT_A, PROJECT_B]);

  const planA = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  const planB = await registry.prepareTaskPlan({ taskRef: TASK_B, proposal: proposal() });

  assert.equal(planA.accepted, true);
  assert.equal(planA.projectRef, PROJECT_A);
  assert.equal(planA.manifestDigest, DIGEST_A);
  assert.equal(planB.accepted, true);
  assert.equal(planB.projectRef, PROJECT_B);
  assert.equal(planB.manifestDigest, DIGEST_B);
  assert.deepEqual(dispatches, []);

  const resultA = await registry.executeTaskPlan({
    taskRef: TASK_A, planRef: planA.planRef, expectedPlanDigest: planA.planDigest
  });
  const resultB = await registry.executeTaskPlan({
    taskRef: TASK_B, planRef: planB.planRef, expectedPlanDigest: planB.planDigest
  });

  assert.equal(resultA.executed, true);
  assert.equal(resultA.projectRef, PROJECT_A);
  assert.equal(resultB.executed, true);
  assert.equal(resultB.projectRef, PROJECT_B);
  assert.deepEqual(dispatches, [
    { projectRef: PROJECT_A, taskRef: TASK_A, operation: "workspace.list" },
    { projectRef: PROJECT_B, taskRef: TASK_B, operation: "workspace.list" }
  ]);
});

test("registry rejects execution when the requested attempt differs from the prepared plan", async () => {
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:attempt-bound",
    dispatches
  });
  const routeMap = new Map([
    [TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]
  ]);
  const registry = makeRegistry({
    routeMap,
    runtimes: [{ projectRef: PROJECT_A, runtime }]
  });

  const prepared = await registry.prepareTaskPlan({
    taskRef: TASK_A,
    proposal: proposal(),
    attempt: 1
  });
  assert.equal(prepared.accepted, true);

  const mismatched = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest,
    attempt: 2
  });
  assert.equal(mismatched.executed, false);
  assert.equal(mismatched.reason, "REGISTRY_PLAN_BINDING_MISMATCH");
  assert.deepEqual(dispatches, []);

  const matching = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest,
    attempt: 1
  });
  assert.equal(matching.executed, true);
  assert.equal(dispatches.length, 1);
});

test("registry retains terminal status until the Supervisor supplies durable evidence", async () => {
  let sequence = 0;
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:registry-bounded",
    dispatches,
    maxPlanRecords: 2,
    idFactory: () => "plan:registry-bounded:" + (++sequence)
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime }],
    maxPlanBindings: 2
  });

  const first = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  const second = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);

  const firstResult = await registry.executeTaskPlan({
    taskRef: TASK_A, planRef: first.planRef, expectedPlanDigest: first.planDigest
  });
  assert.equal(firstResult.executed, true);
  assert.equal(registry.getTaskPlanStatus({ taskRef: TASK_A, planRef: first.planRef }).state, "COMPLETED");

  const heldUntilEvidence = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(heldUntilEvidence.accepted, false);
  assert.equal(heldUntilEvidence.reason, "PROJECT_RUNTIME_PLAN_BINDING_CAPACITY_REACHED");
  assert.equal(registry.getTaskPlanStatus({ taskRef: TASK_A, planRef: first.planRef }).state, "COMPLETED");

  const deniedRelease = registry.releaseTaskPlan({
    taskRef: TASK_A,
    planRef: first.planRef,
    expectedPlanDigest: first.planDigest,
    checkpointRef: "checkpoint:missing-evidence",
    effectBoundary: "unknown",
    evidenceRefs: ["evidence:missing"]
  });
  assert.equal(deniedRelease.retired, false);

  const released = registry.releaseTaskPlan({
    taskRef: TASK_A,
    planRef: first.planRef,
    expectedPlanDigest: first.planDigest,
    checkpointRef: "checkpoint:registry-capacity:first",
    effectBoundary: "idempotent_or_reconciled",
    evidenceRefs: ["evidence:registry-capacity:first"]
  });
  assert.equal(released.retired, true);
  assert.equal(registry.getTaskPlanStatus({ taskRef: TASK_A, planRef: first.planRef }), null);

  const third = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(third.accepted, true);
  assert.equal(registry.getTaskPlanStatus({ taskRef: TASK_A, planRef: second.planRef }).state, "READY");

  const secondResult = await registry.executeTaskPlan({
    taskRef: TASK_A, planRef: second.planRef, expectedPlanDigest: second.planDigest
  });
  const thirdResult = await registry.executeTaskPlan({
    taskRef: TASK_A, planRef: third.planRef, expectedPlanDigest: third.planDigest
  });
  assert.equal(secondResult.executed, true);
  assert.equal(thirdResult.executed, true);
});

test("concurrent registry prepares reserve one final slot without creating orphan Broker plans", async () => {
  let sequence = 0;
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:registry-concurrent",
    dispatches,
    maxPlanRecords: 4,
    idFactory: () => "plan:registry-concurrent:" + (++sequence)
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime }],
    maxPlanBindings: 1
  });

  const results = await Promise.all([
    registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() }),
    registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() })
  ]);
  assert.equal(results.filter(result => result.accepted === true).length, 1);
  assert.equal(results.filter(result =>
    result.accepted === false &&
    result.reason === "PROJECT_RUNTIME_PLAN_BINDING_CAPACITY_REACHED"
  ).length, 1);
  assert.equal(sequence, 1);

  const accepted = results.find(result => result.accepted === true);
  assert.equal(runtime.getPlanStatus({
    taskRef: TASK_A,
    planRef: accepted.planRef
  }).state, "READY");
});

test("registry refuses capacity when no terminal binding can be safely retired", async () => {
  let sequence = 0;
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:registry-active",
    dispatches,
    maxPlanRecords: 1,
    idFactory: () => "plan:registry-active:" + (++sequence)
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime }],
    maxPlanBindings: 1
  });
  const ready = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  const rejected = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(ready.accepted, true);
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "PROJECT_RUNTIME_PLAN_BINDING_CAPACITY_REACHED");
  assert.equal(registry.getTaskPlanStatus({ taskRef: TASK_A, planRef: ready.planRef }).state, "READY");
});

test("request cannot nominate a projectRef or add unrecognized routing fields", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:strict", dispatches
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime: runtimeA }]
  });

  const result = await registry.prepareTaskPlan({
    taskRef: TASK_A,
    projectRef: PROJECT_B,
    proposal: proposal()
  });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "REGISTRY_PLAN_COMMAND_INVALID");
  assert.deepEqual(dispatches, []);
});

test("unregistered projects fail closed without invoking any runtime", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:unregistered", dispatches
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_B, route(TASK_B, "project:not-registered", DIGEST_B, ROUTE_B)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime: runtimeA }]
  });

  const result = await registry.prepareTaskPlan({ taskRef: TASK_B, proposal: proposal() });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "PROJECT_RUNTIME_NOT_REGISTERED");
  assert.deepEqual(dispatches, []);
});

test("a route change after PLAN prevents EXECUTE and causes zero dispatches", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:route-change", dispatches
  });
  let currentRoute = route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A);
  const registry = makeRegistry({
    runtimes: [{ projectRef: PROJECT_A, runtime: runtimeA }],
    resolveRouteOverride: async () => currentRoute
  });

  const prepared = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(prepared.accepted, true);
  currentRoute = route(TASK_A, PROJECT_B, DIGEST_A, ROUTE_B);

  const result = await registry.executeTaskPlan({
    taskRef: TASK_A, planRef: prepared.planRef, expectedPlanDigest: prepared.planDigest
  });
  assert.equal(result.executed, false);
  assert.equal(result.reason, "TASK_ROUTE_CHANGED_BEFORE_EXECUTION");
  assert.deepEqual(dispatches, []);
});

test("plan references remain bound to their original task and cannot be replayed for another task", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:task-binding", dispatches
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime: runtimeA }]
  });

  const prepared = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  const result = await registry.executeTaskPlan({
    taskRef: TASK_B, planRef: prepared.planRef, expectedPlanDigest: prepared.planDigest
  });

  assert.equal(result.executed, false);
  assert.equal(result.reason, "REGISTRY_PLAN_BINDING_MISMATCH");
  assert.deepEqual(dispatches, []);
});

test("runtime's project-bound Task Authority rejects a task routed to the wrong project", async () => {
  const dispatches = [];
  const runtimeB = makeRuntime({
    projectRef: PROJECT_B, taskRef: TASK_B, manifestDigest: DIGEST_B,
    planRef: "plan:wrong-runtime", dispatches
  });
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_B, DIGEST_A, ROUTE_B)]]),
    runtimes: [{ projectRef: PROJECT_B, runtime: runtimeB }]
  });

  const result = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "PLAN_PREPARATION_FAILED");
  assert.deepEqual(dispatches, []);
});

test("duplicate project registration is rejected", () => {
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:duplicate", dispatches
  });
  assert.throws(() => createProjectRuntimeRegistry({
    projectRuntimes: [
      { projectRef: PROJECT_A, runtime },
      { projectRef: PROJECT_A, runtime }
    ],
    taskRoutingProvider: { async resolveVerifiedTaskRoute() { return null; } }
  }), /Duplicate Project Runtime registration/);
});

test("unverified or unavailable host task route fails closed", async () => {
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:route-denied", dispatches
  });
  const registry = makeRegistry({
    runtimes: [{ projectRef: PROJECT_A, runtime }],
    resolveRouteOverride: async () => {
      throw new Error("private provider details");
    }
  });

  const result = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "TASK_ROUTE_PROVIDER_FAILED");
  assert.equal(JSON.stringify(result).includes("private provider details"), false);
  assert.deepEqual(dispatches, []);
});

test("project runtime refuses cross-task and malformed execution commands", async () => {
  const dispatches = [];
  const runtime = makeRuntime({
    projectRef: PROJECT_A, taskRef: TASK_A, manifestDigest: DIGEST_A,
    planRef: "plan:runtime-api", dispatches
  });
  const prepared = await runtime.preparePlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(prepared.accepted, true);

  const mismatched = await runtime.executePlan({
    taskRef: TASK_B,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest
  });
  assert.equal(mismatched.executed, false);
  assert.equal(mismatched.reason, "PROJECT_RUNTIME_PLAN_BINDING_MISMATCH");

  const extraField = await runtime.executePlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest,
    projectRef: PROJECT_B
  });
  assert.equal(extraField.executed, false);
  assert.equal(extraField.reason, "PROJECT_RUNTIME_EXECUTE_COMMAND_INVALID");
  assert.deepEqual(dispatches, []);
});


test("task execution fence blocks new Broker calls and drains an operation admitted before the fence", async () => {
  const dispatches = [];
  const baseRuntime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:runtime-fence",
    dispatches
  });
  let releasePreparation;
  let preparationStarted;
  const started = new Promise(resolve => { preparationStarted = resolve; });
  const preparationGate = new Promise(resolve => { releasePreparation = resolve; });
  const runtime = {
    ...baseRuntime,
    async preparePlan(command) {
      preparationStarted();
      await preparationGate;
      return baseRuntime.preparePlan(command);
    }
  };
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime }]
  });

  const preparationPromise = registry.prepareTaskPlan({
    taskRef: TASK_A,
    proposal: proposal(),
    attempt: 1
  });
  await started;
  let fenceSettled = false;
  const fencePromise = registry.acquireTaskExecutionFence({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    attempt: 1,
    timeoutMs: 5_000
  }).then(lease => {
    fenceSettled = true;
    return lease;
  });

  await Promise.resolve();
  assert.equal(fenceSettled, false,
    "fence waits until a previously admitted prepare call drains");
  releasePreparation();

  const prepared = await preparationPromise;
  const lease = await fencePromise;
  assert.equal(prepared.accepted, true);
  assert.equal(lease.quiescent, true);
  assert.equal(lease.projectRef, PROJECT_A);
  assert.equal(lease.taskRef, TASK_A);
  assert.equal(lease.attempt, 1);

  const blockedPrepare = await registry.prepareTaskPlan({
    taskRef: TASK_A,
    proposal: proposal(),
    attempt: 1
  });
  assert.equal(blockedPrepare.accepted, false);
  assert.equal(blockedPrepare.reason, "PROJECT_RUNTIME_TASK_RECOVERY_FENCED");

  const blockedExecute = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest
  });
  assert.equal(blockedExecute.executed, false);
  assert.equal(blockedExecute.reason, "PROJECT_RUNTIME_TASK_RECOVERY_FENCED");
  assert.deepEqual(dispatches, []);

  await lease.release();
  const executed = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest
  });
  assert.equal(executed.executed, true);
  assert.equal(dispatches.length, 1);
});

test("task execution fence quarantines on timeout and can be adopted after admitted operations drain", async () => {
  const dispatches = [];
  const baseRuntime = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:runtime-fence-timeout",
    dispatches
  });
  let releasePreparation;
  let preparationStarted;
  const started = new Promise(resolve => { preparationStarted = resolve; });
  const preparationGate = new Promise(resolve => { releasePreparation = resolve; });
  const runtime = {
    ...baseRuntime,
    async preparePlan(command) {
      preparationStarted();
      await preparationGate;
      return baseRuntime.preparePlan(command);
    }
  };
  const registry = makeRegistry({
    routeMap: new Map([[TASK_A, route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A)]]),
    runtimes: [{ projectRef: PROJECT_A, runtime }]
  });

  const preparationPromise = registry.prepareTaskPlan({
    taskRef: TASK_A,
    proposal: proposal(),
    attempt: 1
  });
  await started;
  await assert.rejects(
    registry.acquireTaskExecutionFence({
      projectRef: PROJECT_A,
      taskRef: TASK_A,
      attempt: 1,
      timeoutMs: 100
    }),
    error => error.code === "PROJECT_RUNTIME_TASK_FENCE_QUARANTINED"
  );

  const blockedDuringQuarantine = await registry.prepareTaskPlan({
    taskRef: TASK_A,
    proposal: proposal(),
    attempt: 1
  });
  assert.equal(blockedDuringQuarantine.accepted, false);
  assert.equal(blockedDuringQuarantine.reason, "PROJECT_RUNTIME_TASK_RECOVERY_FENCED");

  releasePreparation();
  const prepared = await preparationPromise;
  assert.equal(prepared.accepted, true);

  const lease = await registry.acquireTaskExecutionFence({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    attempt: 1,
    timeoutMs: 1_000
  });
  assert.equal(lease.quiescent, true);
  assert.equal(lease.attempt, 1);

  const blockedWhileAdopted = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest
  });
  assert.equal(blockedWhileAdopted.executed, false);
  assert.equal(blockedWhileAdopted.reason, "PROJECT_RUNTIME_TASK_RECOVERY_FENCED");

  await lease.release();
  const executed = await registry.executeTaskPlan({
    taskRef: TASK_A,
    planRef: prepared.planRef,
    expectedPlanDigest: prepared.planDigest
  });
  assert.equal(executed.executed, true);
  assert.equal(dispatches.length, 1);
});


test("a READY plan is discarded when the verified route changes during preparation", async () => {
  const dispatches = [];
  const runtimeA = makeRuntime({
    projectRef: PROJECT_A,
    taskRef: TASK_A,
    manifestDigest: DIGEST_A,
    planRef: "plan:route-change-discard",
    dispatches,
    maxPlanRecords: 1
  });
  let resolveCount = 0;
  const registry = makeRegistry({
    runtimes: [{ projectRef: PROJECT_A, runtime: runtimeA }],
    resolveRouteOverride: async () => {
      resolveCount += 1;
      return resolveCount === 2
        ? route(TASK_A, PROJECT_B, DIGEST_A, ROUTE_B)
        : route(TASK_A, PROJECT_A, DIGEST_A, ROUTE_A);
    }
  });

  const rejected = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "TASK_ROUTE_CHANGED_DURING_PREPARATION");
  assert.equal(rejected.discardedPlanRef, "plan:route-change-discard");
  assert.equal(runtimeA.getPlanStatus({
    taskRef: TASK_A,
    planRef: "plan:route-change-discard"
  }), null);

  const accepted = await registry.prepareTaskPlan({ taskRef: TASK_A, proposal: proposal() });
  assert.equal(accepted.accepted, true,
    "discarding the unbound READY plan releases the broker record capacity");
  assert.deepEqual(dispatches, []);
});
