# Host Model Provider Gateway v0

**Status:** fixed-binding Gateway, Model Task Composition Factory and synthetic Local Project Application Composition Root implemented; live host integration and production trust providers remain pending.

## Purpose

`model-provider-gateway.mjs` wraps one existing Cormia ModelProvider implementation. It does not choose among providers, instantiate adapters, start model processes or introduce a second provider contract.

## Fixed host binding

The host constructs one Gateway with:
- one ModelProvider implementation and its descriptor;
- one `generationProfileRef`;
- one existing Core `resourceProvider.withLease()` implementation;
- one owner-accepted, validated Resource Offer ID;
- one capability profile and fixed requested capacity.

The descriptor must declare `local` locality and `host_process` or `host_service` endpoint class. The Planner receives the Gateway as its existing `modelProvider` dependency.

## Resource admission

For each generation the Gateway calls the injected Resource Provider with:
- the fixed offer and capability profile;
- the fixed requested capacity;
- `request.taskRef` as `consumerTaskRef`;
- one callback that checks an active task-bound lease, calls the underlying provider once, then checks lease activity again.

The Resource Provider owns offer validation, host-only operation mapping and concrete ResourceManager acquisition/release. The Gateway does not import the IMMORTAL ResourceManager adapter. A denied/expired offer prevents inference. A provider exception still exits through the Resource Provider's release path.

The lease is callback-scoped. It cannot preempt or forcibly cancel an inference that is already running; the Gateway checks activity before and after generation.

## Identity and boundaries

The Gateway caches the provider descriptor, checks health against the same provider instance and validates every response against the original request and descriptor. It preserves the underlying provider/model identity.

The identity is still **host-configured**, not independently server-attested: the existing llama.cpp adapter rejects a mismatching non-empty server `model` field, but does not require the field to be present in every response.

No dynamic backend switching, remote provider, silent fallback, tool dispatch, task authorization, filesystem operation or new evidence store is implemented here. Trusted task context remains the Planner's responsibility.

## Verification

Run the new host tests plus directly related existing contracts from the repository root:

```sh
node --check runtime/host/model-provider-gateway.mjs
node --test runtime/host/model-provider-gateway.test.mjs runtime/core/model-provider-contract.test.mjs runtime/core/local-resource-provider.test.mjs
```

Tests use synthetic ModelProvider and host execution-port doubles plus the actual Core Local Resource Provider module. They do not invoke a live model or the user's Windows ResourceManager.

## Next integration slice

Build the host Composition Root that validates one host Model Binding, creates the concrete adapter and Resource Provider, then injects the Gateway into the existing Model Task Planner and Executor. Keep the application lifecycle/process launch decision separate. Do not duplicate Task Store, Supervisor, Broker, ModelProvider contract or Resource Provider.


## Host Model Task Composition Factory

`llama-cpp-model-task-composition.mjs` exports `createLlamaCppHostModelTaskComposition()`. It constructs:
1. the fixed local llama.cpp ModelProvider from explicit host configuration;
2. Core's generic `createLocalResourceProvider()` from host-owned offers and `executeWithLocalLease()`;
3. the fixed-binding Host Model Provider Gateway;
4. the existing Model Task Planner with a trusted Task Context Provider;
5. the existing verifier-gated Model-backed Task Executor.

The returned `taskExecutor.executeTask()` port can be supplied to the existing Project Supervisor. The factory does not instantiate Project Runtimes, Runtime Registry, Task Stores or Supervisor; the outer host composes those components and supplies trusted task routing, trust providers and operation adapters.

The factory shares one host clock across the model adapter, Resource Provider and Planner, pins the generation profile and inference offer at construction, rejects unknown configuration keys and requires trusted task-context and independent result-verifier ports. The concrete ResourceManager remains supplied by the host through `executeWithLocalLease()`.

### Verification

```sh
node --check runtime/host/llama-cpp-model-task-composition.mjs
node --test runtime/host/model-provider-gateway.test.mjs runtime/host/llama-cpp-model-task-composition.test.mjs runtime/core/model-provider-contract.test.mjs runtime/core/local-resource-provider.test.mjs
```

Tests use a synthetic HTTP-compatible llama.cpp endpoint and synthetic ResourceManager execution port. They prove code composition and fail-closed admission, not live inference or Windows ResourceManager integration. The outer application Composition Root, actual host service lifecycle, durable trusted configuration and production trust/evidence providers remain pending.


## Local Project Application Composition Root

`local-project-application-composition.mjs` exports `createLocalProjectApplicationComposition()`. It joins host-supplied per-project Runtime registrations and durable Task Stores with one shared host-verified Task Routing Provider, the existing Runtime Registry, the fixed local Model Task Composition Factory and the existing Project Supervisor.

The root checks that Runtime and Task Store registrations have the exact same unique project set. It does not create Project Runtimes, Task Stores, mandate/consent/revocation authorities, task-routing/task-context/verifier providers, operation adapters or a concrete ResourceManager. Those remain host-owned inputs. It does not add another Broker, authority system, queue, journal or provider contract.

Construction is inert. It does not call `supervisor.start()`, run a cycle, start llama.cpp, launch a Windows service or perform inference. The returned `supervisor` retains explicit host lifecycle control.

### Verification boundary

The application-composition contract test uses the real Project Task Store, Project Runtime Registry, Project Supervisor, local Resource Provider, Gateway, Planner and Model-backed Executor with a synthetic Project Runtime, synthetic loopback-compatible llama.cpp endpoint and synthetic ResourceManager lease port. It proves wiring, task routing, durable completion and evidence handoff. It does not prove production mandate verification, Windows native resource enforcement, a live model process, production evidence storage or a full host installation.

The host CI also preserves the ModelProvider cancellation method's string argument contract and validates that its receipt is bound to the exact provider request reference.


## Precomposed Core Resource Provider injection

The Model Task and application composition factories accept either:
- host-supplied Local Resource Provider configuration, from which the factory creates Core's generic provider; or
- one already-composed Core `resourceProvider.withLease()` instance.

The second path lets a host reuse the existing `createImmortalResourceProvider()` bridge, which wraps the fixed IMMORTAL ResourceManager operation mapping, without making the Gateway import IMMORTAL types or creating a duplicate provider. Exactly one form must be supplied. The application-composition integration test now uses the real bridge code and a synthetic ResourceManager object; this proves the adapter wiring and fixed `agent-inference → model-inference` mapping, not live Windows telemetry or enforcement.


## Task Worktree Project Runtime Composition

runtime/host/task-worktree-project-runtime-composition.mjs exports createTaskWorktreeProjectRuntimeComposition(). It composes the existing TaskWorktreeManager and the task-worktree workspace.list / workspace.read adapters into the existing Core createProjectRuntime() and its one Plan–Execute Capability Broker.

The factory requires host-owned repository/worktree/base configuration, Trusted Project Resolver, Task Authority Provider, Resource Admission Provider and a synchronous effective read-policy provider. Construction is inert. The host-only prepareTaskWorkspace() method loads the verified task, checks expiry and requested operations, creates the trusted project session, checks each exact path through authorizeOperation(), and only then creates the detached task worktree. It returns a sanitized workspace receipt without an absolute path.

The returned runtime can be registered in the existing createLocalProjectApplicationComposition() projectRuntimes list. This does not create a second Broker, Task Authority, Task Store, Runtime Registry or Supervisor.

The new host composition test runs a real temporary Git repository and TaskWorktreeManager through Project Runtime, Capability Broker, Runtime Registry and the existing Application Composition Root, then reads an allowlisted README. Test authority, session and read-policy ports remain synthetic. No production host mandate/key/revocation store or active Windows host bootstrap is created by this component. Do not mark the adapter active in a user's runtime until those trusted ports and host filesystem qualification exist.


The host preflight revalidates the exact Task Authority projection and effective read-policy set, then repeats the trusted session authorization for every path immediately before worktree creation. Candidate host-composition tests include revoked/changed task authority, changed policy and denied reauthorization cases. Current PR #6 CI run #18 passes 25/25 on Ubuntu 24.04 and 25/25 on Windows 2022; these remain synthetic host-port tests and do not qualify the user's local Windows installation.

## G2 Task Worktree lifecycle and project-root confinement

The coordinated G2 Manager / Factory / read-only Adapter integration is tracked in [PR #6](https://github.com/LiberoNuvola/Cormia/pull/6). The host supplies `projectRootRelativePath`; it is not task/model input. Workspace receipts expose the relative project pin but no absolute filesystem root. Reads and listings are resolved from that pinned project root, while the Manager coordinates lifecycle gates and operation leases across processes.

See [G2 integration record](../../docs/architecture/CORMIA_G2_TASK_WORKTREE_INTEGRATION_2026-12-27.md) for verification provenance and remaining gates. This remains a read-only candidate composition: no production Host Authority bootstrap, mandate provider, Service SID/DACL, Windows service lifecycle or stale-marker recovery procedure is activated by this integration.
