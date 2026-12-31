/**
 * Host composition for one Project Runtime with task-scoped read-only worktrees.
 *
 * This factory reuses the existing Project Runtime / Plan-Execute Capability
 * Broker. It does not create a second authority, broker, supervisor or task
 * store. The host supplies the verified task authority, trusted project
 * resolver, resource admission and current effective read-policy ports.
 * Read-policy paths are interpreted relative to the host-pinned project root.
 *
 * Construction is inert. A task worktree is created only by the explicit
 * host-only prepareTaskWorkspace() call after task, session and read policy
 * have been checked. The model never receives this method or filesystem roots.
 */

import { createProjectRuntime } from "../core/project-runtime-registry.mjs";
import {
  TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION
} from "../core/task-attempt-activity-journal.mjs";
import { createTaskWorktreeManager } from "../reference-worker/git-task-worktree-manager.mjs";
import {
  createTaskWorktreeReadOnlyOperationAdapters
} from "../reference-worker/task-worktree-readonly-operation-adapters.mjs";
import {
  createTaskWorktreeWorkspaceOperationAdapters,
  createTaskWorktreeEffectReconciler
} from "../reference-worker/task-worktree-workspace-operation-adapters.mjs";
import {
  createDockerTaskExecutionRecoveryAdapter,
  createDockerTaskWorktreeTestRunner,
  createTaskWorktreeTestOperationAdapter
} from "../reference-worker/task-worktree-test-operation-adapter.mjs";
import { createProjectTaskRecoveryCoordinator } from "./project-task-recovery-coordinator.mjs";

const OPTION_KEYS = Object.freeze([
  "projectRef",
  "repositoryRef",
  "repositoryPath",
  "worktreeBasePath",
  "baseRef",
  "projectRootRelativePath",
  "gitExecutable",
  "commandTimeoutMs",
  "maxCommandOutputBytes",
  "trustedProjectResolver",
  "taskAuthorityProvider",
  "resourceAdmissionProvider",
  "resourceProvider",
  "readPolicyProvider",
  "writePolicyProvider",
  "effectJournal",
  "attemptActivityJournal",
  "dockerExecutionJournal",
  "dockerExecutionRecovery",
  "dockerExecutable",
  "dockerContext",
  "dockerStopGraceMs",
  "executionProfiles",
  "testRunner",
  "maxWriteFileBytes",
  "maxFileBytes",
  "maxDirectoryEntries",
  "clock",
  "idFactory",
  "maxSteps",
  "maxPlanBytes",
  "maxResultBytes"
]);

const TASK_FIELDS = Object.freeze([
  "taskId",
  "manifestDigest",
  "requestedOperations",
  "expiresAt"
]);

const POLICY_FIELDS = Object.freeze([
  "taskRef",
  "manifestDigest",
  "readableFiles",
  "listableDirectories"
]);

const WRITE_POLICY_FIELDS = Object.freeze([
  "taskRef",
  "manifestDigest",
  "creatableFiles",
  "replaceableFiles"
]);

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_TASK_REF_LENGTH = 256;
const MAX_POLICY_PATHS = 2_048;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/iu;
const ALLOWED_READ_OPERATIONS = new Set(["workspace.list", "workspace.read"]);
const MUTATING_WORKSPACE_OPERATIONS = new Set([
  "workspace.create", "workspace.replace", "workspace.test"
]);

export class TaskWorktreeProjectRuntimeCompositionError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "TaskWorktreeProjectRuntimeCompositionError";
    this.code = code;
  }
}

function exactDataObject(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function isText(value, maxLength = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= maxLength &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function readOptions(value) {
  if (!exactDataObject(value, [
    "projectRef",
    "repositoryRef",
    "repositoryPath",
    "worktreeBasePath",
    "baseRef",
    "trustedProjectResolver",
    "taskAuthorityProvider",
    "resourceAdmissionProvider",
    "readPolicyProvider"
  ], OPTION_KEYS.filter(key => ![
    "projectRef",
    "repositoryRef",
    "repositoryPath",
    "worktreeBasePath",
    "baseRef",
    "trustedProjectResolver",
    "taskAuthorityProvider",
    "resourceAdmissionProvider",
    "readPolicyProvider"
  ].includes(key)))) {
    throw new TypeError("Task worktree Project Runtime options have an invalid shape.");
  }
  return value;
}

function resolveNow(clock) {
  let raw;
  try {
    raw = clock();
  } catch {
    throw new TaskWorktreeProjectRuntimeCompositionError("HOST_CLOCK_UNAVAILABLE");
  }
  const milliseconds = raw instanceof Date ? raw.getTime() :
    typeof raw === "string" ? Date.parse(raw) :
    typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new TaskWorktreeProjectRuntimeCompositionError("HOST_CLOCK_INVALID");
  }
  return milliseconds;
}

function validateVerifiedTask(value, expectedTaskRef) {
  if (!exactDataObject(value, TASK_FIELDS) ||
      value.taskId !== expectedTaskRef ||
      !isText(value.taskId, MAX_TASK_REF_LENGTH) ||
      typeof value.manifestDigest !== "string" ||
      !DIGEST_PATTERN.test(value.manifestDigest) ||
      !Array.isArray(value.requestedOperations) ||
      value.requestedOperations.length < 1 ||
      value.requestedOperations.length > 128 ||
      !value.requestedOperations.every(operation =>
        isText(operation, 128)
      ) ||
      new Set(value.requestedOperations).size !== value.requestedOperations.length ||
      !(value.expiresAt === null ||
        (typeof value.expiresAt === "string" && Number.isFinite(Date.parse(value.expiresAt))))) {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_TASK_PROJECTION_INVALID");
  }
  return Object.freeze({
    taskId: value.taskId,
    manifestDigest: value.manifestDigest,
    requestedOperations: Object.freeze([...value.requestedOperations]),
    expiresAt: value.expiresAt
  });
}

function normalizePolicyPaths(values, { directories = false } = {}) {
  if (!Array.isArray(values) || values.length > MAX_POLICY_PATHS) {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
  }
  const normalized = values.map(value => {
    if (!isText(value, 512) || value.includes("\0") || value.includes("\\")) {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
    }
    if (directories && value === ".") return ".";
    if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
    }
    const segments = value.split("/");
    if (segments.length === 0 || segments.some(segment =>
      segment.length === 0 || segment === "." || segment === ".." ||
      /[<>:"|?*\x00-\x1f]/.test(segment) ||
      segment.endsWith(".") || segment.endsWith(" ") ||
      WINDOWS_RESERVED_NAME.test(segment))) {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
    }
    return segments.join("/");
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
  }
  return Object.freeze(normalized);
}

function requireSynchronousReadPolicy(value) {
  let then;
  try {
    then = value?.then;
  } catch {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
  }
  if (typeof then === "function") {
    // Reject async policy providers, but consume their rejection before returning
    // the synchronous-contract error to the caller.
    void Promise.resolve(value).catch(() => {});
    throw new TaskWorktreeProjectRuntimeCompositionError(
      "VERIFIED_READ_POLICY_MUST_BE_SYNCHRONOUS"
    );
  }
  return value;
}

function validateReadPolicy(value, taskRef, manifestDigest) {
  if (!exactDataObject(value, POLICY_FIELDS) ||
      value.taskRef !== taskRef ||
      value.manifestDigest !== manifestDigest ||
      typeof value.manifestDigest !== "string" ||
      !DIGEST_PATTERN.test(value.manifestDigest) ||
      !Array.isArray(value.readableFiles) ||
      !Array.isArray(value.listableDirectories) ||
      value.readableFiles.length + value.listableDirectories.length < 1) {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_INVALID");
  }

  return Object.freeze({
    taskRef,
    manifestDigest,
    readableFiles: normalizePolicyPaths(value.readableFiles),
    listableDirectories: normalizePolicyPaths(value.listableDirectories, { directories: true })
  });
}

function requireSynchronousWritePolicy(value) {
  let then;
  try { then = value?.then; }
  catch { throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_WRITE_POLICY_INVALID"); }
  if (typeof then === "function") {
    void Promise.resolve(value).catch(() => {});
    throw new TaskWorktreeProjectRuntimeCompositionError(
      "VERIFIED_WRITE_POLICY_MUST_BE_SYNCHRONOUS"
    );
  }
  return value;
}

function validateWritePolicy(value, taskRef, expectedManifestDigest = null) {
  if (!exactDataObject(value, WRITE_POLICY_FIELDS) ||
      value.taskRef !== taskRef ||
      typeof value.manifestDigest !== "string" ||
      !DIGEST_PATTERN.test(value.manifestDigest) ||
      (expectedManifestDigest !== null && value.manifestDigest !== expectedManifestDigest) ||
      !Array.isArray(value.creatableFiles) ||
      !Array.isArray(value.replaceableFiles)) {
    throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_WRITE_POLICY_INVALID");
  }
  return Object.freeze({
    taskRef,
    manifestDigest: value.manifestDigest,
    creatableFiles: normalizePolicyPaths(value.creatableFiles),
    replaceableFiles: normalizePolicyPaths(value.replaceableFiles)
  });
}

function resolveVerifiedWritePolicy(provider, taskRef, expectedManifestDigest = null) {
  let raw;
  try { raw = provider.resolveVerifiedWritePolicy({ taskRef }); }
  catch { throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_WRITE_POLICY_UNAVAILABLE"); }
  requireSynchronousWritePolicy(raw);
  return validateWritePolicy(raw, taskRef, expectedManifestDigest);
}

function sameWritePolicy(left, right) {
  return left.taskRef === right.taskRef &&
    left.manifestDigest === right.manifestDigest &&
    sameStringSet(left.creatableFiles, right.creatableFiles) &&
    sameStringSet(left.replaceableFiles, right.replaceableFiles);
}

function bindWritePolicy(adapter, provider, operation) {
  const pathsField = operation === "workspace.create" ? "creatableFiles" : "replaceableFiles";
  const deniedCode = operation === "workspace.create"
    ? "TASK_WORKSPACE_CREATE_NOT_ALLOWLISTED"
    : "TASK_WORKSPACE_REPLACE_NOT_ALLOWLISTED";
  return Object.freeze({
    validateInput(input, context) {
      const normalized = adapter.validateInput(input, context);
      const policy = resolveVerifiedWritePolicy(provider, context.taskRef);
      if (!policy[pathsField].includes(normalized.path)) {
        throw new TaskWorktreeProjectRuntimeCompositionError(deniedCode);
      }
      return normalized;
    },
    execute(context) {
      const assertPolicyActive = () => {
        const policy = resolveVerifiedWritePolicy(
          provider,
          context.taskRef,
          context.manifestDigest
        );
        if (!policy[pathsField].includes(context.input?.path)) {
          throw new TaskWorktreeProjectRuntimeCompositionError(deniedCode);
        }
      };
      assertPolicyActive();
      if (typeof context.assertResourceActive !== "function") {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "MUTATING_WORKSPACE_RESOURCE_LEASE_REQUIRED"
        );
      }
      const assertActiveAndPolicy = () => {
        context.assertResourceActive();
        // The workspace adapter invokes this callback again after acquiring
        // its per-path lock and immediately before each mutation boundary.
        assertPolicyActive();
      };
      return adapter.execute(Object.freeze({
        ...context,
        assertResourceActive: assertActiveAndPolicy
      }));
    }
  });
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false;
  const normalizedLeft = [...left].sort();
  const normalizedRight = [...right].sort();
  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function sameVerifiedTask(left, right) {
  return left.taskId === right.taskId &&
    left.manifestDigest === right.manifestDigest &&
    left.expiresAt === right.expiresAt &&
    sameStringSet(left.requestedOperations, right.requestedOperations);
}

function sameReadPolicy(left, right) {
  return left.taskRef === right.taskRef &&
    left.manifestDigest === right.manifestDigest &&
    sameStringSet(left.readableFiles, right.readableFiles) &&
    sameStringSet(left.listableDirectories, right.listableDirectories);
}

function safeWorkspaceReceipt(
  workspace,
  expectedProjectRef,
  expectedTaskRef,
  expectedProjectRootRelativePath
) {
  if (!workspace ||
      workspace.projectRef !== expectedProjectRef ||
      workspace.taskRef !== expectedTaskRef ||
      workspace.projectRootRelativePath !== expectedProjectRootRelativePath ||
      workspace.state !== "ready" ||
      typeof workspace.workspaceRef !== "string" ||
      typeof workspace.baseCommit !== "string") {
    throw new TaskWorktreeProjectRuntimeCompositionError("TASK_WORKSPACE_RECEIPT_INVALID");
  }
  return Object.freeze({
    projectRef: workspace.projectRef,
    taskRef: workspace.taskRef,
    workspaceRef: workspace.workspaceRef,
    projectRootRelativePath: workspace.projectRootRelativePath,
    baseCommit: workspace.baseCommit,
    state: workspace.state
  });
}

export function createTaskWorktreeProjectRuntimeComposition(options = {}) {
  const config = readOptions(options);
  const {
    projectRef,
    repositoryRef,
    repositoryPath,
    worktreeBasePath,
    baseRef,
    projectRootRelativePath = ".",
    trustedProjectResolver,
    taskAuthorityProvider,
    resourceAdmissionProvider,
    resourceProvider,
    readPolicyProvider,
    writePolicyProvider,
    effectJournal,
    attemptActivityJournal,
    dockerExecutionJournal,
    dockerExecutionRecovery: providedDockerExecutionRecovery,
    dockerExecutable = "docker",
    dockerContext = "default",
    dockerStopGraceMs = 2_000,
    executionProfiles,
    testRunner,
    clock = () => new Date(),
    idFactory,
    maxSteps,
    maxPlanBytes,
    maxResultBytes,
    gitExecutable = "git",
    commandTimeoutMs,
    maxCommandOutputBytes,
    maxFileBytes,
    maxWriteFileBytes,
    maxDirectoryEntries
  } = config;

  if (!isText(projectRef) || !isText(repositoryRef) ||
      typeof repositoryPath !== "string" || repositoryPath.length === 0 ||
      typeof worktreeBasePath !== "string" || worktreeBasePath.length === 0 ||
      typeof baseRef !== "string" || baseRef.length === 0) {
    throw new TypeError("Project, repository, worktree and base references are required.");
  }
  if (attemptActivityJournal !== undefined &&
      (attemptActivityJournal.contractVersion !== TASK_ATTEMPT_ACTIVITY_JOURNAL_CONTRACT_VERSION ||
       attemptActivityJournal.projectRef !== projectRef ||
       typeof attemptActivityJournal.recordAttemptOpened !== "function" ||
       typeof attemptActivityJournal.recordAttemptInterrupted !== "function" ||
       typeof attemptActivityJournal.recordAttemptClosed !== "function" ||
       typeof attemptActivityJournal.recordInvocationIntent !== "function" ||
       typeof attemptActivityJournal.recordInvocationDispatched !== "function" ||
       typeof attemptActivityJournal.recordInvocationSettled !== "function" ||
       typeof attemptActivityJournal.recordActivityReconciliation !== "function" ||
       typeof attemptActivityJournal.read !== "function" ||
       typeof attemptActivityJournal.getAttempt !== "function" ||
       typeof attemptActivityJournal.listOpenAttempts !== "function" ||
       typeof attemptActivityJournal.listOutstandingActivities !== "function")) {
    throw new TypeError("attemptActivityJournal must be a complete port bound to this Project Runtime.");
  }
  if (!trustedProjectResolver ||
      typeof trustedProjectResolver.createTaskSession !== "function" ||
      !taskAuthorityProvider ||
      typeof taskAuthorityProvider.loadVerifiedTask !== "function" ||
      typeof taskAuthorityProvider.revalidateVerifiedTask !== "function" ||
      !resourceAdmissionProvider ||
      typeof resourceAdmissionProvider.resolveRequirement !== "function" ||
      !readPolicyProvider ||
      typeof readPolicyProvider.resolveVerifiedReadPolicy !== "function" ||
      typeof clock !== "function" ||
      (writePolicyProvider !== undefined &&
        (typeof writePolicyProvider?.resolveVerifiedWritePolicy !== "function" ||
         effectJournal?.contractVersion !== "cormia.task-worktree-effect-journal/0.1" ||
         effectJournal.projectRef !== projectRef ||
         typeof effectJournal.recordIntent !== "function" ||
         typeof effectJournal.recordOutcome !== "function" ||
         typeof effectJournal.recordReconciliation !== "function" ||
         typeof effectJournal.listPending !== "function" ||
         typeof effectJournal.read !== "function" ||
         typeof effectJournal.verifyAppliedEvidence !== "function")) ||
      (dockerExecutionJournal !== undefined &&
        (dockerExecutionJournal.contractVersion !== "cormia.docker-task-execution-journal/0.1" ||
         dockerExecutionJournal.projectRef !== projectRef ||
         typeof dockerExecutionJournal.recordIntent !== "function" ||
         typeof dockerExecutionJournal.recordStartRequested !== "function" ||
         typeof dockerExecutionJournal.recordCliStarted !== "function" ||
         typeof dockerExecutionJournal.recordTerminal !== "function" ||
         typeof dockerExecutionJournal.recordReconciliation !== "function" ||
         typeof dockerExecutionJournal.recordContainerRemoved !== "function" ||
         typeof dockerExecutionJournal.listPending !== "function")) ||
      ((executionProfiles !== undefined || testRunner !== undefined) &&
        (!Array.isArray(executionProfiles) ||
         (typeof testRunner?.run !== "function" && dockerExecutionJournal === undefined))) ||
      (testRunner !== undefined && typeof testRunner?.run !== "function") ||
      (dockerExecutionJournal !== undefined && testRunner !== undefined &&
        testRunner.executionJournal !== dockerExecutionJournal) ||
      (providedDockerExecutionRecovery !== undefined &&
        (dockerExecutionJournal === undefined || testRunner === undefined ||
         !exactDataObject(providedDockerExecutionRecovery, [
           "contractVersion", "projectRef", "reconcileTaskExecutions"
         ]) ||
         providedDockerExecutionRecovery.contractVersion !== "cormia.docker-task-execution-recovery/0.1" ||
         providedDockerExecutionRecovery.projectRef !== projectRef ||
         typeof providedDockerExecutionRecovery.reconcileTaskExecutions !== "function")) ||
      (dockerExecutionJournal !== undefined && testRunner !== undefined &&
        providedDockerExecutionRecovery === undefined) ||
      ((writePolicyProvider !== undefined || executionProfiles !== undefined) &&
        typeof resourceProvider?.withLease !== "function")) {
    throw new TypeError("Trusted Project Runtime authority, policy, resource and test ports are required.");
  }

  const worktreeManager = createTaskWorktreeManager({
    repositoryPath,
    worktreeBasePath,
    projectRef,
    repositoryRef,
    baseRef,
    projectRootRelativePath,
    ...(gitExecutable === undefined ? {} : { gitExecutable }),
    ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
    ...(maxCommandOutputBytes === undefined ? {} : { maxCommandOutputBytes })
  });

  const readonlyAdapters = createTaskWorktreeReadOnlyOperationAdapters({
    worktreeManager,
    readPolicyProvider,
    ...(maxFileBytes === undefined ? {} : { maxFileBytes }),
    ...(maxDirectoryEntries === undefined ? {} : { maxDirectoryEntries })
  });
  const operationAdapters = { ...readonlyAdapters };
  let reconcilePendingTaskEffects = null;
  if (effectJournal !== undefined) {
    // Host reconciliation is independent of whether new write operations are
    // currently enabled; recovery must remain available for old intents.
    reconcilePendingTaskEffects = createTaskWorktreeEffectReconciler({
      worktreeManager,
      effectJournal
    });
  }

  if (writePolicyProvider !== undefined) {
    const writeAdapters = createTaskWorktreeWorkspaceOperationAdapters({
      worktreeManager,
      effectJournal,
      ...(maxWriteFileBytes === undefined ? {} : { maxFileBytes: maxWriteFileBytes })
    });
    operationAdapters["workspace.create"] = bindWritePolicy(
      writeAdapters["workspace.create"], writePolicyProvider, "workspace.create"
    );
    operationAdapters["workspace.replace"] = bindWritePolicy(
      writeAdapters["workspace.replace"], writePolicyProvider, "workspace.replace"
    );
  }

  const selectedTestRunner = testRunner ??
    (dockerExecutionJournal === undefined
      ? null
      : createDockerTaskWorktreeTestRunner({
          executionJournal: dockerExecutionJournal,
          dockerExecutable,
          dockerContext,
          stopGraceMs: dockerStopGraceMs
        }));

  if (executionProfiles !== undefined) {
    operationAdapters["workspace.test"] = createTaskWorktreeTestOperationAdapter({
      worktreeManager,
      executionProfiles,
      testRunner: selectedTestRunner
    });
  }

  // An injected runner is an opaque host port: its Docker context/executable
  // cannot be inferred safely. In that case the host must inject the matching
  // recovery adapter explicitly. The default runner and recovery adapter are
  // both built from the same immutable Docker settings below.
  const dockerExecutionRecovery = dockerExecutionJournal === undefined
    ? null
    : providedDockerExecutionRecovery ?? createDockerTaskExecutionRecoveryAdapter({
        executionJournal: dockerExecutionJournal,
        dockerExecutable,
        dockerContext,
        stopGraceMs: dockerStopGraceMs
      });

  const composedResourceAdmissionProvider = {
    async resolveRequirement(request) {
      const requirement = await resourceAdmissionProvider.resolveRequirement(request);
      if (MUTATING_WORKSPACE_OPERATIONS.has(request.operation) &&
          requirement?.required !== true) {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "MUTATING_WORKSPACE_RESOURCE_LEASE_REQUIRED"
        );
      }
      return requirement;
    }
  };

  const runtime = createProjectRuntime({
    projectRef,
    trustedProjectResolver,
    taskAuthorityProvider,
    resourceAdmissionProvider: composedResourceAdmissionProvider,
    ...(resourceProvider === undefined ? {} : { resourceProvider }),
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    operationAdapters,
    clock,
    ...(idFactory === undefined ? {} : { idFactory }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxPlanBytes === undefined ? {} : { maxPlanBytes }),
    ...(maxResultBytes === undefined ? {} : { maxResultBytes })
  });

  async function prepareTaskWorkspace({ taskRef } = {}) {
    if (!isText(taskRef, MAX_TASK_REF_LENGTH)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_REFERENCE_INVALID");
    }

    let rawTask;
    try {
      rawTask = await taskAuthorityProvider.loadVerifiedTask(taskRef);
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_UNAVAILABLE");
    }
    const task = validateVerifiedTask(rawTask, taskRef);
    if (task.expiresAt !== null && Date.parse(task.expiresAt) <= resolveNow(clock)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_EXPIRED");
    }

    let session;
    try {
      session = await trustedProjectResolver.createTaskSession(task);
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("TRUSTED_TASK_SESSION_UNAVAILABLE");
    }
    if (!session || session.authorized !== true ||
        session.taskId !== task.taskId ||
        session.manifestDigest !== task.manifestDigest ||
        typeof session.authorizeOperation !== "function") {
      throw new TaskWorktreeProjectRuntimeCompositionError(
        "TRUSTED_TASK_SESSION_UNAVAILABLE"
      );
    }

    let rawPolicy;
    try {
      rawPolicy = readPolicyProvider.resolveVerifiedReadPolicy({ taskRef });
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_UNAVAILABLE");
    }
    requireSynchronousReadPolicy(rawPolicy);
    const policy = validateReadPolicy(rawPolicy, taskRef, task.manifestDigest);
    const writePolicy = writePolicyProvider === undefined
      ? null
      : resolveVerifiedWritePolicy(writePolicyProvider, taskRef, task.manifestDigest);

    const requested = new Set(task.requestedOperations);
    const checks = [];
    if (policy.listableDirectories.length > 0) {
      if (!requested.has("workspace.list")) {
        throw new TaskWorktreeProjectRuntimeCompositionError("TASK_DID_NOT_REQUEST_WORKSPACE_LIST");
      }
      checks.push(...policy.listableDirectories.map(relativePath => ({
        operation: "workspace.list",
        relativePath
      })));
    }
    if (policy.readableFiles.length > 0) {
      if (!requested.has("workspace.read")) {
        throw new TaskWorktreeProjectRuntimeCompositionError("TASK_DID_NOT_REQUEST_WORKSPACE_READ");
      }
      checks.push(...policy.readableFiles.map(relativePath => ({
        operation: "workspace.read",
        relativePath
      })));
    }
    if (writePolicy?.creatableFiles.length > 0) {
      if (!requested.has("workspace.create")) {
        throw new TaskWorktreeProjectRuntimeCompositionError("TASK_DID_NOT_REQUEST_WORKSPACE_CREATE");
      }
      checks.push(...writePolicy.creatableFiles.map(relativePath => ({
        operation: "workspace.create",
        relativePath
      })));
    }
    if (writePolicy?.replaceableFiles.length > 0) {
      if (!requested.has("workspace.replace")) {
        throw new TaskWorktreeProjectRuntimeCompositionError("TASK_DID_NOT_REQUEST_WORKSPACE_REPLACE");
      }
      checks.push(...writePolicy.replaceableFiles.map(relativePath => ({
        operation: "workspace.replace",
        relativePath
      })));
    }

    for (const request of checks) {
      let verdict;
      try {
        verdict = await session.authorizeOperation(request);
      } catch {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "TASK_WORKSPACE_OPERATION_AUTHORIZATION_UNAVAILABLE"
        );
      }
      if (!verdict || verdict.allowed !== true ||
          verdict.operation !== request.operation) {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "TASK_WORKSPACE_OPERATION_NOT_AUTHORIZED"
        );
      }
    }

    let rawCurrentTask;
    try {
      rawCurrentTask = await taskAuthorityProvider.revalidateVerifiedTask({
        taskRef,
        expectedManifestDigest: task.manifestDigest
      });
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_REVALIDATION_FAILED");
    }
    const currentTask = validateVerifiedTask(rawCurrentTask, taskRef);
    if (!sameVerifiedTask(task, currentTask)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_CHANGED");
    }
    if (currentTask.expiresAt !== null &&
        Date.parse(currentTask.expiresAt) <= resolveNow(clock)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_EXPIRED");
    }

    let rawCurrentPolicy;
    try {
      rawCurrentPolicy = readPolicyProvider.resolveVerifiedReadPolicy({ taskRef });
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_REVALIDATION_FAILED");
    }
    requireSynchronousReadPolicy(rawCurrentPolicy);
    const currentPolicy = validateReadPolicy(
      rawCurrentPolicy,
      taskRef,
      currentTask.manifestDigest
    );
    if (!sameReadPolicy(policy, currentPolicy)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_READ_POLICY_CHANGED");
    }
    if (writePolicy !== null) {
      const currentWritePolicy = resolveVerifiedWritePolicy(
        writePolicyProvider,
        taskRef,
        currentTask.manifestDigest
      );
      if (!sameWritePolicy(writePolicy, currentWritePolicy)) {
        throw new TaskWorktreeProjectRuntimeCompositionError("VERIFIED_WRITE_POLICY_CHANGED");
      }
    }

    for (const request of checks) {
      let verdict;
      try {
        verdict = await session.authorizeOperation(request);
      } catch {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "TASK_WORKSPACE_OPERATION_REAUTHORIZATION_UNAVAILABLE"
        );
      }
      if (!verdict || verdict.allowed !== true ||
          verdict.operation !== request.operation) {
        throw new TaskWorktreeProjectRuntimeCompositionError(
          "TASK_WORKSPACE_OPERATION_NOT_AUTHORIZED"
        );
      }
    }

    if (currentTask.expiresAt !== null &&
        Date.parse(currentTask.expiresAt) <= resolveNow(clock)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_AUTHORITY_EXPIRED");
    }

    try {
      const workspace = await worktreeManager.createTaskWorkspace({ taskRef });
      return safeWorkspaceReceipt(
        workspace,
        projectRef,
        taskRef,
        projectRootRelativePath
      );
    } catch {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_WORKSPACE_CREATE_FAILED");
    }
  }

  async function removeTaskWorkspace({ taskRef } = {}) {
    if (!isText(taskRef, MAX_TASK_REF_LENGTH)) {
      throw new TaskWorktreeProjectRuntimeCompositionError("TASK_REFERENCE_INVALID");
    }
    try {
      const result = await worktreeManager.removeTaskWorkspace({ taskRef });
      return Object.freeze({
        removed: result.removed === true,
        projectRef: result.projectRef,
        taskRef: result.taskRef,
        workspaceRef: result.workspaceRef
      });
    } catch (error) {
      throw new TaskWorktreeProjectRuntimeCompositionError(
        typeof error?.code === "string" ? error.code : "TASK_WORKSPACE_REMOVE_FAILED"
      );
    }
  }

  return Object.freeze({
    contractVersion: "cormia.task-worktree-project-runtime-composition/0.2",
    projectRef,
    repositoryRef,
    runtime,
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    operationIds: Object.freeze(Object.keys(operationAdapters)),
    prepareTaskWorkspace,
    removeTaskWorkspace,
    ...(reconcilePendingTaskEffects === null ? {} : {
      reconcilePendingTaskEffects: taskRef => reconcilePendingTaskEffects({ taskRef }),
      effectRecovery: Object.freeze({
        contractVersion: "cormia.task-worktree-effect-recovery/0.1",
        projectRef,
        reconcileTaskEffects: command => reconcilePendingTaskEffects(command)
      })
    }),
    ...(dockerExecutionRecovery === null ? {} : {
      dockerExecutionJournal,
      dockerExecutionRecovery
    }),
    ...(effectJournal === undefined ? {} : {
      effectReceiptVerifier: Object.freeze({
        contractVersion: "cormia.task-worktree-effect-receipt-verifier/0.1",
        projectRef,
        verifyTaskEffectEvidence: command => effectJournal.verifyAppliedEvidence(command)
      }),
      // Explicit host-only factory. It is not added to operationAdapters or
      // exposed through the model-facing Broker.
      createTaskRecoveryCoordinator: ({
        taskStore,
        executionFenceProvider,
        attemptCoverageVerifier,
        planCoverageVerifier,
        taskCompletionVerifier
      } = {}) => createProjectTaskRecoveryCoordinator({
        projectRef,
        taskStore,
        effectJournal,
        ...(dockerExecutionJournal === undefined ? {} : { dockerExecutionJournal }),
        executionFenceProvider,
        ...(attemptCoverageVerifier === undefined ? {} : { attemptCoverageVerifier }),
        ...(planCoverageVerifier === undefined ? {} : { planCoverageVerifier }),
        ...(taskCompletionVerifier === undefined ? {} : { taskCompletionVerifier })
      })
    })
  });
}
