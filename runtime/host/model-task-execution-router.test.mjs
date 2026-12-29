import test from "node:test";
import assert from "node:assert/strict";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "../core/model-provider-contract.mjs";
import { createHostModelTaskExecutionRouter } from "./model-task-execution-router.mjs";

const NOW = new Date("2026-12-18T07:30:00.000Z");
const PROJECT_REF = "project:router-test";
const TASK_REF = "task:router-test:1";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);

function descriptor(adapterId, instanceRef, modelId) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: adapterId,
    adapterVersion: "0.1.0",
    providerInstanceRef: instanceRef,
    locality: "local",
    endpointClass: "host_service",
    observedModelId: modelId,
    inferenceRuntime: { name: adapterId === "cormia.colibri" ? "colibri" : "llama.cpp", version: "test" },
    featureHints: ["structured_json"]
  };
}

function binding(bindingRef, modelDescriptor, {
  enabled = true,
  healthStatus = "ready",
  observedAt = NOW.toISOString(),
  executor = async () => ({ state: "completed", evidenceRefs: ["evidence:task-result"] }),
  actualDescriptor = modelDescriptor
} = {}) {
  const calls = { describe: 0, health: 0, execute: 0 };
  return {
    calls,
    config: {
      bindingRef,
      enabled,
      expectedDescriptor: modelDescriptor,
      generationProfileRef: "profile:" + modelDescriptor.observedModelId,
      privacyProfileRef: "privacy:local-project-context",
      dataEgressProfileRef: "data-egress:loopback-only",
      resourceOfferId: "offer:" + modelDescriptor.observedModelId,
      qualificationRefs: ["qualification:" + modelDescriptor.providerInstanceRef],
      composition: {
        contractVersion: "cormia.test.fixed-model-task-composition/0.1",
        modelProvider: {
          async describe() {
            calls.describe += 1;
            return actualDescriptor;
          },
          async health() {
            calls.health += 1;
            const status = Array.isArray(healthStatus)
              ? healthStatus[Math.min(calls.health - 1, healthStatus.length - 1)]
              : healthStatus;
            return {
              providerInstanceRef: modelDescriptor.providerInstanceRef,
              observedAt,
              status,
              ...(status === "ready" ? {} : { reasonCode: "provider_not_ready" })
            };
          },
          async generate() {
            throw new Error("The router test must not invoke generation directly.");
          }
        },
        taskExecutor: {
          async executeTask(context) {
            calls.execute += 1;
            return executor(context);
          }
        }
      }
    }
  };
}

function context(overrides = {}) {
  const checkpoints = [];
  return {
    checkpoints,
    value: Object.freeze({
      projectRef: PROJECT_REF,
      task: Object.freeze({
        projectRef: PROJECT_REF,
        taskRef: TASK_REF,
        manifestDigest: MANIFEST_DIGEST,
        goal: "private task goal must not be sent to model-selection policy",
        sourceRef: "source:operator",
        attempt: 1
      }),
      attempt: 1,
      workerRef: "worker:router-test",
      async checkpoint(input) {
        checkpoints.push(input);
        return { checkpointRef: input.checkpointRef };
      },
      ...overrides
    })
  };
}

function selection(bindingRef = "binding:colibri") {
  return {
    decisionRef: "decision:router-test:1",
    policyRef: "policy:model-execution",
    policyRevision: "rev:7",
    bindingRef
  };
}

function makeHarness({
  bindings: suppliedBindings,
  selectedBindingRef = "binding:colibri",
  selectionResult,
  resolverError,
  writerResult,
  writerError,
  checkpointError,
  clock = () => new Date(NOW),
  maxHealthAgeMs
} = {}) {
  const granite = descriptor("cormia.llama-cpp", "provider:local:granite", "granite-test");
  const colibri = descriptor("cormia.colibri", "provider:local:colibri", "colibri-test");
  const defaultBindings = [
    binding("binding:granite", granite),
    binding("binding:colibri", colibri)
  ];
  const bindings = suppliedBindings ?? defaultBindings;
  const calls = { resolver: 0, writer: 0, order: [] };
  let savedRecord = null;

  const modelSelectionResolver = {
    async resolveModelExecutionSelection(input) {
      calls.resolver += 1;
      calls.order.push("resolve");
      calls.resolverInput = input;
      if (resolverError) throw resolverError;
      return selectionResult ?? selection(selectedBindingRef);
    }
  };
  const selectionEvidenceWriter = {
    async writeAndReadBackSelection(record) {
      calls.writer += 1;
      calls.order.push("write-readback");
      savedRecord = structuredClone(record);
      if (writerError) throw writerError;
      return writerResult ?? {
        evidenceRef: "evidence:model-selection:" + record.decisionRef,
        recordDigest: "sha256:" + "b".repeat(64),
        readBackVerified: true
      };
    }
  };

  const router = createHostModelTaskExecutionRouter({
    bindings: bindings.map(item => {
      const wrapped = item.config;
      return {
        ...wrapped,
        composition: {
          ...wrapped.composition,
          taskExecutor: {
            async executeTask(input) {
              calls.order.push("execute:" + wrapped.bindingRef);
              return wrapped.composition.taskExecutor.executeTask(input);
            }
          }
        }
      };
    }),
    modelSelectionResolver,
    selectionEvidenceWriter,
    ...(maxHealthAgeMs === undefined ? {} : { maxHealthAgeMs }),
    clock
  });

  return { router, calls, bindings, getSavedRecord: () => savedRecord, granite, colibri };
}

test("evaluates live health freshness after each provider probe completes", async () => {
  const colibriDescriptor = descriptor(
    "cormia.colibri",
    "provider:local:colibri-live-clock",
    "colibri-live-clock"
  );
  const colibri = binding("binding:colibri", colibriDescriptor);
  let clockMs = NOW.getTime();
  colibri.config.composition.modelProvider.health = async () => {
    colibri.calls.health += 1;
    // The provider observes health just after the Router's batch-start clock.
    // The injected clock advances before the probe resolves, so a pre-probe
    // freshness comparison deterministically rejects this valid observation.
    const observedAt = new Date(clockMs + 5).toISOString();
    clockMs += 10;
    return {
      providerInstanceRef: colibriDescriptor.providerInstanceRef,
      observedAt,
      status: "ready"
    };
  };

  const harness = makeHarness({
    bindings: [colibri],
    clock: () => new Date(clockMs)
  });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);

  assert.equal(outcome.state, "completed");
  assert.equal(harness.calls.resolver, 1);
  assert.equal(harness.calls.writer, 1);
  assert.equal(colibri.calls.health, 2);
  assert.equal(colibri.calls.execute, 1);
  assert.equal(ctx.checkpoints.length, 1);
});

test("a slow unrelated provider probe does not stale a completed healthy binding", async () => {
  let clockMs = NOW.getTime();
  let releaseGranite;
  let markColibriComplete;
  const graniteGate = new Promise(resolve => { releaseGranite = resolve; });
  const colibriComplete = new Promise(resolve => { markColibriComplete = resolve; });
  const graniteDescriptor = descriptor("cormia.llama-cpp", "provider:granite-slow", "granite-slow");
  const colibriDescriptor = descriptor("cormia.colibri", "provider:colibri-fast", "colibri-fast");
  const granite = binding("binding:granite", graniteDescriptor, { healthStatus: "unavailable" });
  const colibri = binding("binding:colibri", colibriDescriptor);

  granite.config.composition.modelProvider.health = async () => {
    granite.calls.health += 1;
    const observedAt = new Date(clockMs).toISOString();
    await graniteGate;
    return {
      providerInstanceRef: graniteDescriptor.providerInstanceRef,
      observedAt,
      status: "unavailable",
      reasonCode: "provider_not_ready"
    };
  };
  colibri.config.composition.modelProvider.health = async () => {
    colibri.calls.health += 1;
    const observedAt = new Date(clockMs).toISOString();
    if (colibri.calls.health === 1) markColibriComplete();
    return {
      providerInstanceRef: colibriDescriptor.providerInstanceRef,
      observedAt,
      status: "ready"
    };
  };

  const harness = makeHarness({
    bindings: [granite, colibri],
    clock: () => new Date(clockMs)
  });
  const pending = harness.router.executeTask(context().value);
  await colibriComplete;
  // Wait for observeBinding() to capture Colibri's own probe-completion time,
  // but do not use elapsed wall-clock sleeps in this regression test.
  await new Promise(resolve => setImmediate(resolve));
  clockMs += 90_000;
  releaseGranite();

  const outcome = await pending;
  assert.equal(outcome.state, "completed");
  assert.equal(harness.calls.resolver, 1);
  assert.deepEqual(
    harness.calls.resolverInput.candidates.map(item => item.bindingRef),
    ["binding:colibri"]
  );
  assert.equal(harness.calls.resolverInput.candidates[0].healthEvaluatedAt, NOW.toISOString());
  assert.equal(colibri.calls.health, 2, "the selected provider is rechecked after the unrelated delay");
  assert.equal(colibri.calls.execute, 1);
  assert.equal(granite.calls.execute, 0);
});

test("selects one ready fixed composition, persists selection before checkpoint and execution", async () => {
  const granite = binding("binding:granite", descriptor("cormia.llama-cpp", "provider:granite", "granite-test"), {
    executor: async () => ({ state: "completed", evidenceRefs: ["evidence:wrong-model"] })
  });
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
    executor: async () => ({ state: "completed", evidenceRefs: ["evidence:task-result"] })
  });
  const harness = makeHarness({ bindings: [granite, colibri] });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.deepEqual(harness.calls.order, ["resolve", "write-readback", "execute:binding:colibri"]);
  assert.equal(granite.calls.execute, 0);
  assert.equal(colibri.calls.execute, 1);
  assert.equal(outcome.state, "completed");
  assert.deepEqual(outcome.evidenceRefs, [
    "evidence:task-result",
    "evidence:model-selection:decision:router-test:1"
  ]);
  assert.equal(ctx.checkpoints.length, 1);
  assert.equal(harness.calls.resolverInput.projectRef, PROJECT_REF);
  assert.equal(harness.calls.resolverInput.taskRef, TASK_REF);
  assert.equal(harness.calls.resolverInput.manifestDigest, MANIFEST_DIGEST);
  const selectedCandidate = harness.calls.resolverInput.candidates.find(item => item.bindingRef === "binding:colibri");
  assert.equal(selectedCandidate.generationProfileRef, "profile:colibri-test");
  assert.equal(selectedCandidate.privacyProfileRef, "privacy:local-project-context");
  assert.equal(harness.getSavedRecord().selectedResourceOfferId, "offer:colibri-test");
  assert.deepEqual(harness.getSavedRecord().selectedQualificationRefs, ["qualification:provider:colibri"]);
  assert.equal(Object.hasOwn(harness.calls.resolverInput, "goal"), false);
  assert.equal(JSON.stringify(harness.calls.resolverInput).includes("private task goal"), false);
});

test("checkpoint is durably linked to the selection receipt before the selected executor runs", async () => {
  const harness = makeHarness();
  const ctx = context();
  const input = {
    ...ctx.value,
    async checkpoint(value) {
      harness.calls.order.push("checkpoint");
      ctx.checkpoints.push(value);
    }
  };
  const outcome = await harness.router.executeTask(input);
  assert.deepEqual(harness.calls.order, [
    "resolve", "write-readback", "checkpoint", "execute:binding:colibri"
  ]);
  assert.deepEqual(ctx.checkpoints, [{
    checkpointRef: "checkpoint:model-selection:decision:router-test:1",
    effectBoundary: "no_external_effects",
    evidenceRefs: ["evidence:model-selection:decision:router-test:1"],
    reasonCode: "model_provider_selected_before_inference"
  }]);
  assert.equal(outcome.state, "completed");
});

test("does not offer an unready binding to selection policy", async () => {
  const granite = binding("binding:granite", descriptor("cormia.llama-cpp", "provider:granite", "granite-test"), {
    healthStatus: "unavailable"
  });
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"));
  const harness = makeHarness({ bindings: [granite, colibri], selectedBindingRef: "binding:granite" });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.reasonCode, "MODEL_SELECTION_REJECTED");
  assert.equal(harness.calls.writer, 0);
  assert.equal(ctx.checkpoints.length, 0);
  assert.equal(granite.calls.execute, 0);
  assert.equal(colibri.calls.execute, 0);
  assert.deepEqual(harness.calls.resolverInput.candidates.map(item => item.bindingRef), ["binding:colibri"]);
});

test("blocks without invoking selection policy when no provider is ready", async () => {
  const granite = binding("binding:granite", descriptor("cormia.llama-cpp", "provider:granite", "granite-test"), {
    healthStatus: "unavailable"
  });
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
    healthStatus: "degraded"
  });
  const harness = makeHarness({ bindings: [granite, colibri] });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.deepEqual(outcome, {
    state: "blocked",
    reasonCode: "NO_MODEL_PROVIDER_AVAILABLE",
    evidenceRefs: []
  });
  assert.equal(harness.calls.resolver, 0);
  assert.equal(harness.calls.writer, 0);
  assert.equal(granite.calls.execute, 0);
  assert.equal(colibri.calls.execute, 0);
  assert.equal(ctx.checkpoints.length, 0);
});

test("excludes a provider whose runtime descriptor differs from the host-approved binding", async () => {
  const expected = descriptor("cormia.colibri", "provider:colibri", "colibri-test");
  const changed = descriptor("cormia.colibri", "provider:colibri", "different-model");
  const colibri = binding("binding:colibri", expected, { actualDescriptor: changed });
  const harness = makeHarness({ bindings: [colibri] });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.equal(outcome.reasonCode, "NO_MODEL_PROVIDER_AVAILABLE");
  assert.equal(harness.calls.resolver, 0);
  assert.equal(colibri.calls.execute, 0);
});

test("rejects stale provider health observations", async () => {
  const staleAt = new Date(NOW.getTime() - 120_000).toISOString();
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
    observedAt: staleAt
  });
  const harness = makeHarness({ bindings: [colibri], maxHealthAgeMs: 30_000 });
  const outcome = await harness.router.executeTask(context().value);
  assert.equal(outcome.reasonCode, "NO_MODEL_PROVIDER_AVAILABLE");
  assert.equal(harness.calls.resolver, 0);
});

test("rechecks the selected provider after policy selection and blocks if it is no longer ready", async () => {
  const colibri = binding(
    "binding:colibri",
    descriptor("cormia.colibri", "provider:colibri", "colibri-test"),
    { healthStatus: ["ready", "unavailable"] }
  );
  const harness = makeHarness({ bindings: [colibri] });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.deepEqual(outcome, {
    state: "blocked",
    reasonCode: "MODEL_PROVIDER_NOT_READY_AFTER_SELECTION",
    evidenceRefs: []
  });
  assert.equal(colibri.calls.health, 2);
  assert.equal(harness.calls.resolver, 1);
  assert.equal(harness.calls.writer, 0);
  assert.equal(colibri.calls.execute, 0);
  assert.equal(ctx.checkpoints.length, 0);
});

test("blocks if the trusted selection resolver fails", async () => {
  const harness = makeHarness({ resolverError: new Error("policy store unavailable") });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.deepEqual(outcome, {
    state: "blocked",
    reasonCode: "MODEL_SELECTION_POLICY_UNAVAILABLE",
    evidenceRefs: []
  });
  assert.equal(harness.calls.writer, 0);
  assert.equal(ctx.checkpoints.length, 0);
});

test("blocks invalid resolver output rather than trusting a model or unknown binding", async () => {
  const harness = makeHarness({ selectionResult: selection("binding:unknown") });
  const ctx = context();
  const outcome = await harness.router.executeTask(ctx.value);
  assert.equal(outcome.reasonCode, "MODEL_SELECTION_REJECTED");
  assert.equal(harness.calls.writer, 0);
  assert.equal(ctx.checkpoints.length, 0);
});

test("does not invoke a provider when selection evidence write/read-back fails", async () => {
  const harness = makeHarness({ writerError: new Error("durable store unavailable") });
  const ctx = context();
  await assert.rejects(() => harness.router.executeTask(ctx.value), /durable store unavailable/);
  assert.equal(harness.calls.writer, 1);
  assert.equal(harness.calls.order.includes("execute:binding:colibri"), false);
  assert.equal(ctx.checkpoints.length, 0);
});

test("does not invoke a provider when selection evidence receipt lacks verified read-back", async () => {
  const harness = makeHarness({
    writerResult: {
      evidenceRef: "evidence:model-selection:unverified",
      recordDigest: "sha256:" + "c".repeat(64),
      readBackVerified: false
    }
  });
  const ctx = context();
  await assert.rejects(
    () => harness.router.executeTask(ctx.value),
    error => error.code === "MODEL_SELECTION_EVIDENCE_NOT_DURABLE"
  );
  assert.equal(ctx.checkpoints.length, 0);
  assert.equal(harness.calls.order.some(item => item.startsWith("execute:")), false);
});

test("does not invoke a provider when the Supervisor journal checkpoint fails", async () => {
  const harness = makeHarness();
  const ctx = context({
    async checkpoint() {
      throw new Error("task journal unavailable");
    }
  });
  await assert.rejects(() => harness.router.executeTask(ctx.value), /task journal unavailable/);
  assert.equal(harness.calls.order.includes("execute:binding:colibri"), false);
});

test("selected executor failure propagates and never falls back to another provider", async () => {
  const granite = binding("binding:granite", descriptor("cormia.llama-cpp", "provider:granite", "granite-test"));
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
    executor: async () => {
      throw new Error("selected provider task failed");
    }
  });
  const harness = makeHarness({ bindings: [granite, colibri] });
  const ctx = context();
  await assert.rejects(() => harness.router.executeTask(ctx.value), /selected provider task failed/);
  assert.equal(colibri.calls.execute, 1);
  assert.equal(granite.calls.execute, 0);
  assert.equal(harness.calls.order.filter(item => item.startsWith("execute:")).length, 1);
  assert.equal(ctx.checkpoints.length, 1);
});

test("appends selection evidence to failed and blocked outcomes without misclassifying them as success", async t => {
  const cases = [
    {
      name: "blocked outcome",
      result: { state: "blocked", reasonCode: "EXECUTION_PROFILE_DENIED", evidenceRefs: [] },
      expected: { state: "blocked", reasonCode: "EXECUTION_PROFILE_DENIED", evidenceRefs: ["evidence:model-selection:decision:router-test:1"] }
    },
    {
      name: "failed outcome",
      result: { state: "failed", reasonCode: "TASK_TESTS_FAILED", evidenceRefs: ["evidence:reconciled-failure"] },
      expected: { state: "failed", reasonCode: "TASK_TESTS_FAILED", evidenceRefs: ["evidence:reconciled-failure", "evidence:model-selection:decision:router-test:1"] }
    }
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
        executor: async () => item.result
      });
      const harness = makeHarness({ bindings: [colibri] });
      assert.deepEqual(await harness.router.executeTask(context().value), item.expected);
    });
  }
});

test("rejects failed executor outcomes without evidence capable of reconciling side effects", async () => {
  const colibri = binding("binding:colibri", descriptor("cormia.colibri", "provider:colibri", "colibri-test"), {
    executor: async () => ({ state: "failed", reasonCode: "TASK_FAILED", evidenceRefs: [] })
  });
  const harness = makeHarness({ bindings: [colibri] });
  await assert.rejects(
    () => harness.router.executeTask(context().value),
    error => error.code === "MODEL_TASK_EXECUTOR_EVIDENCE_REQUIRED"
  );
});

test("rejects an invalid Supervisor task context before observing providers", async () => {
  const harness = makeHarness();
  await assert.rejects(
    () => harness.router.executeTask({ projectRef: PROJECT_REF, task: {}, attempt: 1 }),
    error => error.code === "MODEL_ROUTER_TASK_CONTEXT_INVALID"
  );
  assert.equal(harness.calls.resolver, 0);
  assert.equal(harness.calls.writer, 0);
});
