# Cormia Attempt Coverage Verifier — gap assessment and implementation gate v0.1

- **Date:** 2026-12-31
- **Status:** architecture/gap assessment; no production verifier is implemented or authorized by this document.
- **Related change:** PR #15, `createProjectTaskRecoveryCoordinator()` host-only `attemptCoverageVerifier` port.
- **Decision:** retain fail-closed retry behavior until a concrete, independently qualified host provider exists.

## 1. Decision summary

PR #15 introduces a narrow host-only contract for an independent no-effect attempt verifier. This is a useful policy boundary, not a verifier implementation. The recovery coordinator validates the returned claim's project/task/manifest/attempt binding, `noUnaccountedEffects`, coverage digest and evidence reference. It does not authenticate the provider or establish that the provider observed every side-effecting execution boundary.

An empty Cormia filesystem Effect Journal plus a persisted `no_external_effects` checkpoint cannot prove that the current task attempt produced no external effects. The checkpoint may predate later work in the same attempt, and custom executors may have effects not represented by the filesystem and Docker journals.

**Until a production host provider can demonstrate complete attempt coverage, `safe_to_retry` must remain unavailable for empty-journal attempts.** The current optional port therefore remains unset in production composition and the coordinator rejects the retry.

## 2. Source audit — existing components and their limits

| Existing source | What it establishes | Why it is not the attempt verifier |
|---|---|---|
| `runtime/core/task-worktree-effect-journal.mjs` and `effectReceiptVerifier` | Digest-chained filesystem intent/outcome/reconciliation receipts, scoped by task/attempt/plan/step/path | Covers filesystem workspace effects only; cannot account for custom executors, remote calls or every process/service side effect. |
| `runtime/core/docker-task-execution-journal.mjs` and Docker recovery adapter | Docker execution intent, CLI/container lifecycle, quiescence and unknown-outcome classification | Covers Docker executions only. Quiescence does not establish semantic test success or absence of other effects. |
| `runtime/core/local-resource-provider.mjs` | In-process resource admission and a callback-scoped lease around a host-owned operation | Does not persist leases, enumerate every operation, enforce OS quotas, or provide a durable ledger of all effects. |
| `runtime/reference-worker/immortal-resource-provider-composition.mjs` | Adapts the existing IMMORTAL ResourceManager lifecycle to a Cormia Local Resource Provider | Preserves a callback-scoped lifecycle; it is not a task execution/result verifier or a cross-operation attempt ledger. |
| `runtime/reference-worker/local-autonomous-project-authority.mjs` | Binds and authorizes project/task operations against mandate and host policy | Authorizes operations; it does not verify that a task result satisfies a versioned acceptance predicate or that all side effects are accounted for. |
| `runtime/core/immortal-agent-task-store-v1-evidence-adapter.mjs` and `runtime/reference-worker/local-evidence-sidecar-probe.mjs` | Read-only access to selected evidence sidecars belonging to IMMORTAL Agent Task Store v1 | This is a different task store and task-reference namespace. It is not the Cormia Project Task Store, does not own its attempt lifecycle, and does not attest complete execution coverage. Keep the existing IMMORTAL task store read-only and separate. |
| `runtime/core/project-supervisor.mjs` | Schedules a host-owned task executor and validates the shape of its outcome/evidence references; fences in-process and Docker recovery | The outcome validator checks structure, not the truth or completeness of the evidence. A generic injected executor is not automatically a closed-world record of every possible external effect. |
| `runtime/host/task-worktree-project-runtime-composition.mjs` `effectReceiptVerifier` | Verifies applied filesystem effect receipts against the matching journal | Its scope is filesystem receipt verification, not whole-attempt coverage or task completion. |

The repository's `docs/operations/HOST_AUTHORITY_PROVIDER_GRAPH_CONTRACT_2026-12-13.md` explicitly lists task routing and task result verification among roles with enforcement contracts but no concrete trusted provider. Its current provider graph remains absent and non-production-eligible.

The non-normative `docs/architecture/CORMIA_WORK_COMPLETION_EVIDENCE_AND_MATERIOS_CERTIFICATION_v0.1.md` also states that the independent task-verifier service and end-to-end Work Completion Receipt path are not implemented. It distinguishes receipt integrity, execution provenance and outcome acceptance; none substitutes for the others.

## 3. What the current PR #15 port does — and does not do

The current port is intentionally host-only and is not exposed as a model-facing Broker operation. For an empty filesystem effect journal, the coordinator asks the supplied verifier to evaluate:

- project, task, manifest digest and current attempt;
- the current task snapshot and plan references;
- the empty filesystem effect set;
- Docker execution history, if the Docker journal is configured;
- task-store, filesystem-journal and Docker-journal revisions.

The returned proof must bind the same project/task/manifest/attempt, declare `noUnaccountedEffects: true`, include a SHA-256 `coverageDigest`, and provide an evidence reference. The coordinator rereads the journals before committing the recovery decision.

This validates the **shape and binding of a verifier response**. It does not make an arbitrary injected callback independent or trusted. Production eligibility must come from the protected host provider graph, not from a model-supplied object, task payload, checkpoint or self-asserted boolean.

## 4. Minimum production verifier prerequisites

Before implementing a concrete verifier, the host must supply an authoritative, complete inventory of every side-effect-capable action for one task attempt. At minimum the evidence model must cover:

1. **Attempt identity:** immutable project/task/manifest/attempt, worker/runtime identity, verified route, and the authority/mandate context active for the attempt.
2. **Execution closure:** a Supervisor-owned record of every executor invocation, plan, step, operation and child process admitted during the attempt, including custom executors and failures before/after dispatch.
3. **Side-effect ledgers:** a registered ledger or equivalent independently inspectable receipt for every side-effect boundary, including filesystem writes, Docker/container execution, Git/remote operations, network/service mutations and any future adapters that can mutate external state.
4. **Lease and revocation evidence:** exact resource lease identity, scope, issue/expiry/release/revocation state, and evidence that no operation remained active after the recovery fence was acquired.
5. **Coverage completeness:** evidence that all capabilities and executor paths available to the attempt were included, not merely that the known Effect and Docker journals are empty. Unregistered capability paths, missing records, unknown process outcomes, unreadable journals and incomplete snapshots must deny retry.
6. **Race-free snapshot:** a stable attempt closure marker plus revisions/tail digests for every participating journal, revalidated while the Supervisor and runtime fences remain held immediately before the Task Store compare-and-set.
7. **Independent acceptance of the verifier:** a fixed host-owned implementation/profile, versioned policy, protected source/package identity, production eligibility, and an evidence record that can be independently re-read. The verifier must not be selected or supplied by the worker/model whose work it evaluates.

An event ledger is not complete merely because the Supervisor records that a task started and ended. The executor boundary must be closed: every permitted side-effecting operation must pass through a host-owned adapter that records its intent and terminal/uncertain result. A generic callback with unrestricted side effects cannot support a proof of absence.

## 5. Separate retry safety from semantic completion

- `safe_to_retry` requires proof that every effect in the interrupted attempt is either absent or safely reconciled, that no action remains in flight, and that replaying the complete task will not duplicate an unresolved external effect.
- `confirmed_complete` requires a task-specific, versioned acceptance predicate and an independent result verifier bound to the exact inputs, plans, outputs and evidence. Docker quiescence or a closed execution journal is not a test-success receipt.
- `blocked` remains the conservative decision when the execution outcome is unknown, an evidence source is unavailable, an action is outside the registered coverage model, or a verifier is not production-qualified.

The Work Completion Evidence proposal's R2 distinction is relevant: a test-report hash alone does not establish that the declared tests were actually run against the bound source/input/output or that the acceptance predicate passed. The verifier profile must state its operator, independence and collusion assumptions.

## 6. Implementation sequence

1. Add an attempt-activity journal owned by the Supervisor/host, or adopt an already-existing equivalent after source audit. Bind its records to the Cormia Task Store attempt and append-only execution history.
2. Inventory every side-effect-capable executor/adapter and route it through a host-owned recording boundary. Reject production registration of an executor whose effect surface is not declared and covered.
3. Integrate the existing filesystem and Docker journals as typed ledgers within that coverage model; do not duplicate or replace them.
4. Add explicit closure and fence semantics so the verifier can prove no worker, child process, container or admitted mutation remains active while snapshots are evaluated.
5. Implement a deterministic verifier for one bounded task class first (for example a local, read-only or reproducible test profile). Specify the acceptance predicate and negative/adversarial vectors before generalizing.
6. Construct the verifier only inside the protected Host Authority provider graph after provider identity, package integrity, mandate, consent, revocation and host-context checks are production-qualified.
7. Qualify bypass attempts, missing/late receipts, duplicate effects, unknown Docker outcomes, expired/revoked leases, custom executor escape paths, snapshot races, journal corruption and restart between every intent/receipt boundary.
8. Only then enable the host `attemptCoverageVerifier` port for that exact workload profile. Keep unsupported task classes blocked.

## 7. Explicit non-decisions

- Do not reuse IMMORTAL Agent Task Store v1 sidecars as Cormia Project Task Store recovery evidence.
- Do not treat mandate authorization, Resource Provider lease callbacks, journal emptiness, Docker quiescence, a worker signature, an evidence hash or a model response as proof of no external effects.
- Do not create a generic verifier that simply echoes `noUnaccountedEffects: true` or computes a digest over incomplete inputs.
- Do not enable automatic retry or `confirmed_complete` for arbitrary custom executors until the execution boundary is closed and the appropriate verifier is independently qualified.
- Do not change IMMORTAL task-store ownership, enable Host Authority, merge PR #15, or move this work to `integration` as part of this gap assessment.

## 8. Current gate

**Status: BLOCKED — no production attempt-coverage verifier source exists in the audited Cormia repository.** PR #15's interface is a fail-closed integration seam only. Empty-journal retry remains denied by default; task-completion verification remains a separate missing provider. The next implementation should begin with a Supervisor-owned complete attempt activity ledger and a closed executor capability surface, not by filling the verifier port with a synthetic implementation.