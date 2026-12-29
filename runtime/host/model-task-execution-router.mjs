/**
 * Host-owned per-attempt Model Task Execution Router.
 *
 * The router selects one preconstructed fixed provider composition before a
 * task attempt invokes inference. It is not a ModelProvider and never swaps
 * provider identity inside a Planner/Gateway.
 *
 * The host supplies the approved binding catalog, trusted selection resolver,
 * and durable write/read-back evidence writer. The Supervisor remains the
 * sole task scheduler and journal owner.
 */

import {
  assertModelProviderPort,
  validateModelProviderDescriptor,
  validateModelProviderHealth
} from "../core/model-provider-contract.mjs";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_BINDINGS = 64;
const MAX_EVIDENCE_REFS = 256;
const EFFECT_BOUNDARY = "no_external_effects";

export class ModelTaskExecutionRouterError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ModelTaskExecutionRouterError";
    this.code = code;
  }
}

function isPlainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRecord(value, name, allowed, required = []) {
  if (!isPlainRecord(value)) throw new TypeError(name + " must be a plain object.");
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.includes(key))) {
    throw new TypeError(name + " contains an unsupported field.");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(name + " must contain only enumerable data properties.");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new TypeError(name + "." + key + " is required.");
  }
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}

function requireText(value, label, max = 512) {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value ||
      value.length > max ||
      (typeof value.isWellFormed === "function" && !value.isWellFormed())) {
    throw new TypeError(label + " must be a non-empty bounded string.");
  }
  return value;
}

function hostTime(clock) {
  const value = clock();
  const milliseconds = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new ModelTaskExecutionRouterError("HOST_CLOCK_INVALID");
  }
  return new Date(milliseconds);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const output = {};
    for (const key of Object.keys(value).sort()) output[key] = stableValue(value[key]);
    return output;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function sameDescriptor(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function normalizeOutcome(value, selectionEvidenceRef) {
  if (!isPlainRecord(value)) {
    throw new ModelTaskExecutionRouterError("MODEL_TASK_EXECUTOR_OUTCOME_INVALID");
  }
  const state = value.state;
  if (!["completed", "failed", "blocked"].includes(state) ||
      !Array.isArray(value.evidenceRefs) ||
      value.evidenceRefs.some(ref => typeof ref !== "string" || ref.length === 0 ||
        ref.trim() !== ref || ref.length > 512) ||
      new Set(value.evidenceRefs).size !== value.evidenceRefs.length ||
      value.evidenceRefs.length >= MAX_EVIDENCE_REFS) {
    throw new ModelTaskExecutionRouterError("MODEL_TASK_EXECUTOR_OUTCOME_INVALID");
  }
  const expected = state === "completed"
    ? ["state", "evidenceRefs"]
    : ["state", "reasonCode", "evidenceRefs"];
  const record = readRecord(value, "taskExecutorOutcome", expected, expected);
  if (state !== "completed") requireText(record.reasonCode, "taskExecutorOutcome.reasonCode", 128);
  if ((state === "completed" || state === "failed") && record.evidenceRefs.length < 1) {
    throw new ModelTaskExecutionRouterError("MODEL_TASK_EXECUTOR_EVIDENCE_REQUIRED");
  }
  if (record.evidenceRefs.includes(selectionEvidenceRef)) {
    throw new ModelTaskExecutionRouterError("MODEL_SELECTION_EVIDENCE_DUPLICATED");
  }
  return Object.freeze({
    ...record,
    evidenceRefs: Object.freeze([...record.evidenceRefs, selectionEvidenceRef])
  });
}

function validateSelection(value, eligibleBindings) {
  const selection = readRecord(
    value,
    "modelSelection",
    ["decisionRef", "policyRef", "policyRevision", "bindingRef"],
    ["decisionRef", "policyRef", "policyRevision", "bindingRef"]
  );
  requireText(selection.decisionRef, "modelSelection.decisionRef", 256);
  requireText(selection.policyRef, "modelSelection.policyRef", 256);
  requireText(selection.policyRevision, "modelSelection.policyRevision", 128);
  requireText(selection.bindingRef, "modelSelection.bindingRef", 256);
  if (!eligibleBindings.some(binding => binding.bindingRef === selection.bindingRef)) {
    throw new ModelTaskExecutionRouterError("MODEL_SELECTION_REJECTED");
  }
  return Object.freeze(selection);
}

function validateEvidenceReceipt(value) {
  const receipt = readRecord(
    value,
    "selectionEvidenceReceipt",
    ["evidenceRef", "recordDigest", "readBackVerified"],
    ["evidenceRef", "recordDigest", "readBackVerified"]
  );
  requireText(receipt.evidenceRef, "selectionEvidenceReceipt.evidenceRef", 512);
  requireText(receipt.recordDigest, "selectionEvidenceReceipt.recordDigest", 128);
  if (!DIGEST_PATTERN.test(receipt.recordDigest) || receipt.readBackVerified !== true) {
    throw new ModelTaskExecutionRouterError("MODEL_SELECTION_EVIDENCE_NOT_DURABLE");
  }
  return Object.freeze(receipt);
}

/**
 * Create a task-executor router over fixed, host-approved model compositions.
 *
 * @param {object} options
 * @param {Array<object>} options.bindings Each item contains bindingRef,
 *        enabled, expectedDescriptor, modelProvider and taskExecutor.
 * @param {object} options.modelSelectionResolver Trusted host port:
 *        resolveModelExecutionSelection({ projectRef, taskRef, attempt,
 *        manifestDigest, candidates, evaluatedAt }).
 * @param {object} options.selectionEvidenceWriter Trusted host port:
 *        writeAndReadBackSelection(record) -> { evidenceRef, recordDigest,
 *        readBackVerified: true }.
 * @param {number} options.maxHealthAgeMs Maximum age of the host-observed
 *        provider health result. Defaults to 60 seconds.
 */
export function createHostModelTaskExecutionRouter({
  bindings,
  modelSelectionResolver,
  selectionEvidenceWriter,
  maxHealthAgeMs = 60_000,
  clock = () => new Date()
} = {}) {
  if (!Array.isArray(bindings) || bindings.length < 1 || bindings.length > MAX_BINDINGS) {
    throw new TypeError("bindings must contain between 1 and " + MAX_BINDINGS + " entries.");
  }
  if (!modelSelectionResolver ||
      typeof modelSelectionResolver.resolveModelExecutionSelection !== "function") {
    throw new TypeError("A trusted modelSelectionResolver.resolveModelExecutionSelection port is required.");
  }
  if (!selectionEvidenceWriter ||
      typeof selectionEvidenceWriter.writeAndReadBackSelection !== "function") {
    throw new TypeError("A trusted selectionEvidenceWriter.writeAndReadBackSelection port is required.");
  }
  if (!Number.isSafeInteger(maxHealthAgeMs) || maxHealthAgeMs < 1_000 || maxHealthAgeMs > 300_000) {
    throw new TypeError("maxHealthAgeMs must be between 1000 and 300000.");
  }
  if (typeof clock !== "function") throw new TypeError("clock must be a trusted host clock.");

  const seenBindingRefs = new Set();
  const hostBindings = bindings.map((entry, index) => {
    const item = readRecord(entry, "bindings[" + index + "]", [
      "bindingRef", "enabled", "expectedDescriptor", "generationProfileRef",
      "privacyProfileRef", "dataEgressProfileRef", "resourceOfferId", "qualificationRefs",
      "composition"
    ], ["bindingRef", "enabled", "expectedDescriptor", "generationProfileRef",
      "privacyProfileRef", "dataEgressProfileRef", "resourceOfferId", "qualificationRefs",
      "composition"]);
    requireText(item.bindingRef, "bindings[" + index + "].bindingRef", 256);
    if (seenBindingRefs.has(item.bindingRef)) throw new TypeError("bindingRef values must be unique.");
    seenBindingRefs.add(item.bindingRef);
    if (typeof item.enabled !== "boolean") throw new TypeError("binding.enabled must be a boolean.");
    requireText(item.generationProfileRef, "binding.generationProfileRef", 256);
    requireText(item.privacyProfileRef, "binding.privacyProfileRef", 256);
    requireText(item.dataEgressProfileRef, "binding.dataEgressProfileRef", 256);
    requireText(item.resourceOfferId, "binding.resourceOfferId", 256);
    if (!Array.isArray(item.qualificationRefs) || item.qualificationRefs.length > 64 ||
        item.qualificationRefs.some(ref => typeof ref !== "string" ||
          ref.length === 0 || ref.trim() !== ref || ref.length > 512) ||
        new Set(item.qualificationRefs).size !== item.qualificationRefs.length) {
      throw new TypeError("binding.qualificationRefs must be bounded unique references.");
    }
    if (!isPlainRecord(item.composition) ||
        !item.composition.modelProvider ||
        !item.composition.taskExecutor) {
      throw new TypeError("Each binding requires one preconstructed task composition.");
    }
    assertModelProviderPort(item.composition.modelProvider);
    const expectedDescriptor = validateModelProviderDescriptor(item.expectedDescriptor);
    if (typeof item.composition.taskExecutor.executeTask !== "function") {
      throw new TypeError("Each binding composition requires taskExecutor.executeTask.");
    }
    return Object.freeze({
      bindingRef: item.bindingRef,
      enabled: item.enabled,
      expectedDescriptor: Object.freeze(expectedDescriptor),
      generationProfileRef: item.generationProfileRef,
      privacyProfileRef: item.privacyProfileRef,
      dataEgressProfileRef: item.dataEgressProfileRef,
      resourceOfferId: item.resourceOfferId,
      qualificationRefs: Object.freeze([...item.qualificationRefs]),
      composition: item.composition
    });
  });

  async function observeBinding(binding) {
    const bindingMetadata = {
      bindingRef: binding.bindingRef,
      generationProfileRef: binding.generationProfileRef,
      privacyProfileRef: binding.privacyProfileRef,
      dataEgressProfileRef: binding.dataEgressProfileRef,
      resourceOfferId: binding.resourceOfferId,
      qualificationRefs: [...binding.qualificationRefs]
    };
    if (!binding.enabled) {
      return Object.freeze({
        ...bindingMetadata,
        descriptor: binding.expectedDescriptor,
        eligible: false,
        reasonCode: "binding_disabled"
      });
    }

    let actualDescriptor;
    try {
      actualDescriptor = validateModelProviderDescriptor(await binding.composition.modelProvider.describe());
    } catch {
      return Object.freeze({
        ...bindingMetadata,
        descriptor: binding.expectedDescriptor,
        eligible: false,
        reasonCode: "provider_descriptor_unavailable"
      });
    }

    if (!sameDescriptor(actualDescriptor, binding.expectedDescriptor)) {
      return Object.freeze({
        ...bindingMetadata,
        descriptor: binding.expectedDescriptor,
        actualDescriptor,
        eligible: false,
        reasonCode: "provider_descriptor_mismatch"
      });
    }

    let health;
    let healthEvaluatedAt;
    try {
      health = validateModelProviderHealth(
        await binding.composition.modelProvider.health(),
        { expectedProviderInstanceRef: actualDescriptor.providerInstanceRef }
      );
      // Capture the clock as soon as this provider's probe completes. A slow
      // sibling probe must not make this observation stale while Promise.all
      // is still collecting the other bindings.
      healthEvaluatedAt = hostTime(clock);
    } catch {
      return Object.freeze({
        ...bindingMetadata,
        descriptor: actualDescriptor,
        eligible: false,
        reasonCode: "provider_health_invalid"
      });
    }

    // Freshness is evaluated by the caller only after the health probe has
    // completed. Provider adapters may timestamp the observation at probe
    // start, so comparing it with a clock captured before the probe can make
    // a healthy live provider appear to be from the future.
    return Object.freeze({
      ...bindingMetadata,
      descriptor: actualDescriptor,
      health,
      healthEvaluatedAt
    });
  }

  function qualifyBindingHealth(observation, evaluatedAt = observation.healthEvaluatedAt) {
    if (!Object.hasOwn(observation, "health")) return observation;

    const healthMs = Date.parse(observation.health.observedAt);
    const ageMs = evaluatedAt instanceof Date
      ? evaluatedAt.getTime() - healthMs
      : Number.NaN;
    const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= maxHealthAgeMs;
    const eligible = fresh && observation.health.status === "ready";
    return Object.freeze({
      ...observation,
      eligible,
      ...(!fresh ? { reasonCode: "provider_health_stale" } :
        observation.health.status !== "ready" ? { reasonCode: "provider_not_ready" } : {})
    });
  }

  return Object.freeze({
    contractVersion: "cormia.host-model-task-execution-router/0.1",

    async executeTask(context) {
      if (!isPlainRecord(context) ||
          !isPlainRecord(context.task) ||
          typeof context.checkpoint !== "function" ||
          !requireTaskContext(context)) {
        throw new ModelTaskExecutionRouterError("MODEL_ROUTER_TASK_CONTEXT_INVALID");
      }

      const rawObservations = await Promise.all(
        hostBindings.map(binding => observeBinding(binding))
      );
      const evaluatedAt = hostTime(clock);
      const observations = rawObservations.map(item =>
        qualifyBindingHealth(item)
      );
      const eligibleBindings = observations.filter(item => item.eligible);
      if (eligibleBindings.length === 0) {
        return { state: "blocked", reasonCode: "NO_MODEL_PROVIDER_AVAILABLE", evidenceRefs: [] };
      }

      let rawSelection;
      try {
        rawSelection = await modelSelectionResolver.resolveModelExecutionSelection({
          projectRef: context.projectRef,
          taskRef: context.task.taskRef,
          attempt: context.attempt,
          manifestDigest: context.task.manifestDigest,
          candidates: eligibleBindings.map(item => ({
            bindingRef: item.bindingRef,
            descriptor: structuredClone(item.descriptor),
            generationProfileRef: item.generationProfileRef,
            privacyProfileRef: item.privacyProfileRef,
            dataEgressProfileRef: item.dataEgressProfileRef,
            resourceOfferId: item.resourceOfferId,
            qualificationRefs: [...item.qualificationRefs],
            health: structuredClone(item.health),
            healthEvaluatedAt: item.healthEvaluatedAt.toISOString()
          })),
          evaluatedAt: evaluatedAt.toISOString()
        });
      } catch {
        return { state: "blocked", reasonCode: "MODEL_SELECTION_POLICY_UNAVAILABLE", evidenceRefs: [] };
      }

      let selection;
      try {
        selection = validateSelection(rawSelection, eligibleBindings);
      } catch {
        return { state: "blocked", reasonCode: "MODEL_SELECTION_REJECTED", evidenceRefs: [] };
      }

      const selectedBinding = hostBindings.find(item => item.bindingRef === selection.bindingRef);
      const rawConfirmedBinding = await observeBinding(selectedBinding);
      const confirmationTime = hostTime(clock);
      const confirmedBinding = qualifyBindingHealth(rawConfirmedBinding, confirmationTime);
      if (!confirmedBinding.eligible) {
        return {
          state: "blocked",
          reasonCode: "MODEL_PROVIDER_NOT_READY_AFTER_SELECTION",
          evidenceRefs: []
        };
      }
      const selected = confirmedBinding;
      const selectedAt = confirmationTime.toISOString();
      const evidenceRecord = Object.freeze({
        schemaVersion: "0.1.0",
        recordType: "cormia.host.model-selection-decision",
        decisionRef: selection.decisionRef,
        policyRef: selection.policyRef,
        policyRevision: selection.policyRevision,
        projectRef: context.projectRef,
        taskRef: context.task.taskRef,
        attempt: context.attempt,
        manifestDigest: context.task.manifestDigest,
        evaluatedAt: evaluatedAt.toISOString(),
        selectedAt,
        selectedBindingRef: selected.bindingRef,
        selectedProvider: structuredClone(selected.descriptor),
        selectedGenerationProfileRef: selected.generationProfileRef,
        selectedPrivacyProfileRef: selected.privacyProfileRef,
        selectedDataEgressProfileRef: selected.dataEgressProfileRef,
        selectedResourceOfferId: selected.resourceOfferId,
        selectedQualificationRefs: [...selected.qualificationRefs],
        selectedHealth: structuredClone(selected.health),
        eligibleCandidates: eligibleBindings.map(item => ({
          bindingRef: item.bindingRef,
          descriptor: structuredClone(item.descriptor),
          generationProfileRef: item.generationProfileRef,
          privacyProfileRef: item.privacyProfileRef,
          dataEgressProfileRef: item.dataEgressProfileRef,
          resourceOfferId: item.resourceOfferId,
          qualificationRefs: [...item.qualificationRefs],
          healthEvaluatedAt: item.healthEvaluatedAt.toISOString()
        }))
      });

      // The writer's contract requires durable write plus read-back verification.
      // No model inference may begin before this receipt is returned.
      const evidenceReceipt = validateEvidenceReceipt(
        await selectionEvidenceWriter.writeAndReadBackSelection(evidenceRecord)
      );

      await context.checkpoint({
        checkpointRef: "checkpoint:model-selection:" + selection.decisionRef,
        effectBoundary: EFFECT_BOUNDARY,
        evidenceRefs: [evidenceReceipt.evidenceRef],
        reasonCode: "model_provider_selected_before_inference"
      });

      // Once selected and checkpointed, this attempt is pinned. An executor
      // failure propagates to Supervisor recovery; there is no provider fallback.
      const outcome = await selectedBinding.composition.taskExecutor.executeTask(context);
      return normalizeOutcome(outcome, evidenceReceipt.evidenceRef);
    }
  });
}

function requireTaskContext(context) {
  return typeof context.projectRef === "string" &&
    context.projectRef.length > 0 &&
    context.projectRef.trim() === context.projectRef &&
    typeof context.workerRef === "string" &&
    context.workerRef.length > 0 &&
    context.workerRef.trim() === context.workerRef &&
    Number.isSafeInteger(context.attempt) &&
    context.attempt >= 1 &&
    typeof context.task.taskRef === "string" &&
    context.task.taskRef.length > 0 &&
    context.task.taskRef.trim() === context.task.taskRef &&
    context.task.projectRef === context.projectRef &&
    context.task.attempt === context.attempt &&
    typeof context.task.manifestDigest === "string" &&
    DIGEST_PATTERN.test(context.task.manifestDigest);
}
