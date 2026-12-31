import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "../core/model-provider-contract.mjs";
import { PLAN_PROPOSAL_CONTRACT_VERSION } from "../core/plan-execute-capability-broker.mjs";
import { createProjectTaskStore } from "../core/project-task-store.mjs";
import { createImmortalResourceProvider } from "../reference-worker/immortal-resource-provider-composition.mjs";
import { createLocalProjectApplicationComposition } from "./local-project-application-composition.mjs";

const NOW = new Date("2026-12-07T04:00:00.000Z");
const PROJECT_REF = "project:host-root-test";
const TASK_REF = "task:host-root-test:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const ROUTE_DIGEST = "sha256:" + "d".repeat(64);
const PLAN_DIGEST = "sha256:" + "b".repeat(64);
const MODEL_ID = "granite-4.2-8b-Q4_K_M";
const GENERATION_PROFILE = "profile:granite-local-safe-v0.1";
const OFFER_ID = "offer:granite-model-inference";
const RESOURCE_PROVIDER_REF = "resource-provider:local-host";
const CAPABILITY_PROFILE = "profile:model-inference-v0.1";

function descriptor() {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.llama-cpp",
    adapterVersion: "0.1.0",
    providerInstanceRef: "provider:local:granite-primary",
    locality: "local",
    endpointClass: "host_service",
    observedModelId: MODEL_ID,
    inferenceRuntime: { name: "llama.cpp", version: "synthetic-host-root-test" },
    featureHints: ["structured_json"]
  };
}

function offer() {
  return {
    schemaVersion: "0.1.0",
    recordType: "cormia.core.resource-offer",
    offerId: OFFER_ID,
    providerRef: RESOURCE_PROVIDER_REF,
    resourceType: "compute.local.model-inference",
    capabilityProfileRef: CAPABILITY_PROFILE,
    capacity: { quantity: 1, unit: "inference-slot" },
    availability: {
      notBefore: "2026-12-07T03:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    },
    privacyProfileRef: "privacy:loopback-inference-only",
    offerState: "available",
    ownerAccepted: true,
    ownerAcceptanceRef: "acceptance:granite-inference",
    validated: true,
    validationEvidenceRefs: ["evidence:granite-resource-offer"],
    createdAt: "2026-12-07T03:00:00.000Z",
    updatedAt: "2026-12-07T03:00:00.000Z",
    operation: "agent-inference"
  };
}

async function makeHarness({
  invalidRoute = false,
  storeProjectRef = PROJECT_REF,
  modelTaskExecutionRouter,
  attemptActivityJournal
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-host-root-"));
  const calls = {
    health: 0, generate: 0, leases: 0, releases: 0, resourceSnapshots: 0,
    acquiredResourceKinds: [],
    prepared: 0, executed: 0, verified: 0
  };
  const proposal = {
    contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
    steps: [{
      operation: "workspace.read",
      input: { path: "README.md" },
      relativePath: "README.md"
    }]
  };
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("/health")) {
      calls.health += 1;
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    calls.generate += 1;
    const body = JSON.parse(init.body);
    assert.equal(body.model, MODEL_ID);
    return new Response(JSON.stringify({
      id: "chatcmpl:host-root-test",
      model: MODEL_ID,
      choices: [{
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify(proposal) }
      }],
      usage: { prompt_tokens: 9, completion_tokens: 13, total_tokens: 22 }
    }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };

  const taskStore = createProjectTaskStore({
    journalPath: path.join(directory, "project", "tasks.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW),
    idFactory: (() => {
      let sequence = 0;
      return () => "event:host-root-store:" + (++sequence);
    })()
  });

  let currentPlan = null;
  const projectRuntime = Object.freeze({
    contractVersion: "cormia.project-runtime/0.1",
    projectRef: PROJECT_REF,
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    async preparePlan({ taskRef, proposal: planProposal }) {
      calls.prepared += 1;
      assert.equal(taskRef, TASK_REF);
      assert.deepEqual(planProposal, proposal);
      currentPlan = {
        taskRef,
        planRef: "plan:host-root-test",
        planDigest: PLAN_DIGEST,
        stepCount: planProposal.steps.length,
        manifestDigest: MANIFEST_DIGEST
      };
      return { accepted: true, ...currentPlan };
    },
    async executePlan({ taskRef, planRef, expectedPlanDigest }) {
      calls.executed += 1;
      assert.equal(taskRef, TASK_REF);
      assert.equal(planRef, currentPlan.planRef);
      assert.equal(expectedPlanDigest, PLAN_DIGEST);
      return {
        executed: true,
        state: "COMPLETED",
        completedStepCount: currentPlan.stepCount
      };
    },
    getPlanStatus({ taskRef, planRef }) {
      if (!currentPlan || taskRef !== currentPlan.taskRef || planRef !== currentPlan.planRef) return null;
      return { taskRef, planDigest: currentPlan.planDigest, state: "READY" };
    },
    discardPreparedPlan({ taskRef, planRef, expectedPlanDigest }) {
      if (!currentPlan || taskRef !== currentPlan.taskRef ||
          planRef !== currentPlan.planRef || expectedPlanDigest !== currentPlan.planDigest) {
        return { discarded: false, reason: "PLAN_BINDING_MISMATCH" };
      }
      currentPlan = null;
      return { discarded: true, taskRef, planRef, planDigest: expectedPlanDigest };
    },
    async retirePlan() {
      return { retired: true };
    }
  });

  const resourceManager = {
    async snapshot() {
      calls.resourceSnapshots += 1;
      return {
        capturedAt: NOW.toISOString(),
        recommendation: {
          mode: "balanced",
          reason: "synthetic resource manager fixture",
          policy: { maxConcurrentLocalModels: 1 },
          availableMemoryGB: 4,
          cpuUtilizationPct: 12,
          gpuFreeMemoryGB: 3
        }
      };
    },
    acquire(resourceKind) {
      calls.leases += 1;
      calls.acquiredResourceKinds.push(resourceKind);
      return {
        allowed: true,
        leaseId: "resource-manager-lease:host-root-test",
        release() { calls.releases += 1; }
      };
    }
  };
  const hostResourceProvider = createImmortalResourceProvider({
    providerRef: RESOURCE_PROVIDER_REF,
    offers: [offer()],
    resourceManager,
    leaseTtlMs: 30_000,
    clock: () => new Date(NOW),
    idFactory: () => "lease:host-root-test"
  });

  const taskRoutingProvider = {
    async resolveVerifiedTaskRoute({ taskRef }) {
      if (invalidRoute || taskRef !== TASK_REF) return null;
      return {
        schemaVersion: "0.1.0",
        status: "verified",
        taskRef,
        projectRef: PROJECT_REF,
        manifestDigest: MANIFEST_DIGEST,
        routeDigest: ROUTE_DIGEST
      };
    }
  };
  const resultVerifier = {
    async verifyTaskResult(input) {
      calls.verified += 1;
      assert.equal(input.projectRef, PROJECT_REF);
      assert.equal(input.task.taskRef, TASK_REF);
      assert.equal(input.attempt, 1);
      assert.equal(input.generated.providerInstanceRef, descriptor().providerInstanceRef);
      assert.equal(input.plan.stepCount, 1);
      assert.equal(input.execution.state, "COMPLETED");
      return { verified: true, evidenceRefs: ["evidence:host-root-test:" + TASK_REF] };
    }
  };

  const applicationOptions = {
    projectRuntimes: [{ projectRef: PROJECT_REF, runtime: projectRuntime }],
    projectStores: [{ projectRef: storeProjectRef, taskStore, maxConcurrency: 1 }],
    taskRoutingProvider,
    supervisorLockPath: path.join(directory, "supervisor.lock"),
    supervisorOptions: {
      actorRef: "actor:host-root-test",
      maxGlobalConcurrency: 1,
      workerRefFactory: () => "worker:host-root-test",
      eventIdFactory: (() => {
        let sequence = 0;
        return () => "event:host-root-supervisor:" + (++sequence);
      })()
    },
    clock: () => new Date(NOW)
  };

  if (modelTaskExecutionRouter !== undefined) {
    applicationOptions.modelTaskExecutionRouter = modelTaskExecutionRouter;
  } else {
    Object.assign(applicationOptions, {
      llamaCpp: {
        baseUrl: "http://127.0.0.1:18080/v1",
        modelId: MODEL_ID,
        generationProfileRef: GENERATION_PROFILE,
        descriptor: descriptor(),
        maxOutputTokens: 256,
        temperature: 0.1,
        enableThinking: false,
        fetchImpl
      },
      resourceProvider: hostResourceProvider,
      inferenceBinding: {
        resourceOfferId: OFFER_ID,
        capabilityProfileRef: CAPABILITY_PROFILE,
        requestedCapacity: { quantity: 1, unit: "inference-slot" }
      },
      taskContextProvider: {
        async resolveVerifiedPlanningContext({ taskRef, projectRef }) {
          return {
            taskRef, projectRef, manifestDigest: MANIFEST_DIGEST,
            requestedOperations: ["workspace.read"]
          };
        }
      },
      resultVerifier,
      plannerOptions: { deadlineMs: 10_000 }
    });
  }

  const composition = createLocalProjectApplicationComposition(applicationOptions);

  return {
    directory, taskStore, composition, calls,
    async cleanup() {
      await composition.supervisor.stop().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  };
}

async function enqueue(harness) {
  return harness.taskStore.enqueue({
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    goal: "Read README.md and produce a verified, bounded observation.",
    sourceRef: "source:operator",
    maxAttempts: 2,
    dependsOn: [],
    expectedRevision: 0,
    actorRef: "actor:operator",
    reasonCode: "operator_requested"
  });
}

function fakeAttemptActivityJournal(projectRef = PROJECT_REF) {
  const calls = [];
  const record = kind => async command => {
    calls.push({ kind, command });
    return { appended: true };
  };
  return Object.freeze({
    contractVersion: "cormia.task-attempt-activity-journal/0.1",
    projectRef,
    calls,
    recordAttemptOpened: record("attempt_opened"),
    recordAttemptInterrupted: record("attempt_interrupted"),
    recordAttemptClosed: record("attempt_closed"),
    recordInvocationIntent: record("capability_invocation_intended"),
    recordInvocationDispatched: record("capability_invocation_dispatched"),
    recordInvocationSettled: record("capability_invocation_settled"),
    recordActivityReconciliation: record("activity_reconciled"),
    async read() {
      return { projectRef, revision: 0, lastEventDigest: null, attempts: [] };
    },
    async getAttempt() { return null; },
    async listOpenAttempts() { return []; },
    async listOutstandingActivities() { return []; }
  });
}

test("outer host composition wires durable Task Store → Supervisor → Runtime Registry → local Model Task Executor", async () => {
  const harness = await makeHarness();
  try {
    assert.equal(harness.composition.contractVersion, "cormia.local-project-application-composition/0.1");
    assert.deepEqual(harness.composition.runtimeRegistry.listRegisteredProjects(), [PROJECT_REF]);
    assert.equal(typeof harness.composition.supervisor.start, "function");
    assert.equal(typeof harness.composition.modelTaskComposition.taskExecutor.executeTask, "function");
    assert.equal(harness.calls.health, 0);
    assert.equal(harness.calls.generate, 0);
    assert.equal(harness.calls.leases, 0);

    const created = await enqueue(harness);
    assert.equal(created.task.state, "queued");
    const started = await harness.composition.supervisor.start();
    assert.equal(started.started, true);
    const cycle = await harness.composition.supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 1);
    assert.equal(cycle.results[0].state, "completed");

    const snapshot = await harness.taskStore.read();
    assert.equal(snapshot.tasks[0].state, "completed");
    assert.deepEqual(snapshot.tasks[0].evidenceRefs, ["evidence:host-root-test:" + TASK_REF]);
    assert.equal(harness.calls.health, 1);
    assert.equal(harness.calls.generate, 1);
    assert.equal(harness.calls.leases, 1);
    assert.equal(harness.calls.releases, 1);
    assert.equal(harness.calls.resourceSnapshots, 1);
    assert.deepEqual(harness.calls.acquiredResourceKinds, ["model-inference"]);
    assert.equal(harness.calls.prepared, 1);
    assert.equal(harness.calls.executed, 1);
    assert.equal(harness.calls.verified, 1);
    await harness.composition.supervisor.stop();
  } finally {
    await harness.cleanup();
  }
});



test("outer composition wires the exact host Attempt Activity Journal and records Supervisor plus Broker lifecycle", async () => {
  const journal = fakeAttemptActivityJournal(PROJECT_REF);
  const harness = await makeHarness({ attemptActivityJournal: journal });
  try {
    assert.equal(
      harness.composition.runtimeRegistry.matchesAttemptActivityJournal(PROJECT_REF, journal),
      true
    );
    await enqueue(harness);
    await harness.composition.supervisor.start();
    const cycle = await harness.composition.supervisor.runCycle();
    assert.equal(cycle.results[0].state, "completed");
    assert.deepEqual(journal.calls.map(item => item.kind), [
      "attempt_opened",
      "capability_invocation_intended",
      "capability_invocation_dispatched",
      "capability_invocation_settled",
      "activity_reconciled",
      "attempt_closed"
    ]);
    assert.deepEqual(journal.calls[0].command, {
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      attempt: 1,
      workerRef: "worker:host-root-test",
      executorArtifactDigest: null,
      capabilityCatalogDigest: null,
      actorRef: "actor:host-root-test",
      reasonCode: "SUPERVISOR_TASK_ATTEMPT_OPENED"
    });
    const intent = journal.calls[1].command;
    assert.equal(intent.taskRef, TASK_REF);
    assert.equal(intent.manifestDigest, MANIFEST_DIGEST);
    assert.equal(intent.attempt, 1);
    assert.equal(intent.stepRef, "step:1");
    assert.equal(intent.operation, "workspace.read");
    assert.equal(intent.effectClass, "read_observation");
    assert.match(intent.activityRef, /^activity:/);
    assert.equal(journal.calls[2].command.activityRef, intent.activityRef);
    assert.equal(journal.calls[3].command.activityRef, intent.activityRef);
    assert.equal(journal.calls[3].command.invocationOutcome, "returned");
    assert.equal(journal.calls[4].command.activityRef, intent.activityRef);
    assert.equal(journal.calls[4].command.effectDisposition, "unknown");
    const closed = journal.calls[5].command;
    assert.equal(closed.taskRef, TASK_REF);
    assert.equal(closed.attempt, 1);
    assert.equal(closed.taskState, "completed");
    assert.equal(Number.isSafeInteger(closed.taskStoreRevision), true);
    assert.match(closed.taskStoreEventDigest, /^sha256:[a-f0-9]{64}$/);
    await harness.composition.supervisor.stop();
  } finally {
    await harness.cleanup();
  }
});

test("outer composition binds Docker recovery from each Project Runtime composition into its matching Task Store", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-host-docker-recovery-binding-"));
  const taskStore = createProjectTaskStore({
    journalPath: path.join(directory, "tasks.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW)
  });
  const recoveryCalls = [];
  let application;
  try {
    await taskStore.enqueue({
      expectedRevision: 0,
      actorRef: "actor:operator",
      reasonCode: "operator_requested",
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      goal: "Recover an interrupted Docker-backed task.",
      sourceRef: "source:operator",
      maxAttempts: 2,
      dependsOn: []
    });
    await taskStore.claim({
      expectedRevision: 1,
      actorRef: "actor:supervisor",
      reasonCode: "supervisor_claimed",
      taskRef: TASK_REF,
      workerRef: "worker:crashed-before-recovery"
    });

    const runtime = Object.freeze({
      contractVersion: "cormia.project-runtime/0.1",
      projectRef: PROJECT_REF,
      async preparePlan() { throw new Error("No task plan should be prepared during startup recovery."); },
      async executePlan() { throw new Error("No task plan should execute during startup recovery."); },
      getPlanStatus() { return null; },
      discardPreparedPlan() {
        return { discarded: false, reason: "FIXTURE_HAS_NO_PREPARED_PLAN" };
      },
      async retirePlan() { return { retired: true }; }
    });
    const dockerExecutionRecovery = Object.freeze({
      contractVersion: "cormia.docker-task-execution-recovery/0.1",
      projectRef: PROJECT_REF,
      async reconcileTaskExecutions(command) {
        recoveryCalls.push(command);
        return {
          projectRef: PROJECT_REF,
          taskRef: command.taskRef,
          attempt: command.attempt,
          reconciledCount: 1,
          results: [{
            executionRef: "execution:host-root-docker-recovery",
            quiescent: true,
            outcomeKnown: false,
            classification: "blocked",
            reasonCode: "DOCKER_EXECUTION_STOPPED_WITHOUT_TEST_RESULT"
          }]
        };
      }
    });

    application = createLocalProjectApplicationComposition({
      projectRuntimes: [{
        projectRef: PROJECT_REF,
        runtime,
        dockerExecutionRecovery
      }],
      // The recovery port is intentionally omitted here. The composition root
      // must bind it by projectRef rather than requiring duplicated wiring.
      projectStores: [{
        projectRef: PROJECT_REF,
        taskStore
      }],
      taskRoutingProvider: {
        async resolveVerifiedTaskRoute() { return null; }
      },
      supervisorLockPath: path.join(directory, "supervisor.lock"),
      modelTaskExecutionRouter: {
        async executeTask() {
          throw new Error("The executor must not run while reconciling startup recovery.");
        }
      },
      supervisorOptions: { maxGlobalConcurrency: 1 },
      clock: () => new Date(NOW)
    });

    await application.supervisor.start();
    assert.deepEqual(recoveryCalls, [{ taskRef: TASK_REF, attempt: 1 }]);
    const snapshot = await taskStore.read();
    assert.equal(snapshot.tasks[0].state, "recovery_required");
    assert.equal(snapshot.tasks[0].attempt, 1);
    await application.supervisor.stop();
  } finally {
    await application?.supervisor.stop().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

test("injects the model-neutral task Router into the Supervisor without constructing a single-provider composition", async () => {
  const routed = [];
  const router = {
    contractVersion: "cormia.host-model-task-execution-router/0.1",
    async executeTask(context) {
      routed.push({
        projectRef: context.projectRef,
        taskRef: context.task.taskRef,
        attempt: context.attempt
      });
      await context.checkpoint({
        checkpointRef: "checkpoint:model-selection:host-root",
        effectBoundary: "no_external_effects",
        evidenceRefs: ["evidence:model-selection:host-root"],
        reasonCode: "model_provider_selected_before_inference"
      });
      return {
        state: "completed",
        evidenceRefs: ["evidence:router-result:host-root"]
      };
    }
  };
  const harness = await makeHarness({ modelTaskExecutionRouter: router });
  try {
    assert.equal(harness.composition.modelTaskComposition, null);
    assert.equal(harness.composition.modelTaskExecutionRouter, router);
    await enqueue(harness);
    await harness.composition.supervisor.start();
    const cycle = await harness.composition.supervisor.runCycle();
    assert.equal(cycle.results[0].state, "completed");
    assert.deepEqual(routed, [{
      projectRef: PROJECT_REF,
      taskRef: TASK_REF,
      attempt: 1
    }]);
    const snapshot = await harness.taskStore.read();
    assert.equal(snapshot.tasks[0].state, "completed");
    assert.deepEqual(snapshot.tasks[0].evidenceRefs, [
      "evidence:model-selection:host-root",
      "evidence:router-result:host-root"
    ]);
    assert.equal(harness.calls.health, 0);
    assert.equal(harness.calls.generate, 0);
    assert.equal(harness.calls.leases, 0);
    assert.equal(harness.calls.prepared, 0);
    assert.equal(harness.calls.executed, 0);
    assert.equal(harness.calls.verified, 0);
    await harness.composition.supervisor.stop();
  } finally {
    await harness.cleanup();
  }
});

test("fails before composition when Project Runtime and Task Store project sets differ", async () => {
  const harness = await makeHarness();
  try {
    assert.throws(
      () => createLocalProjectApplicationComposition({
        projectRuntimes: [{ projectRef: PROJECT_REF, runtime: {} }],
        projectStores: [{ projectRef: "project:wrong-registration", taskStore: harness.taskStore }],
        taskRoutingProvider: { async resolveVerifiedTaskRoute() { return null; } },
        supervisorLockPath: path.join(harness.directory, "supervisor.lock"),
        llamaCpp: {},
        localResourceProvider: {},
        inferenceBinding: {},
        taskContextProvider: {},
        resultVerifier: {}
      }),
      /exact same unique projectRefs/
    );
  } finally {
    await harness.cleanup();
  }
});

test("unverified task routing blocks the Supervisor before model health or inference", async () => {
  const harness = await makeHarness({ invalidRoute: true });
  try {
    await enqueue(harness);
    await harness.composition.supervisor.start();
    const cycle = await harness.composition.supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 0);
    assert.equal((await harness.taskStore.read()).tasks[0].state, "queued");
    assert.equal(harness.calls.health, 0);
    assert.equal(harness.calls.generate, 0);
    assert.equal(harness.calls.leases, 0);
  } finally {
    await harness.cleanup();
  }
});

test("rejects undeclared outer host configuration instead of ignoring it", () => {
  assert.throws(
    () => createLocalProjectApplicationComposition({
      projectRuntimes: [], projectStores: [], taskRoutingProvider: null,
      supervisorLockPath: "/tmp/cormia/supervisor.lock",
      llamaCpp: {}, localResourceProvider: {}, inferenceBinding: {},
      taskContextProvider: {}, resultVerifier: {}, fallbackProvider: "cloud"
    }),
    /applicationComposition contains an unsupported field/
  );
});
