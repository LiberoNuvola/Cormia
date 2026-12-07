# Host Model Provider Gateway v0

**Status:** implemented first host-side decorator slice; composition root and live Runtime integration remain pending.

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
