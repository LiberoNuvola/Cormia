/**
 * Host-owned application composition for one local Cormia Supervisor.
 *
 * It joins host-supplied project Runtimes and durable Task Stores with the
 * existing Runtime Registry and Supervisor. Exactly one host-selected
 * ModelProvider source is composed through the common Gateway/Planner path:
 * the legacy llama.cpp config or an already-built ModelProvider port.
 *
 * The host owns provider selection and lifecycle. This module never switches
 * models, starts a provider process, or silently falls back to another backend.
 */
import { assertModelProviderPort } from "../core/model-provider-contract.mjs";
import { createProjectRuntimeRegistry } from "../core/project-runtime-registry.mjs";
import { createProjectSupervisor } from "../core/project-supervisor.mjs";
import { createHostModelTaskComposition } from "./model-task-composition.mjs";
import { createLlamaCppHostModelTaskComposition } from "./llama-cpp-model-task-composition.mjs";

const APPLICATION_OPTIONS = Object.freeze([
  "projectRuntimes", "projectStores", "taskRoutingProvider", "supervisorLockPath",
  "llamaCpp", "modelProvider", "generationProfileRef",
  "localResourceProvider", "resourceProvider", "inferenceBinding", "taskContextProvider",
  "resultVerifier", "plannerOptions", "supervisorOptions", "clock"
]);
const SUPERVISOR_OPTIONS = Object.freeze([
  "actorRef", "workerRefFactory", "eventIdFactory", "maxGlobalConcurrency", "casRetries"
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

function requireText(value, label, maxLength = 512) {
  if (typeof value !== "string" ||
      value.length === 0 ||
      value.trim() !== value ||
      value.length > maxLength ||
      (typeof value.isWellFormed === "function" && !value.isWellFormed())) {
    throw new TypeError(label + " must be a non-empty bounded string.");
  }
  return value;
}

function projectRefs(registrations, label) {
  if (!Array.isArray(registrations) || registrations.length < 1 || registrations.length > 256) {
    throw new TypeError(label + " must contain between 1 and 256 project registrations.");
  }
  const refs = registrations.map((entry, index) => {
    if (!isPlainRecord(entry)) {
      throw new TypeError(label + "[" + index + "] must be a plain registration object.");
    }
    return requireText(entry.projectRef, label + "[" + index + "].projectRef", 512);
  });
  if (new Set(refs).size !== refs.length) {
    throw new TypeError(label + " must not contain duplicate projectRefs.");
  }
  return refs.sort();
}

function assertSameProjectRegistrations(projectRuntimes, projectStores) {
  const runtimeRefs = projectRefs(projectRuntimes, "projectRuntimes");
  const storeRefs = projectRefs(projectStores, "projectStores");
  if (runtimeRefs.length !== storeRefs.length ||
      runtimeRefs.some((projectRef, index) => projectRef !== storeRefs[index])) {
    throw new TypeError(
      "projectRuntimes and projectStores must register the exact same unique projectRefs."
    );
  }
}

export function createLocalProjectApplicationComposition(options = {}) {
  const config = readOptions(
    options,
    "applicationComposition",
    APPLICATION_OPTIONS,
    [
      "projectRuntimes", "projectStores", "taskRoutingProvider", "supervisorLockPath",
      "inferenceBinding", "taskContextProvider", "resultVerifier"
    ]
  );
  const {
    projectRuntimes, projectStores, taskRoutingProvider, supervisorLockPath,
    llamaCpp, modelProvider, generationProfileRef,
    localResourceProvider, resourceProvider, inferenceBinding, taskContextProvider,
    resultVerifier, plannerOptions = {}, supervisorOptions = {}, clock = () => new Date()
  } = config;

  assertSameProjectRegistrations(projectRuntimes, projectStores);
  const usesLlamaCpp = llamaCpp !== undefined;
  const usesInjectedProvider = modelProvider !== undefined;
  if (usesLlamaCpp === usesInjectedProvider) {
    throw new TypeError("Provide exactly one of llamaCpp configuration or a host-injected modelProvider.");
  }
  if (usesInjectedProvider) {
    assertModelProviderPort(modelProvider);
    requireText(generationProfileRef, "generationProfileRef", 256);
  } else if (generationProfileRef !== undefined) {
    throw new TypeError("generationProfileRef is supplied by the llamaCpp configuration.");
  }
  if ((localResourceProvider === undefined) === (resourceProvider === undefined)) {
    throw new TypeError(
      "Provide exactly one of localResourceProvider options or a precomposed resourceProvider port."
    );
  }
  if (!taskRoutingProvider ||
      typeof taskRoutingProvider.resolveVerifiedTaskRoute !== "function") {
    throw new TypeError("A trusted taskRoutingProvider.resolveVerifiedTaskRoute port is required.");
  }
  requireText(supervisorLockPath, "supervisorLockPath", 8_192);
  if (!isPlainRecord(plannerOptions)) throw new TypeError("plannerOptions must be a plain object.");
  const hostSupervisorOptions = readOptions(
    supervisorOptions, "supervisorOptions", SUPERVISOR_OPTIONS
  );
  if (typeof clock !== "function") throw new TypeError("clock must be a trusted host function.");

  const runtimeRegistry = createProjectRuntimeRegistry({ projectRuntimes, taskRoutingProvider });
  const sharedCompositionOptions = {
    localResourceProvider,
    resourceProvider,
    inferenceBinding,
    taskContextProvider,
    resultVerifier,
    plannerOptions,
    clock
  };
  const modelTaskComposition = usesLlamaCpp
    ? createLlamaCppHostModelTaskComposition({ ...sharedCompositionOptions, llamaCpp })
    : createHostModelTaskComposition({
        ...sharedCompositionOptions,
        modelProvider,
        generationProfileRef
      });
  const supervisor = createProjectSupervisor({
    projectStores,
    runtimeRegistry,
    taskRoutingProvider,
    taskExecutor: modelTaskComposition.taskExecutor,
    supervisorLockPath,
    ...hostSupervisorOptions,
    clock
  });

  return Object.freeze({
    contractVersion: "cormia.local-project-application-composition/0.1",
    modelTaskComposition,
    runtimeRegistry,
    supervisor
  });
}
