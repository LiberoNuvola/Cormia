# Windows Host Execution Bridge — source crosswalk and composition plan

- **Date:** 2026-12-19
- **Status:** implementation crosswalk / candidate; no Host Authority activation
- **Tracking:** [Cormia issue #7 — Windows host execution bridge](https://github.com/LiberoNuvola/Cormia/issues/7)
- **Reviewed branch:** `work/reconcile-exp-generalization-20261212` @ `7a6dad61e12e952c6290b85da17483ba79c2b0f4`
- **Related candidate:** PR [#6 — task-worktree read-only adapter](https://github.com/LiberoNuvola/Cormia/pull/6), head `d7f8d4a41c8acb8d7a9692434b27d0df8a9fc5c2`
- **Related provider branch:** PR [#5 — Colibrì ModelProvider integration](https://github.com/LiberoNuvola/Cormia/pull/5), head `e69031d35f641b58dc56f619d8165943bc9dfe08`

## 1. Decision

Do not add a generic remote shell or attach a self-hosted GitHub Actions runner to the public `LiberoNuvola/Cormia` repository.

The eventual local Windows execution component must be a Cormia-owned worker, operating only inside a verified project mandate and task worktree. It must reuse the existing Host Authority, Project Runtime, one Plan–Execute Capability Broker, Runtime Registry and Supervisor. It must not create a second authority service, Broker, Supervisor, task store or general-purpose storage daemon.

Until production Host Authority providers and the native service boundary are present and qualified, the operational fallback remains GitHub-hosted CI plus the existing local Cormia Manager only after its separate installation/inventory hold is cleared. This document does not approve installation, service registration, runner registration, live jobs or model startup.

## 2. Branch topology — avoid accidental integration

The relevant branches share merge base `adc884e9cac19d07e4f2bab984bfd9aae148a60c` (`work/exp-generalization-crosswalk`), but are separate lines:

| Branch | Head observed | Commits ahead of common base | Purpose |
| --- | --- | ---: | --- |
| `work/exp-generalization-crosswalk` | `adc884e9` | 0 | common base |
| `work/task-worktree-readonly-20261219` | `d7f8d4a4` | 23 | PR #6 read-only task-worktree Project Runtime |
| `work/colibri-model-provider-integration-20261218` | `e69031d3` | 50 | PR #5 provider-neutral ModelProvider / task-attempt Router |
| `work/reconcile-exp-generalization-20261212` | `7a6dad61` | 203 | Host Authority, route/revocation candidates and related reviews |

GitHub compare reports `work/reconcile-exp-generalization-20261212` as 203 commits ahead of, and 0 behind, the common base; PR #6's head is 23 commits ahead and 0 behind. The two heads are therefore diverged, not a linear stack. Do not merge, rebase, reset or cherry-pick either line as a shortcut. PR #5 and PR #6 remain separate draft reviews. Any later forward-integration branch must first define the exact parent/base and review overlapping files, especially host composition and documentation.

## 3. Existing components to reuse

| Component | Source and current boundary | Reuse contract |
| --- | --- | --- |
| Project Runtime + one Capability Broker | `runtime/core/project-runtime-registry.mjs`, existing Broker, Supervisor and `createProjectRuntime()` | Remain the only path from model plan to host-authorized operation. No second Broker. |
| Task-worktree read-only Project Runtime | PR #6: `runtime/host/task-worktree-project-runtime-composition.mjs`; `runtime/reference-worker/task-worktree-readonly-operation-adapters.mjs` | Candidate read-only `workspace.list` / `workspace.read`; task-bound Git worktree, exact path allowlists, bounded reads, revalidation and Broker composition. It does not expose writes, tests, shell or Git mutations. |
| Project mandate verifier | `runtime/reference-worker/local-autonomous-project-mandate-authority.mjs` | Implements the `verifyAndLoad` signature/claims/project-binding port using a host mandate store and key resolver. Its own contract explicitly excludes mandate creation, operator authentication/consent verification, revocation reconciliation and durable protected storage. It is not a complete Host Authority. |
| Pure project/task authorization | `runtime/reference-worker/local-autonomous-project-authority.mjs` | Reuse the claim validation, task-child derivation and operation policy logic. These functions do not authenticate the Windows peer or supply durable host trust by themselves. |
| Signed Task Route verifier | `runtime/host/signed-task-route-provider.mjs` | Reuse as a read-only route verifier. It resolves a host-stored signed route by `taskRef`; it does not verify the Task Manifest itself or create project authority. A route is routing metadata, not a capability grant. |
| Authenticated route issuer | `runtime/host/authenticated-task-route-issuer.mjs` | Reuse its ordering and admission checks: task admission, project binding, mandate, operator consent and revocation precede signing and catalog append. The current issuer is explicitly candidate-only / non-production-eligible. |
| Persistent route catalog | `runtime/host/persistent-task-route-catalog.mjs` | Reuse its record and API contract only. The current Node filesystem journal declares `testOnly=true` and `productionEligible=false`; it does not prove service-owned Windows ACLs, native handle safety, cross-process durability or anti-rollback. Do not activate it as the production route store. |
| Revocation candidate | `runtime/host/persistent-local-revocation-store.mjs`, `runtime/host/windows-tpm-nv-dual-index-anchor-controller.mjs`, `runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs` | Reuse domain contracts and tests. The store/controller are explicitly not production-eligible. Keep Host Authority revocation separate from the Execution & Budget Ledger anchor domain. |
| Windows identity / installation probes | `runtime/authority/windows/windows-process-principal-provider.mjs`, `windows-installation-scope-provider.mjs`, and `windows-host-authority-readonly-inventory-v0.1.mjs` | Read-only observations only. An authenticated OS process principal is not automatically an enrolled human operator or project authority; installation scope is not a trust anchor. |
| Host Authority preflight | `runtime/authority/host-authority-provider-preflight-v0.1.mjs` | Preserve all 43 required roles and the fail-closed evaluator. Its maximum clear outcome is `READY_FOR_INDEPENDENT_REVIEW`, not production authorization. |
| Provider selection | `runtime/host/model-task-execution-router.mjs` on provider-routing candidate lines | Keep model-provider selection separate from task-to-project routing and operation authority. No silent fallback; provider identity is fixed for an attempt. |

## 4. Important composition seam: synchronous policy vs fresh authorization

PR #6 requires `readPolicyProvider.resolveVerifiedReadPolicy({ taskRef })` to be synchronous. The read-only adapter invokes it in `validateInput()` during PLAN and again during EXECUTE, including inside the task path lock. An asynchronous Named Pipe call cannot be placed behind this synchronous port.

The safe division is:

1. The host resolves and verifies the Task Manifest, Project Mandate, project binding, consent and revocation state. It derives an immutable, task/manifest-bound **effective read-policy projection** by intersecting the requested operation/path set with the mandate, project policy and fixed host allowlist. That projection is supplied synchronously to PR #6's read-policy port. It is not model-supplied and cannot widen authority.
2. Fresh authorization remains a separate operation. The trusted Project Runtime session and existing Broker must obtain/validate the current authorization decision at the required PLAN/EXECUTE boundary; the adapter must receive a host-authenticated authorization context. The current authority decision must not be reduced to the cached path projection.
3. If the Windows Host Authority service is reached over a pipe, any asynchronous peer/session/operation authorization must happen through the trusted resolver/Broker execution path, before filesystem access. Do not hide asynchronous work inside `resolveVerifiedReadPolicy()` or relax the adapter's sync requirement to make an unqualified transport fit.
4. The path-policy projection, authorization result, lease, taskRef, manifest digest, projectRef and worktree binding must agree. Policy drift, stale task, expiry, revocation, lease loss or identity mismatch returns a typed deny/unavailable result.

This is an integration requirement, not a claim that the current PR #6 synthetic authority ports already meet the production Host Authority contract.

## 5. Route and authority are distinct

The verified Task Route binds a `taskRef` to a host-selected `projectRef`, manifest digest, installation scope and signed Project Binding receipt. It tells Cormia **where** the task is routed. The Project Mandate, consent, revocation, host policy and per-operation authorization decide **whether** it may execute. The model-provider Router decides **which pre-approved model binding** handles an attempt. None of these may substitute for another.

In particular:
- `resolveVerifiedTaskRoute({ taskRef })` is not a general task-authority or operation-authorization port.
- The model-task execution Router is not a Windows host worker or an IPC transport.
- A signed route receipt does not authorize file reads/writes, tests, Git, process control or network access.
- The model never chooses `projectRef`, repository root, worktree root, Windows path, authority provider, route, model profile or resource class.

## 6. Source provenance: what is present, and what remains unrecovered

The earlier source-gap scan needs a precise distinction between the **operator peer-capture qualification harness** and the **private Runtime/Host Authority peer-exit control channel**.

### 6.1 Source that is present in a retrievable GitHub commit

A standalone Windows operator peer-capture harness is retrievable at commit `6ebed3e8fef2ee80594367ab28ad289571ee7238`:

- [`tests/qualification/pa04-operator-peer-capture/Program.cs`](https://github.com/LiberoNuvola/Cormia/blob/6ebed3e8fef2ee80594367ab28ad289571ee7238/tests/qualification/pa04-operator-peer-capture/Program.cs) — blob `faae1a82bc85f3cd4a3986b9de261cc6535fe676`;
- [`OperatorPeerCapture.csproj`](https://github.com/LiberoNuvola/Cormia/blob/6ebed3e8fef2ee80594367ab28ad289571ee7238/tests/qualification/pa04-operator-peer-capture/OperatorPeerCapture.csproj);
- [`global.json`](https://github.com/LiberoNuvola/Cormia/blob/6ebed3e8fef2ee80594367ab28ad289571ee7238/tests/qualification/pa04-operator-peer-capture/global.json);
- [`pa04-operator-peer-capture.yml`](https://github.com/LiberoNuvola/Cormia/blob/6ebed3e8fef2ee80594367ab28ad289571ee7238/.github/workflows/pa04-operator-peer-capture.yml).

The workflow pins .NET SDK 10.0.405 and runs on `windows-latest`. The harness exercises a standalone child client and test Named Pipe server, captures OS-derived client PID and session, impersonated token SID / AuthenticationId / token session, process creation FILETIME and image path, retains a process handle and observes child exit after ACK. It also checks negative consent-eligibility policy cases. The source itself prints `ProductionEligible=false; no consent, enrollment, service or Runtime wiring.`

Notion records the corresponding hosted Windows run [#3 — PA-04 Operator Peer Capture](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368) as SUCCESS, with a successful cross-process pipe capture and six synthetic policy assertions. The runner supplied an ephemeral identity; this does not qualify an enrolled operator, a Cormia broker, Host Authority service identity, service DACL or production consent. This harness is useful reusable **operator identity test code**, but it is not the Host Authority Runtime pipe server or the private peer-exit monitor/control receiver.

### 6.2 Additional private peer-exit control-channel evidence recorded in Notion

The Notion Architecture Traceability Map records a separate candidate-only sequence on 15 December 2026:

- C# monitor/client with a retained Runtime process handle and a local control pipe separate from Runtime IPC;
- Node control receiver pinned to the expected Host Authority parent PID and a per-worker random 256-bit secret;
- event identity bound to process-incarnation / peer epoch, with stable event IDs and ACK only after session invalidation;
- peer-specific invalidation that expires the exited peer while preserving another active peer;
- peer-session binding / final authorization fence, and a Windows native writer guard after path/lock checks;
- lost-ACK/reconnect/duplicate replay test and worker-replacement/PID-mismatch test.

The Notion record contains artifact hashes, including C# monitor/client `1442D8755E3561FF1942E1CDC682AE8B4D3B21752608BCBD482366AB9195632E`, Node receiver `56BADAF6410D2C4CD2592DA44E300AFF05DC79EE9B7FC3AFC7A4EE89A8C999BE`, Node conformance worker `2298401E93EAF241345F35003E204F2A08098DBAB291577825A92B2C39638FE4`, PowerShell harness `DFFBBF14FC1FE433F08A9C3D44A7320AB10FA0AEBA11AE856D63B4BB74460D5A`, peer-binding module `4E7FB4890C2A3BA768CE9FB011716553161F5BCF8D2AE232953C039120E30AA7`, and peer-binding tests `884AA9E904BC5C78315E74E23CEE455BBB8B77DD77EA90B9790C91ACC8DF138E`.

The historical test records report 243/243 PASS for the peer-exit monitor/control regression, 240/240 PASS for the native writer guard regression, 243/243 PASS for lost-ACK/reconnect/duplicate replay, and 244/244 PASS for worker-restart/PID replacement rejection. These are **Notion-recorded historical candidate test results**, not a fresh rerun in this turn. The native writer test covered denial when peer exit was already observed before entering the synchronous N-API/C++ writer. It explicitly did **not** qualify peer exit occurring during that synchronous native commit.

Crucially, these Notion entries do not give a Git commit SHA or exact repository path for the private monitor/client, receiver, Node worker and peer-binding source. A recursive tree inspection of all nine currently listed Cormia branches did not find tracked source files for those components or the named Host Authority Runtime service/pipe server. The known Git commit `6ebed3e8...` contains the separate operator peer-capture harness above, not the private peer-exit channel. Source bytes and commit lineage for the latter therefore remain **unrecovered** from remote GitHub in this review. Their local/unpushed or otherwise stored source location is still unknown.

### 6.3 Transport-neutral Host Authority IPC v0.1 — exact source recovered from historical transcript

Three local candidate modules have now been recovered line-for-line from a saved 16 November PowerShell source-dump transcript, including the original SHA-256 values recorded by `Get-FileHash`:

- `runtime/authority/host-authority-ipc-contract-v0.1.mjs`: 183 lines, SHA-256 `47EB9014B85F0F2397F44C79DD4182F02018FA41C48B02A111BC9261B90F4892`;
- `runtime/authority/host-authority-ipc-dispatcher-v0.1.mjs`: 177 lines, SHA-256 `752C0126E5A966F2E7B0BB8767F1AFEE4DF6727B576710563D9D5F1FD9CC5029`;
- adjacent candidate `runtime/authority/windows/service-sid-candidate-v0.1.mjs`: 33 lines, SHA-256 `5C190C4AD05933F4E2DE9A6A672A4F77EF8CCB1D249BA451504A8F4923B8800F`.

These sources were previously untracked in the user's local checkout and were recovered from the historic source dump. They have now been restored and committed separately in [draft PR #9](https://github.com/LiberoNuvola/Cormia/pull/9), branch `work/host-authority-ipc-v0.1-recovery-20261219`. They are not merged into this documentation branch or the Host Authority base branch. The current local checkout/working-tree state is not live-verified.

The contract is transport-neutral, envelope validation only, and defines:
- 4-byte unsigned big-endian frame length + UTF-8 canonical JSON;
- a maximum 16 KiB frame payload;
- the exact request fields `schemaVersion`, `requestId`, `operation`, `payload`;
- four operations only: `authority.status.read`, `task.session.open`, `operation.authorize`, `task.session.close`;
- read-only capabilities `workspace.list/read/diff/verify`;
- no caller identity, mandate claims, manifest digest, signing key or arbitrary signing input in request payloads.

The dispatcher requires an injected `authenticatePeer(peerContext)` port and separate trusted host dependencies for session lifecycle and per-operation authorization. Its request-ID replay cache and session registry are bounded in-memory maps (4,096 requests / 256 sessions) and are lost on restart. The contract notes explicitly state that this is test scaffolding, not durable replay or session recovery. Its own comment says no production Windows transport is included.

This creates a concrete reusable **asynchronous authorization contract** for a future authenticated IPC adapter, but it does not replace PR #6's synchronous effective path-policy projection. The adapter boundary must retain both: a sync host-verified policy snapshot for PLAN validation and fresh authorization from the trusted Host Authority at the Broker execution boundary. Do not wire this dispatcher to production before durable replay/session recovery, OS-authenticated peer identity, protected service ACL/identity, production mandate/consent/revocation providers and independent evidence exist.

The transcript also records the 2026-11-16 test inventory: `tests/runtime/host-authority-ipc-contract-v0.1.test.mjs` (13,992 bytes), plus the frame/schema and Windows token proof tests. The original historical test source and schema bytes were not recovered in this pass. PR #9 adds a separately authored 35-test candidate suite; its hosted CI passed on Ubuntu 24.04 and Windows 2022. These are new candidate tests, not a byte-for-byte restoration of the 16 November test file.

### 6.4 Service SID pipe proof sources — partial recoverable source, not Runtime transport

The historical transcript `Testo incollato(20261116-071605).txt` contains the complete 588-line `scripts/windows-service-sid-pipe-native-server-v0.1.0.cs` source listing. A separate `prepare-cormia-minimal-pipe-proof-v0.3.0.ps1` attachment describes the exact transformations used to produce:
- `scripts/windows-service-sid-pipe-native-server-v0.3.0.cs`;
- `scripts/windows-service-sid-pipe-probe-service-v0.3.0.cs`;
- `scripts/probe-windows-service-sid-named-pipe-v0.3.0.ps1`.

The same preparation script contains the complete v0.3.0 probe service worker source and declares `PREPARED_NOT_EXECUTED` as its own output. The v0.3.0 artifacts appear in the 2026-12-06/19 local inventory as untracked. This is source-reconstruction evidence, not proof the outputs were recompiled or executed after preparation. These are temporary DACL/Service SID proof fixtures that create and remove a uniquely named disposable Windows service; they are not the Host Authority Runtime pipe or peer-exit control channel.

The v0.1.0 proof helper uses a fixed HELLO/ACK/DONE line protocol and a temporary `LocalService` identity; it is not the 16 KiB framed Host Authority IPC contract. Keep these layers distinct.

### 6.5 Exact remote paths still unrecovered

The following **native Host Authority service/Runtime integration files** are referenced by the Host Authority design notes but were not present in the queried remote Host Authority branch tree. This list excludes the transport-neutral IPC contract/dispatcher and Service SID candidate helper, which were separately restored in PR #9:

- `runtime/authority/windows/host-authority-composition.mjs` (described as the dispatcher shell in the design note);
- `runtime/authority/windows/host-authority-provider-composition.mjs` (the production provider graph is intentionally absent);
- `runtime/authority/windows/native/windows-host-authority-package-verifier-v0.1.cs`;
- `runtime/authority/windows/native/windows-host-authority-service-host-v0.1.cs`;
- `runtime/authority/windows/native/windows-named-pipe-peer-token-authenticator-v0.1.cs`;
- `runtime/authority/windows/native/windows-named-pipe-ipc-server-v0.1.cs`;
- `runtime/authority/windows/windows-native-host-authority-ipc-client-v0.1.mjs`;
- `runtime/authority/windows/windows-host-authority-project-session-provider-v0.1.mjs`;
- `runtime/authority/windows/windows-host-authority-workspace-write-adapter-v0.1.mjs`;
- `runtime/reference-worker/windows-native-git-task-worktree-write-adapter.mjs`.

These are not all the same component: the operator peer-capture harness, private peer-exit control channel, Host Authority Runtime pipe, and Remote Witness protocol have different purposes and trust boundaries. In particular, do not treat the Remote Witness protocol as the Runtime execution transport, and do not infer that the successful operator-capture harness proves a registered Host Authority service.

**Recovery rule:** preserve the historical Notion evidence and recover the exact original local source tree / bytes / hashes / test vectors before integrating the private channel. Do not reconstruct the C# / JS bridge from its summaries or treat evidence hashes alone as a source archive. No private control-channel source was copied into the current branch.

## 7. Host Authority gate — keep the BLOCKED result

The 43-role preflight is intentionally non-activating. The 2026-12-16 published evidence describes a local, dirty candidate checkout and classifies its observation as `observed-untrusted-candidate / not-authorized`: neither `CormiaHostAuthority` nor `CormiaRuntime` was registered; service identity, service ACL and package-integrity proof were missing; the protected provider-composition module was absent; the preflight returned `BLOCKED` with 304 blockers. That report counted 33 mapped / 10 unmapped source roles in that specific dirty local snapshot. Those counts are not a clean-checkout attestation or a live statement about the host today.

The separate source-map CI result (43 tests passing on the hosted Windows runner) proves the read-only collector and evaluator contracts only. It does not qualify the local PC, a production service, the native pipe, key custody, operator consent, provider identity or any role as production-eligible.

The documented ten unmapped roles in the 2026-12-16 observation were:
- `host.operator.consent`;
- `project.registration-verifier`;
- `project.consent.receipt-verifier`;
- `project.mandate.revocation`;
- `project.host-policy`;
- `immortal.gov29.canonical-replay`;
- `immortal.operation-decision-evidence`;
- `task.result-verifier`;
- `task.evidence-writer`;
- `resource.independent-lease-provider`.

Do not fill these roles with fixture providers or wrapper flags. A production provider graph remains absent until every required role has an independent, host-bound, identity-verified provider and qualifying evidence.

## 8. Required integration sequence

1. **Recover source of truth.** Locate the native Named Pipe/server, package verifier, peer authenticator, Host Authority service and Runtime-side client that are referenced in prior notes. Verify source hashes, tests, owner/revision and whether they are local-only. Reconcile Notion against actual Git paths.
2. **Freeze the typed Host Authority contract.** Define the exact peer identity/process binding, authenticated request envelope, frame limits, request IDs, replay/idempotency, timeout, cancellation, close/recovery and bounded response types. Keep route read-only to Runtime; keep route/catalog writer and signing keys inside Host Authority.
3. **Close the independent authority graph.** Resolve every provider role in the 43-role preflight, including operator identity/consent, mandate and Project Binding verification, PNC/GOV-29 operation decisions, revocation/anti-rollback, host policy, task manifest admission, result verification, evidence writing, resource lease, worktree/native operations and trusted package/service identity.
4. **Compose one project Runtime.** Adapt the production Host Authority session and current operation decisions to the existing trusted Project Resolver, Task Authority and Broker contracts. Reuse PR #6's Project Runtime/TaskWorktreeManager and read-only adapters; expose no second Broker. Preserve the synchronous policy projection and perform fresh asynchronous authorization at the trusted operation boundary.
5. **Add write/test profiles only after authorization and OS confinement.** The current PR #6 scope is read-only. Candidate create/replace/test adapters elsewhere in the branch are not activated merely by existing. Native path/handle safety, exact task-worktree scope, fixed test profiles, resource leases, no-network/container limits, revocation and cleanup/crash recovery need their own qualification.
6. **Add the local worker lifecycle.** Only after the Host Authority service and protected runtime are real, define a host-owned task intake/queue and worker lifecycle with expiry, cancellation, replay protection, durable task journal and independent evidence. Do not expose a generic inbound HTTP listener or arbitrary shell/PowerShell API. Prefer a local, authenticated typed IPC boundary; the worker should poll/consume a host-controlled task queue rather than become a public GitHub runner.
7. **Qualify models separately.** Use the host model Router for provider selection and fixed attempt identity. A direct Colibrì inference, Router inference, task-worktree read, project write/test, OS isolation and provider-neutral Granite/Colibrì selection are separate proof gates. Never infer one from another.

## 9. Acceptance evidence

A future implementation must provide separate evidence packets for:
- source provenance and native package/service identity;
- pipe ACL, actual peer token and process-image binding, replay and lifecycle behavior;
- all 43 provider roles, including independent trust anchors and operator-consent/revocation;
- signed route and manifest/mandate/Project Binding equality;
- Broker PLAN/EXECUTE authorization and policy/authority drift rejection;
- task-worktree root/path/reparse/handle race behavior on actual Windows;
- resource lease, fixed test profile, cancellation, crash recovery and cleanup;
- independent evidence write/read-back;
- live Colibrì and Granite provider qualification, without fallback;
- first autonomous task on a neutral repository, completed with verifiable source/test evidence.

Hosted CI, synthetic fixtures, local Windows qualification and live model execution must remain clearly separate.

## 10. Explicit non-actions and preserved boundaries

- No self-hosted runner is registered on public `LiberoNuvola/Cormia`.
- No private control-plane repository or remote job service is created by this document.
- No Windows service, pipe, DACL, package, installer, key, pin, operator enrollment, mandate, consent receipt or TPM NV index is installed/created/changed.
- No GitHub branch is merged, reset or rebased by this document.
- PR #5 and PR #6 remain separate and unmerged.
- No changes to IMMORTAL Plutus V3, Reveal semantics, PRE-RICH 500× economic logic or Arb Agent.
- The existing `tools/local-windows` package remains a development-checkout manager; its installation remains on HOLD until the host inventory/reuse review is completed.

**Conclusion:** the next code change should not be a new runner. It should be a source-reconciled, typed Host Authority ↔ existing Project Runtime integration, using the existing single Broker and preserving the 43-role fail-closed gate.


## 11. Recovered transport-neutral IPC candidate — separate PR #9

The earlier 16 November source dump has now supplied the exact historical source bodies for the IPC contract and transport-neutral dispatcher plus the Service SID candidate helper. These were restored in a deliberately separate code-recovery branch and draft PR:

- [PR #9 — Recover Host Authority IPC v0.1 candidate modules](https://github.com/LiberoNuvola/Cormia/pull/9)
- Branch: `work/host-authority-ipc-v0.1-recovery-20261219`
- Head after the test fix: `efd65d53a5b0f0b97fc01c509c551d0e9c492601`
- CI push [run #50529721209](https://github.com/LiberoNuvola/Cormia/actions/runs/50529721209): SUCCESS; PR [run #50529726530](https://github.com/LiberoNuvola/Cormia/actions/runs/50529726530): SUCCESS.
- Both Ubuntu 24.04 and Windows 2022 report 35/35 candidate tests passing, 0 failures and 0 skips.

PR #9 contains the historical transport-neutral envelope/dispatcher and SID candidate only; it does not restore the private peer-exit control channel or the production Windows service/pipe. Its dispatcher retains volatile memory-only replay/session maps and must remain candidate-only. No authority role changes availability or production eligibility; the 43-role preflight remains BLOCKED.

The separation is intentional: PR #8 remains a documentation crosswalk, PR #9 is the source-recovery/test candidate, and PR #5/#6 remain distinct. None is merged.
