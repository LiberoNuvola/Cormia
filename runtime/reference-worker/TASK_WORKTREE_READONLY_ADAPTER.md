# Task Worktree Read-only Workspace Adapter v0.1

**Status:** isolated candidate adapter; not yet registered in a production Project Runtime.  
**Scope:** task-worktree-scoped workspace.list and workspace.read only.  
**Related contracts:** ADR-0007, the existing Project Runtime / Plan–Execute Capability Broker, and git-task-worktree-manager.mjs.

## 1. Purpose and boundary

The legacy immortal-coding-workspace-readonly-adapter.mjs delegates to the legacy CodingWorkspace root. That root is not the task-specific Git worktree. This adapter closes only the read-side seam: it resolves the exact worktree for the Broker-verified taskRef, then reads or lists within that worktree.

It is a host operation adapter, not an authority provider and not a sandbox. It must be registered by trusted host composition into the existing Project Runtime operationAdapters object. The model never receives a repository path, worktree root, or host filesystem path.

The adapter exposes exactly:

| Capability | Input | Result |
|---|---|---|
| workspace.list | One exact relative directory in the verified listableDirectories set; . is allowed only when explicitly granted | Sorted names and file / directory kinds for children that are individually allowlisted |
| workspace.read | One exact relative file in the verified readableFiles set | UTF-8 content, byte length, and SHA-256 digest |

It does not expose workspace.diff, workspace.verify, workspace.create, workspace.replace, workspace.test, shell, arbitrary commands, Git mutation, network access, or process control. Those capabilities are not inferred from list/read access.

## 2. Trusted read-policy provider

Construction requires a host-owned readPolicyProvider.resolveVerifiedReadPolicy({ taskRef }) port. It must be synchronous because the existing Capability Broker calls adapter validateInput() synchronously during PLAN.

The provider returns this exact record shape:

\`\`\`js
{
  taskRef: "task:...",
  manifestDigest: "sha256:<64 lowercase hex characters>",
  readableFiles: ["README.md", "src/module.mjs"],
  listableDirectories: [".", "src"]
}
\`\`\`

The port must return an already-authenticated, current, effective read policy—not raw model output and not merely an unverified manifest claim. The effective sets must be the intersection of the verified task capability scope, the host's fixed allowlist for the bound workspace, and any applicable parent/delegator grant. The Task Authority and Project Runtime remain responsible for identity, mandate, consent, expiry, revocation, lifecycle and operation authorization.

The adapter validates the exact record shape, task binding, digest format, duplicate paths and path canonicalization. It resolves the policy during PLAN and re-resolves it at EXECUTE, including inside the task path lock immediately before filesystem access. EXECUTE requires the policy's manifestDigest to equal the Broker-provided task manifest digest. A missing, asynchronous, stale or malformed provider fails closed.

This adapter does not implement signature verification, trusted key storage, consent, mandate persistence or revocation. A production host must supply those through the existing trusted authority providers before enabling the adapter.

## 3. Worktree and filesystem controls

- Uses only TaskWorktreeManager.resolveTaskWorkspace({ taskRef }) and withTaskPathLock({ taskRef, relativePath, run }). The host manager remains the sole source of repository, base commit and worktree path.
- Re-checks projectRef, taskRef, state, canonical root directory and manifest binding. It never accepts a path from the model as a root.
- Uses exact file and directory sets; no wildcard, prefix expansion, recursive allowlist inheritance or implicit parent access.
- Rejects absolute, drive, UNC, traversal, empty-segment, dot-segment, backslash, alternate-data-stream, reserved Windows device-name, trailing-dot/space and forbidden-character paths.
- Traverses parent directories with lstat / realpath; rejects symbolic links and targets outside the task root. It rejects symlink/junction entries when listing rather than following them.
- Opens read targets without following links where the platform supports O_NOFOLLOW, compares file identity, and re-checks the path after the bounded read.
- Reads only strict UTF-8 text. Returned `content` is decoded text; `byteLength` and `sha256` describe the original raw file bytes. A leading UTF-8 BOM is omitted from `content` by the default decoder but remains included in the byte count and hash. Default maximum file size is 256 KiB; the host may configure up to 1 MiB.
- Lists at most 256 entries by default; the host may configure up to 2,048. The bound applies to entries inspected, not only entries returned. Output contains only children independently present in the effective file/directory allowlists.
- Checks the Broker resource lease before and after the operation, and relies on the TaskWorktreeManager path lock for same-path coordination.

A directory listing is a bounded observation, not an atomic filesystem snapshot. The path lock serializes Cormia operations using that exact task/path lock; it is not an OS-wide lock against unrelated local processes.

## 4. Host registration pattern

The Project Runtime factory already accepts a host-owned operationAdapters registry. The host bootstrap may construct the read-only adapter and pass it alongside only those other operations independently approved for that project:

\`\`\`js
const taskWorktreeReadOnlyAdapters =
  createTaskWorktreeReadOnlyOperationAdapters({
    worktreeManager,
    readPolicyProvider
  });

const projectRuntime = createProjectRuntime({
  projectRef,
  trustedProjectResolver,
  taskAuthorityProvider,
  resourceAdmissionProvider,
  operationAdapters: {
    ...taskWorktreeReadOnlyAdapters
  }
  // Other trusted Project Runtime ports remain host-owned.
});
\`\`\`

The example is intentionally limited to the two read operations. Do not copy model-proposed capabilities into the registry. The task manifest's verified requested-operation set and the Broker's trusted authorizeOperation() path must independently authorize the exact operation and relative path. The current legacy CodingWorkspace adapter and its /code + APPROVO flow remain unchanged.

## 5. Verification

The unit contract suite uses isolated temporary filesystem fixtures and a test-only TaskWorktreeManager port. It covers:

- exactly two exposed operations and no mutation/command surface;
- exact task path and file/directory allowlists;
- sorted filtered listing with no disclosure of unapproved filenames;
- traversal, absolute, drive, UNC, ADS, reserved-name and non-canonical path rejection;
- policy digest revalidation, async/malformed policy rejection and fail-closed authorization;
- task binding, UTF-8 validation, file-size and directory-entry bounds;
- symlinked file, parent directory and directory-entry rejection.

A separate integration test constructs a real temporary Git repository, uses the real TaskWorktreeManager to create a detached task worktree, and reads only an allowlisted README through the adapter. The targeted GitHub Actions workflow runs the contract and integration suites on Ubuntu and Windows.

Local Linux unit result recorded during implementation: 14/14 tests passed. This is not a Windows host result. The Windows GitHub runner is useful cross-platform evidence but is not a qualification of the operator's own Windows installation.

## 6. Explicit limitations and next gate

- A Git worktree is not an OS sandbox. This adapter does not defend against a hostile process with the same OS identity actively racing filesystem operations or modifying the worktree outside Cormia.
- lstat().isSymbolicLink() detects ordinary symbolic links and Windows junctions exposed by Node as symbolic links; this source review does not certify every Windows reparse-point type or every filesystem provider.
- Case-folding, Unicode normalization and all cross-platform alias behavior remain subject to explicit Windows test vectors, consistent with ADR-0007.
- The tests do not establish production task authority, effective policy issuance, durable revocation, the actual Windows host wiring, or an end-to-end live Planner → Broker → task worktree read.
- This module is not yet registered by the user's active host bootstrap. Production activation must wait for the real read-policy provider to be sourced from verified authority state and for Windows host qualification.

Next gate: run the adapter through the real Project Runtime and Broker with a trusted read-policy provider, create/resolve the task worktree on the Windows host, and have Colibrì read the actual README from that worktree. Keep write, replace, test, merge, deploy and all domain repositories outside this slice.


## 7. Host Project Runtime composition

runtime/host/task-worktree-project-runtime-composition.mjs now exports createTaskWorktreeProjectRuntimeComposition(). This is the intended host composition seam for one project. It composes, without duplicating them:

- the existing TaskWorktreeManager, using repository path, worktree base and base ref fixed by host configuration;
- the two read-only operation adapters in this document;
- the existing createProjectRuntime() and its single Plan–Execute Capability Broker;
- the host-supplied TrustedProjectResolver, Task Authority Provider, Resource Admission Provider and synchronous effective read-policy provider.

The factory is inert. It does not initialize Git, create a worktree, start a model, start the Supervisor, or start a service. Its prepareTaskWorkspace({ taskRef }) host method:

1. loads the task projection from the existing Task Authority Provider;
2. checks task identity, manifest digest, requested operation set and expiry;
3. creates the existing trusted project task session;
4. resolves the current effective read policy and requires its manifest digest to match;
5. confirms each exact file/directory operation and path with the trusted session's authorizeOperation();
6. revalidates the Task Authority projection and the exact effective read policy, then re-authorizes every path immediately before worktree creation;
7. creates the detached task worktree only after those repeated checks pass;
7. returns a receipt without disclosing the absolute worktree or repository path.

The Project Runtime is returned as composition.runtime. A host may register that runtime in createLocalProjectApplicationComposition() by adding { projectRef, runtime: composition.runtime } to its existing projectRuntimes list. The outer Application Composition Root still owns Task Stores, the shared Task Routing Provider and Supervisor construction. This helper does not create those components.

### Host wiring example

    const taskProject = createTaskWorktreeProjectRuntimeComposition({
      projectRef,
      repositoryRef,
      repositoryPath: hostPinnedRepositoryPath,
      worktreeBasePath: hostPinnedWorktreeBasePath,
      baseRef: hostSelectedBaseRef,
      trustedProjectResolver,
      taskAuthorityProvider,
      resourceAdmissionProvider,
      resourceProvider,
      readPolicyProvider
    });

    const application = createLocalProjectApplicationComposition({
      projectRuntimes: [
        { projectRef, runtime: taskProject.runtime }
      ],
      projectStores,
      taskRoutingProvider,
      supervisorLockPath,
      modelTaskExecutionRouter
    });

    // During host task intake, after the task is verified and accepted:
    await taskProject.prepareTaskWorkspace({ taskRef });

All names ending in hostPinned / hostSelected above are values captured by trusted host configuration, never task/model inputs. The host must retain the returned taskProject object privately; the model receives only the ordinary task planning/execution interface and cannot call prepareTaskWorkspace() or removeTaskWorkspace() directly.

### Important trust limitation

The factory does not implement a production manifest verifier, project mandate signer, consent flow, signing-key store, revocation anchor or host read-policy database. readPolicyProvider.resolveVerifiedReadPolicy({ taskRef }) must be a synchronous host-owned port that reads the current authenticated effective policy (task manifest intersect project mandate/child authority intersect fixed host allowlist). The Broker rechecks it during PLAN and EXECUTE. The synchronous requirement follows from the existing Broker's synchronous adapter validateInput() contract; do not make the provider return a Promise or cache an unauthenticated model claim.

The host Task Authority and Trusted Project Resolver remain the source of task/project binding and operation authorization. A green synthetic test is not a production authority implementation.

### Composition verification

runtime/host/task-worktree-project-runtime-composition.test.mjs checks the real temporary Git repository and real TaskWorktreeManager, then reads the README by running:
- the existing Project Runtime;
- the existing Plan–Execute Capability Broker;
- the existing Runtime Registry and Local Project Application Composition Root.

The tests also prove denied path authorization, unsupported requested capability, asynchronous read-policy provider, expired or changed Task Authority, Task Authority revalidation failure, changed effective read policy and a denied second authorization pass all fail before worktree creation. The PR #6 Actions matrix run #18 passes 25/25 tests on Ubuntu 24.04 and 25/25 on Windows 2022, with no skips. Its authority/session/read-policy ports are test doubles. It does not invoke Colibrì or prove the operator's active Windows host bootstrap.

## 8. Next production gate

This is now a reusable host composition seam and a synthetic end-to-end route through the existing Application Composition Root. It is not yet a live Windows host integration. Before enabling it in the user's active application, the actual host must supply:

- a manifest/task authority provider whose authenticity and revocation state are independently established;
- a Trusted Project Resolver bound to the exact project, repository and standing mandate;
- a synchronous read-policy projection backed by that verified authority state;
- host-pinned repository and worktree-base paths;
- a Windows qualification of reparse points, case/Unicode aliases and local process races.

The next live smoke is: prepare one approved task worktree, ask the selected local provider to propose a single workspace.read for the allowlisted README, dispatch it through the real Project Runtime Registry and Broker, and verify the returned file digest. Keep all write/test/Git/network operations disabled. No inference provider process should be started by composition.
