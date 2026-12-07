/**
 * Host-owned composition factory for the first local Model Task execution path.
 * Builds the configured llama.cpp ModelProvider, generic Core Local Resource
 * Provider, fixed-binding Gateway, existing Model Task Planner and verifier-
 * gated taskExecutor. Trust, verifier and concrete ResourceManager execution
 * ports remain supplied by the outer host.
 */
import { createLlamaCppModelProvider } from "../core/llama-cpp-model-provider.mjs";
import { createLocalResourceProvider } from "../core/local-resource-provider.mjs";
import {
  createModelBackedTaskExecutor,
  createModelTaskPlanner
} from "../core/model-task-planner.mjs";
import { createHostModelProviderGateway } from "./model-provider-gateway.mjs";

const MODEL_PROVIDER_OPTIONS = Object.freeze([
  "baseUrl", "modelId", "generationProfileRef", "descriptor", "apiKey",
  "enableThinking", "timeoutMs", "maxResponseBytes", "maxInputCharacters",
  "maxOutputTokens", "temperature", "topP", "fetchImpl"
]);
const RESOURCE_PROVIDER_OPTIONS = Object.freeze([
  "providerRef", "offers", "executeWithLocalLease", "leaseTtlMs", "idFactory"
]);
const INFERENCE_BINDING_OPTIONS = Object.freeze([
  "resourceOfferId", "capabilityProfileRef", "requestedCapacity"
]);
const PLANNER_OPTIONS = Object.freeze([
  "deadlineMs", "maxSteps", "maxProposalBytes", "idFactory"
]);

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readOptions(value, name, allowed, required = []) {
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

function requireText(value, name, maxLength = 512) {
  if (typeof value !== "string" ||
      value.length === 0 ||
      value.trim() !== value ||
      value.length > maxLength) {
    throw new TypeError(name + " must be a non-empty bounded string.");
  }
  return value;
}

function normalizeCapacity(value) {
  const capacity = readOptions(value, "inferenceBinding.requestedCapacity",
    ["quantity", "unit"], ["quantity", "unit"]);
  if (typeof capacity.quantity !== "number" ||
      !Number.isFinite(capacity.quantity) ||
      capacity.quantity <= 0) {
    throw new TypeError("inferenceBinding.requestedCapacity.quantity must be positive and finite.");
  }
  requireText(capacity.unit, "inferenceBinding.requestedCapacity.unit", 64);
  return Object.freeze({ quantity: capacity.quantity, unit: capacity.unit });
}

/**
 * Compose the fixed local inference → planning → verified taskExecutor path.
 *
 * The returned taskExecutor implements Project Supervisor's existing
 * taskExecutor.executeTask() port. Runtime Registry, Project Runtime and
 * Supervisor composition remains owned by the outer application host.
 */
export function createLlamaCppHostModelTaskComposition({
  llamaCpp,
  localResourceProvider,
  resourceProvider: suppliedResourceProvider,
  inferenceBinding,
  taskContextProvider,
  resultVerifier,
  plannerOptions = {},
  clock = () => new Date()
} = {}) {
  if (typeof clock !== "function") throw new TypeError("clock must be a trusted host function.");

  const modelOptions = readOptions(llamaCpp, "llamaCpp", MODEL_PROVIDER_OPTIONS,
    ["baseUrl", "modelId", "generationProfileRef", "descriptor"]);
  const generationProfileRef = requireText(
    modelOptions.generationProfileRef, "llamaCpp.generationProfileRef", 256
  );
  const hasLocalResourceOptions = localResourceProvider !== undefined;
  const hasPrecomposedResourceProvider = suppliedResourceProvider !== undefined;
  if (hasLocalResourceOptions === hasPrecomposedResourceProvider) {
    throw new TypeError(
      "Provide exactly one of localResourceProvider options or a precomposed resourceProvider port."
    );
  }
  const resourceOptions = hasLocalResourceOptions
    ? readOptions(localResourceProvider, "localResourceProvider",
        RESOURCE_PROVIDER_OPTIONS,
        ["providerRef", "offers", "executeWithLocalLease", "leaseTtlMs"])
    : null;
  if (hasPrecomposedResourceProvider &&
      (!suppliedResourceProvider || typeof suppliedResourceProvider.withLease !== "function")) {
    throw new TypeError("A precomposed resourceProvider.withLease port is required.");
  }
  const bindingOptions = readOptions(inferenceBinding, "inferenceBinding",
    INFERENCE_BINDING_OPTIONS,
    ["resourceOfferId", "capabilityProfileRef", "requestedCapacity"]);
  const hostPlannerOptions = readOptions(plannerOptions, "plannerOptions", PLANNER_OPTIONS);

  if (!taskContextProvider ||
      typeof taskContextProvider.resolveVerifiedPlanningContext !== "function") {
    throw new TypeError("A trusted taskContextProvider.resolveVerifiedPlanningContext port is required.");
  }
  if (!resultVerifier || typeof resultVerifier.verifyTaskResult !== "function") {
    throw new TypeError("A host-owned resultVerifier.verifyTaskResult port is required.");
  }

  const provider = createLlamaCppModelProvider({ ...modelOptions, clock });
  const resourceProvider = hasPrecomposedResourceProvider
    ? suppliedResourceProvider
    : createLocalResourceProvider({ ...resourceOptions, clock });
  const gateway = createHostModelProviderGateway({
    provider,
    resourceProvider,
    resourceOfferId: requireText(bindingOptions.resourceOfferId, "inferenceBinding.resourceOfferId"),
    capabilityProfileRef: requireText(bindingOptions.capabilityProfileRef, "inferenceBinding.capabilityProfileRef"),
    requestedCapacity: normalizeCapacity(bindingOptions.requestedCapacity),
    generationProfileRef
  });
  const planner = createModelTaskPlanner({
    ...hostPlannerOptions,
    modelProvider: gateway,
    taskContextProvider,
    generationProfileRef,
    requireLocalProvider: true,
    clock
  });
  const taskExecutor = createModelBackedTaskExecutor({ planner, resultVerifier });

  return Object.freeze({
    contractVersion: "cormia.host-model-task-composition/0.1",
    modelProvider: gateway,
    resourceProvider,
    planner,
    taskExecutor
  });
}
