# Cormia Host Model Provider Catalog & Router v0.1

**Date:** 2026-12-18  
**Status:** architecture candidate — owner direction recorded; API/schema/implementation not adopted  
**Branch:** `work/reconcile-exp-generalization-20261212`  
**Related:** `CORMIA_MULTI_PROVIDER_ROUTING_REQUIREMENTS_2026-12-18.md`; `CORMIA_HOST_COMPOSITION_ROOT_AND_MODEL_GATEWAY_v0.1.md`; Model Provider Contract v0.1.

## 1. Purpose

Define the next architecture increment that lets Cormia use multiple interchangeable Model Providers without depending on Granite, Colibrì, one inference runtime or one vendor.

This design deliberately preserves the existing ModelProvider contract and fixed-binding Gateway v0. A new host-owned routing layer selects one already-approved provider/model binding **before a task attempt starts**. It does not disguise several providers behind one synthetic model identity.

The design is candidate-only. It does not freeze a public API, persistent registry schema, scoring algorithm, provider configuration, remote endpoint or production authority.

## 2. Current source-grounded state

- `runtime/core/model-provider-contract.mjs` defines the common `describe()`, `health()`, `generate()` and optional `cancel()` boundary, with validation for provider descriptor, health, request, response and identity.
- `runtime/host/model-provider-gateway.mjs` is a fixed-binding decorator. One instance pins one provider, one generation profile and one resource offer. It validates health/response identity and does not switch providers.
- `runtime/core/model-task-planner.mjs` caches the descriptor of its injected provider and validates each response against that descriptor. A single Planner instance must not silently alternate provider identities.
- `runtime/host/llama-cpp-model-task-composition.mjs` composes one llama.cpp adapter, fixed Gateway, Planner and verifier-gated task executor.
- `runtime/host/local-project-application-composition.mjs` currently connects one fixed llama.cpp task composition to the Supervisor. The Supervisor consumes one host-owned `taskExecutor.executeTask()` port.
- The Colibrì compatibility client is currently in the separate draft branch `work/cormia-colibri-inference-adapter`, at `runtime/reference-worker/colibri-inference-adapter.mjs`. Its methods are `listModels()` and `chatCompletion()`; it is not yet a Core ModelProvider adapter.
- The current Colibrì integration is PR #5 (OPEN/DRAFT) on `work/colibri-model-provider-integration-20261218`; it contains the Core adapter, provider-neutral host composition and Application Composition Root injection. The integration uses a mocked Colibrì-compatible endpoint and synthetic host dependencies; it does not prove live local inference or production readiness. PR #3 is an older draft.

These facts mean that simply adding more adapters is insufficient: Cormia also needs a trusted selection boundary that preserves the identity of the provider used for each task attempt.

## 3. Proposed composition

The proposed path is:

`Supervisor → Host Model Task Router → selected fixed Task Composition → fixed Gateway → ModelProvider adapter → model server`

The router is a **host-side task-executor router**, not a synthetic `ModelProvider`. It selects a preconstructed task composition whose Gateway and Planner are already pinned to one provider/model/profile. The selected composition runs the entire task attempt using that identity.

A catalog entry is a host-approved binding to a concrete composition, not a model name supplied by the task or returned by another model.

### 3.1 Why route at the task-executor boundary

The Planner caches one provider descriptor and validates responses against it. Making a single Gateway or Planner change provider identity per request would invalidate that invariant and risk recording a false logical identity.

Instead:
1. The Supervisor verifies the task route and claims the attempt as it does today.
2. The host router asks a trusted Model Execution Policy Resolver which model profile is permitted for this project/task/attempt.
3. The resolver returns an opaque `bindingRef` from the host-owned approved catalog.
4. The router resolves only that exact preconstructed binding.
5. The selected Gateway/Planner/Executor remains fixed until the attempt terminates.
6. Selection and provider identity are recorded as attempt evidence before inference is accepted.

The router satisfies the existing Supervisor `taskExecutor.executeTask()` port. It does not create a second Supervisor, Runtime Registry, Task Store, Broker or task authority system.

## 4. Host-owned catalog

The first catalog should be an explicit host configuration supplied to the existing Application Composition Root. A persistent registry or management UI is a later increment and requires its own integrity, versioning and anti-rollback review.

A conceptual approved binding includes:

| Field | Purpose |
|---|---|
| `bindingRef` | Stable host-created reference; never supplied by a task/model |
| `adapterId` / `adapterVersion` | Exact Cormia adapter implementation |
| `providerInstanceRef` | Exact configured provider instance |
| `modelId` / `modelRevision` / `artifactDigest` | Host-pinned and observed model identity where available |
| `generationProfileRef` | Pinned generation limits and output contract family |
| `locality` / `endpointClass` | Local process/service or explicitly configured remote endpoint |
| `capabilityProfileRefs` | Host-qualified task capability profiles; descriptor feature hints alone are advisory |
| `privacyProfileRef` / `dataEgressProfileRef` | Data classes and permitted destinations |
| `resourceOfferId` / `resourceProfileRef` | Host-owned inference capacity admission |
| `qualificationRefs` | Adapter conformance, model artifact provenance, live smoke and benchmark evidence |
| `enabled` | Host operator-controlled admission state |

Credentials are resolved separately by a trusted host credential source. They must never appear in catalog serialization, prompts, model output, receipts or ordinary logs.

The catalog must reject duplicate binding references and identity collisions that make two distinct servers appear to be one provider instance. Model aliases may be displayed in UI, but evidence records preserve exact observed identity.

## 5. Trusted task policy and selection

The host Model Execution Policy Resolver returns a bounded task policy based on the verified project registration, signed task manifest/route, project mandate, host policy and privacy boundary. It does not trust task goal text, model output or user-supplied provider names.

The policy should declare, at minimum:

- allowed `bindingRef` set;
- required task/model capability profile;
- locality and data-egress constraints;
- required context/output limits;
- generation profile reference;
- task purpose (for example plan, code, review or summarize);
- policy reference/revision and expiry.

The selection algorithm is host-owned and deterministic for the first version. It may consider:
- whether a binding is explicitly allowed for the project/task;
- validated adapter/model capability for the required task profile;
- context window and output ceiling;
- current provider health;
- host-observed CPU, RAM, GPU/VRAM, concurrency and available resource offer;
- locality, privacy/data-egress constraints and endpoint allowlist;
- operator-set preference and bounded cost/latency/quality profiles where actual measurements exist.

A provider's self-reported feature hints, advertised context size, confidence or model-generated recommendation do not establish qualification. Host qualification and observed evidence take precedence.

No universal model-quality score is required for the first router. The initial policy may use explicit priority tiers or a project/task binding allowlist. Do not introduce opaque AI-based provider selection.

## 6. Attempt binding, evidence and failure semantics

Each task attempt has exactly one primary provider/model binding for planning and execution planning. The attempt evidence must record:

- selection decision reference and policy revision;
- selected `bindingRef`;
- `providerAdapterId`, adapter version and `providerInstanceRef`;
- observed model ID and revision, artifact digest if verified;
- inference runtime identity and generation profile;
- locality/endpoint class and privacy/data-egress profile;
- health observation and timestamp;
- relevant request/result digests and normalized outcome;
- resource lease/offer evidence and verifier references.

Selection evidence is written through a host-owned durable evidence path **before** inference is accepted. If this evidence cannot be persisted/read back, the router must not invoke the provider.

Failure behavior:
- If no binding is eligible, return a typed blocked/unavailable outcome without inference.
- Health may be checked while evaluating candidates before binding is committed.
- Once the attempt is bound and its selection receipt is persisted, a provider timeout, crash, malformed output, identity mismatch, truncation or resource failure blocks that attempt. It must not silently invoke another provider.
- A later retry is a distinct attempt and must perform a fresh trusted selection and write a new decision record. Existing Supervisor retry/recovery semantics must decide whether retry is safe.
- Remote inference is never a fallback for local-only policy. A remote binding requires explicit project/host data-egress authorization before selection.
- Provider tool/function-call output remains inert. Only the normal Capability Broker may authorize and dispatch operations.
- Provider identity is preserved end-to-end; the Router never replaces it with a synthetic `cormia.multi-provider` identity.

The first version does not support provider switching mid-attempt, hidden retries, speculative parallel generations or multi-model quorum.

## 7. Colibrì integration boundary

The current Colibrì integration is PR #5 (OPEN/DRAFT) on `work/colibri-model-provider-integration-20261218`, based on `work/exp-generalization-crosswalk`. It contains the Core adapter at `runtime/core/colibri-model-provider.mjs`, provider-neutral `createHostModelTaskComposition()`, and Application Composition Root injection for either a host-selected single provider or a host-owned per-attempt `modelTaskExecutionRouter`. PR #5 push/PR runs #30/#31 passed 89/89 on tested head `505c110c`; updated head `59c336d9` passed Colibrì runs #32/#33 and broader EXP run #825. After adding the Router, current PR #5 head `2fce86f1` passed push/PR runs #40/#41 with 108/108 tests. All are synthetic HTTP/host integration tests, not live Colibrì inference, artifact attestation or production authority. PR #3 remains an older draft. Its required adapter behavior is:

- `describe()`: report the configured Colibrì adapter instance, runtime and model identity/revision without claiming independent artifact attestation it does not possess;
- `health()`: verify the exact configured loopback server and expected model availability;
- `generate()`: map the Cormia request to the supported non-streaming OpenAI-compatible chat request, normalize output/usage/finish reason, preserve request correlation and map timeouts/errors into the Core error vocabulary;
- `cancel()`: omit or report unsupported until the underlying request cancellation can be correctly correlated.

The adapter must reuse the common ModelProvider validators and preserve the Gateway's response identity checks. It must not start/install Colibrì, download model weights, perform tool dispatch, or obtain credentials from model/task content. API keys, when required, come only from the host credential source. Tool-call results stay proposals.

Before any live use, qualify the exact Colibrì binary/release, model revision and artifact checksums, upstream security advisories, loopback binding, resource profile and actual hardware feasibility. Mock API tests do not satisfy these deployment gates.

## 8. Provider onboarding lifecycle

Each future provider follows the same sequence:

1. identify upstream engine/API and inspect license, maintenance and security advisories;
2. define adapter and normalized error/identity mappings;
3. pass common ModelProvider contract tests, adversarial response tests and provider-specific protocol tests;
4. pin exact runtime binary, model revision and artifact digests;
5. run host-local smoke tests and measure real memory/VRAM, throughput, latency, context limits and concurrency;
6. create a host-approved catalog binding with privacy/resource qualification;
7. route only a disposable bounded task first;
8. promote to selected project profiles only after evidence review.

A new adapter cannot silently become the default or gain access to all projects merely by being installed.

## 9. Acceptance gates

Do not declare multi-provider routing complete until:

1. at least two distinct, real adapters satisfy the same ModelProvider contract;
2. the catalog exposes only host-approved bindings and exact identities;
3. host task policy can choose between them using project/task/privacy/resource constraints;
4. one task attempt stays pinned to its chosen provider/model/profile;
5. selection evidence is durably recorded before inference and bound to the task attempt;
6. unavailable/failed providers cannot trigger hidden fallback or data-egress expansion;
7. the same Planner/Executor/Broker/Verifier path works without provider-specific logic leaking into Core;
8. tests prove task/model output cannot alter provider selection, credentials, capabilities or project scope;
9. live Windows tests demonstrate both providers with measured resource requirements and actual model artifacts;
10. the no-provider, provider-crash, identity-mismatch, context-overflow and recovery cases fail closed.

## 10. Sequencing and non-goals

Recommended order:

- **MPR-1:** adopt this architecture direction and settle owner policy for local-only vs explicitly permitted remote providers.
- **MPR-2:** implement a contract-compliant Colibrì adapter on the active Cormia integration branch; keep it separate from its raw client.
- **MPR-3:** implement the host catalog validation and deterministic task-executor router over fixed bindings, with synthetic CI tests.
- **MPR-4:** run a live two-provider local-host smoke and measure actual performance/resource behavior.
- **MPR-5:** integrate router with the real persistent Supervisor, attempt evidence writer and production host trust providers.

Not in this increment: provider marketplace, automatic downloads/updates, model training/fine-tuning, cloud-first operation, silent failover, model self-selection, model-based authority, multi-model consensus, parallel speculation, or changes to IMMORTAL/PA-04 authority semantics.

No runtime, provider server, model installation, service, schema, credential or production policy was changed by this candidate document.

## 11. Implementation slice — candidate code (18 December 2026)

A first host-side task-executor Router implementation now exists in:

- `runtime/host/model-task-execution-router.mjs`
- `runtime/host/model-task-execution-router.test.mjs`

It implements the candidate boundary described above. Each binding contains one preconstructed composition (its fixed ModelProvider/Gateway/Planner/Executor), expected descriptor, generation profile, privacy/data-egress profile, resource offer and qualification references. The Router:

1. observes the exact provider descriptor and health;
2. offers only enabled, descriptor-matching and fresh/ready bindings to the trusted host selection resolver;
3. validates that the selection names one of those exact eligible binding references;
4. rechecks the selected provider identity and health immediately before inference;
5. asks the host evidence writer for a durable write/read-back receipt;
6. checkpoints that receipt in the Supervisor Task Store before calling the selected composition's executor;
7. appends the selection evidence reference to the task result and never switches provider after binding.

The Router does not inspect or pass task goal text to the selection resolver. It passes only project/task/attempt identity, manifest digest, host-evaluated candidate descriptors and health. Provider/model identity and profiles are preserved in the selection record. The selected executor receives the unchanged Supervisor task context.

The existing `createLocalProjectApplicationComposition()` now also accepts an optional `modelTaskExecutionRouter` port. When supplied, it does not require or construct the llama.cpp path; it passes that Router directly to the existing Supervisor `taskExecutor.executeTask()` port. The previous single-llama.cpp composition remains available unchanged as the compatibility path.

**Verification:** the original Router candidate passed Host Model Provider Gateway [run #50240149476](https://github.com/LiberoNuvola/Cormia/actions/runs/50240149476) with **85/85 tests** on its source branch. After porting the Router into the Colibrì provider-neutral branch and wiring it into the Application Composition Root, PR #5 push [run #50240866937](https://github.com/LiberoNuvola/Cormia/actions/runs/50240866937) and pull-request [run #50240875357](https://github.com/LiberoNuvola/Cormia/actions/runs/50240875357) both passed **108/108 tests, 0 failures, 0 cancellations**.

**Qualification limit:** the Router and Colibrì composition are tested with synthetic provider descriptors, selection resolver, evidence writer, HTTP endpoint and host dependencies. The production provider catalog, trusted selection-policy resolver, durable read-back evidence writer, actual local provider resource measurement, live Colibrì inference, Windows live inference and production trust/mandate/consent/revocation remain unimplemented/unqualified. PR #5 remains OPEN/DRAFT and unmerged. No automatic fallback, process start, model download or remote provider activation is performed.
