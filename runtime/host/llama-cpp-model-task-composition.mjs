/**
 * Compatibility factory for the original llama.cpp local inference path.
 *
 * The generic composition is provider-neutral; this wrapper only constructs
 * the selected llama.cpp ModelProvider and delegates to that shared path.
 */
import { createLlamaCppModelProvider } from "../core/llama-cpp-model-provider.mjs";
import { createHostModelTaskComposition } from "./model-task-composition.mjs";

const MODEL_PROVIDER_OPTIONS = Object.freeze([
  "baseUrl", "modelId", "generationProfileRef", "descriptor", "apiKey",
  "enableThinking", "timeoutMs", "maxResponseBytes", "maxInputCharacters",
  "maxOutputTokens", "temperature", "topP", "fetchImpl"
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

export function createLlamaCppHostModelTaskComposition({
  llamaCpp,
  localResourceProvider,
  resourceProvider,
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
  const modelProvider = createLlamaCppModelProvider({ ...modelOptions, clock });

  return createHostModelTaskComposition({
    modelProvider,
    generationProfileRef,
    localResourceProvider,
    resourceProvider,
    inferenceBinding,
    taskContextProvider,
    resultVerifier,
    plannerOptions,
    clock
  });
}
