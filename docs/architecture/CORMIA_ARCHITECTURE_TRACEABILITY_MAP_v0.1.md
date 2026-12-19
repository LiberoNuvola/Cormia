# Cormia Architecture Traceability & Integration Map v0.1

- **Date:** 2026-12-06
- **Status:** source-level traceability baseline; implementation and host verification still required
- **Parent:** [Cormia Core Architecture Baseline v1.0](./CORMIA_CORE_ARCHITECTURE_BASELINE_v1.0.md)
- **Branch:** `work/exp-generalization-crosswalk`
- **Remote base inspected:** `62f9bc003be4e7cba81a6b05ee1fadf0ca0d1811`
- **Purpose:** map existing repository components to the target architecture and choose integration work without duplicating systems

## 1. Classification vocabulary

- **REUSE:** component already expresses the needed responsibility and should remain the selected implementation.
- **INTEGRATE:** useful component exists but needs host providers, wiring, persistence, real execution or evidence before it satisfies the architecture.
- **REPLACE:** current implementation is structurally unsuitable for the target; replacement requires a documented reason and migration plan.
- **DEFER:** architecture or isolated utility exists, but it is not required for the first local autonomous task.
- **MISSING:** no adequate component or contract exists yet.

These classifications describe the repository, not the live Windows host. A source file/test is not a host integration receipt.

## 2. Executive findings

1. **Do not rebuild the basic orchestration path.** The branch already contains a Cormia-owned Task Store, Project Runtime Registry, in-process Supervisor, Model Task Planner, Plan–Execute Broker, task-scoped worktree adapters and a fixed-profile test adapter.
2. **The path is still synthetic at its trust and host edges.** Production mandate/consent/identity/revocation providers, real Windows Resource Manager, actual Docker host execution, independent production verifier and live Agent wiring are not established.
3. **The cognitive interface is partially present, not a finished Gateway.** A provider contract, deterministic provider, loopback llama.cpp adapter and first fixed-binding host Gateway decorator now exist. The application Composition Root, dynamic multi-provider router and Context & Token Manager are not implemented.
4. **Colibrì is a separate adapter candidate.** PR #3 remains draft on its own branch and reports mocked endpoint tests only; it is not part of the current Core branch/runtime.
5. **Evidence reasoning is separate from task execution.** The Model Evidence Reasoner/Observer is advisory and not wired to the Supervisor or existing Windows Agent.
6. **The best first live boundary is a non-privileged local provider conformance slice after a fresh host inventory.** This validates local inference and resource behavior without granting workspace write or project authority. Production trust-provider work must precede unattended privileged execution.

## 3. Component-to-architecture map

| Target plane / component | Existing source | Current evidence boundary | Classification | Required integration / decision |
|---|---|---|---|---|
| Project lifecycle reducer | `runtime/core/project-lifecycle-reducer.mjs` | Pure deterministic reducer and Node tests | REUSE | Keep project lifecycle orthogonal to mandate/task/attempt state |
| Project lifecycle journal | `runtime/core/project-lifecycle-journal.mjs`, `project-lifecycle-journal.test.mjs` | Append-only local NDJSON, lock, digest chain, compare-and-set, replay and explicit torn-tail recovery | REUSE | Keep single-host scope explicit; do not treat hash chain as signature or anti-rollback proof |
| Project Descriptor / Core record schemas | `schemas/core/*`; `verification/core_contracts/test_core_json_schemas.py` | Seven Draft 2020-12 record schemas and hosted CI validation | REUSE | Generate/adapt runtime records only when useful; schema validity must not imply trusted identity or mandate |
| Core contract reference model | `verification/core_contracts/*` | Bounded abstract predicates and synthetic tests | REUSE | Preserve as contract tests; do not treat Python fixture classes as production Runtime domain objects |
| Trusted Project Context Resolver | `runtime/core/trusted-project-context-resolver.mjs`, tests | Fail-closed host-port orchestration; synthetic providers in tests | INTEGRATE | Implement production mandate signature/key provider, operator identity/consent/replay, steward/accountability registry, mandate revocation/monotonic anchor, persistent project/host-policy registry |
| Project Runtime facade | `runtime/core/project-runtime-registry.mjs`, tests | One Runtime per host-bound project; task route bound before PLAN/EXECUTE | REUSE | Connect production task route and trust providers; registry config remains host-owned |
| Project Runtime Registry | `runtime/core/project-runtime-registry.mjs` | In-process fixed Runtime set and host-provided route resolution | INTEGRATE | Persist/resolve verified project registrations; do not let task/model select `projectRef` |
| Project Task Store | `runtime/core/project-task-store.mjs`, tests | Per-project append-only NDJSON task journal, dependencies, attempts, checkpoints, CAS and explicit restart reconciliation | REUSE | Bind a production task-context/manifest provider; verify recovery and side-effect reconciliation on real host |
| Portfolio Supervisor | `runtime/core/project-supervisor.mjs`, tests | Single-instance local process composition, round-robin scheduling, concurrency caps and startup recovery | INTEGRATE | Connect real task stores, route/trust providers and task executor; decide only after evidence whether a separate daemon is needed |
| ModelProvider contract | `runtime/core/model-provider-contract.mjs`, tests | Provider descriptor/health/request/response/cancellation contracts | REUSE | Preserve model/authority separation and normalized incomplete-generation semantics |
| Deterministic ModelProvider | `runtime/core/deterministic-model-provider.mjs`, tests | Deterministic CI/test double | REUSE | Keep for adversarial and conformance tests; never present it as live model inference |
| llama.cpp adapter | `runtime/core/llama-cpp-model-provider.mjs`, tests, `llama-cpp-local-smoke.mjs` | Loopback HTTP adapter and HTTP-stub tests; separate Agent Granite smoke has been reported | INTEGRATE | Run the Core adapter against the actual local Granite server, record real inference/model ID, resource usage and no-fallback result |
| Colibrì provider adapter | PR #3 branch `work/cormia-colibri-inference-adapter` | PR description reports 10 mocked API tests; no live Qwen3 inference or Core wiring | DEFER / INTEGRATE AFTER REVIEW | Keep PR separate; test actual local Qwen3 endpoint and resource admission before integrating; no simultaneous Granite/Colibrì first test |
| Host Model Task Composition v0 | `runtime/host/llama-cpp-model-task-composition.mjs` + tests; Gateway decorator | Factory creates llama.cpp adapter, generic Core Local Resource Provider, fixed Gateway, Planner and verifier-gated taskExecutor | PARTIAL / INTEGRATE | Outer application composition still supplies trusted task-context/verifier/ResourceManager ports and composes Runtime Registry/Supervisor; live Windows/model path unverified |
| Context & Token Manager | No dedicated project/task/attempt/evidence context manager identified | No complete token budgeting and context assembly path established | MISSING | Implement after defining provider capability/context contract; state and memory remain in stores, not chat |
| Model Task Planner | `runtime/core/model-task-planner.mjs`, tests | One bounded structured planning pass; model output is inert; no observe→reason→replan loop | REUSE | Connect real task-context provider and Model Gateway; re-plan only on material evidence/state changes |
| Capability Broker | `runtime/core/plan-execute-capability-broker.mjs`, tests | PLAN validation and host-authorized EXECUTE with task/session/path binding | REUSE | Keep as the only side-effect gate; integrate production trust and resource providers before write activation |
| Read-only workspace adapter | `runtime/reference-worker/immortal-coding-workspace-readonly-adapter.mjs`, operation adapter/tests | Fixed list/read/diff/verify operations; no writes/build/test | REUSE | Preserve legacy Agent approval path; use only for safe read-only integration tests |
| Task worktree manager | `runtime/reference-worker/git-task-worktree-manager.mjs`, tests | Host-fixed repo/base/worktree binding and detached task worktrees | INTEGRATE | Verify Windows path, symlink/junction and concurrent-process behavior on actual host; worktree is not an OS sandbox |
| Create/replace workspace adapter | `runtime/reference-worker/task-worktree-workspace-operation-adapters.mjs`, tests | Fixed create/replace operations, exact path binding, expected digest and staged replacement | INTEGRATE | Register only behind verified task authority; keep excluded until real Windows host/path-security proof |
| Fixed-profile test adapter | `runtime/reference-worker/task-worktree-test-operation-adapter.mjs`, tests | Fixed Node test profile, digest-pinned image, no network, read-only container and fake Docker CLI CI tests | INTEGRATE | Run real Docker Desktop with preloaded exact digest and real lease; prove Windows enforcement before host acceptance |
| Local Resource Provider | `runtime/core/local-resource-provider.mjs`, tests | Callback-scoped, in-memory offer/lease/revocation contract | INTEGRATE | Add durable host admission/revocation and integrate actual Resource Manager; no claim of OS quotas today |
| IMMORTAL Resource Manager bridge | `runtime/reference-worker/immortal-resource-provider-composition.mjs`; `LOCAL_RESOURCE_MANAGER_ADAPTER.md` | In-process bridge to existing ResourceManager contract; integration tests use synthetic manager/runner | INTEGRATE | Connect real local ResourceManager only after fresh host inventory and measured capacity; do not bypass the manager |
| Evidence resolver and observer | `runtime/core/model-evidence-snapshot-resolver.mjs`, `model-evidence-observer.mjs`, `immortal-agent-task-store-v1-evidence-adapter.mjs`, tests | Bounded host-port/read-only evidence path with synthetic persistence tests | DEFER / INTEGRATE LATER | Add production filesystem/path security provider and sanitizer; keep advisory analysis separated from task completion |
| Evidence advisory store/reasoner | `runtime/core/model-evidence-advisory-artifact-store.mjs`, `model-evidence-reasoner.mjs`, tests | Separate append-only advisory artifacts and evidence-only analysis | DEFER | Do not connect it as task authority or verifier; integrate only as a review/advisory surface with host evidence |
| Independent task result verifier | Host-injected `resultVerifier.verifyTaskResult()` port | Contract required by executor; production verifier not established | MISSING / INTEGRATE | Implement verifier over real worktree/diff, operation receipts and named tests; model cannot verify itself |
| Control Room / operator UI | Existing local Control Room is recorded in Agent inventory, not as Cormia Core UI | No evidence that it is wired to Cormia Core stores/registry | DEFER / INTEGRATE | First define Core API/events; then adapt Control Room rather than creating duplicate UI state |
| Dagu orchestration | Local Dagu is recorded in operational inventory | No evidence that Dagu owns Cormia project/task authority; Core Supervisor already exists as a component | DEFER | Keep Dagu optional for host scheduling/automation; do not duplicate Supervisor/task lifecycle |
| Team Room / Project Workbench / Integration Bench | Coordination Plane architecture document | Design only | DEFER | Activate only after a real single-host Runtime and multi-agent need are demonstrated |
| Remote worker mesh | Coordination Plane and community-support designs | Design only | DEFER | No remote dispatch before identity, leases, evidence and recovery work locally |
| AEP / IMMORTAL / Cardano adapters | AEP and economic-boundary documentation | Optional profile proposals; production AEP task engine/mesh not established | DEFER / OPTIONAL | Invoke only for explicitly profiled tasks with authoritative domain state; no effect on ordinary Core |
| Materios certification / CRC | Work Completion Evidence and Materios proposal | Proposal-only evidence/certification direction | DEFER / OPTIONAL | Receipt integrity/availability is not semantic task correctness or proof of compute execution |

## 4. Important integration seams

### 4.1 The existing synthetic task path

The repository's synthetic full-path test composes:
- Project Task Store;
- Project Supervisor;
- deterministic ModelProvider;
- Model Task Planner;
- Project Runtime Registry;
- Plan–Execute Capability Broker;
- read-only workspace adapter;
- synthetic mandate/trust providers and result verifier.

The concurrent two-project test adds separate Runtime/Broker/task stores and project-specific dispatch. The worktree/write path and test-runner path have further component/integration tests. These are valuable composition proofs, but the trust providers, Docker CLI, Resource Manager and verifier remain synthetic in the documented host-boundary tests.

### 4.2 What must not be duplicated

- Do not create another Project Task Store: extend the existing Cormia-owned store.
- Do not create a second Supervisor before measuring the current one and documenting why process separation is required.
- Do not create a second mandate/consent/revocation model: reuse ADR-0010 and the existing resolver boundary.
- Do not add a parallel capability or per-operation human approval system: integrate the existing Broker with a standing mandate.
- Do not create a second ModelProvider interface: build the Gateway/Router over the existing contract.
- Do not convert Evidence Reasoner into a verifier: keep advisory reasoning separate from independent result verification.
- Do not wire Dagu as a second project/task authority.

## 5. Selected first integration sequence

The first production work should not start with mutating project tasks. Use this sequence:

### Step 0 — Refresh local host inventory

Collect one read-only, time-stamped observation of:
- local Cormia clone root, branch, HEAD, worktrees and dirty state;
- actual Granite and Colibrì processes/endpoints and memory;
- one short real inference from only one model at a time;
- Control Room and Dagu component/health state;
- Docker daemon, preloaded test image digest and Resource Manager state.

Update the private Notion inventory with exact outputs. Do not copy host paths or process details into the public repo.

### Step 1 — Provider conformance without authority

Integrate the existing ModelProvider contract and llama.cpp adapter through one minimal host-side Model Gateway path. Test:
- actual local model identity and real inference;
- endpoint pinning and no silent remote fallback;
- timeout/cancellation and incomplete-generation rejection;
- context/token accounting and memory admission;
- model failure without task-state corruption.

This step must not expose filesystem writes, credentials, mandate providers or Broker handles to the model. Test Granite and Colibrì separately.

### Step 2 — Context & Token Manager

Implement project/task/attempt/evidence context selection and provider-specific budgets over the existing stores. Keep source references and context digests so a run can be reproduced or audited.

### Step 3 — Production trust-provider boundary

Implement or integrate the authoritative mandate/key, authenticated consent/replay, steward/accountability, revocation/anti-rollback, project registry and host-policy providers. No autonomous write is enabled until these providers are verified.

### Step 4 — Real host vertical slice

Use one disposable Cormia task and one project mandate. Enable only the narrow operation set required. Run the real worktree, fixed test adapter, actual Docker image digest, actual Resource Manager and independent verifier. Preserve the final evidence packet and stop before protected merge/release.

### Step 5 — Activate the project portfolio

Register projects read-only first. Enable write authority one project at a time only after its local proof. Arb Agent remains blocked until its repository identity and root are resolved.

## 6. Evidence references already documented

- [Core Runtime README](../../runtime/core/README.md) — source paths and current module boundaries.
- [Core Interface Catalog](./CORMIA_CORE_INTERFACE_CATALOG_v0.1.md) — seven versioned schemas and their limitations.
- [Multi-Project Autonomous Runtime](./CORMIA_MULTI_PROJECT_AUTONOMOUS_RUNTIME_v0.1.md) — initial implementation priority and synthetic runtime sequence.
- [Model Task Planner and Read-only Execution](./CORMIA_MODEL_TASK_PLANNER_AND_READONLY_EXECUTION_v0.1.md) — planner, inert proposals, fixed read-only adapter and verifier boundary.
- [Model Provider Conformance Plan](./CORMIA_MODEL_PROVIDER_CONFORMANCE_PLAN_v0.1.md) — deterministic provider, llama.cpp adapter and real-inference distinction.
- [Core Architecture Baseline v1.0](./CORMIA_CORE_ARCHITECTURE_BASELINE_v1.0.md) — target architecture and acceptance gates.
- [Local Runtime Inventory Standard](../operations/CORMIA_LOCAL_RUNTIME_INVENTORY_STANDARD_v0.1.md) — evidence and freshness vocabulary.

Key CI references:
- [Model Task Planner/read-only adapter](https://github.com/LiberoNuvola/Cormia/actions/runs/42452250557) — 149 Core tests and 7 adapter tests passed on hosted CI; not a live Windows path.
- [Synthetic two-project task path](https://github.com/LiberoNuvola/Cormia/actions/runs/42453075948) — 151 Core tests and 7 adapter tests passed; synthetic ports.
- [Broker → workspace.test → ResourceManager composition](https://github.com/LiberoNuvola/Cormia/actions/runs/42457906806) — 153 Core, 7 read-only, 16 worktree/write, 8 test-runner and 4 ResourceManager composition tests passed; test runner and ResourceManager are synthetic.

## 7. Explicit non-claims

This map does not claim:
- a production autonomous Cormia daemon;
- live Windows integration of the Core Supervisor, Task Store and Broker;
- production mandate signature, consent or revocation providers;
- real native Windows OS quotas or process isolation;
- a live Colibrì model call through Cormia;
- an end-to-end task verified by an independent production verifier;
- Cormia multi-node, Team Room or community compute operation.

The private local inventory remains the source of truth for current host state. The repository records source-level facts and dated test evidence only.


## 8. Local Windows development package — first delivery

A small host-management package now exists under [tools/local-windows](../../tools/local-windows/README.md):

- **Install-Cormia.ps1** — detects/reuses an existing Cormia clone or clones the selected development branch once; preserves the primary checkout when it is on another branch and creates one linked worktree under the local application state directory.
- **Update-Cormia.ps1** — fetches the configured branch and performs only a fast-forward merge when the worktree is clean.
- **Invoke-Cormia-Doctor.ps1** — read-only snapshot of Git/Node/Docker, local branch/HEAD, selected loopback ports and model /v1/models endpoints. Saves private JSON under %LOCALAPPDATA%\Cormia\inventory.
- **Invoke-Cormia-CoreTests.ps1** — runs the existing Node Core tests and writes a local log.
- **Cormia-Manager.ps1 / Start-Cormia-Manager.cmd** — small Windows Forms control panel and launcher.
- **local-windows-manager-validation.yml** — Windows-runner PowerShell parser and no-vendored-binary check.

**Classification:** local developer/deployment-management utility. It is not the Cormia Project Supervisor daemon, does not install services or model weights, does not integrate the local IMMORTAL Agent, and has not yet been installed or executed on the target Windows host. The dedicated workflow must pass before treating the scripts as syntax-validated.

The installer uses one Git repository plus a linked worktree when needed; it does not create per-version ZIP folders. The updater refuses dirty/diverged worktrees and never runs reset, clean, stash, rebase or force checkout. The local inventory is private and is not committed to this public repository.


## 9. Windows package status — HOLD pending real host inventory

The Windows Local Manager scripts are a provisional source/worktree-management prototype, not an approved installer.

**Do not install or run the package until the existing host layout has been inventoried and the repository/worktree ownership plan explicitly reviewed.** Historical diagnostics show that the machine already contains multiple Cormia/IMMORTAL workspaces, model caches, native Windows authority prototypes, a Control Room, Dagu and local evolution/resource tooling. The exact current directory tree, checkout identities, dirty states and live service states have not yet been freshly collected as one coherent inventory.

The installer now fails closed unless an explicit host-inventory review switch is provided. Supplying that switch before completing the review is not an approved action. Do not fetch/update the local checkout, create another clone/worktree, move folders, run a cleanup, or start/stop services as part of this inventory phase.

The next step is a separate, read-only host inventory and crosswalk. Decide what to reuse, what is a prototype, what is duplicated, and which local checkout is authoritative before releasing the installer.


## 10. First local operation — standalone read-only host inventory

A separate one-file audit now exists at [tools/local-windows/Invoke-Cormia-HostInventory.ps1](../../tools/local-windows/Invoke-Cormia-HostInventory.ps1). It does not depend on the provisional installer or Manager GUI and can be downloaded/run once from a temporary directory.

It records a bounded root directory map, discovers Git repositories/worktrees without fetching, captures branch/HEAD/origin/dirty status, checks selected developer tools, lists selected process/service/task/port metadata, inspects Docker only when the current context points to a recognized local endpoint, and records model artifacts under model/cache-named directories.

Safety boundary:
- Does not read config-file contents, environment variables, process command lines, API keys or credentials.
- Does not run Git fetch/pull/checkout/reset/stash/clean.
- Does not create a repository or worktree.
- Does not start/stop services, models, Docker or containers.
- Writes only one timestamped JSON report under the user's local AppData Cormia inventory directory, outside the selected workspace.
- The scan is depth/count bounded; cache/data/build folders are not recursively enumerated. The report records its limits and excluded directory classes.

PowerShell parser and package hygiene were validated by [Windows CI run #26](https://github.com/LiberoNuvola/Cormia/actions/runs/47645675233). This proves syntax and package hygiene, not execution on the user's actual PC.

**Order of operations:** run only this standalone audit, review/redact its private JSON, reconcile every local checkout/worktree and prototype, then decide whether the provisional manager should attach to an existing checkout, use a linked worktree, or be redesigned. The installer remains on HOLD.


## Model Provider Gateway v0 — first host-side slice — 2026-12-07

The branch now contains a fixed-binding decorator at `runtime/host/model-provider-gateway.mjs`. It composes the existing ModelProvider contract with Cormia's generic `resourceProvider.withLease()` port and preserves descriptor/health/response identity. The slice is **PARTIAL**: it does not yet include the application Composition Root, provider registry, dynamic routing, backend attestation or live Windows ResourceManager integration. No separate ModelProvider or ResourceManager contract was added.


## Host Model Task Composition Factory — first composition slice — 2026-12-07

The host now has `createLlamaCppHostModelTaskComposition()`, which creates the configured llama.cpp adapter, existing generic Core Local Resource Provider, fixed-binding Gateway, Model Task Planner and verifier-gated taskExecutor. It returns the existing `taskExecutor.executeTask()` port for the outer Supervisor composition.

**Classification: PARTIAL / INTEGRATE.** The factory does not construct Runtime Registry, per-project Runtimes, Task Stores, Supervisor or the trusted task-routing/task-context/verifier/resource execution providers. Those remain outer host responsibilities. No new Core authority, provider contract or ResourceManager was created. CI uses synthetic endpoint/ResourceManager fixtures; no live local inference or Windows ResourceManager integration is claimed.


## Local Project Application Composition Root — 2026-12-07

**Classification: PARTIAL / SYNTHETICALLY INTEGRATED.** `runtime/host/local-project-application-composition.mjs` connects host-supplied per-project Runtime registrations and durable Task Stores to the existing Project Runtime Registry and Project Supervisor, then injects the fixed local Model Task Executor from the Llama.cpp Model Task Composition Factory. Runtime and Store project sets must match exactly; Registry and Supervisor share one host-verified Task Routing Provider.

The composition root does not create Project Runtimes, Task Stores, mandate/consent/revocation providers, host policy, task authority, Task Routing/Context Providers, operation adapters, independent verifier/evidence writer or concrete ResourceManager. It does not start the Supervisor, launch a process/service or perform inference.

The targeted synthetic integration test uses real Task Store, Registry and Supervisor modules and the actual host Gateway/Planner/Executor factory, but a synthetic Project Runtime, fake local inference endpoint and fake lease execution port. It proves the composition and fail-closed route/evidence path, not production authority, Windows enforcement, live inference or production readiness.


## Host Resource Provider injection and IMMORTAL bridge — 2026-12-07

The host Model Task Composition Factory and Local Project Application Composition Root accept either the host-owned Core Local Resource Provider configuration or an already-composed generic `resourceProvider.withLease()` port. Exactly one input form is required.

This enables direct reuse of the existing `createImmortalResourceProvider()` reference-worker bridge without importing IMMORTAL ResourceManager into the Gateway. The bridge fixes `agent-inference → model-inference` mapping; the Gateway remains dependent only on the generic Core Resource Provider contract.

The host CI now includes the IMMORTAL ResourceManager adapter and provider-composition contract suites. The integrated Application Composition test invokes the actual bridge code with a synthetic ResourceManager, verifying lease snapshot/acquire/release and the fixed operation mapping. Classification remains synthetic adapter integration, not live Windows ResourceManager enforcement or OS quota proof.


## Colibrì ModelProvider and provider-neutral host composition — 2026-12-18

**Classification: PARTIAL / SYNTHETICALLY INTEGRATED.** The existing Colibrì loopback transport client is adapted by `runtime/core/colibri-model-provider.mjs` to the existing `cormia.model-provider/0.1` contract. The provider pins one host-configured model and generation profile, checks the model list health endpoint, rejects a differing server-reported model ID, preserves truncation and never executes model-proposed tool calls.

The previous llama.cpp-specific host composition has been factored through `runtime/host/model-task-composition.mjs`. The original `createLlamaCppHostModelTaskComposition()` remains as a compatibility wrapper. `createLocalProjectApplicationComposition()` now accepts exactly one of the existing `llamaCpp` host configuration or an injected `modelProvider` plus `generationProfileRef`. Both routes share the same Gateway, generic Resource Provider lease, Planner, task executor, Runtime Registry and Supervisor. No per-request router or automatic fallback was added.

The new Colibrì application integration test exercises the real Cormia Task Store, Supervisor, Gateway, Planner and Colibrì provider bridge against a mocked Colibrì-compatible HTTP endpoint, synthetic Project Runtime, synthetic IMMORTAL ResourceManager and test verifier. It demonstrates synthetic composition only. Live Colibrì inference, loaded-weight/binary attestation, local hardware throughput, Windows isolation/resource enforcement, production mandate/consent/revocation, and independent production evidence persistence remain unqualified. The host must pin and verify runtime/model artifacts before live use.
