# IMMORTAL-AEP adapter boundaries

**Status:** proposed adapter contracts, draft 0.1.1.

This file defines how AEP composes existing IMMORTAL components and public protocols without transferring authority to them implicitly.

## 1. Existing IMMORTAL components

### Flux Point engineering harness adapter

**Input:** AEP Task Manifest, locked requirement/DoD packet, repository/worktree identity, task-scoped capabilities.  
**Output:** typed `HarnessCheck`, `ExecutionAttestation`, counterexample references, graph node results and content-bound evidence.

The existing Flux Point pilot already supplies a deterministic Definition-of-Done harness, per-edit checks, evidence and a declarative graph compiler. AEP may adopt its harness and graph contracts for coding tasks. AEP capability policy still decides which repo, paths, commands and network scopes the worker can access. A green harness does not itself authorize a Cardano state transition or prove subjective task correctness.

Upstream Flux Point plugin reviewed version/commit and Apache-2.0 license are recorded in `../architecture/EXISTING_LOCAL_NUCLEUS.md`. The local pilot documentation explicitly states that the repository settings do not install the plugin on every developer machine. Plugin installation/version must be verified on each worker before relying on hooks.

### JEV evidence adapter

**Input:** task/manifest digest, requirement IDs, source execution receipts, verifier profile and limitations.  
**Output:** versioned JEV check records with `PASS`, `FAIL`, `BLOCKED` or `NOT_RUN`, evidence references and limitation declarations.

JEV is a normalization and evidence index. It does not decide who may execute a task, mint CRC, transfer funds or settle escrow. An overall PASS must be derived from a separately versioned policy over an explicit set of required checks.

### Mitsuro observer adapter

**Input:** explicit read-only request for branch head, CI status, historical JEV registry or allowlisted public file.  
**Output:** bounded public GitHub evidence and provenance.

The existing bridge is intentionally fixed to `LiberoNuvola/Immortal-Protocol` / `work/immortal-green-closure` and four GET-only tools. It does not become the AEP peer protocol, scheduler, worker or wallet. Any broader connector is a new versioned capability, not a silent change to Mitsuro's current allowlist.

### Local IMMORTAL Runtime adapter

**Input:** signed/validated AEP task manifest and a local policy envelope.  
**Output:** execution events, checkpoints, artifact commitments, compute receipts and verifier inputs.

The v0.8.0 local agent, Granite/llama.cpp backend, task-store lineage, Resource Manager, Evolution Manager, Coding Workspace and Docker test path are the initial implementation nucleus. AEP conformance requires adapters and test vectors; v0.8.0 is not declared conformant today.

### Colibrì inference adapter

A Cormia-owned, optional model-provider adapter is implemented at `runtime/reference-worker/colibri-inference-adapter.mjs`. It calls only the loopback Colibrì OpenAI-compatible `/v1/models` and non-streaming `/v1/chat/completions` endpoints. The first reviewed target is Colibrì v2.1.0 with GLM-5.2; the upstream API documents tool calling for GLM-5.2 and an opt-in strict schema-checked mode.

This is an API adapter, not a source-code dependency or a runtime integration. It does not install/start Colibrì, download model weights, execute returned tool calls, schedule peers, issue CRC or replace the Granite/llama.cpp path. Endpoints are loopback-only. Tool calls remain untrusted model proposals and must pass Cormia's host-owned capability/policy dispatcher. Resource Manager lease composition belongs to a trusted Runtime caller.

The 10 contract tests use a mock endpoint and cover timeout/caller cancellation; [GitHub Actions passed 10/10](https://github.com/LiberoNuvola/Cormia/actions/runs/43373173231). No live Colibrì/model test or hardware benchmark is claimed. Engine and model licenses are separate (Apache-2.0 and MIT respectively); exact binary/model checksums and the model-loader advisory disposition are deployment blockers. See [LOCAL_COLIBRI_INFERENCE_ADAPTER.md](../runtime/reference-worker/LOCAL_COLIBRI_INFERENCE_ADAPTER.md).

### Local Evolution Manager adapter

The candidate-facing adapter at `runtime/reference-worker/immortal-evolution-manager-adapter.mjs` binds runs to a trusted run ID and returns an exact allowlist: bounded reads, candidate-test creation, SHA-preconditioned patches and a human review packet. Its object carries no evaluation or promotion method.

Evaluation is isolated in the host-only controller `runtime/reference-worker/immortal-evolution-manager-host-controller.mjs`. It rejects duplicate/missing/extra paths and binds the evidence to the current candidate digest. It calls only the new manager port `evaluateIfCandidateSnapshot()`; the legacy `evaluate()` path is deliberately rejected. The port must compare the actual candidate digest and transition the run under the same per-run lock used by every candidate mutator. Cormia tests exercise the port contract with a fake manager but do not validate the current local manager's lock implementation. Receipt authenticity, pinned image verification and the real host-manager compare-and-set remain open requirements. R2 remains not integrated because no Agent/Runtime registry is wired; any future tool registry must expose only the candidate allowlist and exclude the host-controller module.

This wrapper does not replace the Agent's explicit `/evolve` entry, create a peer scheduler, or write live runtime files. See [LOCAL_EVOLUTION_MANAGER_ADAPTER.md](../runtime/reference-worker/LOCAL_EVOLUTION_MANAGER_ADAPTER.md).

### Local Resource Manager adapter

A Cormia-side trusted-orchestrator wrapper is implemented at `runtime/reference-worker/immortal-resource-manager-adapter.mjs`. It maps only three fixed operation identifiers to the existing manager's `model-inference` or `cpu-heavy` lease class, samples a fresh snapshot, fails closed on unavailable/invalid telemetry or denied lease, and releases in `finally`.

The operation identifier must come from trusted Runtime code; model/task text cannot choose a ResourceManager class. The wrapper returns only a bounded resource summary and does not claim OS-level throttling, process termination, persistence, scheduling or remote enforcement. It is not wired into the local Agent yet. See [LOCAL_RESOURCE_MANAGER_ADAPTER.md](../runtime/reference-worker/LOCAL_RESOURCE_MANAGER_ADAPTER.md).

### Coding Workspace read-only adapter

A host-scoped wrapper is implemented at `runtime/reference-worker/immortal-coding-workspace-readonly-adapter.mjs`. It exposes only `workspace_list`, `workspace_read`, `workspace_diff` and `workspace_verify`. Trusted host code must inject exact readable-file and listable-directory allowlists; the model cannot extend them.

The wrapper checks that the underlying CodingWorkspace recognizes each operation and does not classify it as approval-required. It does not expose write, patch or test methods. The dedicated 10-test GitHub Actions run passed: [run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/41466372070). The aggregate Windows probe additionally called root-only `workspace_list` through this adapter on 2026-11-02 at 14:59:32.825Z and passed, reporting 5 entries with `truncated: false` and no entry names. This verifies the local list path only; it does not prove read/diff/verify behavior or connect the adapter to the Agent.

See [LOCAL_CODING_WORKSPACE_READONLY_ADAPTER.md](../runtime/reference-worker/LOCAL_CODING_WORKSPACE_READONLY_ADAPTER.md).

### Coding Workspace capability boundary

The local Coding Workspace exposes seven tools and enforces path/root safety in its class. However, the existing Agent orchestrator—not `CodingWorkspace.callTool()`—enforces the `/code` turn gate, the single-operation `APPROVO` confirmation for `workspace_write`, `workspace_patch` and `workspace_test`, and the `cpu-heavy` lease for tests.

The exact tool classification, path rules, file limits, Docker restrictions and AEP mapping blockers are recorded in the [Coding Workspace capability matrix](../architecture/CODING_WORKSPACE_CAPABILITY_MATRIX_2026-11-02.md).

The current AEP `capabilitySet` still has no frozen normative operation vocabulary or path-scope grammar. A candidate vocabulary and exact-path scope proposal is recorded in [ADR-0007](../adr/0007-proposed-task-capabilities-and-workspace-scope.md), but it is non-normative and the Task Manifest schema remains unchanged. A Cormia capability adapter must not invent additional semantics or call the class directly in a way that bypasses the Agent approval gate. Per-task path roots and task-scoped test selection remain unimplemented.

### IMMORTAL Agent Task Store v1 compatibility adapter

A read-only compatibility slice is implemented at `runtime/reference-worker/immortal-agent-task-store-v1-adapter.mjs`, with schemas for the v1 task-store envelope and attempt evidence sidecars.

It validates and summarizes known fields while tolerating unknown properties. It mirrors the Agent's explicit-resume status allowlist (`pending`, `paused`, `failed`) and labels the operation as a new attempt from the original goal, with previous output treated only as context. It does not access local files, mutate the task store, launch work, or produce a canonical AEP Task Manifest.

See [the v1 compatibility contract](../runtime/reference-worker/LOCAL_AGENT_TASK_STORE_V1.md) and [synthetic test vectors](../test-vectors/agent-task-store-v1/README.md).

### Verified Local Agent integration boundary

The source review of 2026-11-02 found that `agent.mjs` is a process entry point with no exported orchestration API and a top-level `main()` invocation. Its HTTP service is deliberately limited to the fixed read-only Dagu audit request and task-ID reads; it is not a general AEP task intake endpoint.

Normal CLI mode dynamically loads the Coding Workspace, Resource Manager and Evolution Manager from the separate local workspace root. The current Coding Workspace continues to require interactive approval for writes, patches and tests. That approval policy must not be bypassed by an adapter.

Consequences:

- Do not import `agent.mjs` directly into Cormia.
- Do not widen the existing read-only HTTP endpoint into a generic task API.
- Treat the current Agent as a preserved compatibility runtime until an importable core boundary is separately implemented and regression-tested.
- Coding Workspace, Resource Manager and Evolution Manager have explicit module APIs and may be wrapped individually, but only within their existing root, approval, lease and candidate-isolation constraints.
- Control Room remains a local operator surface; Mitsuro remains a read-only observer.
- The proposed integration route is documented in [ADR-0006](../adr/0006-local-runtime-adapter-boundary.md). The source-level evidence and test limitations are in [the local nucleus review](../architecture/LOCAL_NUCLEUS_SOURCE_REVIEW_2026-11-02.md).

The current local source is not yet AEP-conformant and no generic AEP task is accepted by the existing service mode.

## 2. External protocol adapters

| Adapter | Boundary | Authority remains with |
|---|---|---|
| A2A | Peer discovery, Agent Cards, task/message/artifact exchange | AEP manifest and capability engine |
| MCP | Discover/call tools and read resources | AEP policy/capability engine; tool exposure alone grants no authority |
| Cardano | Task commitments, escrow, bond, epoch roots, challenges, settlement and governance references | AEP normative transition rules implemented by audited validators |
| Peer inference transport | Discover capability-compatible model peers and establish session transport | User privacy choice + signed task/service manifest |
| Optional proof adapter | TEE or zkVM proof object for a supported claim | Explicit AEP assurance profile and verifier policy |

## 3. No authority inversion

The following invariants MUST hold:

1. Flux Point may decide that its declared engineering DoD passed; it cannot grant new AEP capabilities or release escrow by itself.
2. JEV may normalize a verifier claim and evidence reference; it cannot mint CRC or turn `NOT_RUN`/`BLOCKED` into `PASS`.
3. Mitsuro may read only its fixed public evidence surface; it cannot mutate GitHub, dispatch workflows or submit Cardano transactions.
4. MCP describes tool interfaces; AEP still performs authorization at invocation time.
5. A2A describes interaction; AEP still checks the signed task contract and capability envelope.
6. A local Runtime may request an on-chain transition; only the validator rules and required evidence determine whether the transaction is accepted.
7. A model may recommend a verifier or worker; it cannot control the verifier registry or settle its own work.

## 4. Compatibility and migration policy

Every adapter MUST pin its protocol/schema version, expose its capability set, record a source/runtime digest, and provide positive/negative contract tests. Existing components are preserved until a target adapter passes parity tests and a rollback path is documented in an ADR.


### Local adapter verification on Windows

The aggregate local probe is `scripts/verify-local-runtime-adapters.mjs`. It checks the real Task Store v1 envelope without printing task contents, validates only its exact referenced evidence sidecars in memory (8 MiB per-file bound; no raw payload output), samples the local Resource Manager using an immediate lease release, validates existing Evolution Manager run journals, and performs a bounded candidate read only when a valid open run exists. It does not start a task, evolution or model process, call Docker or modify live state. See [the reference worker README](../runtime/reference-worker/README.md) and [the sidecar probe contract](../runtime/reference-worker/LOCAL_ATTEMPT_EVIDENCE_SIDECAR_PROBE.md).

## Experimental local capability grant contract

Cormia now contains a separately testable proposal for signed local host grants and revocation in [ADR-0008](../adr/0008-proposed-local-capability-grants-and-revocation.md). The verifier accepts compact JWS tokens using an Ed25519 signer resolved by trusted host code, binds the claims to task/manifest/worker/runtime/workspace, and intersects exact paths with host policy. The host policy must pin the permitted issuer identity and an active key.

This contract is **not connected** to the Agent or to the existing Coding Workspace adapter. It does not create/provision keys, does not replace `APPROVO`, and does not enable create/replace/test or delegation. Its revocation input is supplied by the host; persistent rollback-resistant sequence state and a durable journal remain unimplemented. The dedicated GitHub Actions contract suite passed 21 tests in [run #6](https://github.com/LiberoNuvola/Cormia/actions/runs/41474422554). These tests use only ephemeral in-memory keys and synthetic data; they do not establish production key custody, user consent, AEP conformance or task isolation.

### Local authority lifecycle boundary — proposed; state model only

[ADR-0009](../adr/0009-proposed-local-authority-bootstrap-consent-and-revocation-anchor.md) specifies a non-exportable host signing key, one-time consent over the complete project mandate digest, and a signed/hash-linked revocation journal whose head is independently pinned by a monotonic anchor provider. Draft schemas describe the public key descriptor, project mandate consent receipt, journal event and checkpoint.

A pure in-memory reconciliation model and synthetic tests are now present in `runtime/reference-worker`. The tests verify rollback/fork/prefix conditions and compare-and-set failure behavior using injected fake providers. They do not implement durable file I/O, OS locking, key provisioning, an authenticated consent broker, or a real TPM/OS monotonic anchor. The local Agent and `APPROVO` path remain untouched.

### Windows CNG key-provider discovery

The read-only Windows CNG probe at `scripts/probe-windows-cng-capabilities.ps1` enumerates signature algorithms and reads TPM state only. Its [GitHub-hosted Windows run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/41480382232) passed, but the runner had no TPM and cannot establish the user's local hardware capabilities. The existing Ed25519 grant helper remains unchanged; ES256/P-256 is only a candidate for a separately versioned CNG signing profile. See [ADR-0009](../adr/0009-proposed-local-authority-bootstrap-consent-and-revocation-anchor.md).

## Autonomous project delegation — target, not yet integrated

[ADR-0010](../adr/0010-autonomous-project-delegation-and-runtime-authority.md) is the authoritative target for the local AI operating model. The operator delegates one standing project mandate. Within a dedicated project worktree, the Runtime automatically accepts in-scope tasks and derives internal child grants for ordinary reads, edits, refactors, tests and builds. There is no approval prompt for every file or test, and the model does not receive API keys, bearer tokens, signing keys or grant strings.

The current /code + APPROVO behavior remains only for the legacy Agent compatibility path while the new autonomous Runtime path is built. The project mandate and one-time mandate-consent schemas have contract tests, and an in-memory policy helper can derive/check an internal child authority. The persistent signed mandate/child-authority store, project worktree manager, OS credential broker and full autonomous Agent loop are not implemented yet. Remote GitHub push/PR is optional and depends on a host-managed credential provider; local inference and local project work must continue without any cloud API token.

### Autonomous project authority policy prototype

A pure policy helper now exists at runtime/reference-worker/local-autonomous-project-authority.mjs. One host-verified project mandate can derive a task child authority which is reused across repeated in-scope tool operations. Its contract tests explicitly cover multiple edits/tests under one child authority without per-operation approval callbacks. The 65-test suite in [run #25](https://github.com/LiberoNuvola/Cormia/actions/runs/41484097123) passed.

The prototype is intentionally not wired to the local Agent. Host code must still provide a verified/persisted mandate, secure consent broker, revocation anchor, task-specific worktree, workspace I/O enforcement, credential broker, resource enforcement and autonomous task loop. The synthetic trust wrapper in tests is not a production signature or key store.

## Candidate external agent-commerce adapter — Masumi

[CORMIA-MASUMI-ADAPTER-v0.1.md](CORMIA-MASUMI-ADAPTER-v0.1.md) defines the optional boundary for Masumi registry discovery, Cardano NFT-backed external service identity, and future Masumi-native escrow/payment observation. The M2 slice is implemented as a source-pinned, read-only Registry discovery adapter at `runtime/reference-worker/masumi-registry-readonly-adapter.mjs`. A separate, strictly read-only Payment Service registration-evidence adapter is implemented at `runtime/reference-worker/masumi-payment-registry-readonly-adapter.mjs`; this reads only registration records and does not implement purchase/payment flows.

Masumi remains an external provider. Its registry metadata is untrusted input; its NFT is not a Cormia node identity; its result hash is not an AEP verifier verdict; and its payment/escrow lifecycle does not issue CRC or authorize AEP task acceptance. Local-only operation remains independent of Masumi.

## Masumi M1 source audit

The source-pinned contract review is recorded in [MASUMI-M1-CONTRACT-AUDIT-2026-11-18.md](MASUMI-M1-CONTRACT-AUDIT-2026-11-18.md). M1 remains partial/blocked: official source distinguishes V1 policies from the current V2 policy and defines V2 asset-name/version structure, but V2 minting is permissionless. The authoritative registration-record endpoint is located in the separate Payment Service (`GET /api/v1/registry`, READ permission, `token` header); V2 queries explicitly select `Web3CardanoV2` and `Registered` or use exact `filterAgentIdentifier`. The official Masumi skills source says the managed `payment.masumi.network` service is Mainnet-only and Preprod requires a self-hosted Payment Service; the actual operator deployment, image, credential scope, response fixture, pagination/freshness and exact on-chain asset provenance remain unverified. M2 remains the separate read-only Registry Service discovery adapter. The Payment Service adapter is a read-only registration-record evidence reader, not a purchase/payment integration; payment-information, purchase, wallet and transaction actions remain out of scope.

The M2 read-only candidate is implemented at `runtime/reference-worker/masumi-registry-readonly-adapter.mjs` with a dedicated GitHub Actions workflow. The adapter and local probe syntax checks plus all 16 offline tests passed on code commit `b4777ed82d1b4c74ff6dfb8b4b3a932396aa725c`: [PR run #52](https://github.com/LiberoNuvola/Cormia/actions/runs/44531947039). The suite includes 12 adapter contract tests and 4 probe tests; the latter cover redaction, missing credentials and the explicit public-test target acknowledgement gate.

A separate [operator-run Preprod probe](../scripts/probe-masumi-registry-preprod.mjs) requires a locally supplied read-only token, sends one fixed Registry query with the documented `token` header and emits aggregate counts only. It is not invoked by CI and has not been run because no operator credential is configured.

M2 remains read-only and disabled for live discovery until the deployed Registry auth policy, response and NFT identifier mapping are confirmed.


Evolution Manager update (2026-12-05): the host controller now uses the v2 full candidate-tree snapshot and requires the manager's atomic compare-and-set port. Candidate-authored tests are included in the digest. Real Windows Agent integration, authenticated runner receipts, pinned image verification, and the Agent/Runtime registry remain open.
