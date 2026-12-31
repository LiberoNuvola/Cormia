import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTaskWorktreeEffectJournal } from "../core/task-worktree-effect-journal.mjs";
import { createDockerTaskExecutionJournal } from "../core/docker-task-execution-journal.mjs";
import {
  access,
  mkdtemp,
  mkdir,
  rm,
  writeFile
} from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

import { PLAN_PROPOSAL_CONTRACT_VERSION } from "../core/plan-execute-capability-broker.mjs";
import { createProjectTaskStore } from "../core/project-task-store.mjs";
import { createLocalProjectApplicationComposition } from "./local-project-application-composition.mjs";
import { createTaskWorktreeProjectRuntimeComposition } from "./task-worktree-project-runtime-composition.mjs";

const execFile = promisify(execFileCallback);
const PROJECT_REF = "project:host-task-worktree";
const TASK_REF = "task:host-task-worktree:1";
const REPOSITORY_REF = "LiberoNuvola/Cormia";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const NOW = new Date("2026-12-19T15:00:00.000Z");
const TEST_IMAGE = "ghcr.io/cormia/node-test@sha256:" + "b".repeat(64);
const TEST_PROFILE = Object.freeze({
  executionProfileId: "host-node-tests-v1",
  runner: "node-test",
  imageDigest: TEST_IMAGE,
  testFiles: ["tests/sample.test.mjs"],
  maxRuntimeMs: 1_000,
  memoryMiB: 256,
  cpus: 0.25,
  pidsLimit: 32,
  tmpfsMiB: 16,
  maxOutputBytes: 4_096
});

async function git(args, cwd) {
  return execFile("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
}

async function makeHarness({
  authorize = () => true,
  readPolicy = null,
  readPolicySequence = null,
  revalidateTask = null,
  requestedOperations = ["workspace.list", "workspace.read"],
  expiresAt = null,
  writePolicy = null,
  writePolicySequence = null,
  enableEffectJournal = false,
  executionProfiles = undefined,
  testRunner = undefined,
  testRunnerFactory = undefined,
  enableDockerExecutionJournal = false,
  attemptActivityJournal = undefined,
  dockerExecutionRecovery = undefined,
  dockerExecutable = "docker",
  dockerContext = "default",
  dockerStopGraceMs = 2_000
} = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cormia-host-task-runtime-"));
  const repositoryPath = path.join(tempRoot, "repository");
  const worktreeBasePath = path.join(tempRoot, "task-worktrees");
  await mkdir(repositoryPath);
  await git(["init", "--initial-branch=main"], repositoryPath);
  await git(["config", "core.autocrlf", "false"], repositoryPath);
  await git(["config", "user.name", "Cormia Test"], repositoryPath);
  await git(["config", "user.email", "cormia-test@example.invalid"], repositoryPath);
  await writeFile(
    path.join(repositoryPath, "README.md"),
    "# Runtime-bound README\nRead through Project Runtime and Broker.\n",
    "utf8"
  );
  if (executionProfiles !== undefined) {
    await mkdir(path.join(repositoryPath, "tests"), { recursive: true });
    await writeFile(path.join(repositoryPath, "tests", "sample.test.mjs"), "test file fixture\\n", "utf8");
  }
  await git(["add", "."], repositoryPath);
  await git(["commit", "-m", "host task runtime fixture"], repositoryPath);

  const task = Object.freeze({
    taskId: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    requestedOperations: Object.freeze([...requestedOperations]),
    expiresAt
  });
  const policy = readPolicy ?? Object.freeze({
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    readableFiles: Object.freeze(["README.md"]),
    listableDirectories: Object.freeze(["."])
  });
  const authorizationCalls = [];
  const taskAuthorityProvider = {
    async loadVerifiedTask(taskRef) {
      if (taskRef !== TASK_REF) throw new Error("unknown task");
      return task;
    },
    async revalidateVerifiedTask({ taskRef, expectedManifestDigest }) {
      if (taskRef !== TASK_REF || expectedManifestDigest !== MANIFEST_DIGEST) {
        throw new Error("task binding mismatch");
      }
      if (revalidateTask) return revalidateTask({ taskRef, expectedManifestDigest, task });
      return task;
    }
  };
  const trustedProjectResolver = {
    async createTaskSession(verifiedTask) {
      if (verifiedTask.taskId !== TASK_REF ||
          verifiedTask.manifestDigest !== MANIFEST_DIGEST) {
        return { authorized: false, reason: "TASK_PROJECT_BINDING_MISMATCH" };
      }
      return Object.freeze({
        authorized: true,
        taskId: TASK_REF,
        manifestDigest: MANIFEST_DIGEST,
        async authorizeOperation(request) {
          authorizationCalls.push({ ...request });
          const allowed = authorize(request);
          return {
            allowed,
            reason: allowed ? "HOST_TASK_POLICY_ALLOWED" : "HOST_TASK_POLICY_DENIED",
            operation: request.operation
          };
        }
      });
    }
  };
  const policies = readPolicySequence ?? [policy];
  let policyReadCount = 0;
  const readPolicyProvider = {
    resolveVerifiedReadPolicy({ taskRef }) {
      if (taskRef !== TASK_REF) throw new Error("unknown task policy");
      const index = Math.min(policyReadCount, policies.length - 1);
      policyReadCount += 1;
      return policies[index];
    }
  };
  const writePolicies = writePolicySequence ?? [writePolicy];
  let writePolicyReadCount = 0;
  const writePolicyProvider = writePolicy === null && writePolicySequence === null ? undefined : {
    resolveVerifiedWritePolicy({ taskRef }) {
      const index = Math.min(writePolicyReadCount, writePolicies.length - 1);
      const selectedPolicy = writePolicies[index];
      writePolicyReadCount += 1;
      return {
        taskRef,
        manifestDigest: MANIFEST_DIGEST,
        creatableFiles: [...selectedPolicy.creatableFiles],
        replaceableFiles: [...selectedPolicy.replaceableFiles]
      };
    }
  };
  const effectJournal = writePolicyProvider === undefined && !enableEffectJournal ? undefined :
    createTaskWorktreeEffectJournal({
      journalPath: path.join(tempRoot, "effects", "task-worktree-effects.ndjson"),
      projectRef: PROJECT_REF,
      clock: () => new Date(NOW),
      idFactory: (() => {
        let sequence = 0;
        return () => "event:effect-journal:" + (++sequence);
      })()
    });
  const dockerExecutionJournal = enableDockerExecutionJournal
    ? createDockerTaskExecutionJournal({
        journalPath: path.join(tempRoot, "docker-state", "executions.ndjson"),
        projectRef: PROJECT_REF,
        clock: () => new Date(NOW),
        idFactory: (() => {
          let sequence = 0;
          return () => "event:docker-journal:" + (++sequence);
        })()
      })
    : undefined;
  let resourceLeaseCount = 0;
  const requiresLease = writePolicyProvider !== undefined || executionProfiles !== undefined;
  const resourceProvider = requiresLease ? {
    async withLease({ run, consumerTaskRef }) {
      resourceLeaseCount += 1;
      let active = true;
      const result = await run({
        lease: Object.freeze({ leaseState: "active", leaseRef: "lease:" + consumerTaskRef }),
        assertActive() {
          if (!active) throw new Error("synthetic lease released");
        }
      });
      active = false;
      return { allowed: true, lease: { leaseState: "released" }, result };
    }
  } : undefined;
  const selectedTestRunner = testRunner ??
    (testRunnerFactory === undefined ? undefined : testRunnerFactory({
      executionJournal: dockerExecutionJournal
    }));
  let composition;
  try {
    composition = createTaskWorktreeProjectRuntimeComposition({
    projectRef: PROJECT_REF,
    repositoryRef: REPOSITORY_REF,
    repositoryPath,
    worktreeBasePath,
    baseRef: "main",
    trustedProjectResolver,
    taskAuthorityProvider,
    resourceAdmissionProvider: {
      async resolveRequirement({ operation }) {
        if (requiresLease && ["workspace.create", "workspace.replace", "workspace.test"].includes(operation)) {
          return {
            required: true,
            offerId: "offer:synthetic-workspace",
            capabilityProfileRef: "profile:synthetic-workspace",
            requestedCapacity: { quantity: 1, unit: "task" }
          };
        }
        return { required: false };
      }
    },
    ...(resourceProvider === undefined ? {} : { resourceProvider }),
    readPolicyProvider,
    ...(writePolicyProvider === undefined ? {} : { writePolicyProvider }),
    ...(effectJournal === undefined ? {} : { effectJournal }),
    ...(attemptActivityJournal === undefined ? {} : { attemptActivityJournal }),
    ...(executionProfiles === undefined ? {} : {
      executionProfiles,
      ...(selectedTestRunner === undefined ? {} : { testRunner: selectedTestRunner })
    }),
    ...(dockerExecutionJournal === undefined ? {} : { dockerExecutionJournal }),
    ...(dockerExecutionRecovery === undefined ? {} : { dockerExecutionRecovery }),
    dockerExecutable,
    dockerContext,
    dockerStopGraceMs,
    clock: () => new Date(NOW),
    idFactory: () => "plan:task-worktree-runtime-test"
    });
  } catch (error) {
    await rm(tempRoot, { recursive: true, force: true });
    throw error;
  }

  return {
    tempRoot,
    repositoryPath,
    worktreeBasePath,
    task,
    policy,
    readPolicyProvider,
    authorizationCalls,
    get policyReadCount() { return policyReadCount; },
    get writePolicyReadCount() { return writePolicyReadCount; },
    get resourceLeaseCount() { return resourceLeaseCount; },
    effectJournal,
    dockerExecutionJournal,
    attemptActivityJournal,
    composition,
    async cleanup() {
      await rm(tempRoot, { recursive: true, force: true });
    }
  };
}

function fakeAttemptActivityJournal(projectRef = PROJECT_REF) {
  const noop = async () => ({ appended: true });
  return Object.freeze({
    contractVersion: "cormia.task-attempt-activity-journal/0.1",
    projectRef,
    recordAttemptOpened: noop,
    recordAttemptInterrupted: noop,
    recordAttemptClosed: noop,
    recordInvocationIntent: noop,
    recordInvocationDispatched: noop,
    recordInvocationSettled: noop,
    recordActivityReconciliation: noop,
    async read() { return { projectRef, revision: 0, attempts: [] }; },
    async getAttempt() { return null; },
    async listOpenAttempts() { return []; },
    async listOutstandingActivities() { return []; }
  });
}

test("task worktree composition passes the exact host Attempt Activity Journal into its Project Runtime", async () => {
  const journal = fakeAttemptActivityJournal(PROJECT_REF);
  const h = await makeHarness({ attemptActivityJournal: journal });
  try {
    assert.equal(h.composition.attemptActivityJournal, journal);
    assert.equal(h.composition.runtime.attemptActivityJournal, journal);
    assert.equal((await journal.read()).revision, 0,
      "B2 binds the port but B3/B4 own event emission.");
  } finally {
    await h.cleanup();
  }
});

test("task worktree composition rejects an Attempt Activity Journal for another project", async () => {
  await assert.rejects(
    makeHarness({ attemptActivityJournal: fakeAttemptActivityJournal("project:wrong") }),
    /bound to this Project Runtime/
  );
});

test("host composition exposes a project-bound Docker recovery port and a journal-backed default test runner", async () => {
  const h = await makeHarness({
    requestedOperations: ["workspace.list", "workspace.test"],
    executionProfiles: [TEST_PROFILE],
    enableDockerExecutionJournal: true
  });
  try {
    assert.equal(
      h.composition.dockerExecutionJournal.contractVersion,
      "cormia.docker-task-execution-journal/0.1"
    );
    assert.equal(h.composition.dockerExecutionJournal.projectRef, PROJECT_REF);
    assert.equal(
      h.composition.dockerExecutionRecovery.contractVersion,
      "cormia.docker-task-execution-recovery/0.1"
    );
    assert.equal(h.composition.dockerExecutionRecovery.projectRef, PROJECT_REF);
    assert.equal(typeof h.composition.dockerExecutionRecovery.reconcileTaskExecutions, "function");
    assert.equal(h.composition.operationIds.includes("workspace.test"), true);
    assert.equal(h.composition.operationIds.includes("task.docker.recover"), false);
    assert.equal((await h.dockerExecutionJournal.read()).executions.length, 0,
      "construction creates no Docker container or lifecycle record");
  } finally {
    await h.cleanup();
  }
});

test("recovery coordinator factory remains host-only and outside the model-facing operation set", async () => {
  const h = await makeHarness({
    writePolicy: {
      creatableFiles: [],
      replaceableFiles: ["README.md"]
    }
  });
  try {
    const taskStore = {
      projectRef: PROJECT_REF,
      async read() { throw new Error("Factory construction must not read task state."); },
      async reconcileInterrupted() { throw new Error("Factory construction must not mutate task state."); }
    };
    const executionFenceProvider = {
      contractVersion: "cormia.task-recovery-execution-fence/0.1",
      projectRef: PROJECT_REF,
      async acquireTaskRecoveryFence() {
        throw new Error("Factory construction must not acquire an execution fence.");
      }
    };
    const coordinator = h.composition.createTaskRecoveryCoordinator({
      taskStore,
      executionFenceProvider
    });
    assert.equal(
      coordinator.contractVersion,
      "cormia.project-task-recovery-coordinator/0.1"
    );
    assert.equal(
      h.composition.operationIds.includes("task.recovery.resolve"),
      false
    );
  } finally {
    await h.cleanup();
  }
});

function readProposal() {
  return {
    contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
    steps: [{
      operation: "workspace.read",
      input: { path: "README.md" },
      relativePath: "README.md"
    }]
  };
}

test("composes the existing Project Runtime Broker with a real task worktree and reads an allowlisted README", async () => {
  const h = await makeHarness();
  try {
    assert.deepEqual(h.composition.operationIds, ["workspace.list", "workspace.read"]);
    const workspace = await h.composition.prepareTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(workspace.projectRef, PROJECT_REF);
    assert.equal(workspace.taskRef, TASK_REF);
    assert.equal(workspace.state, "ready");
    assert.equal("rootPath" in workspace, false);
    assert.equal("repositoryPath" in workspace, false);

    const prepared = await h.composition.runtime.preparePlan({
      taskRef: TASK_REF,
      proposal: readProposal(),
      attempt: 1
    });
    assert.equal(prepared.accepted, true);
    assert.equal(prepared.state, "READY");

    const executed = await h.composition.runtime.executePlan({
      taskRef: TASK_REF,
      planRef: prepared.planRef,
      expectedPlanDigest: prepared.planDigest,
      attempt: 1
    });
    assert.equal(executed.executed, true);
    assert.equal(executed.state, "COMPLETED");
    assert.equal(executed.completedStepCount, 1);
    assert.equal(
      executed.steps[0].result.content,
      "# Runtime-bound README\nRead through Project Runtime and Broker.\n"
    );
    assert.equal(executed.steps[0].result.taskRef, TASK_REF);
    assert.equal(executed.steps[0].result.manifestDigest, MANIFEST_DIGEST);
    assert.ok(h.authorizationCalls.some(item =>
      item.operation === "workspace.read" && item.relativePath === "README.md"
    ));

    const removed = await h.composition.removeTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(removed.removed, true);
    assert.equal(removed.projectRef, PROJECT_REF);
    assert.equal(removed.taskRef, TASK_REF);
  } finally {
    await h.cleanup();
  }
});

test("registers the task-worktree Project Runtime in the existing Application Composition Root", async () => {
  const h = await makeHarness();
  try {
    await h.composition.prepareTaskWorkspace({ taskRef: TASK_REF });
    const taskStore = createProjectTaskStore({
      journalPath: path.join(h.tempRoot, "project-store", "tasks.ndjson"),
      projectRef: PROJECT_REF,
      clock: () => new Date(NOW),
      idFactory: () => "event:application-root-test"
    });
    const routeProvider = {
      async resolveVerifiedTaskRoute({ taskRef }) {
        if (taskRef !== TASK_REF) return null;
        return {
          schemaVersion: "0.1.0",
          status: "verified",
          taskRef,
          projectRef: PROJECT_REF,
          manifestDigest: MANIFEST_DIGEST,
          routeDigest: "sha256:" + "f".repeat(64)
        };
      }
    };
    const application = createLocalProjectApplicationComposition({
      projectRuntimes: [{
        projectRef: PROJECT_REF,
        runtime: h.composition.runtime
      }],
      projectStores: [{
        projectRef: PROJECT_REF,
        taskStore,
        maxConcurrency: 1
      }],
      taskRoutingProvider: routeProvider,
      supervisorLockPath: path.join(h.tempRoot, "supervisor.lock"),
      llamaCpp: {
        baseUrl: "http://127.0.0.1:18080/v1",
        modelId: "synthetic-root-model",
        generationProfileRef: "profile:synthetic-root",
        descriptor: {
          contractVersion: "cormia.model-provider/0.1",
          providerAdapterId: "cormia.llama-cpp",
          adapterVersion: "0.1.0",
          providerInstanceRef: "provider:local:synthetic-root",
          locality: "local",
          endpointClass: "host_service",
          observedModelId: "synthetic-root-model",
          inferenceRuntime: { name: "llama.cpp", version: "synthetic" },
          featureHints: ["structured_json"]
        },
        fetchImpl: async () => {
          throw new Error("The provider must not be contacted during composition or registry read tests.");
        }
      },
      resourceProvider: {
        async withLease() {
          throw new Error("Inference Resource Provider must not be called by the read-only Broker test.");
        }
      },
      inferenceBinding: {
        resourceOfferId: "offer:synthetic-model",
        capabilityProfileRef: "profile:model-inference",
        requestedCapacity: { quantity: 1, unit: "inference-slot" }
      },
      taskContextProvider: {
        async resolveVerifiedPlanningContext() {
          return {
            taskRef: TASK_REF,
            projectRef: PROJECT_REF,
            manifestDigest: MANIFEST_DIGEST,
            requestedOperations: ["workspace.read"]
          };
        }
      },
      resultVerifier: {
        async verifyTaskResult() {
          return { verified: true, evidenceRefs: ["evidence:composition-root-test"] };
        }
      },
      clock: () => new Date(NOW)
    });

    const prepared = await application.runtimeRegistry.prepareTaskPlan({
      taskRef: TASK_REF,
      proposal: readProposal()
    });
    assert.equal(prepared.accepted, true);
    assert.equal(prepared.projectRef, PROJECT_REF);

    const executed = await application.runtimeRegistry.executeTaskPlan({
      taskRef: TASK_REF,
      planRef: prepared.planRef,
      expectedPlanDigest: prepared.planDigest
    });
    assert.equal(executed.executed, true);
    assert.equal(executed.projectRef, PROJECT_REF);
    assert.equal(executed.steps[0].result.content,
      "# Runtime-bound README\nRead through Project Runtime and Broker.\n");
    assert.equal("supervisor" in application, true);
    assert.equal("runtimeRegistry" in application, true);

    const removed = await h.composition.removeTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(removed.removed, true);
  } finally {
    await h.cleanup();
  }
});

test("does not create a worktree when trusted host operation authorization denies the read scope", async () => {
  const h = await makeHarness({
    authorize: () => false
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_WORKSPACE_OPERATION_NOT_AUTHORIZED" }
    );
    await assert.rejects(
      access(h.worktreeBasePath),
      { code: "ENOENT" }
    );
  } finally {
    await h.cleanup();
  }
});

test("fails closed when the verified task did not request the required read capability", async () => {
  const h = await makeHarness({
    requestedOperations: ["workspace.list"]
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_DID_NOT_REQUEST_WORKSPACE_READ" }
    );
    await assert.rejects(
      access(h.worktreeBasePath),
      { code: "ENOENT" }
    );
  } finally {
    await h.cleanup();
  }
});

test("fails closed on an asynchronous read-policy provider before creating the worktree", async () => {
  const h = await makeHarness();
  try {
    h.composition.runtime;
    const asyncPolicy = {
      async resolveVerifiedReadPolicy() {
        return h.policy;
      }
    };
    const separate = createTaskWorktreeProjectRuntimeComposition({
      projectRef: PROJECT_REF,
      repositoryRef: REPOSITORY_REF,
      repositoryPath: h.repositoryPath,
      worktreeBasePath: h.worktreeBasePath,
      baseRef: "main",
      trustedProjectResolver: {
        async createTaskSession(verifiedTask) {
          return {
            authorized: true,
            taskId: verifiedTask.taskId,
            manifestDigest: verifiedTask.manifestDigest,
            async authorizeOperation(request) {
              return { allowed: true, operation: request.operation };
            }
          };
        }
      },
      taskAuthorityProvider: {
        async loadVerifiedTask() { return h.task; },
        async revalidateVerifiedTask() { return h.task; }
      },
      resourceAdmissionProvider: {
        async resolveRequirement() { return { required: false }; }
      },
      readPolicyProvider: asyncPolicy,
      clock: () => new Date(NOW)
    });
    await assert.rejects(
      separate.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "VERIFIED_READ_POLICY_MUST_BE_SYNCHRONOUS" }
    );
    await assert.rejects(
      access(h.worktreeBasePath),
      { code: "ENOENT" }
    );
  } finally {
    await h.cleanup();
  }
});

test("consumes rejected asynchronous read policies without an unhandled rejection", async () => {
  const h = await makeHarness();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    h.readPolicyProvider.resolveVerifiedReadPolicy = () =>
      Promise.reject(new Error("policy provider rejected"));
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "VERIFIED_READ_POLICY_MUST_BE_SYNCHRONOUS" }
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await h.cleanup();
  }
});

test("rejects duplicate and non-canonical policy paths before creating a worktree", async () => {
  const invalidPolicies = [
    {
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      readableFiles: ["README.md", "README.md"],
      listableDirectories: ["."]
    },
    {
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      readableFiles: ["../README.md"],
      listableDirectories: ["."]
    },
    {
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      readableFiles: ["README.md"],
      listableDirectories: [".", "src//nested"]
    }
  ];
  for (const policy of invalidPolicies) {
    const h = await makeHarness({ readPolicy: policy });
    try {
      await assert.rejects(
        h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
        { code: "VERIFIED_READ_POLICY_INVALID" }
      );
      await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
    } finally {
      await h.cleanup();
    }
  }
});

test("does not create a worktree when Task Authority revalidation fails", async () => {
  const h = await makeHarness({
    revalidateTask: async () => {
      throw new Error("task grant was revoked during preflight");
    }
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_AUTHORITY_REVALIDATION_FAILED" }
    );
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    await h.cleanup();
  }
});

test("does not create a worktree when the verified task projection changes", async () => {
  const h = await makeHarness({
    revalidateTask: async ({ task }) => ({
      ...task,
      requestedOperations: ["workspace.read"]
    })
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_AUTHORITY_CHANGED" }
    );
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    await h.cleanup();
  }
});

test("does not create a worktree when the effective read policy changes during preflight", async () => {
  const initialPolicy = {
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    readableFiles: ["README.md"],
    listableDirectories: ["."]
  };
  const changedPolicy = {
    taskRef: TASK_REF,
    manifestDigest: MANIFEST_DIGEST,
    readableFiles: ["src/other.mjs"],
    listableDirectories: ["src"]
  };
  const h = await makeHarness({
    readPolicy: initialPolicy,
    readPolicySequence: [initialPolicy, changedPolicy]
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "VERIFIED_READ_POLICY_CHANGED" }
    );
    assert.equal(h.policyReadCount, 2);
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    await h.cleanup();
  }
});

test("re-authorizes every read path immediately before creating a worktree", async () => {
  let authorizationCount = 0;
  const h = await makeHarness({
    authorize: () => {
      authorizationCount += 1;
      return authorizationCount <= 2;
    }
  });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_WORKSPACE_OPERATION_NOT_AUTHORIZED" }
    );
    assert.equal(authorizationCount, 3);
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    await h.cleanup();
  }
});

test("rejects malformed or expired task authority before creating worktree state", async () => {
  const h = await makeHarness({ expiresAt: "2026-12-19T14:59:59.000Z" });
  try {
    await assert.rejects(
      h.composition.prepareTaskWorkspace({ taskRef: TASK_REF }),
      { code: "TASK_AUTHORITY_EXPIRED" }
    );
    await assert.rejects(
      access(h.worktreeBasePath),
      { code: "ENOENT" }
    );
  } finally {
    await h.cleanup();
  }
});

test("the unified G2 Project Runtime runs under the existing Supervisor and durable Task Store", async () => {
  let removalDeniedWhileTestRunning = false;
  const h = await makeHarness({
    requestedOperations: [
      "workspace.list",
      "workspace.read",
      "workspace.create",
      "workspace.replace",
      "workspace.test"
    ],
    writePolicy: {
      creatableFiles: ["generated/module.mjs"],
      replaceableFiles: ["README.md"]
    },
    executionProfiles: [TEST_PROFILE],
    testRunner: {
      async run({ profile, workspace, assertResourceActive }) {
        assertResourceActive();
        assert.equal(profile.executionProfileId, TEST_PROFILE.executionProfileId);
        assert.equal(workspace.rootPath, workspace.projectRootPath);
        await assert.rejects(
          h.composition.removeTaskWorkspace({ taskRef: TASK_REF }),
          { code: "TASK_WORKTREE_ACTIVE" }
        );
        removalDeniedWhileTestRunning = true;
        return {
          runner: "docker-node-test",
          imageDigest: TEST_PROFILE.imageDigest,
          testFiles: [...TEST_PROFILE.testFiles],
          passed: true,
          exitCode: 0,
          signal: null,
          durationMs: 5,
          stdout: "synthetic test pass",
          stderr: ""
        };
      }
    }
  });

  let application;
  let executorDiagnostic = null;
  const store = createProjectTaskStore({
    journalPath: path.join(h.tempRoot, "supervisor-task-store.ndjson"),
    projectRef: PROJECT_REF,
    clock: () => new Date(NOW),
    idFactory: (() => {
      let sequence = 0;
      return () => "event:g2-supervisor-test:" + (++sequence);
    })()
  });
  const routeDigest = "sha256:" + "c".repeat(64);
  const taskRoutingProvider = {
    async resolveVerifiedTaskRoute({ taskRef }) {
      if (taskRef !== TASK_REF) return null;
      return {
        schemaVersion: "0.1.0",
        status: "verified",
        taskRef,
        projectRef: PROJECT_REF,
        manifestDigest: MANIFEST_DIGEST,
        routeDigest
      };
    }
  };
  const proposal = {
    contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
    steps: [
      { operation: "workspace.list", relativePath: ".", input: { path: "." } },
      { operation: "workspace.read", relativePath: "README.md", input: { path: "README.md" } },
      {
        operation: "workspace.create",
        relativePath: "generated/module.mjs",
        input: { path: "generated/module.mjs", content: "export const generated = true;\n" }
      },
      {
        operation: "workspace.replace",
        relativePath: "README.md",
        input: {
          path: "README.md",
          expectedSha256: createHash("sha256")
            .update("# Runtime-bound README\nRead through Project Runtime and Broker.\n", "utf8")
            .digest("hex"),
          content: "# Runtime-bound README (updated)\n"
        }
      },
      {
        operation: "workspace.test",
        executionProfileId: TEST_PROFILE.executionProfileId,
        input: { executionProfileId: TEST_PROFILE.executionProfileId }
      }
    ]
  };
  const executor = {
    async executeTask(context) {
      try {
        await h.composition.prepareTaskWorkspace({ taskRef: context.task.taskRef });
        const prepared = await context.preparePlan(proposal);
        assert.equal(prepared.accepted, true, "preparePlan: " + JSON.stringify(prepared));
        assert.equal(prepared.stepCount, 5, "preparePlan stepCount");
        const executed = await context.executePlan(prepared.planRef, prepared.planDigest);
        assert.equal(executed.executed, true, "executePlan: " + JSON.stringify(executed));
        assert.equal(executed.state, "COMPLETED", "executePlan terminal state");
        assert.equal(executed.completedStepCount, 5, "executePlan completedStepCount");
        const effectEvidenceRefs = executed.steps
          .map(step => step.result?.effectEvidenceRef)
          .filter(reference => typeof reference === "string");
        assert.equal(effectEvidenceRefs.length, 2, "create/replace effect receipts: " + JSON.stringify(executed.steps));
        const journalSnapshot = await h.effectJournal.read();
        assert.equal(journalSnapshot.effects.length, 2, "effect journal event count");
        assert.ok(journalSnapshot.effects.every(effect => effect.state === "applied"),
          "all journaled effects applied: " + JSON.stringify(journalSnapshot.effects));
        const checkpointRef = "checkpoint:g2-unified-task:" + TASK_REF;
        const evidenceRefs = [
          "evidence:g2-unified-plan:" + TASK_REF,
          ...effectEvidenceRefs
        ];
        await context.checkpoint({
          checkpointRef,
          effectBoundary: "idempotent_or_reconciled",
          evidenceRefs,
          reasonCode: "unified_g2_plan_executed"
        });
        const retirement = await context.releaseTaskPlan({
          planRef: prepared.planRef,
          expectedPlanDigest: prepared.planDigest,
          checkpointRef,
          effectBoundary: "idempotent_or_reconciled",
          evidenceRefs
        });
        assert.equal(retirement.retired, true, "checkpoint-gated retirement: " + JSON.stringify(retirement));
        return {
          state: "completed",
          evidenceRefs: ["evidence:g2-unified-verification:" + TASK_REF]
        };
      } catch (error) {
        executorDiagnostic = error?.stack ?? String(error);
        throw error;
      }
    }
  };

  try {
    application = createLocalProjectApplicationComposition({
      projectRuntimes: [{
        projectRef: PROJECT_REF,
        runtime: h.composition.runtime
      }],
      projectStores: [{
        projectRef: PROJECT_REF,
        taskStore: store,
        maxConcurrency: 1,
        effectReceiptVerifier: h.composition.effectReceiptVerifier,
        effectRecovery: h.composition.effectRecovery
      }],
      taskRoutingProvider,
      supervisorLockPath: path.join(h.tempRoot, "supervisor.lock"),
      modelTaskExecutionRouter: executor,
      supervisorOptions: {
        actorRef: "actor:g2-supervisor-test",
        workerRefFactory: () => "worker:g2-supervisor-test",
        eventIdFactory: (() => {
          let sequence = 0;
          return () => "event:g2-supervisor:" + (++sequence);
        })(),
        maxGlobalConcurrency: 1
      },
      clock: () => new Date(NOW)
    });

    assert.deepEqual(application.runtimeRegistry.listRegisteredProjects(), [PROJECT_REF]);
    const created = await store.enqueue({
      taskRef: TASK_REF,
      manifestDigest: MANIFEST_DIGEST,
      goal: "Read, create, replace and test a bounded project workspace.",
      sourceRef: "source:operator:g2-unified-test",
      maxAttempts: 1,
      dependsOn: [],
      expectedRevision: 0,
      actorRef: "actor:operator",
      reasonCode: "operator_requested"
    });
    assert.equal(created.task.state, "queued");

    const started = await application.supervisor.start();
    assert.equal(started.started, true);
    const cycle = await application.supervisor.runCycle();
    assert.equal(cycle.scheduledCount, 1);
    const supervisorSnapshot = await store.read();
    assert.equal(cycle.results[0].state, "completed", JSON.stringify({
      cycle,
      task: supervisorSnapshot.tasks[0],
      executorDiagnostic
    }));

    const snapshot = supervisorSnapshot;
    assert.equal(snapshot.tasks.length, 1);
    assert.equal(snapshot.tasks[0].state, "completed");
    assert.ok(snapshot.tasks[0].checkpointRefs.includes(
      "checkpoint:g2-unified-task:" + TASK_REF
    ));
    assert.ok(snapshot.tasks[0].evidenceRefs.includes(
      "evidence:g2-unified-verification:" + TASK_REF
    ));
    assert.equal(h.resourceLeaseCount, 3);
    assert.equal(removalDeniedWhileTestRunning, true);
  } finally {
    await application?.supervisor.stop().catch(() => {});
    await h.cleanup();
  }
});

test("one Project Runtime composes list/read/create/replace/test behind one Broker and G2 worktree", async () => {
  const originalReadme = "# Runtime-bound README\nRead through Project Runtime and Broker.\n";
  let runnerCalls = 0;
  let runnerRoot = null;
  const h = await makeHarness({
    requestedOperations: [
      "workspace.list",
      "workspace.read",
      "workspace.create",
      "workspace.replace",
      "workspace.test"
    ],
    writePolicy: {
      creatableFiles: ["generated/module.mjs"],
      replaceableFiles: ["README.md"]
    },
    executionProfiles: [TEST_PROFILE],
    testRunner: {
      async run({ profile, workspace, assertResourceActive }) {
        runnerCalls += 1;
        runnerRoot = workspace.rootPath;
        assertResourceActive();
        assert.equal(profile.executionProfileId, TEST_PROFILE.executionProfileId);
        assert.equal(workspace.rootPath, workspace.projectRootPath);
        return {
          runner: "docker-node-test",
          imageDigest: TEST_PROFILE.imageDigest,
          testFiles: [...TEST_PROFILE.testFiles],
          passed: true,
          exitCode: 0,
          signal: null,
          durationMs: 5,
          stdout: "synthetic test pass",
          stderr: ""
        };
      }
    }
  });
  try {
    assert.deepEqual(h.composition.operationIds, [
      "workspace.list",
      "workspace.read",
      "workspace.create",
      "workspace.replace",
      "workspace.test"
    ]);
    const workspace = await h.composition.prepareTaskWorkspace({ taskRef: TASK_REF });
    assert.equal(workspace.state, "ready");

    const expectedSha256 = createHash("sha256").update(originalReadme, "utf8").digest("hex");
    const proposal = {
      contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
      steps: [
        { operation: "workspace.list", relativePath: ".", input: { path: "." } },
        { operation: "workspace.read", relativePath: "README.md", input: { path: "README.md" } },
        {
          operation: "workspace.create",
          relativePath: "generated/module.mjs",
          input: { path: "generated/module.mjs", content: "export const generated = true;\n" }
        },
        {
          operation: "workspace.replace",
          relativePath: "README.md",
          input: {
            path: "README.md",
            expectedSha256,
            content: "# Runtime-bound README (updated)\n"
          }
        },
        {
          operation: "workspace.test",
          executionProfileId: TEST_PROFILE.executionProfileId,
          input: { executionProfileId: TEST_PROFILE.executionProfileId }
        }
      ]
    };
    const prepared = await h.composition.runtime.preparePlan({ taskRef: TASK_REF, proposal, attempt: 1 });
    assert.equal(prepared.accepted, true, JSON.stringify(prepared));
    assert.equal(prepared.stepCount, 5);
    const executed = await h.composition.runtime.executePlan({
      taskRef: TASK_REF,
      planRef: prepared.planRef,
      expectedPlanDigest: prepared.planDigest
    });
    assert.equal(executed.executed, true, JSON.stringify(executed));
    assert.equal(executed.state, "COMPLETED");
    assert.equal(executed.completedStepCount, 5);
    assert.equal(runnerCalls, 1);
    assert.equal(typeof runnerRoot, "string");
    assert.equal(h.resourceLeaseCount, 3);
  } finally {
    await h.cleanup();
  }
});

test("startup effect recovery is a no-op for tasks without pending effects and does not create a worktree", async () => {
  const h = await makeHarness({
    requestedOperations: ["workspace.list", "workspace.read", "workspace.create", "workspace.replace"],
    writePolicy: {
      creatableFiles: ["generated/module.mjs"],
      replaceableFiles: ["README.md"]
    }
  });
  try {
    assert.equal(h.composition.effectRecovery.contractVersion,
      "cormia.task-worktree-effect-recovery/0.1");
    const result = await h.composition.effectRecovery.reconcileTaskEffects({
      taskRef: TASK_REF,
      actorRef: "actor:supervisor-startup-test",
      reasonCode: "supervisor_startup_effect_reconciliation"
    });
    assert.deepEqual(result, {
      projectRef: PROJECT_REF,
      taskRef: TASK_REF,
      reconciledCount: 0,
      results: []
    });
    await assert.rejects(access(h.worktreeBasePath), { code: "ENOENT" });
  } finally {
    await h.cleanup();
  }
});


test("custom Docker runner requires an explicit matching host recovery adapter", async () => {
  await assert.rejects(
    makeHarness({
      requestedOperations: ["workspace.list", "workspace.test"],
      executionProfiles: [TEST_PROFILE],
      enableDockerExecutionJournal: true,
      testRunnerFactory: ({ executionJournal }) => Object.freeze({
        executionJournal,
        async run() {
          throw new Error("not invoked");
        }
      })
    }),
    error => error instanceof TypeError &&
      /Trusted Project Runtime authority, policy, resource and test ports/.test(error.message)
  );
});

test("host composition exposes the explicitly paired recovery adapter for a custom Docker context", async () => {
  const recoveryPort = Object.freeze({
    contractVersion: "cormia.docker-task-execution-recovery/0.1",
    projectRef: PROJECT_REF,
    async reconcileTaskExecutions() {
      return {
        projectRef: PROJECT_REF,
        taskRef: TASK_REF,
        attempt: 1,
        reconciledCount: 0,
        results: []
      };
    }
  });
  const h = await makeHarness({
    requestedOperations: ["workspace.list", "workspace.test"],
    executionProfiles: [TEST_PROFILE],
    enableDockerExecutionJournal: true,
    dockerContext: "desktop-linux",
    testRunnerFactory: ({ executionJournal }) => Object.freeze({
      executionJournal,
      async run() {
        throw new Error("not invoked");
      }
    }),
    dockerExecutionRecovery: recoveryPort
  });
  try {
    assert.equal(h.composition.dockerExecutionRecovery, recoveryPort);
    assert.equal(h.composition.dockerExecutionRecovery.projectRef, PROJECT_REF);
    const result = await h.composition.dockerExecutionRecovery.reconcileTaskExecutions({
      taskRef: TASK_REF,
      attempt: 1
    });
    assert.equal(result.projectRef, PROJECT_REF);
    assert.equal(result.reconciledCount, 0);
  } finally {
    await h.cleanup();
  }
});


test("effect recovery remains composed when new workspace writes are disabled", async () => {
  const h = await makeHarness({
    requestedOperations: ["workspace.list", "workspace.read"],
    enableEffectJournal: true
  });
  try {
    assert.equal(h.composition.operationIds.includes("workspace.create"), false);
    assert.equal(h.composition.operationIds.includes("workspace.replace"), false);
    assert.equal(h.composition.effectRecovery.contractVersion, "cormia.task-worktree-effect-recovery/0.1");
    assert.equal(typeof h.composition.effectRecovery.reconcileTaskEffects, "function");
    const result = await h.composition.effectRecovery.reconcileTaskEffects({ taskRef: TASK_REF });
    assert.equal(result.projectRef, PROJECT_REF);
    assert.equal(result.taskRef, TASK_REF);
    assert.equal(result.reconciledCount, 0);
  } finally {
    await h.cleanup();
  }
});

test("workspace create rechecks the verified write policy after acquiring the path lock", async () => {
  const allowed = {
    creatableFiles: ["generated/policy-race.mjs"],
    replaceableFiles: []
  };
  const revoked = {
    creatableFiles: [],
    replaceableFiles: []
  };
  const h = await makeHarness({
    requestedOperations: ["workspace.list", "workspace.read", "workspace.create"],
    writePolicySequence: [allowed, allowed, allowed, revoked]
  });
  try {
    await h.composition.prepareTaskWorkspace({ taskRef: TASK_REF });
    const prepared = await h.composition.runtime.preparePlan({
      taskRef: TASK_REF,
      proposal: {
        contractVersion: PLAN_PROPOSAL_CONTRACT_VERSION,
        steps: [{
          operation: "workspace.create",
          relativePath: "generated/policy-race.mjs",
          input: {
            path: "generated/policy-race.mjs",
            content: "export const policy = 'allowed';\\n"
          }
        }]
      }
    });
    assert.equal(prepared.accepted, true);
    const executed = await h.composition.runtime.executePlan({
      taskRef: TASK_REF,
      planRef: prepared.planRef,
      expectedPlanDigest: prepared.planDigest
    });
    assert.equal(executed.executed, false);
    assert.equal(executed.reason, "TASK_WORKSPACE_CREATE_NOT_ALLOWLISTED");
    assert.equal(h.writePolicyReadCount, 4,
      "policy is re-resolved during planning, before execution, before lock acquisition and inside the path lock");
  } finally {
    await h.cleanup();
  }
});
