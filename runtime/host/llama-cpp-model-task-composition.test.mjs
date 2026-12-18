import test from "node:test";
import assert from "node:assert/strict";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "../core/model-provider-contract.mjs";
import { PLAN_PROPOSAL_CONTRACT_VERSION } from "../core/plan-execute-capability-broker.mjs";
import { createLlamaCppHostModelTaskComposition } from "./llama-cpp-model-task-composition.mjs";

const NOW = new Date();
const MODEL_ID = "granite-4.2-8b-Q4_K_M";
const GENERATION_PROFILE = "profile:granite-local-safe-v0.1";
const OFFER_ID = "offer:granite-model-inference";
const RESOURCE_PROVIDER_REF = "resource-provider:local-host";
const CAPABILITY_PROFILE = "profile:model-inference-v0.1";
const PROJECT_REF = "project:composition-test";
const TASK_REF = "task:composition-test:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);

function descriptor(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.llama-cpp",
    adapterVersion: "0.1.0",
    providerInstanceRef: "provider:local:granite-primary",
    locality: "local",
    endpointClass: "host_service",
    observedModelId: MODEL_ID,
    inferenceRuntime: { name: "llama.cpp", version: "test-build" },
    featureHints: ["structured_json"],
    ...overrides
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
      notBefore: new Date(NOW.getTime() - 60_000).toISOString(),
      expiresAt: new Date(NOW.getTime() + 60 * 60_000).toISOString()
    },
    privacyProfileRef: "privacy:loopback-inference-only",
    offerState: "available",
    ownerAccepted: true,
    ownerAcceptanceRef: "acceptance:granite-inference",
    validated: true,
    validationEvidenceRefs: ["evidence:granite-resource-offer"],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    operation: "agent-inference"
  };
}

function makeComposition({
  denyResource = false,
  providerDescriptor = descriptor(),
  onRequest = () => {},
  onRelease = () => {},
  onResourceOperation = () => {}
} = {}) {
  const fetchCalls = { health: 0, generate: 0 };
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
      fetchCalls.health += 1;
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    fetchCalls.generate += 1;
    const body = JSON.parse(init.body);
    onRequest(body);
    return new Response(JSON.stringify({
      id: "chatcmpl:composition-test",
      model: MODEL_ID,
      choices: [{
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify(proposal) }
      }],
      usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 }
    }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };

  const composition = createLlamaCppHostModelTaskComposition({
    llamaCpp: {
      baseUrl: "http://127.0.0.1:18080/v1",
      modelId: MODEL_ID,
      generationProfileRef: GENERATION_PROFILE,
      descriptor: providerDescriptor,
      maxOutputTokens: 256,
      temperature: 0.1,
      enableThinking: false,
      fetchImpl
    },
    localResourceProvider: {
      providerRef: RESOURCE_PROVIDER_REF,
      offers: [offer()],
      executeWithLocalLease: async ({ operation, run }) => {
        onResourceOperation(operation);
        if (denyResource) return { allowed: false, reason: "host-resource-denied" };
        try {
          const result = await run({
            resourceKind: "model-inference",
            resource: { mode: "balanced" }
          });
          return { allowed: true, result, resource: { mode: "balanced" } };
        } finally {
          onRelease();
        }
      },
      leaseTtlMs: 30_000,
      idFactory: () => "lease:composition-test"
    },
    inferenceBinding: {
      resourceOfferId: OFFER_ID,
      capabilityProfileRef: CAPABILITY_PROFILE,
      requestedCapacity: { quantity: 1, unit: "inference-slot" }
    },
    taskContextProvider: {
      async resolveVerifiedPlanningContext({ taskRef, projectRef }) {
        assert.equal(taskRef, TASK_REF);
        assert.equal(projectRef, PROJECT_REF);
        return {
          taskRef, projectRef, manifestDigest: MANIFEST_DIGEST,
          requestedOperations: ["workspace.read"]
        };
      }
    },
    resultVerifier: {
      async verifyTaskResult(input) {
        assert.equal(input.projectRef, PROJECT_REF);
        assert.equal(input.task.taskRef, TASK_REF);
        assert.equal(input.generated.providerInstanceRef, providerDescriptor.providerInstanceRef);
        assert.equal(input.plan.stepCount, 1);
        assert.equal(input.execution.state, "COMPLETED");
        return { verified: true, evidenceRefs: ["evidence:composition-test:result"] };
      }
    },
    plannerOptions: {
      deadlineMs: 10_000,
      idFactory: () => "request:composition-test"
    },
    clock: () => new Date(NOW)
  });
  return { composition, fetchCalls };
}

function task() {
  return {
    taskRef: TASK_REF,
    projectRef: PROJECT_REF,
    manifestDigest: MANIFEST_DIGEST,
    goal: "Read the project README and produce a bounded proposal.",
    attempt: 1,
    sourceRef: "source:composition-test"
  };
}

test("composes llama.cpp → generic Resource Provider → Gateway → Planner → verified taskExecutor", async () => {
  const calls = { releases: 0, operations: [], requests: [] };
  const { composition, fetchCalls } = makeComposition({
    onRequest: body => calls.requests.push(body),
    onRelease: () => { calls.releases += 1; },
    onResourceOperation: operation => calls.operations.push(operation)
  });

  assert.equal(composition.contractVersion, "cormia.host-model-task-composition/0.1");
  assert.equal(typeof composition.taskExecutor.executeTask, "function");
  assert.deepEqual(await composition.modelProvider.describe(), descriptor());

  let preparedProposal;
  let checkpointCount = 0;
  let executeCalls = 0;
  const result = await composition.taskExecutor.executeTask({
    projectRef: PROJECT_REF,
    task: task(),
    attempt: 1,
    async preparePlan(proposal) {
      preparedProposal = proposal;
      return {
        accepted: true,
        planRef: "plan:composition-test",
        planDigest: "sha256:" + "b".repeat(64),
        stepCount: 1
      };
    },
    async executePlan(planRef, expectedPlanDigest) {
      executeCalls += 1;
      assert.equal(planRef, "plan:composition-test");
      assert.equal(expectedPlanDigest, "sha256:" + "b".repeat(64));
      return {
        executed: true, state: "COMPLETED",
        completedStepCount: 1, dispatchedStepCount: 1
      };
    },
    async checkpoint() { checkpointCount += 1; }
  });

  assert.deepEqual(preparedProposal.steps[0], {
    operation: "workspace.read",
    input: { path: "README.md" },
    relativePath: "README.md"
  });
  assert.deepEqual(result, {
    state: "completed",
    evidenceRefs: ["evidence:composition-test:result"]
  });
  assert.equal(fetchCalls.health, 1);
  assert.equal(fetchCalls.generate, 1);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.requests[0].model, MODEL_ID);
  assert.equal(calls.requests[0].max_tokens, 256);
  assert.deepEqual(calls.operations, ["agent-inference"]);
  assert.equal(calls.releases, 1);
  assert.equal(checkpointCount, 1);
  assert.equal(executeCalls, 1);
});

test("resource admission denial blocks inference and the task executor reports a blocked attempt", async () => {
  const calls = { releases: 0, operations: [] };
  const { composition, fetchCalls } = makeComposition({
    denyResource: true,
    onRelease: () => { calls.releases += 1; },
    onResourceOperation: operation => calls.operations.push(operation)
  });
  const result = await composition.taskExecutor.executeTask({
    projectRef: PROJECT_REF,
    task: task(),
    attempt: 1,
    async preparePlan() { throw new Error("plan must not be prepared"); },
    async executePlan() { throw new Error("plan must not be executed"); },
    async checkpoint() { throw new Error("checkpoint must not be written"); }
  });
  assert.equal(result.state, "blocked");
  assert.equal(result.reasonCode, "provider_resource_exhausted");
  assert.equal(fetchCalls.health, 1);
  assert.equal(fetchCalls.generate, 0);
  assert.deepEqual(calls.operations, ["agent-inference"]);
  assert.equal(calls.releases, 0);
});

test("rejects a non-local configured adapter before composition is returned", () => {
  assert.throws(() => makeComposition({
    providerDescriptor: descriptor({
      locality: "remote", endpointClass: "configured_remote"
    })
  }), /local descriptors only/);
});

test("rejects unsupported host configuration fields instead of silently ignoring them", () => {
  assert.throws(() => createLlamaCppHostModelTaskComposition({
    llamaCpp: {
      baseUrl: "http://127.0.0.1:18080/v1",
      modelId: MODEL_ID,
      generationProfileRef: GENERATION_PROFILE,
      descriptor: descriptor(),
      fallbackProvider: "cloud"
    }
  }), /llamaCpp contains an unsupported field/);
});

test("rejects a generation profile mismatch before asking for a Resource Offer", async () => {
  let resourceOperations = 0;
  const { composition } = makeComposition({
    onResourceOperation: () => { resourceOperations += 1; }
  });
  await assert.rejects(() => composition.modelProvider.generate({
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    requestRef: "request:wrong-profile",
    taskRef: TASK_REF,
    attemptRef: "attempt:wrong-profile",
    purpose: "plan",
    input: [{ kind: "text", text: "No generation should be attempted." }],
    outputContract: { format: "json" },
    generationProfileRef: "profile:unconfigured",
    deadlineAt: "2026-12-07T04:01:00.000Z"
  }), error => error?.code === "request_unsupported");
  assert.equal(resourceOperations, 0);
});
