# Host Authority provider graph contract — 2026-12-13

## Purpose and status

This document maps the existing Cormia source contracts to the missing Windows Host Authority provider graph. It is an implementation contract, not evidence that production authorities already exist. The required installed module `runtime/authority/windows/host-authority-provider-composition.mjs` remains intentionally absent until every production dependency can be supplied and independently verified.

The root composition in `runtime/authority/windows/host-authority-composition.mjs` is present. It loads the sibling provider module from the protected package, rejects unsafe/missing modules, validates the exact provider-object shape and then constructs the Windows native dispatcher. The current root composition is not itself the missing provider graph.

The 2026-12-13 project discovery in `FOUR_PROJECT_REPOSITORY_DISCOVERY_2026-12-13.md` identifies four logical owner project scopes across three canonical GitHub repository identities. PRE-RICH is a host-pinned subpath of IMMORTAL Protocol (repository ID `1010938083`); PRE-RICH AEP Arb Agent is separate (ID `1443845055`) and its local checkout is now staged at `E:\AI\03-IMMORTAL-AGENTS\repositories\PRE-RICH-AEP-Arb-Agent` (branch `Immortal-Protocol`, HEAD `a2d0ca2a`, clean); Cormia is separate (ID `1442704743`). The Host Authority catalogue must bind logical projectRefs separately from numeric repository identity, and must fail closed for any root that is not host-verified and explicitly bound, even though the Arb discovery checkout now exists locally.

The candidate `runtime/authority/host-owned-repository-inventory-v0.1.mjs` provides only read-only local Git discovery for fixed host configuration. Its targeted tests pass 10/10; the actual four-project map resolved all four projectRefs across three canonical repository identities. It returns `authorityStatus: not-authorized`, never writes, and is not connected to the dispatcher, Catalog or Runtime service. Its numeric GitHub IDs remain host-configured metadata rather than independently attested values.

## Dispatcher contract already enforced

The provider factory must return a plain data object with exactly these permitted fields:

| Provider | Required behavior |
|---|---|
| `readPublicStatus` | Return only the bounded public readiness fields: state, key, mandate, consent and revocation status. Do not expose keys, pin material, receipts, private paths or journals. |
| `openTaskSession` | Re-resolve the project, task manifest/route, mandate, operator identity, consent, revocation, active PNC and current workspace. Return a host-generated `sessionRef` and bounded `expiresAt`. |
| `closeTaskSession` | Invalidate the host session and release task-scoped resources. Closing must be idempotent and must not silently preserve an authorization lease. |
| `authorizeOperation` | Re-evaluate the exact operation, task/session bindings, mandate, consent, revocation, PNC, application profile, task route and workspace. Return a boolean decision plus a bounded reason code. Never trust a decision cached only at session creation. |
| `resolveAuthorizedWriteContext` | Reconstruct the verified host operation context from the live session and exact authorization decision. Bind project, task, manifest digest, repository, worktree, branch, HEAD, path, operation and normative evidence. |
| `writeOperationAdapter` | Must be the module-branded Windows native task-worktree adapter; no caller-shaped adapter or Node filesystem write fallback is accepted. |
| `now` | Optional host-owned clock. If supplied, it must be a data-property function. |

The transport dispatcher separately authenticates the Named Pipe peer from the OS token. Caller-supplied request fields never establish identity or authority. The dispatcher repeats operation authorization immediately before workspace write and validates the native write receipt.

## Existing authorities that can be composed

### 1. Project mandate and operator authority

`runtime/core/trusted-project-context-resolver.mjs` already defines the host-side orchestration contract. It requires separate providers for:

- project descriptor: `readProjectDescriptor`;
- identity/accountability: `resolveSteward`, `resolveAccountability`, `authorizeMandateOperator`;
- mandate verification: `verifyAndLoad`;
- operator consent: `verifyActiveReceipt`;
- mandate revocation: `reconcileMandate`;
- host policy: `readPolicy`;
- project lifecycle journal: `read`.

It re-resolves these facts both at task-session creation and at each operation authorization. Its own source comment explicitly states that signature/key trust, authenticated consent and independent revocation providers are not implemented by that resolver.

`runtime/reference-worker/local-autonomous-project-mandate-authority.mjs` implements the ES256 mandate-verification adapter. It requires a production-eligible signing/key provider and a trusted read-only mandate store. It does not create mandates, establish the bootstrap pin, authenticate the operator, verify the consent receipt, reconcile revocation or supply a durable ACL-protected mandate store.

### 2. IMMORTAL Project Normative Contract

`runtime/authority/immortal-pnc-verification-provider.mjs` verifies an active signed PNC against four separate authorities: a signed-contract store, an ES256 public-key provider, the independently enrolled bootstrap-pin reader and a canonical governance-replay authority. It also reads each normative source from immutable Git objects, verifies digests, requires an adopted application profile and validates a current activation receipt for the exact contract/source set.

This verifier does **not** sign contracts, provision keys, create bootstrap pins, store or revoke active contracts, or implement canonical governance replay. The native Windows pin adapter is read-only; it cannot perform operator enrollment.

`runtime/core/immortal-normative-governance-adapter.mjs` composes a trusted project resolver with a normative contract authority. Its contract authority needs both `resolveVerifiedActiveContract` and `evaluateOperation`. The PNC verification provider currently supplies the former; a separately supported IMMORTAL operation-decision/evidence authority is still required for the latter. The adapter preserves the important rule that a PNC/application profile can only add restrictions: it cannot grant an operational capability that the Project Mandate did not already authorize.

### 3. Candidate agent application and task lifecycle

The agent application is not absent. Existing candidate components include:

- `runtime/host/local-project-application-composition.mjs`: the application composition root joining the fixed Llama model-task composition, Project Runtime Registry, Project Supervisor, durable Task Stores, Runtime Snapshot Manager and generic project onboarding. It is intentionally inert during construction and requires host-supplied route, binding, mandate/consent/revocation, resource and project runtime providers.
- `runtime/host/windows-host-startup.mjs` and `windows-host-startup-cli.mjs`: recover the durable Runtime snapshot and perform a one-shot configuration/recovery check. They explicitly do not start a daemon, IPC server, Supervisor or task. The machine has no configured production host provider file or hash pin.
- `runtime/core/plan-execute-capability-broker.mjs`, `project-runtime-registry.mjs`, `project-supervisor.mjs`, `project-task-store.mjs`, `project-runtime-snapshot-manager.mjs` and the model-task composition: candidate plan/execute, scheduling, persistence and recovery components.

These components are not currently started or owned by `CormiaRuntimeWindowsServiceV01`. The Windows service only performs a bounded Host Authority readiness handshake. The remaining Runtime integration is to compose the recovered application inside a long-lived service process, bind it to the Host Authority per-operation gate and production providers, and define service/task shutdown, cancellation and recovery behavior.

### 4. Task worktree and native write path

Existing candidate components include:

- `runtime/reference-worker/git-worktree-operation-context-provider.mjs`: derives repository/worktree/HEAD/branch facts from the host-owned TaskWorktreeManager and revalidates the canonical worktree root;
- `runtime/reference-worker/windows-native-git-task-worktree-write-adapter.mjs`: creates the module-branded Windows native write adapter, with no Node write fallback;
- `runtime/authority/windows/host-authority-workspace-write-provider-v0.1.mjs`: checks the mandate/normative decision binding, asks the host resolver for a verified context, executes the native adapter and validates the exact write receipt;
- `runtime/authority/windows/windows-native-host-authority-ipc-client-v0.1.mjs`: Runtime-side fixed-pipe client for session, authorization and workspace-write calls;
- `runtime/authority/windows/windows-host-authority-workspace-write-adapter-v0.1.mjs`: Broker-compatible `validateInput/execute` adapter that fixes the project binding in host composition and delegates `workspace.write` to the Host Authority service, without local filesystem fallback. The adapter instance intentionally has exactly the two enumerable properties expected by the real Plan–Execute Broker. Tests compose it into both `createPlanExecuteCapabilityBroker()` and `createProjectRuntime()` using a test-only IPC connector;
- `runtime/authority/windows/windows-host-authority-project-session-provider-v0.1.mjs`: single-project Host Authority session manager candidate. It binds the host project and authenticated Runtime Service SID principal, reloads/revalidates the task manifest and operation set for each call, opens an IMMORTAL-branded normative task session, checks and holds a synchronous resource lease, derives a fresh host worktree operation context, and re-authorizes the exact write decision immediately before handing the execution context to the native writer. It returns exactly the provider functions expected by the existing Host Authority root. It is module-level non-production-eligible and rejects non-branded IMMORTAL resolver shapes unless the explicit test-only seam is enabled. Its test suite composes it into the actual `createHostAuthorityDispatcherFromProviders()`, but only with synthetic providers and a simulated authenticated peer envelope;
- `runtime/core/project-runtime-registry.mjs`: `createProjectRuntime()` already accepts the host-owned `operationAdapters` object and passes it unchanged into the real Capability Broker;
- `runtime/authority/windows/windows-host-authority-project-runtime-factory-v0.1.mjs`: wraps the existing Project Onboarding `projectRuntimeFactory` port, resolves normal Runtime dependencies through a host-owned callback, fixes the project reference, injects the branded IPC remote writer as `operationAdapters["workspace.write"]`, and preserves a complete host-owned required IMMORTAL self-project override. It rejects local workspace.write adapters and malformed Runtime options. The wrapper and its tests are candidate-only; its options resolver still needs the actual production project/mandate/consent/revocation/PNC providers;
- `runtime/core/project-supervisor.mjs` and `plan-execute-capability-broker.mjs`: provide candidate project/task scheduling and plan/execute lifecycle components, but are not a substitute for the Host Authority's per-operation authorization.

Therefore the existing host-owned `projectRuntimeFactory` is the production insertion point: compose the wrapper around it and supply its dependency resolver from the protected provider graph. The model/task caller must never supply or override the adapter map.

The Runtime-side client/adapter now supplies a real source-level bridge shape, not live service integration: the adapter is not yet injected by the Windows Runtime service, and the Host Authority provider graph that will own the remote task session and native write is still missing.

## Required composition order

1. Load and validate the protected installed package and the real Host Authority service identity.
2. Construct distinct production key/provider roles for mandate verification and PNC verification; enforce key status, issuer/project binding and independent bootstrap pin.
3. Construct the durable project descriptor, mandate, consent, revocation, host-policy and lifecycle providers. Fail closed if any source is missing, untrusted, stale or unavailable.
4. Construct `createTrustedProjectResolver` using those host-owned providers and the immutable Host Context.
5. Construct the signed PNC verifier using a separately bound contract store, PNC key provider, read-only pin reader, canonical GOV replay authority, repository-root allowlist and trusted issuer bindings.
6. Construct the IMMORTAL normative decision authority. It must evaluate the exact task/manifest/child/operation binding and produce independently verifiable decision/evidence receipts; it cannot synthesize an allow from a model proposal.
7. Compose the mandate resolver and normative resolver, then bind task sessions to host-generated worktree sessions and explicit project/task manifest records.
8. Construct the project-bound `windows-host-authority-project-session-provider-v0.1.mjs` from the exact authenticated Runtime Service SID principal, verified Task Authority, project operation-context provider, independent resource-lease provider, bounded status provider and the module-branded IMMORTAL normative resolver. Do not construct it with the test-only seam in a protected install.
9. Construct the Windows native TaskWorktreeManager, operation-context provider, branded write adapter and `resolveAuthorizedWriteContext`; pass that adapter into the project session provider.
10. Expose the resulting seven provider fields to the existing root composition. Any missing or non-production dependency keeps worker readiness blocked.

## Current blockers — do not paper over these

| Missing production component | Why a placeholder is unsafe |
|---|---|
| Production CNG signing/key identity and key lifecycle | A test key or caller-provided public key cannot establish a trusted host issuer. |
| Independent operator bootstrap-pin ceremony and durable active PNC store | The read-only pin reader cannot enroll a trust anchor; a local file or self-approval would collapse independent trust. |
| Canonical GOV-29 replay authority and verifiable build/replay evidence | A focused harness-aligned test is not the canonical upstream replay authority. |
| Adopted and signed Cormia application profile/source set | The current profile is `proposed`; changing local metadata cannot make it adopted. |
| Production project descriptor, mandate store, identity/accountability, consent and revocation authorities | The current resolver is orchestration code; synthetic providers do not prove operator authority or consent. |
| Production task manifest/route catalogue and four-project scope map | The 2026-12-13 discovery finds four logical scopes across three canonical GitHub repositories: PRE-RICH shares IMMORTAL Protocol repository ID 1010938083 as a host-pinned subpath; PRE-RICH AEP Arb Agent repository ID 1443845055 is remote-known but has no verified local root yet; Cormia repository ID 1442704743 is local. A model-supplied repository root, subpath, branch or task scope must never become host authority. |
| IMMORTAL operation evaluator with independent decision/evidence receipts | The PNC verifier validates the contract but does not itself make the normative operation decision. |
| Live service-token and protected-package proof | Fixture SID substitution and ordinary-user execution do not prove the installed Host Authority identity. |

## Acceptance invariants

- No production provider may be supplied by an IPC caller, model output, project task or writable user profile.
- Mandate, PNC, bootstrap pin, consent and revocation remain distinct trust authorities; do not merge them into one mutable store or one self-asserted status.
- Each operation rechecks current mandate, consent, revocation, PNC activation, application policy, manifest and task/worktree binding.
- A PNC or application profile never grants capabilities; it can only deny or require approval.
- The write adapter accepts only the native module-branded adapter and an exact, current, host-verified authorization decision.
- Missing or stale authority, clock, identity, replay, store, route, worktree or receipt means deny/unavailable; never fall back to a test provider.
- Runtime worker readiness remains blocked until the complete provider factory is available and all authorities report production eligibility.

## Worktree state

This is a candidate architecture contract only. No provider module was created, no production authority was synthesized, no Windows service/ACL/ProgramData/CNG/TPM state was changed, and no commit or push was made.

## Project subpath binding — candidate integration update — 2026-12-13

The Host Authority candidate now binds `projectRootRelativePath` per operation. The scope originates only from the host-owned TaskWorktreeManager; it is exposed by the Git worktree operation-context provider, compared against the fixed provider scope by the Host Authority session provider, included in the Broker's `hostContextDigest`, and passed into the IMMORTAL normative operation request so the `normativeOperationBindingDigest` changes if the scope changes. The native write provider and task-worktree writer reject an authorization whose project scope differs from the manager's configured scope.

The project root is not caller/model supplied and is not inferred from a task path. `.` is an explicit root sentinel; non-root scopes are canonical relative paths. Mismatches and malformed scopes fail closed. The existing ProjectBindingResolver receipt now carries repositoryRef, projectRootRelativePath and workspaceBindingRef; Coordinator/Bootstrap recompute its binding and receipt digests, while Project Runtime Factory and Host Authority Session Provider require equality with the host-pinned context.

This is digest/integrity binding only. The ProjectBindingResolver remains a trusted host port; production signature verification against a pinned issuer/key, key lifecycle and anti-rollback evidence are not yet implemented. Do not describe the SHA-256 receipt digest as a signature.

Combined Windows candidate regression after ProjectBinding receipt integration: **149 PASS / 0 FAIL / 0 SKIP across 11 test files**, including the native PRE-RICH-scoped writer integration. This verifies candidate contracts and test seams, not production eligibility.

Remaining integration boundaries:

1. Implement production signature verification behind the existing ProjectBindingResolver port: verify the binding payload with a pinned issuer/key, key status, rotation/revocation and anti-rollback evidence. The candidate receipt shape and digest binding already carry repositoryRef, projectRootRelativePath and workspaceBindingRef. Do not mutate Project Descriptor v0.1, create a second Project Catalog, or duplicate the mandate authority.
2. Compose the scope-aware provider in the protected production Host Authority provider graph; keep `ProductionEligible=false` until every independent trust authority is real.
3. Keep scoped list/read/diff/verify, build and Git operations denied until each has a dedicated scoped implementation and commit-index inclusion proof.
4. Reuse the existing native `windows-path-security-verifier` for the write boundary; its scoped PRE-RICH integration passed 1/1. Extend equivalent handle-backed enforcement to read/list/diff/verify and other operations, then compose it under the protected Host Authority service identity. The current native writer is not a complete same-user hostile-process sandbox.

No live Runtime registration or write mandate is authorized by this candidate.

## Follow-on reconciliation — signed Project Binding and CNG reuse — 2026-12-13

The earlier paragraphs above describing the ProjectBindingResolver as digest-only are historical and are superseded by the current candidate state:

- `runtime/host/signed-project-binding-resolver.mjs` now verifies the ProjectBindingResolver-specific signed claims using the existing async ES256 JWS profile.
- `createSignedProjectBindingReceiptVerifier` is a separate verifier factory intended to be constructed inside Host Authority with its own pinned key resolver.
- `windows-host-authority-project-session-provider-v0.1.mjs` can require the immutable host binding context and the separately branded verifier. It verifies before task load and re-verifies on each session operation, failing closed on key/context/signature/expiry errors.
- The Onboarding Coordinator and Snapshot Bootstrap can require the branded signed resolver and production eligibility; the test-only seam is explicit and separate.
- The existing file-backed descriptor/bootstrap-pin/CNG integration test in `windows-persistent-host-trust-stores-v0.1.test.mjs` was extended to issue and verify a PRE-RICH signed Project Binding receipt through the CNG provider's `resolvePublicKey` path and the independent Host Authority verifier. This reuses the existing test and does not add a parallel CNG or trust-store harness.

Combined Windows candidate regression: **193 PASS / 0 FAIL / 0 SKIP across 14 test files**. The CNG/Trust Store integration is still test-only: temporary test directories, an ephemeral software P-256 key and a mocked NCrypt invocation with fixture-reported hardware flags. It is not evidence of actual TPM/CNG hardware custody, real ACL enforcement or production service identity.

The installed `host-authority-provider-composition.mjs` remains intentionally absent. This is correct: the root composition must not load a graph until the real Host Authority service identity, protected package/ACL, independent trust authorities, operator bootstrap/consent, active PNC/replay authority, mandate/consent/revocation providers and signed-binding verifier are all available and independently verified. Do not create a fake production graph or enable a local/test fallback to make the worker appear ready.

Next gate: implement and test a non-activating production-composition preflight that enumerates every required provider, verifies each provider's independent production eligibility and host context, and returns explicit blockers without creating keys/pins/services or opening task sessions. Only after all blockers are cleared may the protected installed provider module be assembled.


## Follow-on — non-activating provider preflight candidate — 2026-12-13

The dispatcher composition shell at runtime/authority/windows/host-authority-composition.mjs already exists. It is not the missing provider graph. The installed sibling host-authority-provider-composition.mjs remains intentionally absent.

A metadata-only evaluator now exists:
- runtime/authority/host-authority-provider-preflight-v0.1.mjs
- runtime/authority/host-authority-provider-preflight-v0.1.test.mjs
- docs/operations/HOST_AUTHORITY_PROVIDER_PREFLIGHT_CANDIDATE_2026-12-13.md

The fixed inventory enumerates 43 distinct roles, including separate mandate, signed Project Binding and PNC key-provider roles plus a trusted host clock across package/service identity and ACL, installation and trust bootstrap, mandate/identity/consent/revocation/policy, signed Project Binding, PNC/GOV-29/application profile/normative decision, task routing/context/result/evidence, resource lease, worktree/native writer, Host Authority session and Runtime service host. It rejects missing/duplicate/unknown roles, test-only or non-production providers, non-host-owned providers, unverified identity, host-context substitution and missing independent evidence metadata.

The evaluator is deliberately pure and metadata-only. It invokes no provider callback and performs no filesystem, process, IPC, key, trust-store, bootstrap, service, Catalog, task-session, Resource Lease or workspace operation. Its maximum result is READY_FOR_INDEPENDENT_REVIEW, never production-ready. It does not authenticate the snapshot or independently validate evidence; a future protected host inventory collector and independent verifier must do that.

Evidence: preflight-specific tests 8/8 PASS. The combined 15-file candidate regression (the previous 14-file set plus this preflight suite) passed 201/201, 0 failures, 0 skips. This does not upgrade any provider's production eligibility. No provider graph, service, key, pin, project registration, session or lease was created.


## Follow-on — read-only Windows inventory collector — 2026-12-13

The next gate is now implemented as a diagnostic collector, without creating or importing the protected provider graph:
- runtime/authority/windows/windows-host-authority-readonly-inventory-v0.1.mjs
- runtime/authority/windows/windows-host-authority-readonly-inventory-v0.1.test.mjs
- scripts/probe-windows-host-authority-readonly-inventory-v0.1.mjs
- docs/operations/WINDOWS_HOST_AUTHORITY_READONLY_INVENTORY_CANDIDATE_2026-12-13.md

The collector reuses the existing 43-role evaluator, Windows process principal provider, Windows installation-scope provider and fixed service identity contracts. It also recognizes the separate host-owned-repository-inventory-v0.1.mjs; it does not duplicate Git/project discovery. It inspects a fixed source-artifact allowlist, current process identity, installation scope and read-only SCM/service metadata. It never imports or executes the expected provider graph.

Actual host observation: the current process principal resolves as an authenticated non-System Windows account (not proof of a human or project authority); installation scope resolves/verified (not a trust anchor); CormiaHostAuthority and CormiaRuntime are both not registered. Across 43 roles, 30 have mapped candidate source artifacts present and 13 remain unmapped. All 43 provider graph entries remain unavailable, not host-owned, not identity-verified, not production-eligible and without independent evidence. The preflight is BLOCKED, as required. No production service package, Service SID, service DACL or provider graph was qualified.

Validation: collector suite 9/9 PASS; combined 18-file candidate regression 233 PASS / 0 FAIL / 0 SKIP. The collector's source/SCM reads are non-mutating. Tests used temporary fixtures and cleaned them. No service, key, pin, project, session, lease or workspace file was created or changed by the collector.


## Follow-on reconciliation — 13 unmapped roles classified — 2026-12-13

See docs/operations/HOST_AUTHORITY_13_UNMAPPED_ROLE_RECONCILIATION_2026-12-13.md for the complete 13-role matrix.

The source review confirms that some unmapped roles already have enforcement contracts but no concrete trusted provider: operator consent, Project Catalog registration verification, mandate storage, consent receipt verification, host policy, IMMORTAL operation decision/evidence, task routing and task result verification. Other roles have related but non-equivalent candidates: the injected local revocation-chain/checkpoint model, the read-only Agent evidence sidecar/advisory evidence store, and the worker-local callback-scoped Resource Provider. host.trusted-clock has no dedicated trusted-clock provider. GOV-29 has external exact-head focused replay evidence but no production Cormia canonical replay authority; the official Cabal suite remains incomplete.

Do not create duplicate JWS, Project Catalog, resolver, route registry, task planner, evidence advisory store, revocation algorithm or worker-local Resource Provider. Implement only the missing trusted storage/verification/authority adapters, preserving each independent trust boundary. The provider graph remains absent.


## Trusted Clock candidate update — 2026-12-13

The former "no provider implementation found" classification for host.trusted-clock is now refined: a dedicated process-local dual-source candidate exists at runtime/authority/windows/windows-host-clock-provider-v0.1.mjs. It provides UTC wall time plus monotonic nanoseconds and fails closed on observed UTC rollback, monotonic rollback/stall and excessive wall/monotonic drift.

This does **not** close the trusted-clock role. The candidate has no persistent sequence, restart/cross-process anti-rollback anchor, trusted UTC provenance, protected service identity or independent evidence; ProductionEligible=false. The collector now maps its source artifact but continues to report the provider unavailable. The source inventory count therefore changes from 30 mapped / 13 not-mapped to **31 mapped / 12 not-mapped**, while all 43 provider roles remain unavailable and the preflight remains BLOCKED.

See docs/operations/WINDOWS_HOST_CLOCK_PROVIDER_CANDIDATE_2026-12-13.md. The existing injected clock ports in the resolver and Host Authority session provider are not changed or treated as production trusted-clock integrations.
## Follow-on source inventory reconciliation — revocation anchor candidate — 2026-12-16

The source set for the existing role `host.revocation.anti-rollback-anchor` now includes the persistent ADR-0009 revocation store, checkpoint reconciler, 136-byte codec and dual-index controller, with a fake-port integration test. The dedicated workflow [run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206) passed 66/66 tests on Node 22.24.0.

This adds candidate source artifacts only; it does not change the required role list or any provider readiness facts. The role is still unavailable for production because the store/controller are test-only, no protected Host Authority identity/ACL/secret custody exists, no hardware NV indexes were enrolled, and no independent host-boundary evidence exists. Keep the provider graph file absent until every one of the 43 roles has real, independently verified providers.

The existing read-only inventory's source-artifact mapping currently lists the original revocation model and codec; it should be refreshed separately to include the persistent store and controller source paths. Do not mark the role available or production eligible merely because those files now exist.

Separate domain warning: this `host.revocation.anti-rollback-anchor` role is not the proposed Execution & Budget Ledger anchor. The Ledger candidate roles in `EXECUTION_LEDGER_ANTI_ROLLBACK_ANCHOR_PROVIDER_CONTRACT_V0.1_CANDIDATE_2026-12-13.md` remain outside the 43-role inventory and unimplemented. No provider/receipt/namespace/TPM state is shared between the two domains.
