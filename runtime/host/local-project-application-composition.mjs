/**
 * Host-owned application composition for one local Cormia Supervisor.
 *
 * It joins host-supplied project Runtimes and durable Task Stores with the
 * existing Runtime Registry and Supervisor. Exactly one host-selected
 * ModelProvider source is composed through the common Gateway/Planner path:
 * the legacy llama.cpp config or an already-built ModelProvider port.
 *
 * The host owns provider selection and lifecycle. It may inject a per-attempt
 * host Model Task Router, or use one fixed provider composition. This module
 * never switches models inside a task attempt, starts a provider process, or
 * silently falls back to another backend.
 */
import { assertModelProviderPort } from "../core/model-provider-contract.mjs";
import {
  TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION
} from "../core/task-attempt-activity-journal.mjs";
import { createProjectRuntimeRegistry } from "../core/project-runtime-registry.mjs";
import { createProjectSupervisor } from "../core/project-supervisor.mjs";
import { createHostModelTaskComposition } from "./model-task-composition.mjs";
import { createLlamaCppHostModelTaskComposition } from "./llama-cpp-model-task-composition.mjs";

const APPLICATION_OPTIONS = Object.freeze([
  "projectRuntimes", "projectStores", "taskRoutingProvider", "supervisorLockPath",
  "llamaCpp", "modelProvider", "generationProfileRef",
  "localResourceProvider", "resourceProvider", "inferenceBinding", "taskContextProvider",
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

function resolveProjectAttemptActivityJournal(entry) {
  const declared = entry.attemptActivityJournal;
  const runtimePort = entry.runtime?.attemptActivityJournal;
  if (declared !== undefined && runtimePort !== undefined && declared !== runtimePort) {
    throw new TypeError(
      "projectRuntimes[" + entry.projectRef +
      "].attemptActivityJournal must be the exact instance attached to its Project Runtime."
    );
  }
  const journal = declared ?? runtimePort;
  if (journal !== undefined &&
      (journal.contractVersion !== TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION ||
       journal.projectRef !== entry.projectRef ||
       typeof journal.recordAttemptOpened !== "function" ||
       typeof journal.recordAttemptInterrupted !== "function" ||
       typeof journal.recordAttemptClosed !== "function" ||
       typeof journal.recordInvocationIntent !== "function" ||
       typeof journal.recordInvocationDispatched !== "function" ||
       typeof journal.recordInvocationSettled !== "function" ||
       typeof journal.recordActivityReconciliation !== "function" ||
       typeof journal.read !== "function" ||
       typeof journal.getAttempt !== "function" ||
       typeof journal.listOpenAttempts !== "function" ||
       typeof journal.listOutstandingActivities !== "function")) {
    throw new TypeError(
      "projectRuntimes[" + entry.projectRef +
      "].attemptActivityJournal must be a complete project-bound host port."
    );
  }
  return journal;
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

// A Project Runtime composition may carry host-only recovery ports alongside
// its model-facing runtime. Bind those ports to the matching Task Store by
// projectRef so callers cannot accidentally omit Docker/filesystem recovery
// while composing the outer Supervisor.
function bindProjectRecoveryPorts(projectRuntimes, projectStores) {
  const portsByProject = new Map(projectRuntimes.map(entry => [
    entry.projectRef,
    {
      effectReceiptVerifier: entry.effectReceiptVerifier,
      effectRecovery: entry.effectRecovery,
      dockerExecutionRecovery: entry.dockerExecutionRecovery,
      attemptActivityJournal: resolveProjectAttemptActivityJournal(entry)
    }
  ]));
  const recoveryKeys = [
    "effectReceiptVerifier",
    "effectRecovery",
    "dockerExecutionRecovery",
    "attemptActivityJournal"
  ];
  return projectStores.map(store => {
    const inherited = portsByProject.get(store.projectRef);
    const bound = { ...store };
    for (const key of recoveryKeys) {
      const composedPort = inherited?.[key];
      const explicitPort = store[key];
      if (composedPort !== undefined && explicitPort !== undefined &&
          composedPort !== explicitPort) {
        throw new TypeError(
          "projectStores[" + store.projectRef + "]." + key +
          " conflicts with the Project Runtime composition host port."
        );
      }
      if (explicitPort === undefined && composedPort !== undefined) {
        bound[key] = composedPort;
      }
    }
    return Object.freeze(bound);
  });
}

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
    llamaCpp, modelProvider, generationProfileRef,
    localResourceProvider, resourceProvider, inferenceBinding, taskContextProvider,
    resultVerifier, plannerOptions = {}, supervisorOptions = {},
    modelTaskExecutionRouter, clock = () => new Date()
  } = config;

  assertSameProjectRegistrations(projectRuntimes, projectStores);
  const usesLlamaCpp = llamaCpp !== undefined;
  const usesInjectedProvider = modelProvider !== undefined;
  const usesRouter = modelTaskExecutionRouter !== undefined;
  if (Number(usesLlamaCpp) + Number(usesInjectedProvider) + Number(usesRouter) !== 1) {
    throw new TypeError(
      "Provide exactly one of llamaCpp configuration, a host-injected modelProvider, or modelTaskExecutionRouter."
    );
  }

  let selectedTaskExecutor;
  let modelTaskComposition = null;
  if (usesRouter) {
    if (!modelTaskExecutionRouter ||
        typeof modelTaskExecutionRouter.executeTask !== "function") {
      throw new TypeError("modelTaskExecutionRouter.executeTask is required.");
    }
    const modelSpecificOptions = [
      "llamaCpp", "modelProvider", "generationProfileRef", "localResourceProvider",
      "resourceProvider", "inferenceBinding", "taskContextProvider", "resultVerifier",
      "plannerOptions"
    ];
    if (modelSpecificOptions.some(key => Object.hasOwn(config, key))) {
      throw new TypeError(
        "A modelTaskExecutionRouter cannot be combined with fixed provider composition options."
      );
    }
    selectedTaskExecutor = modelTaskExecutionRouter;
  } else {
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

  const runtimeRegistrations = projectRuntimes.map(entry => ({
    projectRef: entry.projectRef,
    runtime: entry.runtime
  }));
  const supervisorProjectStores = bindProjectRecoveryPorts(projectRuntimes, projectStores);
  const runtimeRegistry = createProjectRuntimeRegistry({
    projectRuntimes: runtimeRegistrations,
    taskRoutingProvider
  });
  if (!usesRouter) {
    const sharedCompositionOptions = {
      localResourceProvider,
      resourceProvider,
      inferenceBinding,
      taskContextProvider,
      resultVerifier,
      plannerOptions,
      clock
    };
    modelTaskComposition = usesLlamaCpp
      ? createLlamaCppHostModelTaskComposition({ ...sharedCompositionOptions, llamaCpp })
      : createHostModelTaskComposition({
          ...sharedCompositionOptions,
          modelProvider,
          generationProfileRef
        });
    selectedTaskExecutor = modelTaskComposition.taskExecutor;
  }
  const supervisor = createProjectSupervisor({
    projectStores: supervisorProjectStores,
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
