import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "../core/model-provider-contract.mjs";
import { PLAN_PROPOSAL_CONTRACT_VERSION } from "../core/plan-execute-capability-broker.mjs";
import { createColibriModelProvider } from "../core/colibri-model-provider.mjs";
import { createProjectTaskStore } from "../core/project-task-store.mjs";
import { createImmortalResourceProvider } from "../reference-worker/immortal-resource-provider-composition.mjs";
import { createLocalProjectApplicationComposition } from "./local-project-application-composition.mjs";

const NOW = new Date("2026-12-18T07:00:00.000Z");
const PROJECT_REF = "project:colibri-integration-test";
const TASK_REF = "task:colibri-integration-test:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const ROUTE_DIGEST = "sha256:" + "d".repeat(64);
const MODEL_ID = "glm-5.2-colibri";
const GENERATION_PROFILE = "profile:colibri-local-safe-v0.1";
const PROVIDER_INSTANCE_REF = "provider:local:colibri-primary";
const OFFER_ID = "offer:colibri-model-inference";
const RESOURCE_PROVIDER_REF = "resource-provider:local-host";
const CAPABILITY_PROFILE = "profile:colibri-model-inference-v0.1";

function response(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function providerDescriptor() {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.colibri",
    adapterVersion: "0.1.0",
    providerInstanceRef: PROVIDER_INSTANCE_REF,
    locality: "local",
    endpointClass: "host_service",
    observedModelId: MODEL_ID,
    inferenceRuntime: { name: "Colibri", version: "2.1.0" },
    featureHints: []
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
      notBefore: "2026-12-18T06:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z"
    },
    privacyProfileRef: "privacy:loopback-inference-only",
    offerState: "available",
    ownerAccepted: true,
    ownerAcceptanceRef: "acceptance:colibri-inference",
    validated: true,
    validationEvidenceRefs: ["evidence:colibri-resource-offer"],
    createdAt: "2026-12-18T06:00:00.000Z",
    updatedAt: "2026-12-18T06:00:00.000Z",
    operation: "agent-inference"
  };
}

test("Colibri ModelProvider runs through the common Task Store → Supervisor → Gateway → Planner → verifier path", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-colibri-root-"));
  const calls = {
    modelList: 0,
    generate: 0,
    snapshots: 0,
    acquired: 0,
    released: 0,
    prepared: 0,
    executed: 0,
    verified: 0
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
    if (url.endsWith("/models")) {
      calls.modelList += 1;
      return response({ object: "list", data: [{ id: MODEL_ID }] });
    }
    assert.equal(url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.equal(body.model, MODEL_ID);
    assert.equal(body.stream, false);
    calls.generate += 1;
    return response({
      id: "chatcmpl:colibri-e2e",
      model: MODEL_ID,
      choices: [{
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify(proposal) }
      }],
      usage: { prompt_tokens: 20, completion_tokens: 17, total_tokens: 37 }
    });
  };

  const taskStore = createProjectTaskStore({
    journalPath: path.join(directory, "project", "tasks.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW),
    idFactory: (() => {
      let sequence = 0;
      return () => "event:colibri-store:" + (++sequence);
    })()
  });

  let acceptedPlan = null;
  const projectRuntime = Object.freeze({
    contractVersion: "cormia.project-runtime/0.1",
    projectRef: PROJECT_REF,
    async preparePlan({ taskRef, proposal: planProposal }) {
      calls.prepared += 1;
      assert.equal(taskRef, TASK_REF);
      assert.deepEqual(planProposal, proposal);
      acceptedPlan = {
        taskRef,
        planRef: "plan:colibri-integration",
        planDigest: "sha256:" + "b".repeat(64),
        stepCount: planProposal.steps.length,
        manifestDigest: MANIFEST_DIGEST
      };
      return { accepted: true, ...acceptedPlan };
    },
    async executePlan({ taskRef, planRef, expectedPlanDigest }) {
      calls.executed += 1;
      assert.equal(taskRef, TASK_REF);
      assert.equal(planRef, acceptedPlan.planRef);
      assert.equal(expectedPlanDigest, acceptedPlan.planDigest);
      return {
        executed: true,
        state: "COMPLETED",
        completedStepCount: acceptedPlan.stepCount
      };
    },
    getPlanStatus({ taskRef, planRef }) {
      if (!acceptedPlan || taskRef !== acceptedPlan.taskRef || planRef !== acceptedPlan.planRef) return null;
      return { taskRef, planDigest: acceptedPlan.planDigest, state: "READY" };
    }
  });

  const resourceManager = {
    async snapshot() {
      calls.snapshots += 1;
      return {
        capturedAt: NOW.toISOString(),
        recommendation: {
          mode: "balanced",
          reason: "synthetic Colibri integration fixture",
          policy: { maxConcurrentLocalModels: 1 },
          availableMemoryGB: 8,
          cpuUtilizationPct: 10,
          gpuFreeMemoryGB: 4
        }
      };
    },
    acquire(resourceKind) {
      assert.equal(resourceKind, "model-inference");
      calls.acquired += 1;
      return {
        allowed: true,
        leaseId: "resource-manager-lease:colibri-test",
        release() { calls.released += 1; }
      };
    }
  };
  const hostResourceProvider = createImmortalResourceProvider({
    providerRef: RESOURCE_PROVIDER_REF,
    offers: [offer()],
    resourceManager,
    leaseTtlMs: 30_000,
    clock: () => new Date(NOW),
    idFactory: () => "lease:colibri-test"
  });

  const taskRoutingProvider = {
    async resolveVerifiedTaskRoute({ taskRef }) {
      if (taskRef !== TASK_REF) return null;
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
      assert.equal(input.generated.providerInstanceRef, PROVIDER_INSTANCE_REF);
      assert.equal(input.plan.stepCount, 1);
      assert.equal(input.execution.state, "COMPLETED");
      return { verified: true, evidenceRefs: ["evidence:colibri-integration:" + TASK_REF] };
    }
  };

  const provider = createColibriModelProvider({
    baseUrl: "http://127.0.0.1:8000/v1",
    modelId: MODEL_ID,
    generationProfileRef: GENERATION_PROFILE,
    descriptor: providerDescriptor(),
    requestTimeoutMs: 10_000,
    maxOutputTokens: 256,
    temperature: 0.1,
    fetchImpl,
    clock: () => new Date(NOW)
  });
  const composition = createLocalProjectApplicationComposition({
    projectRuntimes: [{ projectRef: PROJECT_REF, runtime: projectRuntime }],
    projectStores: [{ projectRef: PROJECT_REF, taskStore, maxConcurrency: 1 }],
    taskRoutingProvider,
    supervisorLockPath: path.join(directory, "supervisor.lock"),
    modelProvider: provider,
    generationProfileRef: GENERATION_PROFILE,
    resourceProvider: hostResourceProvider,
    inferenceBinding: {
      resourceOfferId: OFFER_ID,
      capabilityProfileRef: CAPABILITY_PROFILE,
      requestedCapacity: { quantity: 1, unit: "inference-slot" }
    },
    taskContextProvider: {
      async resolveVerifiedPlanningContext({ taskRef, projectRef }) {
        return {
          taskRef,
          projectRef,
          manifestDigest: MANIFEST_DIGEST,
          requestedOperations: ["workspace.read"]
        };
      }
    },
    resultVerifier,
    plannerOptions: { deadlineMs: 10_000, idFactory: () => "request:colibri-e2e" },
    supervisorOptions: {
      actorRef: "actor:colibri-e2e",
      maxGlobalConcurrency: 1,
      workerRefFactory: () => "worker:colibri-e2e",
      eventIdFactory: (() => {
        let sequence = 0;
        return () => "event:colibri-supervisor:" + (++sequence);
      })()
    },
    clock: () => new Date(NOW)
  });

  try {
    await taskStore.enqueue({
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      goal: "Read README.md and return a bounded proposal.",
      sourceRef: "source:operator",
      maxAttempts: 1,
      dependsOn: [],
      expectedRevision: 0,
      actorRef: "actor:operator",
      reasonCode: "operator_requested"
    });

    assert.equal((await composition.supervisor.start()).started, true);
    const cycle = await composition.supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 1);
    assert.equal(cycle.results[0].state, "completed");

    const persisted = await taskStore.read();
    assert.equal(persisted.tasks[0].state, "completed");
    assert.deepEqual(persisted.tasks[0].evidenceRefs, ["evidence:colibri-integration:" + TASK_REF]);
    assert.deepEqual(calls, {
      modelList: 1,
      generate: 1,
      snapshots: 1,
      acquired: 1,
      released: 1,
      prepared: 1,
      executed: 1,
      verified: 1
    });
  } finally {
    await composition.supervisor.stop().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});
