import test from "node:test";
import assert from "node:assert/strict";

import { createLocalResourceProvider } from "../core/local-resource-provider.mjs";
import { MODEL_PROVIDER_CONTRACT_VERSION } from "../core/model-provider-contract.mjs";
import {
  createHostModelProviderGateway,
  HostModelProviderGatewayError
} from "./model-provider-gateway.mjs";

const NOW = "2026-12-07T03:30:00.000Z";
const GENERATION_PROFILE = "profile:local-model-inference-v0.1";
const OFFER_ID = "offer:local-model-inference";
const RESOURCE_PROVIDER_REF = "resource-provider:gateway-test";
const CAPABILITY_PROFILE = "profile:local-inference-capacity";

function makeDescriptor(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.synthetic",
    adapterVersion: "0.1.0",
    providerInstanceRef: "provider:synthetic:gateway-test",
    locality: "local",
    endpointClass: "host_service",
    observedModelId: "synthetic-model-v1",
    inferenceRuntime: { name: "synthetic-test-runtime" },
    featureHints: ["structured_json"],
    ...overrides
  };
}

function makeRequest(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    requestRef: "request:gateway-test:1",
    taskRef: "task:gateway-test:1",
    attemptRef: "attempt:gateway-test:1",
    purpose: "plan",
    input: [{ kind: "text", text: "Produce one bounded test proposal." }],
    outputContract: { format: "json", schemaRef: "cormia.plan-proposal/0.1" },
    generationProfileRef: GENERATION_PROFILE,
    deadlineAt: "2026-12-07T04:00:00.000Z",
    ...overrides
  };
}

function makeResponse(request, descriptor, overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    requestRef: request.requestRef,
    providerRequestRef: "synthetic-request:" + request.requestRef,
    observedProvider: {
      providerAdapterId: descriptor.providerAdapterId,
      providerInstanceRef: descriptor.providerInstanceRef,
      observedModelId: descriptor.observedModelId,
      ...(descriptor.observedModelRevision === undefined
        ? {}
        : { observedModelRevision: descriptor.observedModelRevision })
    },
    output: { format: request.outputContract.format, content: "{\"steps\":[]}" },
    finishReason: "completed",
    warnings: [],
    usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7, source: "unknown" },
    ...overrides
  };
}

function makeProvider({
  descriptor = makeDescriptor(),
  health,
  generate
} = {}) {
  const calls = { describe: 0, health: 0, generate: 0, cancel: 0 };
  const provider = {
    async describe() {
      calls.describe += 1;
      return structuredClone(descriptor);
    },
    async health() {
      calls.health += 1;
      return health ?? {
        providerInstanceRef: descriptor.providerInstanceRef,
        observedAt: NOW,
        status: "ready"
      };
    },
    async generate(request) {
      calls.generate += 1;
      return generate
        ? generate(request, descriptor)
        : makeResponse(request, descriptor);
    }
  };
  return { provider, calls };
}

function makeResourceProvider({
  deny = false,
  expiresAt = "2027-01-01T00:00:00.000Z"
} = {}) {
  const calls = {
    operations: [],
    acquired: 0,
    released: 0
  };
  let leaseSequence = 0;

  const resourceProvider = createLocalResourceProvider({
    providerRef: RESOURCE_PROVIDER_REF,
    offers: [{
      schemaVersion: "0.1.0",
      recordType: "cormia.core.resource-offer",
      offerId: OFFER_ID,
      providerRef: RESOURCE_PROVIDER_REF,
      resourceType: "compute.model-inference",
      capabilityProfileRef: CAPABILITY_PROFILE,
      capacity: { quantity: 1, unit: "inference-slot" },
      availability: {
        notBefore: "2026-12-07T03:00:00.000Z",
        expiresAt
      },
      privacyProfileRef: "privacy:local-model-only",
      offerState: "available",
      ownerAccepted: true,
      ownerAcceptanceRef: "acceptance:local-model-inference",
      validated: true,
      validationEvidenceRefs: ["evidence:local-inference-offer-validation"],
      createdAt: "2026-12-07T03:00:00.000Z",
      updatedAt: "2026-12-07T03:00:00.000Z",
      operation: "agent-inference"
    }],
    executeWithLocalLease: async ({ operation, run }) => {
      calls.operations.push(operation);
      if (deny) return { allowed: false, reason: "resource-manager-denied" };
      calls.acquired += 1;
      try {
        const result = await run({
          resourceKind: "model-inference",
          resource: { mode: "balanced" }
        });
        return { allowed: true, result, resource: { mode: "balanced" } };
      } finally {
        calls.released += 1;
      }
    },
    leaseTtlMs: 30_000,
    clock: () => new Date(NOW),
    idFactory: () => "lease:gateway-test:" + (++leaseSequence)
  });

  return { resourceProvider, calls };
}

function createGateway(provider, resourceProvider, overrides = {}) {
  return createHostModelProviderGateway({
    provider,
    resourceProvider,
    resourceOfferId: OFFER_ID,
    capabilityProfileRef: CAPABILITY_PROFILE,
    requestedCapacity: { quantity: 1, unit: "inference-slot" },
    generationProfileRef: GENERATION_PROFILE,
    ...overrides
  });
}

test("pins one local provider descriptor and validates health identity", async () => {
  const { provider, calls } = makeProvider();
  const { resourceProvider } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  const first = await gateway.describe();
  first.observedModelId = "caller-mutated-copy";

  const second = await gateway.describe();
  assert.equal(second.observedModelId, "synthetic-model-v1");
  assert.equal(calls.describe, 1);

  const health = await gateway.health();
  assert.equal(health.status, "ready");
  assert.equal(calls.health, 1);
});

test("rejects a generation profile mismatch before asking for a resource lease", async () => {
  const { provider, calls } = makeProvider();
  const { resourceProvider, calls: leaseCalls } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  await assert.rejects(
    () => gateway.generate(makeRequest({ generationProfileRef: "profile:other" })),
    error => error instanceof HostModelProviderGatewayError &&
      error.code === "request_unsupported"
  );

  assert.equal(calls.generate, 0);
  assert.equal(leaseCalls.acquired, 0);
  assert.deepEqual(leaseCalls.operations, []);
});

test("runs one task-bound inference under the fixed Resource Offer and validates the response", async () => {
  const { provider, calls } = makeProvider();
  const { resourceProvider, calls: leaseCalls } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);
  const request = makeRequest();

  const response = await gateway.generate(request);

  assert.equal(response.requestRef, request.requestRef);
  assert.equal(response.observedProvider.providerInstanceRef, "provider:synthetic:gateway-test");
  assert.equal(calls.generate, 1);
  assert.deepEqual(leaseCalls.operations, ["agent-inference"]);
  assert.equal(leaseCalls.acquired, 1);
  assert.equal(leaseCalls.released, 1);
});

test("fails closed when the Resource Provider denies or expires the inference offer", async () => {
  for (const resourceOptions of [
    { deny: true },
    { expiresAt: "2026-12-07T03:20:00.000Z" }
  ]) {
    const { provider, calls } = makeProvider();
    const { resourceProvider, calls: leaseCalls } = makeResourceProvider(resourceOptions);
    const gateway = createGateway(provider, resourceProvider);

    await assert.rejects(
      () => gateway.generate(makeRequest()),
      error => error instanceof HostModelProviderGatewayError &&
        error.code === "provider_resource_exhausted"
    );

    assert.equal(calls.generate, 0);
    assert.equal(leaseCalls.acquired, 0);
    assert.equal(leaseCalls.released, 0);
  }
});

test("releases the local lease when provider generation throws", async () => {
  const providerFailure = Object.assign(new Error("synthetic adapter timeout"), {
    code: "provider_timeout"
  });
  const { provider, calls } = makeProvider({
    generate: async () => { throw providerFailure; }
  });
  const { resourceProvider, calls: leaseCalls } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  await assert.rejects(
    () => gateway.generate(makeRequest()),
    error => error === providerFailure
  );

  assert.equal(calls.generate, 1);
  assert.equal(leaseCalls.acquired, 1);
  assert.equal(leaseCalls.released, 1);
});

test("rejects response identity mismatch after the lease-protected generation", async () => {
  const { provider, calls } = makeProvider({
    generate: async (request, descriptor) => makeResponse(request, descriptor, {
      observedProvider: {
        providerAdapterId: descriptor.providerAdapterId,
        providerInstanceRef: "provider:unexpected",
        observedModelId: descriptor.observedModelId
      }
    })
  });
  const { resourceProvider, calls: leaseCalls } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  await assert.rejects(
    () => gateway.generate(makeRequest()),
    error => error?.code === "MODEL_PROVIDER_IDENTITY_MISMATCH"
  );

  assert.equal(calls.generate, 1);
  assert.equal(leaseCalls.released, 1);
});

test("rejects non-local provider descriptors before inference", async () => {
  const { provider, calls } = makeProvider({
    descriptor: makeDescriptor({
      locality: "remote",
      endpointClass: "configured_remote"
    })
  });
  const { resourceProvider, calls: leaseCalls } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  await assert.rejects(
    () => gateway.describe(),
    error => error instanceof HostModelProviderGatewayError &&
      error.code === "request_unsupported"
  );

  assert.equal(calls.generate, 0);
  assert.equal(leaseCalls.acquired, 0);
});

test("rejects health data from a different provider instance", async () => {
  const { provider } = makeProvider({
    health: {
      providerInstanceRef: "provider:other",
      observedAt: NOW,
      status: "ready"
    }
  });
  const { resourceProvider } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  await assert.rejects(
    () => gateway.health(),
    error => error?.code === "MODEL_PROVIDER_IDENTITY_MISMATCH"
  );
});


test("preserves the ModelProvider string cancellation port and validates its response binding", async () => {
  const { provider, calls } = makeProvider();
  provider.cancel = async providerRequestRef => {
    calls.cancel += 1;
    assert.equal(providerRequestRef, "synthetic-request:cancel-me");
    return { providerRequestRef, status: "unsupported" };
  };
  const { resourceProvider } = makeResourceProvider();
  const gateway = createGateway(provider, resourceProvider);

  const result = await gateway.cancel("synthetic-request:cancel-me");

  assert.deepEqual(result, {
    providerRequestRef: "synthetic-request:cancel-me",
    status: "unsupported"
  });
  assert.equal(calls.cancel, 1);
});
