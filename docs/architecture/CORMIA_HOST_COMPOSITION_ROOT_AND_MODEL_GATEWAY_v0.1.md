# Cormia Host Composition Root & Model Gateway v0.1

**Status:** fixed-binding Gateway decorator and llama.cpp task-composition factory implemented; outer application Composition Root and live host integration remain pending.

## 1. Scope

This slice adds a host-owned decorator around the existing ModelProvider port. It is not a dynamic model router, daemon, provider registry or model process manager. Its purpose is to centralize a fixed local provider binding and inference resource admission without changing the existing Planner or ModelProvider contract.

## 2. Existing interfaces reused

- `runtime/core/model-provider-contract.mjs`: descriptor, health, request, response and cancellation validation.
- `runtime/core/model-task-planner.mjs`: existing `modelProvider` injection point and planner-side identity validation.
- `runtime/core/local-resource-provider.mjs`: existing generic `resourceProvider.withLease()` port.
- A concrete host may compose that Resource Provider with the existing local ResourceManager adapter. The Gateway itself has no dependency on IMMORTAL or a concrete ResourceManager.

No new ModelProvider contract, ResourceManager, Resource Offer schema, Task Store, Supervisor or Capability Broker is introduced.

## 3. Fixed binding

One Gateway instance captures:
- one provider implementation/instance;
- one host-pinned generation profile;
- one owner-accepted and validated Resource Offer ID;
- one capability profile and one fixed capacity request.

The selected descriptor must declare local locality and a host-local endpoint class. There is no provider/model/profile switch during a Planner instance and no remote fallback.

## 4. Inference flow

1. Planner validates the task and trusted planning context.
2. Planner asks Gateway for its cached provider descriptor and verifies provider readiness.
3. Gateway validates the request and its generation profile.
4. Gateway calls the injected generic Resource Provider `withLease()`, binding the offer to `request.taskRef`.
5. The callback validates the active task-bound lease, invokes the provider exactly once and checks lease activity again.
6. Gateway validates the returned released lease binding and validates provider response against the same request and descriptor.
7. Planner validates completed output and its plan proposal; the existing Broker remains the only side-effect gate.

The Gateway does not authorize task operations or dispatch tool calls. The Resource Offer is capacity admission, not authority.

## 5. Identity and limitations

The Gateway pins and preserves the provider descriptor. Health must match the pinned provider instance. Each generated response must match requestRef, adapter ID, instance ref, model ID and any pinned revision.

The current llama.cpp adapter host-configures model ID and constructs observedProvider from that configuration. It rejects a mismatching non-empty server `payload.model`, but does not fail when the field is absent. Thus identity remains host-configured rather than independently server-attested.

The Resource Provider lease is callback-scoped. The Gateway checks it before and after generation, but neither the generic Resource Provider nor the current IMMORTAL ResourceManager adapter can forcibly preempt an in-flight model request. This is not an OS quota or process-kill guarantee.

## 6. Out of scope

- Dynamic per-request routing, cloud providers or hidden fallback.
- Composition Root service/daemon, Windows installation or model lifecycle.
- Trusted mandate/consent/revocation providers, independent result verification or production evidence writer.
- Context & Token Manager.
- Any changes to IMMORTAL Plutus V3, Reveal semantics or 500×.

## 7. Acceptance for this slice

- Local descriptor and endpoint binding is fail-closed.
- Health and response identity are checked against the pinned descriptor.
- A generation-profile mismatch is rejected before resource admission.
- A fixed task-bound Resource Offer is used for each inference.
- Admission denial/expiry prevents provider invocation.
- A provider exception releases the underlying lease through the Resource Provider's finally path.
- Response mismatch is rejected and not rewritten.
- Targeted Node-native tests run in GitHub Actions. A green synthetic suite is not live inference or production readiness.

## 8. Implementation sequence and next boundary

The initial host Composition Root target is now implemented by the Local Project Application Composition Root in section 10: it connects already-constructed Project Runtimes and durable Task Stores to the existing Runtime Registry and Supervisor and injects the fixed local Model Task Executor.

The next boundary is a separately authorized local-host integration smoke using the user's actual configured llama.cpp endpoint and ResourceManager port. This must remain distinct from the synthetic CI composition test. Do not start a model, Supervisor service or Windows process as a side effect of constructing the composition.


## 9. Llama.cpp Model Task Composition Factory — first factory slice

`runtime/host/llama-cpp-model-task-composition.mjs` exports `createLlamaCppHostModelTaskComposition()`. It builds the existing llama.cpp adapter, the generic Core Local Resource Provider, the fixed-binding Gateway, the existing Model Task Planner and the verifier-gated Model-backed Task Executor.

The host supplies:
- explicit local llama.cpp adapter configuration (loopback URL, model ID, descriptor, generation profile and generation limits);
- owner-accepted/validated local Resource Offers plus the trusted `executeWithLocalLease` port, bound to the concrete local ResourceManager;
- the fixed inference offer ID, capability profile and requested capacity;
- trusted Task Context Provider and independent result verifier;
- optional bounded Planner settings and one shared host clock.

The factory uses one shared clock, pins the same generation profile in adapter/Gateway/Planner, rejects unknown config fields, requires a local descriptor and returns the existing Supervisor `taskExecutor.executeTask()` port plus the composed Gateway/Planner/Resource Provider references.

### Deliberate outer boundary

This is a **Model Task Composition Factory**, not yet the complete application Composition Root. It does not create Project Runtimes, Runtime Registry, Task Stores, Supervisor, task-routing provider, trust providers, operation adapters, durable configuration registry, UI or Windows service. The outer host still owns those dependencies and supplies the returned taskExecutor to its existing Supervisor.

No model process is started. No live model or actual Windows ResourceManager is invoked by its CI tests. Identity remains host-configured rather than independently backend-attested; callback-scoped lease cannot preempt an in-flight inference.

### CI evidence

The new host CI runs the Gateway tests, factory integration tests, ModelProvider contract tests and generic Local Resource Provider tests. A pass proves the synthetic local composition path only; it is not live inference or production readiness.


## 10. Local Project Application Composition Root — integrated host wiring

`runtime/host/local-project-application-composition.mjs` exports `createLocalProjectApplicationComposition()`. It composes the existing host-created per-project Runtime registrations, durable Project Task Stores, one shared host-verified Task Routing Provider, Project Runtime Registry, Llama.cpp Model Task Composition Factory and Project Supervisor.

The root requires the Runtime and Task Store registration sets to match exactly, rejects undeclared top-level and Supervisor configuration fields, and passes the same Task Routing Provider instance to both Registry and Supervisor. The model-backed Executor is connected through the Supervisor's existing `taskExecutor.executeTask()` port. No second Task Store, Runtime Registry, Supervisor, Broker or authority provider is introduced.

### Deliberately host-owned inputs

Project Runtime construction and trusted dependencies remain external: mandate/consent/revocation verification, trusted project context, host policy, task authority, task routing, planning context, operation adapters, independent result verification/evidence persistence, accepted Resource Offers and the concrete ResourceManager execution callback. This root validates the composition boundary; it does not invent or attest those providers.

Construction is inert: it does not start the Supervisor, start a model process, start a Windows service, run a cycle or perform inference. The outer application retains explicit lifecycle control.

### Synthetic integration evidence

The new Node contract suite composes the real durable Project Task Store, Runtime Registry, Supervisor, local Resource Provider, Gateway, Planner and Model-backed Executor with a synthetic Project Runtime, fake loopback-compatible llama.cpp endpoint and fake local lease port. It checks task completion/evidence persistence, rejection of mismatched Runtime/Store project sets, fail-closed routing before model health/inference, and strict rejection of undeclared host configuration.

This proves only the composition seam and synthetic path. It does not establish production trusted authorities, production verifier/evidence writer, Windows native resource enforcement, live llama.cpp inference or a production service lifecycle.


## 11. Precomposed Resource Provider port — reuse of the IMMORTAL bridge

The Model Task Composition Factory and Local Project Application Composition Root accept either the existing host-owned Local Resource Provider options or a precomposed object implementing the generic Core `resourceProvider.withLease()` port. Exactly one form is required.

This allows a host to construct the existing `createImmortalResourceProvider()` bridge, using the fixed adapter mapping `agent-inference → model-inference`, and inject its generic Core-facing port. The Host Model Provider Gateway still depends only on the generic `withLease()` contract; it does not import IMMORTAL ResourceManager types.

The Application Composition Root integration test now composes the actual bridge implementation with a synthetic ResourceManager. CI validates bridge semantics and composition wiring but does not touch the user's live ResourceManager or prove OS-level quotas/preemption.

## 12. Host Model Task Router — per-attempt provider selection (2026-12-18)

The per-attempt host-owned Router is now integrated into this provider-neutral branch:

- `runtime/host/model-task-execution-router.mjs`
- `runtime/host/model-task-execution-router.test.mjs`

`createHostModelTaskExecutionRouter()` accepts host-approved bindings, each containing one preconstructed fixed composition with its own Gateway/Planner/Executor and provider identity. It checks descriptor and fresh health, exposes only eligible candidates to the trusted selection resolver, validates the selected binding, rechecks the selected provider, obtains a durable write/read-back selection evidence receipt, checkpoints that evidence in the Supervisor Task Store, and then invokes only the selected composition. A provider failure after binding does not trigger a fallback. The selection resolver receives project/task/attempt/manifest identity and candidate metadata, not the task goal.

The Local Project Application Composition Root now accepts exactly one of three host-selected modes:
1. legacy fixed `llamaCpp` configuration;
2. one injected `ModelProvider` plus host-pinned generation profile;
3. a preconstructed `modelTaskExecutionRouter` implementing `executeTask()`.

In Router mode, the root does not require or construct a single-provider model composition. The Router itself remains the Supervisor's task-executor port. The existing Gateway and Planner remain fixed-binding for each composition; dynamic selection occurs before the task attempt and never underneath a Planner.

### Combined CI evidence

PR #5 push [run #50240866937](https://github.com/LiberoNuvola/Cormia/actions/runs/50240866937) and pull-request [run #50240875357](https://github.com/LiberoNuvola/Cormia/actions/runs/50240875357) both passed **108 tests, 0 failures, 0 cancellations**. The suite includes:
- the Colibrì transport and Core ModelProvider adapter;
- provider-neutral Model Task Composition and llama.cpp compatibility;
- Gateway, Resource Provider and existing Host/Project Supervisor contracts;
- the per-attempt Router and its negative/fail-closed cases;
- Application Composition Root injection of a Router without constructing Granite/llama.cpp.

This is synthetic integration: the Colibrì endpoint, Router policy resolver, selection evidence writer, project runtime and verifier remain fixtures or injected candidate ports. No live Colibrì inference, production persistent provider catalog, production trusted policy resolver, durable production evidence writer, Windows OS resource enforcement or end-to-end autonomous coding task is claimed.

PR #5 remains OPEN/DRAFT and unmerged. `main` remains unchanged. A live Colibrì smoke is a separate, explicitly authorized operation after binary/model revision/checksum and exact live model ID are qualified.
