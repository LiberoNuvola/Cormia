# Cormia Core Architecture Baseline v1.0

- **Date:** 2026-12-06
- **Status:** working architecture baseline; governs the next design and implementation increments
- **Scope:** Cormia Core, local Project Runtimes, portfolio supervision, cognitive/execution infrastructure and optional integrations
- **Implementation status:** partial prototypes and isolated components exist; this document does not claim an integrated or production-ready autonomous Runtime
- **Source branch:** `work/exp-generalization-crosswalk`
- **Baseline source commit:** `62f9bc003be4e7cba81a6b05ee1fadf0ca0d1811`
- **Protected reference:** `main` remains a showcase branch and is not the implementation branch

## 1. Architectural direction

**Cormia is a local-first autonomous Project Operating System, not a conversational agent with more tools.**

Cormia must be able to operate a portfolio of independent projects. The operator sets direction, priorities, project mandates, protected boundaries and acceptance goals. Cormia maintains project state, decomposes goals into tasks, schedules work, selects a model provider, creates isolated workspaces, executes bounded operations, verifies outcomes, preserves evidence and continues with independent in-scope work.

The language model is an interchangeable cognitive component. It is not the project authority, task database, scheduler, filesystem principal, resource owner or verifier.

The Core must remain useful when no model is available: project identity, mandate resolution, task state, deterministic operations, recovery, evidence and operator control must not depend on a conversation session.

### 1.1 System objectives

1. Advance multiple operator-owned projects from one local control plane.
2. Preserve strict identity, workspace, mandate, queue, evidence and resource isolation between projects.
3. Allow routine in-scope work under a standing mandate without prompting the operator for every file read, edit, build or test.
4. Keep model outputs inert until validated and authorized by trusted host-side components.
5. Support local-only execution without cloud, wallet, payment, blockchain or economic dependencies.
6. Make every meaningful execution attributable to a project, task, attempt, source snapshot, execution profile and evidence record.
7. Recover conservatively from crashes, uncertain side effects, stale leases, invalid trust and incomplete evidence.

### 1.2 Non-goals

- A general-purpose chatbot whose continuity or authority lives in chat history.
- A single universal mandate shared by every project.
- A model that can select its own project, filesystem root, tools, credentials, worker or resource budget.
- Implicit cloud inference or remote execution fallback.
- A custom Git replacement, generic workflow engine, chat protocol, distributed filesystem or consensus layer without a demonstrated gap.
- Making Cardano, IMMORTAL economics, AEP, tokens, CRC, payments or Materios prerequisites of ordinary Core operation.
- Automatic merge to protected branches, release, production deployment, wallet signing, fund transfer or on-chain settlement under a normal coding mandate.

## 2. Architectural invariants

These invariants govern new work and the integration of existing prototypes.

1. **Core before adapters.** The Core owns project/task orchestration and enforcement. External systems are adapters, not hidden authorities.
2. **One portfolio supervisor, isolated Project Runtimes.** Shared infrastructure does not imply shared project authority or mutable state.
3. **Project identity is host-resolved.** A model or task payload cannot choose or substitute a project registration.
4. **Standing mandate, narrow task authority.** Routine in-scope operations proceed automatically; task authority is derived from and cannot exceed the project mandate.
5. **Models propose; trusted code disposes.** Model plans and tool intents are inert data until validated by the Broker and host policy.
6. **State is durable and external to chat.** Project, mandate, task and attempt lifecycles are separate records.
7. **Execution is mediated.** Side effects pass through fixed host-owned operation adapters and task-bound workspaces.
8. **Verification is independent.** A model cannot certify its own work or convert missing/failed evidence into success.
9. **Resources are host-controlled.** A project budget and active lease are required where the execution profile consumes managed capacity.
10. **Optional integrations stay optional.** A project opts into AEP, IMMORTAL economic profiles, Cardano or certification only when its explicit scope requires them.
11. **No silent remote fallback.** Provider and data-egress selection is made by host policy and is observable.
12. **Fail closed on ambiguity.** Trust failures, project-route mismatches, candidate/source drift, uncertain side effects and incomplete evidence stop the affected path.

## 3. Logical architecture

The system is split into planes with explicit ownership. The planes are logical boundaries; the first deployment may run several of them inside one local process or service.

```mermaid
flowchart TB
  OP[Operator] --> UI[Control Room / Portfolio Console]
  UI --> SUP[Portfolio Supervisor]
  REG[Project & Trust Registry] --> SUP
  SUP --> R1[Project Runtime: IMMORTAL]
  SUP --> R2[Project Runtime: PRE-RICH]
  SUP --> R3[Project Runtime: Arb Agent]
  SUP --> R4[Project Runtime: Cormia]

  subgraph CORE[Cormia Core]
    REG
    SUP
    TASK[Task Graph, Task Store & Attempt Journal]
    AUTH[Mandate / Trust Resolver]
    BROKER[Plan–Execute Capability Broker]
    RESOURCE[Resource Manager & Lease Authority]
    EVID[Evidence Store & Independent Verifier]
  end

  R1 --> TASK
  R2 --> TASK
  R3 --> TASK
  R4 --> TASK
  TASK --> AUTH
  AUTH --> BROKER
  BROKER --> WORK[Isolated Workers / Task Worktrees]
  WORK --> RESOURCE
  WORK --> EVID

  subgraph COG[Cognitive Plane]
    CTX[Context & Token Manager]
    GW[Model Gateway / Router]
    GRANITE[Granite Provider]
    COLIBRI[Colibrì Provider]
    CTX --> GW
    GW --> GRANITE
    GW --> COLIBRI
  end
  TASK --> CTX
  GW --> SUP

  subgraph ADAPTERS[Optional Integration Adapters]
    GIT[Git / GitHub]
    DAGU[Dagu]
    AEP[AEP / IMMORTAL]
    MAT[Materios / Evidence]
    OTHER[Other project-specific systems]
  end
  WORK --> GIT
  SUP --> DAGU
  R1 -. opt-in .-> AEP
  EVID -. opt-in .-> MAT
```

## 4. Planes and component responsibilities

### 4.1 Operator and Control Plane

**Purpose:** express intent, inspect state and govern protected decisions.

Components:
- **Control Room / Portfolio Console:** portfolio status, project queues, blockers, running attempts, resource pressure, evidence and protected-action requests.
- **Project Workbench:** project-scoped backlog, task graph, decisions, artifacts and accepted changes.
- **Run Inspector:** source snapshot, plan, broker decisions, tool operations, resource leases, test output and receipts for one attempt.
- **Delivery Gate:** presents a verified candidate for local completion or separately authorized external publication.

The UI is an operator surface, not a second authority engine. A dashboard action must call the same trusted Core contracts as any other entry point.

### 4.2 Governance and Portfolio Core

- **Project Registry:** host-owned project identity, repository/workspace binding, runtime profile and project configuration.
- **Trust Resolver:** validates the project mandate, steward/accountability, operator consent, key/trust state, revocation and host-policy bindings through trusted providers.
- **Portfolio Supervisor:** schedules independent project queues, applies fairness and concurrency limits, handles blocked projects and coordinates task dependencies.
- **Project Runtime Registry:** routes a verified task to exactly one registered Runtime; the model cannot choose `projectRef`.
- **Project Lifecycle Journal:** records project lifecycle transitions. It does not substitute for mandate or task state.
- **Decision Registry:** durable, attributable architecture and project decisions; chat discussion alone is not authoritative.

### 4.3 Project Runtime

Each project receives a logically isolated Runtime. A Runtime owns or references:
- project descriptor and repository/worktree binding;
- one project-specific mandate and host-policy profile;
- project backlog, dependency graph and task queue;
- durable task and attempt records, checkpoints and recovery state;
- project memory and task/attempt context references;
- workspace/worktree roots and execution profiles;
- resource budget, network policy and privacy profile;
- artifacts, evidence references, verification outcomes and delivery policy.

IMMORTAL Protocol and PRE-RICH remain separate Runtimes even if they use the same Git repository. They must not share a mutable worktree, queue or task authority.

### 4.4 Cognitive Plane

- **Model Gateway:** one provider-neutral interface for model inference.
- **Provider adapters:** Granite/llama.cpp, Colibrì and future local or remote providers.
- **Model Router:** host-side selection based on task profile, model capability, context limits, current resource capacity, privacy policy and availability.
- **Context & Token Manager:** constructs bounded, task-specific context from authoritative stores and records what was supplied to the model.

The model receives a bounded proposal context, never the mandate signing key, raw credentials, unrestricted filesystem handle, project selector or Broker handle.

### 4.5 Execution Plane

- **Plan–Execute Capability Broker:** validates structured plans and authorizes each operation against project route, task authority, host policy, adapter allowlist and any required active resource lease.
- **Worker Runtime:** executes the authorized operation set in an isolated task attempt.
- **Task Worktree Manager:** creates an isolated Git worktree or equivalent project workspace from a recorded base snapshot.
- **Operation Adapters:** fixed operations for source reads, edits, Git actions, named builds/tests and other project-specific actions.
- **Test Runner:** executes only host-registered profiles, pinned artifacts/images and bounded commands; a model cannot supply arbitrary runner configuration.

Workers have no independent authority. A worker cannot expand its task scope, choose another project, change the trust root or bypass the Broker.

### 4.6 Resource Plane

- **Resource Manager:** global host admission and resource-pressure view.
- **Project Budgets:** per-project CPU, memory, GPU, concurrency, attempt, runtime, storage and network budgets.
- **Resource Provider / Lease:** task-bound, time-bounded admission for a specific capability/resource profile.
- **Host Enforcement:** native process/container limits and termination/revocation behavior.

A lease proves capacity admission under its own trust boundary. It does not grant filesystem or tool permissions. Process-local callback leases and synthetic resource providers are not evidence of durable cross-process or OS-level enforcement.

### 4.7 Assurance and Evidence Plane

- **Evidence Store:** immutable or append-only references to source snapshots, plans, model/provider identity, tool operations, resource leases, output artifacts and test receipts.
- **Independent Verifier:** checks outcome against task acceptance criteria and exact final tree/artifact digests.
- **Candidate Lifecycle:** distinguishes working tree, submitted patch, verified candidate and delivered result.
- **Receipt/Provenance Adapter:** binds outputs to run, task, attempt, host, execution profile and evidence references.

The verifier must not simply repeat the model's completion claim. A missing test, stale receipt or mismatched digest remains unresolved or failed.

### 4.8 Collaboration Plane — later capability

When a project requires several agents or humans, add:
- **Team Room:** discussion and coordination threads with links to tasks, artifacts and decisions. Conversation does not grant authority.
- **Project Workbench:** controlled patch/artifact exchange, isolated contribution worktrees and integration worktree.
- **Integration & Verification Bench:** compose accepted contributions, run the declared validation profile and freeze a candidate.
- **Delivery Gate:** keep local completion, GitHub push/PR, protected merge, release and deploy as distinct actions.

The first local single-agent Runtime does not depend on this plane.

## 5. Runtime topology and project portfolio

### 5.1 First topology

Start with one owner-controlled local Core instance:
- one Portfolio Supervisor;
- one Project Registry and trusted host-policy boundary;
- separate Project Runtime records and stores;
- one shared Model Gateway with controlled provider selection;
- one host Resource Manager;
- isolated task worktrees and workers;
- shared infrastructure services with project-scoped access controls.

The first proof runs on the Windows host. Do not introduce remote nodes, VPS hosting, federated coordinators or cloud inference as prerequisites.

### 5.2 Initial project portfolio

| Runtime | Identity | Registration rule | Initial execution posture |
|---|---|---|---|
| IMMORTAL Protocol | `project:immortal-protocol` | Bind to verified repository clone and dedicated feature worktree | Read-only inventory first; writes only under a dedicated mandate |
| PRE-RICH | `project:pre-rich` | Separate identity/worktree/queue even if repository is shared with IMMORTAL | Read-only inventory first; preserve EEV/USDM and first-ticket constraints |
| Arb Agent | `project:arb-agent` | Block registration until exact repository identity, local root, branch and test profiles are verified | Not registered for write authority |
| Cormia | `project:cormia` | Bind to `LiberoNuvola/Cormia` and selected development worktree | First real self-hosting proof; `main` remains untouched |

Project dependencies are explicit task/evidence relationships. They never transfer filesystem permissions, mandates, credentials or leases between projects.

### 5.3 Project lifecycle, mandate lifecycle and task lifecycle

These are separate state machines:
- **Project lifecycle:** draft/configured/active/paused/blocked/completed/archived.
- **Mandate lifecycle:** proposed/active/suspended/expired/revoked/trust-failed (as defined by the adopted mandate contract).
- **Task lifecycle:** queued/ready/running/blocked/recovery-required/completed/failed/cancelled (exact schema remains task-store-owned).
- **Attempt lifecycle:** created/planned/executing/verifying/succeeded/failed/interrupted, with explicit receipts and side-effect reconciliation.

A project may remain active while one task is blocked. A mandate may be revoked while the project record remains available for audit. A task left running after a crash must not be blindly rerun.

## 6. Authority and security model

### 6.1 Effective operational authority

For ordinary local operations:

`EffectiveCapabilities = ProjectMandate ∩ TaskRequest ∩ HostPolicy`

A resource-consuming operation additionally requires an active task-bound lease where the selected execution profile requires one. For an AEP-bound task, the applicable AEP commitment/state is an additional admissibility condition; it does not merge AEP and Core state machines.

### 6.2 Standing mandate

A project mandate is approved once for a bounded scope. It binds:
- project, repository, branch and trusted local clone;
- canonical workspace root and task-worktree policy;
- allowed operation families and named execution/test profiles;
- network destinations and privacy/data-egress policy;
- resource and retry budgets;
- excluded paths/data classes (secrets, credentials, unrelated repositories and personal data);
- expiry, suspension, revocation and protected-action list.

Routine in-scope reads, edits, builds, tests and bounded repairs do not require a separate human prompt. Widening the repository, workspace, operation, network, branch or resource scope requires a new delegation.

### 6.3 Protected actions

Ordinary project mandate does not include:
- changing trust anchors or mandate authority;
- reading or exporting raw secrets and signing keys;
- merging protected branches;
- release/package publication or production deployment;
- wallet signing, funds transfer or on-chain settlement;
- production governance changes;
- granting a project access to another project or host.

An operator may grant a narrow, explicit publication authority for a named repository/branch/action set. Push/PR, protected merge, release and deployment remain separate capabilities.

### 6.4 Trust providers

The current repository's Trusted Project Context Resolver is an orchestration contract over host ports, not a production identity system. Production providers are still needed for mandate signature/key verification, authenticated operator consent and replay protection, steward/accountability identity, mandate-specific revocation and an independent monotonic anchor, persistent project registry and host policy.

Do not silently treat an ADR-008 local capability-grant signature helper or a synthetic in-memory revocation model as a production Project Mandate trust provider.

### 6.5 Normative profiles

A Project Normative Contract (PNC), where adopted, pins domain-specific normative sources and conformance obligations for a project. It does not grant execution capabilities and does not replace the Project Mandate.

IMMORTAL/AEP, PRE-RICH economic profiles, Cardano and Materios remain optional domain integrations. Cormia Core may enforce the boundary selected by an explicitly registered profile; it does not take ownership of domain-specific validator or economic semantics.

## 7. Cognitive architecture and context management

### 7.1 Model Gateway

Every provider implements the same host-owned interface for:
- model discovery/capabilities;
- bounded non-streaming or streaming inference as supported;
- timeout/cancellation;
- structured output and tool-intent parsing;
- token/context accounting;
- error and incomplete-generation classification.

Provider output is untrusted. A tool-call-shaped output is an inert proposal. The Gateway never executes it.

### 7.2 Provider routing

The host selects the provider. The model cannot select a provider, switch endpoint, widen data egress or initiate cloud fallback.

Initial local providers:
- **Granite through llama.cpp:** current default/primary path in the recorded local Agent configuration.
- **Colibrì:** installed local runtime and a separate Cormia adapter candidate. Treat it as installed but not yet proven as a live end-to-end Cormia/Agent provider until its real API and inference path have been exercised.

Do not run Granite and Colibrì simultaneously in the first integrated test until the host Resource Manager and memory policy have been revalidated. A provider adapter's mocked HTTP tests are not a live model inference test.

### 7.3 Context & Token Manager

Context is assembled from four separately addressable stores:
1. **Project Memory:** durable goals, architecture, constraints, decisions and project facts.
2. **Task Memory:** task statement, dependency state, acceptance criteria and relevant project context.
3. **Attempt Memory:** current plan, tool outputs, diffs, failures, retries and checkpoint.
4. **Evidence Memory:** trusted references to artifacts, receipts, source snapshots and verification.

The manager selects only relevant context, enforces provider-specific input/output budgets, reserves completion tokens, chunks large sources and links summaries back to source/evidence references. Task state is always persisted outside the conversation.

An incomplete generation (including `finish_reason=length`) is not a complete plan and must not be executed as if it were one.

### 7.4 Model invocation policy

Do not invoke the LLM for every deterministic operation. One bounded plan may govern multiple deterministic Broker operations. Re-plan when evidence, task state, failure classification or scope changes materially.

## 8. Task execution and verification loop

For each task:

1. Supervisor selects a dependency-ready task from one project queue.
2. Runtime resolves the host-registered project route and checks task manifest, mandate, policy and budget.
3. Trust Resolver produces a bounded trusted task context; failure stops the task.
4. Task Store creates an attempt and captures the base source/worktree snapshot.
5. Context Manager assembles bounded project/task/attempt/evidence context.
6. Model Gateway returns a structured, digestable plan proposal.
7. Broker validates plan schema, scope, operation allowlist, current authority and required resources.
8. Worker executes through fixed adapters in a dedicated task worktree.
9. Verifier checks the exact resulting tree, artifacts, tests and acceptance criteria.
10. Evidence Store persists plan, operations, outputs, receipts, test results, digests and outcome.
11. Task Store records checkpoint/state; Supervisor schedules the next independent task or bounded repair.
12. Delivery Gate reports completion or asks for the distinct protected action required.

On mismatch, trust failure, incomplete output, stale snapshot, uncertain side effect or failed verification, the task stops in an explicit blocked/failed/recovery state. The supervisor may continue with independent work in other projects unless a shared trust or host-integrity failure requires a global stop.

## 9. Resource and host policy

- Global host budget plus per-project and per-task budgets.
- Initial inference policy is conservative and resource-aware; no simultaneous model loading by default.
- Leases are tied to task, attempt, resource offer/profile, quantity, host and expiry.
- Lease expiry/revocation is checked at side-effect boundaries.
- Resource admission does not authorize an operation.
- A callback-scoped or in-memory lease adapter is an integration slice, not durable global scheduling.
- Container-level limits and Docker test profiles do not establish full Windows OS quotas, GPU isolation or safe process termination unless those exact mechanisms are verified on the host.
- A shared writable network folder is not a worker coordination protocol.

## 10. Evidence and operational truth

Every material task attempt should bind:
- project ID and Runtime profile;
- task ID, attempt ID and run ID;
- repository identity, base commit and source/tree digest;
- mandate/policy references and decision outcome;
- provider/model identity and context/plan digest;
- worker, host and execution profile;
- each Broker operation and result;
- resource offer/lease and release result;
- output artifact digests;
- build/test receipts and verifier result;
- checkpoint, final status and unresolved risks.

Keep three distinct assertions in every report:
- **Present in repository:** code/docs/schema/test exist at a stated commit.
- **Verified on host:** exact local process, model, tool, Docker, filesystem or execution behavior was observed with a dated receipt.
- **Designed/planned:** an architecture contract or future component exists only as a proposal.

A passing synthetic test proves its stated contract scenario, not production host integration. A successful build does not prove a task can run autonomously end-to-end.

## 11. Optional community and distributed execution

Community support may contribute money or in-kind resources (compute, storage, bandwidth, data, expertise or review). These are separate records and accounting dimensions. A donation, contribution, lease or task priority never grants project authority, private-data access or mandate changes.

Remote worker nodes, hub/worker deployment and federated coordination are later stages. Each remote host retains its own owner-controlled enforcement boundary; no remote/cloud fallback is implicit. Do not build a mesh before the single-host Runtime proves durable identity, mandate, tasks, leases, evidence and recovery.

## 12. Existing implementation map and gaps

The following is a repository-level assessment at source commit `62f9bc003be4e7cba81a6b05ee1fadf0ca0d1811`. It is not a claim that the components are wired into the local Windows Agent.

| Architectural area | Existing repository material | Current classification | Main gap |
|---|---|---|---|
| Project lifecycle | Reducer and append-only local journal in `runtime/core/` | Isolated implementation slice | No production Project Descriptor/trust provider stack; local filesystem only |
| Trust / mandate | Trusted Project Context Resolver, authority schemas and bounded tests | Fail-closed orchestration contract | Real signature, consent, identity, revocation/anti-rollback and persistent host-policy providers |
| Task storage | Project Task Store and task schemas | Prototype/component | Production host persistence, complete restart/side-effect reconciliation and live Agent wiring |
| Runtime registry | Project Runtime Registry | Prototype/component | Durable host-backed project registration and production route binding |
| Supervisor | Project Supervisor | In-process bounded composition | Not yet a persistent daemon or complete production portfolio service |
| Model planning | Model Task Planner and deterministic/local provider adapters | Bounded planning composition | Real provider routing, long-running observe/reason/replan and production task/evidence providers |
| Capability execution | Plan–Execute Capability Broker | Contract and adapters | Full host integration with mandate providers, all side-effect receipts and native isolation |
| Workspaces | Git worktree manager and task-worktree operation adapters | Isolated component/test path | Real Windows end-to-end task proof with current host policy |
| Test execution | Fixed-profile Docker test-operation adapter | Bounded adapter/test path | Real Docker Desktop/Windows run and verified immutable image binding in the Cormia Runtime |
| Resource control | Resource Provider adapter and Resource Manager compatibility slices | Partial/in-memory composition | Durable leases, global admission, native OS quotas and cross-process revocation |
| Evidence | Evidence resolver/store/reasoner/observer components | Partial isolated components | Production source readers/sanitizers, independent verifier and live Agent wiring |
| Cognitive provider | llama.cpp provider and optional Colibrì adapter PR #3 | Adapter-level code | Real local inference, measured routing and host Resource Manager integration |
| Coordination / teamwork | Team Room, Workbench, multi-node architecture proposals | Design only | No production Team Room, integration bench, remote coordinator or worker mesh |

Relevant source documents:
- [Core Runtime README](../../runtime/core/README.md)
- [Core Contracts v0.1](./CORMIA_CORE_CONTRACTS_v0.1.md)
- [General-Purpose Autonomous Agent and Mixed Support Architecture v0.1](./CORMIA_GENERAL_PURPOSE_AUTONOMOUS_AGENT_AND_MIXED_SUPPORT_ARCHITECTURE_v0.1.md)
- [Model Provider Independence and Core Authority Boundary v0.1](./CORMIA_MODEL_PROVIDER_INDEPENDENCE_AND_CORE_AUTHORITY_BOUNDARY_v0.1.md)
- [Autonomous Project Portfolio Execution Plan v0.1](./CORMIA_AUTONOMOUS_PROJECT_PORTFOLIO_EXECUTION_PLAN_v0.1.md)
- [Coordination Plane and Multi-Node Topology v0.1](./CORMIA_COORDINATION_PLANE_AND_MULTI_NODE_TOPOLOGY_v0.1.md)

## 13. Implementation roadmap

### Phase 0 — Baseline and inventory

- Keep this document as the working architecture baseline.
- Create a traceability map from each plane/contract to existing source files, tests, provider ports and missing host integrations.
- Maintain a private local-host inventory with exact paths, versions, hashes, endpoints, observed processes, verification time and evidence.
- Do not create another general scheduler, policy engine, task store or workflow system until the traceability map shows a concrete gap.

### Phase 1 — Cognitive infrastructure

- Freeze the provider-neutral Model Gateway interface and error/incomplete-generation semantics.
- Integrate Granite and Colibrì adapters behind that interface.
- Implement Context & Token Manager with project/task/attempt/evidence references and provider-specific budgets.
- Add host-side routing and explicit no-fallback behavior.
- Prove each model separately on the real host before attempting concurrent use.

### Phase 2 — Autonomous Core Runtime

- Integrate Project Registry, trusted route resolution, mandates and production host trust providers.
- Integrate Project Task Store/Graph, Supervisor, Capability Broker and Resource Manager.
- Bind the real worktree manager and fixed test adapters.
- Complete persistent attempt state, restart recovery, resource lease expiry and side-effect reconciliation.
- Keep project, mandate, task and attempt lifecycles distinct.

### Phase 3 — First real self-hosting task

Prove exactly one real Cormia task on the Windows host:
- real local model inference, with no silent remote fallback;
- real project registration, mandate, authenticated operator consent and revocation check;
- real durable task/attempt store and Supervisor;
- isolated task worktree and real host Resource Manager;
- actual Docker/OS execution profile with the exact image digest pinned;
- real test/build result and independent verification;
- complete evidence packet and local commit;
- no protected-branch merge, release or deployment.

Synthetic tests remain useful, but do not count as this proof.

### Phase 4 — Activate the project portfolio

- Register IMMORTAL, PRE-RICH, Arb Agent and Cormia as distinct Runtimes.
- Start every new registration in read-only inventory mode.
- Enable write authority one project at a time after a disposable task passes on the real host.
- Preserve the separate IMMORTAL/PRE-RICH worktrees and the unresolved Arb identity blocker.
- Add fair scheduling, cross-project dependency references and consolidated reporting without authority inheritance.

### Phase 5 — Team, community and distributed workers

- Add Team Room and Project Workbench only where multi-agent collaboration is needed.
- Add integration/verification bench and candidate lifecycle.
- Add in-kind community-resource intake without conflating contributions with authority.
- Add remote workers only after host identity, task routing, leases, evidence and crash recovery are proven on one host.

## 14. Acceptance gates

Cormia is not called autonomous end-to-end until all applicable gates pass on the real host:

- **A0 — Identity:** project and repository route are host-resolved; no model-selected path or project.
- **A1 — Authority:** standing mandate and trusted consent/revocation are verified; ordinary in-scope operations need no per-operation human prompts.
- **A2 — Cognition:** provider-neutral inference, bounded context, incomplete-generation rejection and no-silent-fallback are proven.
- **A3 — Execution:** task-bound worktree, Broker authorization and fixed adapters enforce path and operation boundaries.
- **A4 — Resources:** global/per-project admission and expiry/revocation are enforced by the actual host, not only mocked.
- **A5 — Persistence/recovery:** task/attempt/checkpoint state survives process restart and uncertain side effects are reconciled conservatively.
- **A6 — Verification:** exact final tree and artifact digests are bound to real test receipts and an independent verifier.
- **A7 — Portfolio:** separate Runtimes progress independently with no cross-project authority or workspace leakage.
- **A8 — Delivery:** local completion, remote push/PR, protected merge, release and deployment remain distinct and correctly authorized.

A source file, unit test, mocked endpoint, passing CI job or generated review packet alone cannot close a real-host gate.

## 15. Baseline decisions and open decisions

### Working baseline decisions

| ID | Decision | Status |
|---|---|---|
| CBA-01 | Cormia is a local-first Project Operating System, not a chat-first agent | Working baseline |
| CBA-02 | One Portfolio Supervisor manages isolated Project Runtimes | Working baseline |
| CBA-03 | Model Gateway and Context & Token Manager are shared, provider-neutral services | Working baseline |
| CBA-04 | Models propose; Broker and trusted host policy authorize; workers execute | Working baseline |
| CBA-05 | Project, mandate, task and attempt state remain separate | Working baseline |
| CBA-06 | Routine in-scope work uses a standing mandate; protected actions remain separate | Working baseline |
| CBA-07 | One local host is the first deployment; remote workers are later | Working baseline |
| CBA-08 | GitHub, Dagu, AEP/IMMORTAL, Cardano and Materios are optional adapters | Working baseline |
| CBA-09 | Evidence and independent verification are first-class; no self-certification by the model | Working baseline |
| CBA-10 | Public repository documentation excludes machine-specific paths and local credentials; exact host inventory is kept in the private operational record | Working baseline |

### Open decisions — do not guess

- Durable database/event-store technology and backup/restore strategy.
- Exact local IPC/service boundaries and whether the first Supervisor remains in-process or becomes a separate daemon.
- Host-native Windows isolation and CPU/RAM/GPU enforcement.
- Mandate signing/bootstrap, key custody, consent broker and revocation anchor providers.
- Final Model Gateway transport/streaming contract and provider capability taxonomy.
- Whether Team Room uses Matrix, Zulip or another existing service.
- Any multi-node transport, remote coordinator or shared artifact store.
- Whether/when an AEP or IMMORTAL economic profile is activated for a specific project.
- Formal adoption of a PNC or other domain-specific normative binding for each project.

No open decision is silently selected by this baseline.

## 16. Scope of the Evolution v2 transcript supplied on 2026-12-06

The transcript for run `EVOL-20261206081734-ba48d31a` is retained as historical evidence only. It is not the next implementation work item and this baseline does not continue that experiment.

What the transcript supports:
- the run started and repeatedly attempted to read `evolution-manager.mjs`;
- the read tool reported errors/refusals during the sequence;
- the final synthesis stated that `evaluateIfCandidateSnapshot()` and `readCandidateSnapshot()` had not yet been read in full;
- the output stated that implementation modules were not modified and the candidate remained open;
- it also referred to test-only additions, but the transcript provided here does not identify their exact paths, diffs or hashes;
- it does not include a successful full host-and-Docker pipeline result or the complete review packet requested by that prompt.

Classification: **incomplete / not an end-to-end success / evidence packet not established by the supplied excerpt**. Do not infer a candidate promotion, implementation fix, source-race proof or Docker verification from this transcript. Preserve the run ID and the raw transcript in the private operational record; do not rerun or extend it as part of this architecture task.

## 17. Change control

- This baseline is the reference for the next Cormia architecture and integration work.
- Any proposed change that alters an invariant, authority boundary, project isolation rule or protected-action boundary must be documented as an explicit decision before implementation.
- Existing code is classified as **reuse**, **integrate**, **replace**, or **defer** through the traceability map; do not duplicate a component merely because it is not yet wired.
- Documentation must state the exact repository branch/commit and distinguish source-level implementation from live host verification.
- The local operational inventory is maintained separately from this public repository document. Update it only from a new dated observation or an explicitly supplied local transcript.
- `main` remains untouched unless a separate integration decision is made. The working branch and PR remain draft; no merge or release is implied by this document.

## 18. Implementation sequencing update — 2026-12-06

The Architecture Traceability & Integration Map has been produced at [CORMIA_ARCHITECTURE_TRACEABILITY_MAP_v0.1.md](./CORMIA_ARCHITECTURE_TRACEABILITY_MAP_v0.1.md). It classifies current repository modules as reuse/integrate/defer/missing and recommends provider conformance before privileged task execution.

A first Windows local-development package is present under [tools/local-windows](../../tools/local-windows/README.md), but **installation is currently on hold**. The previously shared diagnostics show several existing repositories, services, model caches, native Windows prototypes and local workspaces that must be inventoried and reconciled before choosing an installation/worktree layout. The installer now fails closed unless an explicit host-inventory review gate is supplied. That switch must not be used until the inventory is actually reviewed. PowerShell syntax validation is covered by the dedicated Windows GitHub Actions workflow; it does not validate the host layout or approve installation.

**Next activity:** complete a fresh, read-only inventory of the existing Windows host and compare it with the older diagnostics. Determine which checkout is authoritative, which folders are prototypes/worktrees, and which local components should be reused. Only after that decide whether the package should attach to an existing checkout, create a linked worktree, or be redesigned. Do not install a second copy, move existing data, update local Git refs or start/stop services before this reconciliation.


## 19. Local host inventory before deployment — 2026-12-06

The provisional Windows Local Manager is not to be installed yet. First use the standalone [read-only host inventory script](../../tools/local-windows/Invoke-Cormia-HostInventory.ps1). It is designed to inspect the existing host root, local Git checkouts/worktrees, relevant processes/services/ports, model artifacts and local Docker metadata without changing repositories or services.

The script has a bounded directory scan, skips recursive traversal of runtime data and large cache folders (model artifacts are searched separately), does not read config contents or process command lines, does not fetch Git, and does not start/stop any service/model/container. It saves one private JSON observation under local AppData. Its Windows PowerShell parser/package-hygiene check passed in [CI run #26](https://github.com/LiberoNuvola/Cormia/actions/runs/47645675233); it has not yet been executed on the actual host.

Only after the report is reviewed and reconciled with the historical host inventory may the local installation layout be chosen. The explicit installer review switch must remain unused until that decision.
