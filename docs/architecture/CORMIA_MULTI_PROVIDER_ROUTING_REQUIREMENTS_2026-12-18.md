# Cormia Multi-Provider Routing Requirements

**Date:** 2026-12-18  
**Status:** owner direction recorded; architecture requirements / candidate only; implementation not complete  
**Branch:** `work/reconcile-exp-generalization-20261212`

## 1. Owner direction

Cormia must not depend exclusively on Granite, Colibrì, llama.cpp, one inference server, one vendor or one model family. Model-provider interchangeability and extensibility are core architectural requirements, not optional future polish.

Granite and Colibrì are current members/candidates of the provider ecosystem, not a closed list. Cormia must be able to integrate additional compatible local and, only when explicitly permitted by host policy, remote providers through independent adapters.

## 2. Required architecture

Detailed candidate design: [Cormia Host Model Provider Catalog & Router v0.1](CORMIA_HOST_MODEL_PROVIDER_CATALOG_AND_ROUTER_v0.1_CANDIDATE_2026-12-18.md). It fixes the proposed routing boundary at the task-executor level: one host-selected provider/model binding per task attempt, backed by a dedicated fixed Gateway/Planner/Executor composition. This preserves the current Gateway v0 identity pinning and avoids a synthetic multi-provider identity.

The intended path is:

`Project Task → host-owned model policy → provider/model selection → provider-neutral Model Gateway → selected adapter → structured untrusted response → Core validation → Broker / execution / independent verification`

The responsibilities remain separate:

- **ModelProvider adapter:** translates the provider's API, reports observed provider/model identity and normalizes responses/errors.
- **Provider catalog / registry:** records available provider instances, model revisions, capability descriptors, locality/network class, operational health and host approval status.
- **Model Router:** host-owned policy component that selects an eligible provider/model/profile for a task or attempt.
- **Model Gateway:** stable provider-neutral contract used by Planner/Executor; binds the selected provider identity/profile and applies resource admission and response validation.
- **Cormia Core:** owns task state, mandate, privacy policy, authorization, execution, evidence and recovery. No provider gains authority by being selected.

This requirements document does not freeze a TypeScript API, registry schema, scoring algorithm or routing policy.

## 3. Routing requirements

The host-owned router should be able to evaluate, when available and approved:

- task type and required capabilities (coding, reasoning, long context, multimodal, embeddings, structured output, review);
- model capability and validated quality profile for that task class;
- context/token limits and generation constraints;
- actual CPU, RAM, GPU/VRAM, concurrency and resource lease availability;
- latency, throughput and operational health;
- locality, privacy, permitted data egress, endpoint trust and cost policy;
- operator/project preference and explicit provider allowlists/denylists.

The router must not assume that one model is best for every task. A configured policy may use different providers for planning, code generation, review or specialized modalities. Optional multi-model review may provide additional evidence, but model agreement is not an independent correctness proof.

## 4. Identity, stability and fallback

1. Provider selection is made by trusted host policy, never by model output, prompt text or task-supplied provider names.
2. Every task attempt records the exact provider adapter, provider instance, model ID/revision, generation profile and relevant configuration/evidence.
3. The selected binding is pinned for the attempt. A model/provider is not silently swapped in the middle of a task or conversation.
4. Any retry on another provider must be governed by an explicit host policy, preserve the task's privacy/data-egress constraints, and create a new auditable provider binding/attempt or generation segment.
5. No silent cloud fallback, remote redirection or hidden retry is permitted. If no eligible provider is available, the task queues or stops with a typed unavailable/blocked result.
6. Model responses, including tool-call-shaped output, remain untrusted proposals. They cannot grant capabilities, invoke tools, change mandates or certify their own work.

## 5. Current implementation boundary — do not overstate

- The generic ModelProvider contract and provider-independence architecture exist as design/code slices.
- The Model Gateway v0 implementation is a fixed-binding decorator. One provider/model/profile is pinned per composition instance; it is not yet a multi-provider router.
- The Host Model Gateway v0 remains fixed-binding and must not switch identities inside a Planner. The candidate task-executor Router now selects one preconstructed fixed composition per attempt, outside Gateway v0.
- The current Colibrì integration baseline is PR #5 (OPEN/DRAFT), branch `work/colibri-model-provider-integration-20261218`, based on `work/exp-generalization-crosswalk`. It contains the Core ModelProvider adapter, provider-neutral `createHostModelTaskComposition()` factory, Application Composition Root injection for a host-selected single provider, and the task-executor Router mode. PR #5 push/PR runs #30/#31 passed 89/89 on tested head `505c110c`; updated head `59c336d9` passed Colibrì CI runs #32/#33 and broader EXP run #825. After Router integration, push run #40 and pull-request run #41 both passed 108/108 tests. Tests use a mocked Colibrì-compatible endpoint and synthetic host resolver/evidence-writer dependencies; they do not prove live inference or production readiness. PR #3 remains an older draft; PR #5 is the current integration branch.
- The candidate Router is implemented in `runtime/host/model-task-execution-router.mjs`; it validates host-approved fixed compositions, descriptor/health freshness, trusted selection output, selected-provider recheck, write/read-back evidence receipt and a Supervisor checkpoint before execution. It does not expose task goal text to the selection policy and does not fall back after binding.
- `createLocalProjectApplicationComposition()` now accepts the Router as an injected task-executor port without requiring or constructing the llama.cpp composition. The legacy fixed-llama path remains available.
- Host Gateway CI run [#50240149476](https://github.com/LiberoNuvola/Cormia/actions/runs/50240149476) passed 85/85 tests. Router policy and evidence-writer implementations in this run are synthetic ports; no production provider catalog, durable evidence writer, live Colibrì/Granite multi-provider Runtime or Windows inference qualification is established.
- Granite has a previously recorded local inference smoke; that does not make Granite a permanent default or sole dependency.
- Additional provider adapters and live Windows integration remain to be verified individually.

## 6. Acceptance gates for multi-provider support

Before declaring multi-provider routing complete:

- At least two distinct provider adapters are discoverable and health-checked through host-owned configuration.
- The same Planner/Executor contract can run a bounded task on either provider without provider-specific logic leaking into Core.
- Host policy can select a provider by task profile while enforcing model capability, locality, privacy, resource and project constraints.
- Exact provider/model identity and configuration are retained in task/attempt evidence.
- An unavailable provider fails closed; no alternate provider is invoked unless an explicit failover policy authorizes it.
- A permitted failover is auditable and cannot widen data egress, trust or task authority.
- Provider-specific incomplete output, timeout, cancellation, context overflow and malformed response are normalized without converting failures into success.
- A live local-host integration demonstrates at least two providers, with measurements for actual model/runtime/resource requirements.
- Tests verify that model output cannot select a provider, switch its own binding, bypass the Broker or certify its result.

## 7. Non-goals and sequencing

This requirement does not make cloud inference mandatory. Cormia Core must remain useful in local-only mode and must not silently transmit project data to remote services.

The existing single-binding Gateway v0 remains a valid integration slice. A candidate host task-executor Router and optional Application Composition Root injection now exist, but the Provider Catalog, trusted production policy resolver, durable evidence writer and live two-provider qualification remain open. Continue without weakening v0 identity pinning or adding fallback behavior.

No runtime, Gateway contract, schema, provider configuration, model server or installation was changed by recording this requirement.
