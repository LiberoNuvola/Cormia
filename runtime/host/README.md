# Host Model Provider Gateway v0

**Status:** provider-neutral host Model Task Composition Factory and host-injected local ModelProvider support implemented; Colibrì traverses the common Supervisor path in synthetic integration tests. Live host inference, Windows qualification and production trust providers remain pending.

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

The identity is still **host-configured**, not independently server-attested. The llama.cpp adapter rejects a mismatching non-empty server `model` field but does not require it in every response. The Colibrì adapter checks `/v1/models` for the pinned ID and rejects a different non-empty response ID; neither path attests the loaded weights or binary.

No dynamic backend switching, remote provider, silent fallback, tool dispatch, task authorization, filesystem operation or new evidence store is implemented here. Trusted task context remains the Planner's responsibility.

## Verification

Run the new host tests plus directly related existing contracts from the repository root:

```sh
node --check runtime/host/model-provider-gateway.mjs
node --test runtime/host/model-provider-gateway.test.mjs runtime/core/model-provider-contract.test.mjs runtime/core/local-resource-provider.test.mjs
```

Tests use synthetic ModelProvider and host execution-port doubles plus the actual Core Local Resource Provider module. They do not invoke a live model or the user's Windows ResourceManager.

## Next qualification slice

The shared composition path is implemented. Remaining work is to qualify the configured local model process and artifacts, the Windows host authority/resource boundaries, and a live task with independent evidence. Do not duplicate Task Store, Supervisor, Broker, ModelProvider contract or Resource Provider.


## Host Model Task Composition Factory

`model-task-composition.mjs` exports `createHostModelTaskComposition()`. It accepts one host-built ModelProvider and one pinned `generationProfileRef`, then composes:
1. Core's generic `createLocalResourceProvider()` or one host-composed `resourceProvider.withLease()` port;
2. the fixed-binding Host Model Provider Gateway;
3. the existing Model Task Planner with a trusted Task Context Provider;
4. the existing verifier-gated Model-backed Task Executor.

`llama-cpp-model-task-composition.mjs` retains `createLlamaCppHostModelTaskComposition()` as a compatibility wrapper. `runtime/core/colibri-model-provider.mjs` adapts the existing loopback Colibrì transport client to the same ModelProvider v0.1 port. Neither provider gets a separate Planner, Gateway or Supervisor.

The generic factory shares one host clock, pins the generation profile and inference offer at construction, and requires trusted task-context and independent result-verifier ports. The concrete ResourceManager remains supplied by the host through the generic Resource Provider; the Gateway does not import provider-specific ResourceManager code.

### Verification

```sh
node --check runtime/host/model-task-composition.mjs
node --check runtime/host/llama-cpp-model-task-composition.mjs
node --test runtime/host/model-provider-gateway.test.mjs runtime/host/llama-cpp-model-task-composition.test.mjs runtime/core/model-provider-contract.test.mjs runtime/core/local-resource-provider.test.mjs runtime/core/colibri-model-provider.test.mjs runtime/host/colibri-model-provider-application-integration.test.mjs
```

The Colibrì application integration test uses real Cormia Task Store, Registry, Supervisor, Gateway, Planner and provider adapter modules, with a mocked Colibrì HTTP endpoint, synthetic Project Runtime, synthetic ResourceManager and verifier. It proves composition and fail-closed lease/evidence routing, not live inference, Windows enforcement, model quality or production trust.


## Local Project Application Composition Root

`local-project-application-composition.mjs` exports `createLocalProjectApplicationComposition()`. It joins host-supplied per-project Runtime registrations and durable Task Stores with one shared host-verified Task Routing Provider, the existing Runtime Registry, the fixed local Model Task Composition Factory and the existing Project Supervisor.

The root checks that Runtime and Task Store registrations have the exact same unique project set. It accepts exactly one host-selected provider source: the legacy `llamaCpp` configuration or an injected ModelProvider plus a host-pinned generation profile. Both use the same Gateway, Planner, Resource Provider and verifier-gated executor. Project Runtimes, Task Stores, mandate/consent/revocation authorities, task-routing/task-context/verifier providers, operation adapters and concrete ResourceManager remain host-owned inputs. No second Broker, authority system, queue, journal or provider contract is introduced.

Construction is inert. It does not call `supervisor.start()`, run a cycle, start llama.cpp or Colibrì, launch a Windows service or perform inference. The returned `supervisor` retains explicit host lifecycle control.

### Verification boundary

The application-composition tests use the real Project Task Store, Project Runtime Registry, Project Supervisor, Resource Provider bridge, Gateway, Planner and Model-backed Executor with synthetic Project Runtimes, local HTTP-compatible llama.cpp/Colibrì endpoints and a synthetic ResourceManager lease port. They prove wiring, task routing, durable completion and evidence handoff for both provider paths. They do not prove production mandate verification, Windows native resource enforcement, a live model process, production evidence storage or a full host installation.

The host CI also preserves the ModelProvider cancellation method's string argument contract and validates that its receipt is bound to the exact provider request reference.


## Precomposed Core Resource Provider injection

The Model Task and application composition factories accept either:
- host-supplied Local Resource Provider configuration, from which the factory creates Core's generic provider; or
- one already-composed Core `resourceProvider.withLease()` instance.

The second path lets a host reuse the existing `createImmortalResourceProvider()` bridge, which wraps the fixed IMMORTAL ResourceManager operation mapping, without making the Gateway import IMMORTAL types or creating a duplicate provider. Exactly one form must be supplied. The application-composition integration test now uses the real bridge code and a synthetic ResourceManager object; this proves the adapter wiring and fixed `agent-inference → model-inference` mapping, not live Windows telemetry or enforcement.
