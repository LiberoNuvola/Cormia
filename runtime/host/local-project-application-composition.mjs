/**
 * Host-owned application composition for one local Cormia Supervisor.
 *
 * It joins the already-constructed per-project Runtimes and durable Task
 * Stores with the existing Runtime Registry and Supervisor, then supplies
 * the fixed local Model Task Executor from the host model composition.
 *
 * Project identity, mandate/consent/revocation providers, task routing,
 * operation adapters, Task Stores and concrete ResourceManager execution
 * remain host-supplied. This module does not start a process or Supervisor.
 */
import { createProjectRuntimeRegistry } from "../core/project-runtime-registry.mjs";
import { createProjectSupervisor } from "../core/project-supervisor.mjs";
import { createLlamaCppHostModelTaskComposition } from "./llama-cpp-model-task-composition.mjs";

const APPLICATION_OPTIONS = Object.freeze([
  "projectRuntimes", "projectStores", "taskRoutingProvider", "supervisorLockPath",
  "llamaCpp", "localResourceProvider", "resourceProvider", "inferenceBinding", "taskContextProvider",
  "resultVerifier", "plannerOptions", "supervisorOptions", "modelTaskExecutionRouter", "clock"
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

/**
 * Compose the existing multi-project Runtime Registry and Supervisor with
 * one fixed local llama.cpp → Resource Provider → Gateway → Planner → Executor
 * path. Trusted project/runtime registrations and stores are never created
 * or inferred here; the host supplies them explicitly.
 *
 * Construction is inert. The caller retains explicit lifecycle ownership
 * through supervisor.start(), runCycle() and stop().
 */
export function createLocalProjectApplicationComposition(options = {}) {
  const config = readOptions(
    options,
    "applicationComposition",
    APPLICATION_OPTIONS,
    [
      "projectRuntimes", "projectStores", "taskRoutingProvider", "supervisorLockPath"
    ]
  );
  const {
    projectRuntimes, projectStores, taskRoutingProvider, supervisorLockPath,
    llamaCpp, localResourceProvider, resourceProvider, inferenceBinding, taskContextProvider,
    resultVerifier, plannerOptions = {}, supervisorOptions = {},
    modelTaskExecutionRouter, clock = () => new Date()
  } = config;

  assertSameProjectRegistrations(projectRuntimes, projectStores);
  const usesRouter = modelTaskExecutionRouter !== undefined;
  let modelTaskComposition = null;
  let selectedTaskExecutor;
  if (usesRouter) {
    if (!modelTaskExecutionRouter || typeof modelTaskExecutionRouter.executeTask !== "function") {
      throw new TypeError("modelTaskExecutionRouter.executeTask is required.");
    }
    const modelSpecificOptions = [
      "llamaCpp", "localResourceProvider", "resourceProvider", "inferenceBinding",
      "taskContextProvider", "resultVerifier", "plannerOptions"
    ];
    if (modelSpecificOptions.some(key => Object.hasOwn(config, key))) {
      throw new TypeError(
        "A modelTaskExecutionRouter cannot be combined with the fixed llamaCpp composition options."
      );
    }
    selectedTaskExecutor = modelTaskExecutionRouter;
  } else {
    if (!llamaCpp || !inferenceBinding || !taskContextProvider || !resultVerifier) {
      throw new TypeError(
        "The fixed llama.cpp composition requires llamaCpp, inferenceBinding, taskContextProvider and resultVerifier."
      );
    }
    if ((localResourceProvider === undefined) === (resourceProvider === undefined)) {
      throw new TypeError(
        "Provide exactly one of localResourceProvider options or a precomposed resourceProvider port."
      );
    }
    modelTaskComposition = createLlamaCppHostModelTaskComposition({
      llamaCpp, localResourceProvider, resourceProvider, inferenceBinding, taskContextProvider,
      resultVerifier, plannerOptions, clock
    });
    selectedTaskExecutor = modelTaskComposition.taskExecutor;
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

  // Registry and Supervisor deliberately share the same host routing port.
  const runtimeRegistry = createProjectRuntimeRegistry({ projectRuntimes, taskRoutingProvider });
  const supervisor = createProjectSupervisor({
    projectStores,
    runtimeRegistry,
    taskRoutingProvider,
    taskExecutor: selectedTaskExecutor,
    supervisorLockPath,
    ...hostSupervisorOptions,
    clock
  });

  return Object.freeze({
    contractVersion: "cormia.local-project-application-composition/0.1",
    modelTaskComposition,
    modelTaskExecutionRouter: usesRouter ? modelTaskExecutionRouter : null,
    runtimeRegistry,
    supervisor
  });
}
