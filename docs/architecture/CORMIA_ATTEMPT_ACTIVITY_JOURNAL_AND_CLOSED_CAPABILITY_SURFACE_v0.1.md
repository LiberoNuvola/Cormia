# Cormia Attempt Activity Journal and Closed Capability Surface v0.1

**Status:** Gates B1–B4 are implemented and C-06 qualified in the PR #15 candidate. Gate B5 now has bounded append-failure, capacity/concurrency/idempotency and Task Store–Activity Journal restart contracts C-06 qualified. Exhaustive process-kill-at-every-append/fsync-boundary tests and comprehensive adapter-journal cross-checks remain unestablished; capability closure and verifier authority are also still open.  
**Reviewed source baseline:** PR #15 code/test head `70c85747f4c7b15005bc6348b6998b9d277c7068` (Broker lifecycle instrumentation at `1b083982447dbe6628f2d6e7e3c60c42419462a6`, per-plan activity namespace and retired-plan reuse regression at this head; B4 qualification runs are push `#52963762887` and pull_request `#52963768239`).  
**Scope:** Cormia Project Supervisor, Project Runtime Registry, Plan–Execute Broker, task-worktree adapters, Docker test runner and host model-task composition.

## 1. Decision

Cormia needs two separate properties before a host verifier may conclude that an interrupted attempt is safe to retry:

1. **Attempt activity completeness:** every admitted operation that can mutate state, launch a process, invoke an external service or disclose task data is represented by durable host evidence tied to the exact `projectRef`, `taskRef`, `manifestDigest` and `attempt`.
2. **Closed capability surface:** the executing worker cannot perform relevant I/O through an unobserved route outside the registered host capabilities.

An append-only journal can establish what passed through its recording boundary. It cannot prove that the recording boundary was exhaustive. A journal without a closed execution boundary is therefore insufficient for a negative claim such as “this attempt caused no external effects”.

The current implementation has useful, qualified slices for filesystem writes and Docker test execution and now has a standalone Gate B1 Attempt Activity Journal candidate. It does not yet establish whole-attempt completeness or a closed capability surface. The `attemptCoverageVerifier`, `planCoverageVerifier` and `taskCompletionVerifier` ports remain interfaces only. They must stay unconfigured by default; retry and completion decisions remain fail-closed.

## 2. Source-grounded current capability map

The following findings refer to the reviewed PR #15 source snapshot. They distinguish actual wiring from authority vocabulary and from optional injected ports.

| Boundary | Current source and behavior | Coverage assessment |
|---|---|---|
| Supervisor task execution | `project-supervisor.mjs` requires a callable `taskExecutor.executeTask`, constructs a runner context with plan, execute, checkpoint and plan-retirement methods, and invokes the executor. After the durable Task Store claim it appends `attempt_opened` before calling the executor; interruption and terminal outcomes are followed by the corresponding attempt lifecycle records. | **B3 qualifies only the Supervisor attempt boundary.** It does not record individual Broker invocations, prove what an opaque executor does internally, or establish capability closure. |
| Runtime Registry | `project-runtime-registry.mjs` validates the task/plan binding, fences active task operations and invokes `runtime.executePlan`. Its active-operation tracking is in-process state. | Useful concurrency/recovery fence, not a durable activity ledger. |
| Plan–Execute Broker | `plan-execute-capability-broker.mjs` validates a host-owned adapter registry, revalidates authority and any resource lease immediately before dispatch, and calls each adapter's `execute` function. With the host Attempt Activity Journal configured, it appends a stable per-step `capability_invocation_intended` record before adapter entry, `capability_invocation_dispatched` after control enters adapter code, then `capability_invocation_settled` and an explicit `activity_reconciled` record with effect disposition `unknown`. | **B4 qualifies the Broker dispatch boundary only.** It records invocation order and observed return/throw, not the actual effects of opaque adapter code or the completeness of all ambient I/O. |
| Workspace file effects | `task-worktree-effect-journal.mjs` hash-chains intents and observations for `workspace.create` and `workspace.replace`. | Valuable file-level evidence, not a complete filesystem activity inventory. |
| Workspace parent directories | The current PR #15 candidate preflights the existing parent chain without mutation and rejects an already-existing target before appending an intent. If parents are missing, an effect journal is mandatory; the composite `workspace.create` intent is appended before `resolveParentDirectory(... createParents: true ...)` may perform `mkdir`. | **Gate A code path is corrected and tested:** no parent `mkdir` occurs before the intent. The intent is operation-level, not a separate receipt for each directory; an interrupted create may leave a parent directory behind while the file remains absent. Its `safe_to_retry` classification concerns the file operation and is not proof of no effects. |
| Docker test execution | `task-worktree-test-operation-adapter.mjs` requires a project-bound Docker journal and records execution intent, CLI start request, process-start evidence, terminal/reconciliation observations and container removal through the runner lifecycle. | Strong, bounded coverage for the reviewed Docker runner path. It does not automatically cover an opaque injected `testRunner` unless that port obeys the same contract for every process and Docker action. |
| Task worktree provisioning | `git-task-worktree-manager.mjs` creates host directories and invokes fixed Git commands such as `git worktree add --detach`; it also has task-worktree removal lifecycle operations. | Host provisioning/lifecycle effects are outside the file-effect journal. They must either remain strictly outside the attempt interval and have their own lifecycle evidence, or be brought under the activity boundary when invoked during an attempt. |
| Model provider routing | `model-task-execution-router.mjs` persists and reads back the provider-selection decision before it delegates to the selected task executor. The record includes privacy and data-egress profile references. | Provider-selection evidence is not a record of each inference request, its egress destination or its completion. Data disclosure is a separate effect class from local workspace mutation and must not disappear inside a generic “no effects” label. |
| Optional host ports | Host composition accepts/injects ports such as `taskExecutor`, `testRunner`, `resourceProvider`, model providers and result verifiers. Their interfaces constrain shape, not transitive behavior. | Each port needs a declared capability/effect contract and an instrumented execution boundary before its effects can be included in a completeness claim. |

### Primary source anchors

- [Project Supervisor attempt lifecycle and Task Store reconciliation](https://github.com/LiberoNuvola/Cormia/blob/34d5beb0b99982025d42d0765e38cbf93155ffc2/runtime/core/project-supervisor.mjs) and [B3 lifecycle/failure/restart tests](https://github.com/LiberoNuvola/Cormia/blob/1630f85973b55e7020091ac5dccef53efcff9142/runtime/core/project-supervisor.test.mjs).
- [Broker invocation lifecycle instrumentation](https://github.com/LiberoNuvola/Cormia/blob/70c85747f4c7b15005bc6348b6998b9d277c7068/runtime/core/plan-execute-capability-broker.mjs) and [B4 intent/dispatch/settlement/failure/idempotency tests](https://github.com/LiberoNuvola/Cormia/blob/70c85747f4c7b15005bc6348b6998b9d277c7068/runtime/core/plan-execute-capability-broker.test.mjs).
- [Runtime Registry execution dispatch](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/core/project-runtime-registry.mjs#L493-L553).
- [Broker adapter dispatch boundary](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/core/plan-execute-capability-broker.mjs#L680-L730).
- [Filesystem parent-directory helper](https://github.com/LiberoNuvola/Cormia/blob/bda646ec1222e5570d85c4db3eadb75227eefc4e/runtime/reference-worker/task-worktree-workspace-operation-adapters.mjs#L123-L169) and [the preflight, write-ahead intent and subsequent parent creation order](https://github.com/LiberoNuvola/Cormia/blob/bda646ec1222e5570d85c4db3eadb75227eefc4e/runtime/reference-worker/task-worktree-workspace-operation-adapters.mjs#L663-L760).
- [File journal event types and supported mutation operations](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/core/task-worktree-effect-journal.mjs#L105-L160).
- [Docker journal admission and start lifecycle](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/reference-worker/task-worktree-test-operation-adapter.mjs#L265-L289) and [Docker execution start](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/reference-worker/task-worktree-test-operation-adapter.mjs#L393-L457).
- [Host Git worktree creation](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/reference-worker/git-task-worktree-manager.mjs#L461-L486).
- [Model selection evidence and delegated executor](https://github.com/LiberoNuvola/Cormia/blob/17c2f4f2ddea893ca50a19870f4b47018c9af3ca/runtime/host/model-task-execution-router.mjs#L400-L444).

The operation names allowed by an authority/mandate schema must not be interpreted as proof that an adapter is registered or that an operation was executed. Only the immutable operation registry for the actual runtime composition can define the available broker surface.

## 3. Proposed Attempt Activity Journal contract

Candidate contract identifier:

`cormia.task-attempt-activity-journal/0.1`

The journal is host-owned, project-bound, append-only and durable. It supplements rather than replaces the Project Task Store, Task Worktree Effect Journal or Docker Task Execution Journal.

### 3.1 Event envelope

Each event should carry a strict, versioned data envelope with at least:

- `schemaVersion`, `recordType`, `eventType`, `eventId`, monotonic `sequence`;
- `projectRef`, `taskRef`, `manifestDigest`, `attempt`;
- `executorArtifactDigest`, `capabilityCatalogDigest`, `actorRef`;
- `activityRef`, optional `parentActivityRef`, and optional `planRef`, `planDigest`, `stepRef`;
- `capabilityRef`, `operation`, `effectClass`, optional `resourceRef` and `leaseRef`;
- `occurredAt`, `reasonCode`, `evidenceRef`;
- `previousEventDigest` and `recordDigest`.

Only bounded identifiers, classified metadata and content digests belong in the journal. Do not persist bearer credentials, raw private prompts, secrets or unrestricted command output.

The journal should expose a snapshot containing the exact revision, tail digest, event count and outstanding activities. Readers must validate the complete sequence and digest chain, not merely trust a returned list.

### 3.2 Minimum event vocabulary

| Event | Required meaning |
|---|---|
| `attempt_opened` | Host records the claimed attempt, manifest identity, executor artifact digest and sealed capability-catalog digest before task execution begins. |
| `capability_invocation_intended` | Write-ahead record for one Broker step before invoking its adapter. |
| `capability_invocation_dispatched` | Host confirms control crossed into the adapter boundary. This is not a success receipt. |
| `effect_intended` | Adapter-specific write-ahead record immediately before a mutating operation or irreversible external request. |
| `process_start_requested` / `process_started` | Host records a process-launch request and, separately, the observed process identity. |
| `external_request_started` / `external_request_settled` | Records a network/provider boundary, data-egress profile, endpoint/provider identity and request/response digests. |
| `effect_observed` | Host records a post-operation observation or a typed terminal result from the responsible adapter. |
| `activity_reconciled` | Host records the result of recovery for one previously open activity, with adapter-specific evidence. |
| `attempt_interrupted` | Supervisor records interruption without implying that effects are absent. |
| `attempt_quiescence_observed` | Host records that all known child processes, containers and admitted adapter operations have drained under a held recovery fence. |
| `attempt_closed` | Supervisor closes the attempt only after the outcome and activity snapshot have been reconciled. It is not itself a safe-to-retry verdict. |

Every admitted activity must have a stable identity and either a verified terminal record or remain explicitly open/unknown. A missing terminal event must never be treated as evidence that the effect did not happen.

### 3.3 Write-ahead and capacity invariants

1. Reserve sufficient journal capacity for required terminal/reconciliation records before admitting a new activity.
2. Persist the intent before the first side effect in that activity, including parent-directory creation, process spawn, remote mutation or other preparatory writes.
3. Revalidate authorization and any resource lease immediately before dispatch.
4. Persist the observation/terminal event after dispatch. If the operation may have crossed the boundary but its outcome cannot be established, leave it unknown and block retry.
5. Preserve idempotency identity across duplicate requests; never replace the first durable evidence with a later, weaker observation.
6. Keep the current filesystem and Docker journals as adapter-specific evidence sources; reference their event identities and snapshots instead of flattening away their semantics.
7. Snapshot all participating journals while the task execution fence is held. Re-read revisions/tail digests immediately before the Task Store recovery commit; any change invalidates the proposed decision.

## 4. Closed capability surface requirements

A journal can only support a completeness claim if the executing component cannot bypass its recording boundary.

The qualified executor profile must provide:

- an immutable, host-generated capability manifest listing every capability ID, adapter version, effect class and recovery contract;
- a digest of that manifest bound into `attempt_opened` and every relevant adapter invocation;
- one host-owned dispatch gateway through which all task capabilities pass;
- no unmediated filesystem writes, process creation, Docker daemon access or network access from the constrained task executor;
- host-controlled IPC for journal writes and capability dispatch; the worker cannot author its own `no_effects`, `quiescent` or `safe_to_retry` assertions;
- a defined process/container/network policy and evidence that the policy was active for the whole attempt;
- explicit contracts for injected ports. An opaque `testRunner`, `resourceProvider`, `resultVerifier` or `taskExecutor` cannot be counted as covered merely because it has the expected methods;
- fail-closed behavior when a capability is unknown, added, replaced, dynamically loaded, or not included in the sealed catalog.

A host-owned JavaScript callback is a trust assumption, not by itself a sandbox. If the executor retains ambient Node.js filesystem, child-process or network capabilities, Cormia must either qualify and attest that entire trusted code/dependency boundary or move task execution behind an OS-enforced process boundary with broker-only IPC. A Worker thread or a function-shape/type check is not sufficient evidence of operating-system capability isolation.

### Effect classes must remain distinct

At minimum, classify:

- **workspace mutation:** file and directory create/replace/remove operations;
- **process/container execution:** all child processes, Docker CLI calls and container lifecycle;
- **remote mutation:** Git pushes, pull-request operations, service writes and future external actions;
- **data egress:** model inference or other requests that disclose task content to a provider;
- **read/observation:** workspace reads, status checks, health probes and snapshots;
- **host lifecycle/evidence writes:** worktree provisioning, journal appends and evidence-store writes.

Data egress is not equivalent to a local filesystem mutation, but it is still an externally relevant event. A retry-safety decision and a task-completion decision must not erase or conflate these classes.

## 5. Recovery verifier decision rules

The independent verifier may return a positive no-effect/retry-safety result only if all of the following hold:

1. The executor and capability-catalog digests match a currently qualified profile for this exact task class.
2. The closed-world capability boundary was active for the complete attempt; no unknown or bypass path is possible under that profile.
3. The attempt journal is complete, hash-chain valid and contains no unclosed activity.
4. Every adapter-specific journal is complete and its pending state has been reconciled. In particular, filesystem and Docker evidence must be included, not inferred from the activity journal alone.
5. Every process/container is proven quiescent; ambiguous starts, missing process identity, unknown exit or incomplete cleanup remain blocked.
6. The Task Store, activity journal and adapter journal snapshots remain unchanged between verification and the fenced recovery commit.
7. The verifier itself is host-owned, independent of the worker/executor, and bound to the exact project and attempt.

The verifier must return **unknown/blocked** on journal corruption, missing sequence, capacity exhaustion, stale digest, incomplete catalog, opaque adapter, unresolved activity, unverified cleanup, lost lease during a possible dispatch, or snapshot race.

Do not accept an executor-supplied boolean such as `noUnaccountedEffects` as proof. Do not infer semantic completion from Docker quiescence, a process exit code, a test-report hash or an empty filesystem journal. Task completion remains a separate proof obligation.

## 6. Implementation sequence and gates

### Gate A — close the known filesystem blind spot

**Implemented in PR #15 candidate (not yet a production-wide completeness proof).** The `workspace.create` path now:

1. resolves the parent chain with `createParents: false` and checks whether the target already exists;
2. rejects a missing-parent create when no project-bound effect journal is configured;
3. appends the existing composite `workspace.create` intent before allowing any missing-parent `mkdir`;
4. keeps the same effect identity alive through the post-write byte observation and terminal receipt.

The tests cover intent-before-parent-creation ordering, rejection of unjournaled implicit parent creation, rejection of an already-existing target without a spurious intent, and interruption after a parent directory has been created but before the file is opened. In the interruption case the intent remains pending; host reconciliation observes the missing file and records `safe_to_retry`, leaves the parent directory in place, and does not execute a retry. **`safe_to_retry` here means the file operation can be safely attempted again; it does not mean the attempt had no filesystem effect.**

The existing journal event remains a composite file-operation receipt, not a directory-by-directory ownership ledger. The Gate A fix establishes write-ahead coverage for the parent `mkdir` sequence in this adapter; it does not prove that every possible filesystem writer in the process is mediated, nor that non-cooperating host actors cannot race the operation. Closed capability and whole-attempt evidence gates remain mandatory.

### Gate B — instrument Supervisor and Broker boundaries

**Source audit on the PR #15 follow-up branch (2026-12-31).**

The source confirms two distinct recording boundaries:

1. **Supervisor attempt boundary —** `project-supervisor.mjs` claims the task through the durable Task Store and then calls the fixed `taskExecutor.executeTask(runnerContext)`. Gate B3 now appends `attempt_opened` after claim and before executor invocation; for executor interruption it appends the Task Store interruption first, then `attempt_interrupted` and `attempt_closed`; for completed/failed/blocked outcomes it persists the Task Store transition first and closes the activity attempt from that exact event.
2. **Broker adapter boundary —** `plan-execute-capability-broker.mjs` validates the plan, revalidates the task projection and authorization, checks the resource lease immediately before dispatch, increments `dispatchedStepCount`, and calls `step.adapter.execute(...)`. The counter and Broker plan state are process-local; there is no durable write-ahead invocation record or terminal activity receipt.

The Runtime Registry's `activeTaskOperations` map and task-recovery fence are also in-process coordination state, not a durable activity ledger. The Project Task Store is deliberately separate: its event schema and reducer accept task lifecycle transitions (claim, checkpoint, interrupt, completion, failure, block and recovery), not arbitrary adapter activity. Do not widen that event vocabulary or use Task Store revisions as a substitute for per-invocation receipts.

**Attempt-binding prerequisite implemented in this branch.** The Supervisor already passed `task.attempt` to `prepareTaskPlan`, but previously omitted it from `executeTaskPlan`. The Supervisor now passes the same attempt on execution, and the Runtime Registry accepts that optional field and rejects an execution request when it differs from the attempt stored in the prepared plan binding. Tests assert propagation and prove that a plan prepared for attempt 1 is not dispatched when invoked as attempt 2. This binds the plan-execution request to the Supervisor's current attempt; it does **not** create durable activity evidence.

**B1 durable journal candidate implemented (not yet wired).** The new `runtime/core/task-attempt-activity-journal.mjs` exports `createTaskAttemptActivityJournal` with contract `cormia.task-attempt-activity-journal/0.1`. It is project-bound NDJSON with a monotonic sequence, globally unique event IDs, a SHA-256 previous-event chain, strict replay validation, a host lock with inode-checked cleanup, append+file sync, symlink rejection and fail-closed handling of torn tails or invalid UTF-8. A read snapshot exposes the revision, event count, tail digest, attempts and outstanding activities. This establishes integrity of records admitted through this store; it does not prove the journal is the only path through which effects can occur.

The implemented event subset is `attempt_opened`, `attempt_interrupted`, `attempt_closed`, `capability_invocation_intended`, `capability_invocation_dispatched`, `capability_invocation_settled` and `activity_reconciled`. The open event records the executor and capability-catalog digests as nullable fields; the present host composition cannot yet supply qualified values, so `null` is explicit absence, not a trust assertion. Invocation intents bind activity/parent identity, plan and step, capability, operation, effect class, resource and lease references. Settlement records only `returned` or `threw`; it does not imply absence of effects. Reconciliation records dispatch status, effect disposition (`no_effect_observed`, `effect_observed` or `unknown`) and bounded evidence references. Non-unknown effect dispositions require evidence.

Each append syncs the journal file handle. When the file is first created, parent-directory sync is best-effort on supported non-Windows filesystems and is skipped on Windows. Therefore this B1 candidate does not claim power-loss, kernel-crash or filesystem-corruption durability; its intended recovery boundary is worker/process interruption while the host OS and filesystem remain available.

The journal reserves two future attempt lifecycle slots when an attempt opens (interruption and close), and three invocation lifecycle slots when an activity intent is admitted (dispatch, settlement and reconciliation). Dispatch and settlement consume their reservations; reconciliation releases the remaining activity reservation. Attempt closure is rejected while any activity remains unreconciled. If reconciliation asserts `dispatched` or `not_dispatched` without an existing dispatch/settlement receipt, it must carry independent evidence. The snapshot separately counts activities whose effect disposition remains `unknown`, even after a reconciliation record exists. An `unknown` effect disposition may be explicitly recorded and the attempt closed after a durable Task Store outcome is referenced, but this is not a no-effect verdict and cannot qualify retry. Repeated identical operations are idempotent; mismatched reuse of an attempt or activity identity is rejected.

The independent test file `runtime/core/task-attempt-activity-journal.test.mjs` covers lifecycle and restart replay, interruption with unresolved dispatch, intent-only recovery, strict identity, duplicate handling, capacity reservations, concurrent appenders, digest tampering, and torn-tail rejection. The C-06 workflow has been updated to run these tests on Linux and Windows and trigger on either journal source/test file.

**B2 shared wiring implemented and C-06 qualified on code/test commit `a12b16522a8d3eff8b8929a3c70ed3d25b9affc8`.** The host now supplies one project-bound journal to `createTaskWorktreeProjectRuntimeComposition`. That factory passes the exact instance to `createProjectRuntime`, which forwards it to the internal Plan–Execute Broker and carries back the Broker-bound reference on the host-only Project Runtime object. The Broker accepts only the expected contract and method surface; Project Runtime additionally verifies the journal's `projectRef`.

The outer `createLocalProjectApplicationComposition` resolves the instance from the Project Runtime, rejects a separately declared but different instance, and binds it to the matching Project Task Store registration by `projectRef`. `createProjectRuntimeRegistry.matchesAttemptActivityJournal(projectRef, journal)` exposes an identity comparison only; it does not return the journal. During Supervisor construction, the Supervisor validates the full project-bound port and requires that identity check to succeed. A configured journal cannot be omitted on either side, substituted with another same-project instance, or bound to another project.

The journal remains host-only: it is not placed in the runner context, model proposal, adapter input or model-facing operation registry. B2 establishes the same project-bound reference across the Broker and Supervisor composition. B2 by itself did not invoke journal methods; B3 now uses that exact Supervisor-side reference for task-attempt lifecycle events. Broker invocation methods remain unused until B4.

C-06 qualification on the B2 code/test head:
- pull_request run [#52958079415](https://github.com/LiberoNuvola/Cormia/actions/runs/52958079415): **4/4 jobs passed**.
- push run [#52958070255](https://github.com/LiberoNuvola/Cormia/actions/runs/52958070255): **4/4 jobs passed**.
- Linux contracts: **189/189 passed**, 0 failed, 0 skipped.
- Windows contracts: **189/189 passed**, 0 failed, 0 skipped.
- Ubuntu real Docker + Supervisor crash/restart: **PASS**.
- Native Windows Docker + Supervisor crash/restart: **PASS**.


**B3 Supervisor attempt lifecycle implemented and C-06 qualified on head `1630f85973b55e7020091ac5dccef53efcff9142` (Supervisor code commit `34d5beb0b99982025d42d0765e38cbf93155ffc2`).**

The Supervisor now implements the following ordering:

1. The Task Store claim is durably committed first.
2. The Supervisor appends `attempt_opened` with the exact task, manifest, attempt and worker identity before invoking `taskExecutor.executeTask`. Executor and capability-catalog digests are written as explicit `null` because the current host composition still has no qualified values.
3. If the open append fails, the executor is not invoked. The Task Store claim remains `running` and recoverable; startup can move it to `recovery_required`, but it does not fabricate an `attempt_opened` record or automatically requeue it.
4. If the executor throws, the Supervisor commits the Task Store `task_interrupted` transition first. It then records `attempt_interrupted` and closes the attempt against that same persisted Task Store event.
5. If the executor returns completed, failed or blocked, the corresponding Task Store outcome is persisted first; only then does the Supervisor append `attempt_closed`.
6. The close record copies the source Task Store event's `sequence` and `recordDigest`. It does not substitute a snapshot revision, recompute a digest or infer the outcome from a runner response.
7. If the Task Store outcome is durable but `attempt_closed` cannot be appended, the Supervisor raises `PROJECT_SUPERVISOR_ATTEMPT_ACTIVITY_CLOSE_FAILED`; it does not report a successful close. Startup recovery enumerates open Activity Journal attempts and reconciles them only from the exact matching Task Store event history. Missing task/manifest/attempt identity or missing outcome history fails closed.
8. If the `attempt_interrupted` append fails after the Task Store interruption, the attempt remains open. Startup can append the missing interruption receipt and close it from the persisted Task Store event. If the `attempt_opened` append never persisted, startup leaves the missing activity record missing rather than inventing it.

The six new Supervisor tests cover exact claim/open/executor/outcome/close ordering; failed and blocked outcomes; interruption ordering; opening append failure; interruption append failure followed by restart reconciliation; and close append failure after a durable Task Store outcome followed by restart reconciliation. The host-composition integration test uses a synthetic Project Runtime adapter, so it asserts the shared journal binding and Supervisor lifecycle only; it does not pretend to execute the real Broker. The dedicated Broker tests exercise the actual adapter dispatch and journal event ordering.

C-06 qualification on B3 head:
- pull_request run [#52961018248](https://github.com/LiberoNuvola/Cormia/actions/runs/52961018248): **4/4 jobs passed**.
- push run [#52961009386](https://github.com/LiberoNuvola/Cormia/actions/runs/52961009386): **4/4 jobs passed**.
- Linux contracts: **195/195 passed**, 0 failed.
- Windows contracts: **195/195 passed**, 0 failed, 0 skipped.
- Ubuntu real Docker + Supervisor crash/restart: **PASS**.
- Native Windows Docker + Supervisor crash/restart: **PASS**.

B3 is attempt-lifecycle evidence at the Supervisor boundary only. The nullable executor/capability digests do not establish an identified executor artifact or sealed capability catalogue. No Broker invocation events, per-adapter effect proof, no-effect determination, automatic retry or completion verifier are enabled by B3.

**B4 Broker invocation lifecycle implemented and C-06 qualified on code/test head `70c85747f4c7b15005bc6348b6998b9d277c7068`.** Broker implementation began in `1b083982447dbe6628f2d6e7e3c60c42419462a6`; the final head also namespaces activity IDs per plan admission and tests retired-plan reference reuse.

The Broker now records each step at its actual adapter boundary:

1. A host-maintained effect-class map classifies supported operation identifiers. The current map is: `workspace.list/read/diff/verify` → `read_observation`; `workspace.create/replace/patch` → `workspace_mutation`; `workspace.test/build` → `process_container_execution`; `git.branch.create` and `git.commit.local` → `workspace_mutation`; `git.push.feature-branch`, `github.pull-request.create` and `github.pull-request.update` → `remote_mutation`. Unmapped operations fail closed during PLAN when the Activity Journal is configured; the effect class is never accepted from model/task input.
2. Journal-enabled execution requires a persisted Supervisor attempt number. A plan without that binding is blocked before any adapter is entered.
3. After the last task-authority revalidation, final operation authorization and active-lease assertion, the Broker appends `capability_invocation_intended`. The event binds task/manifest/attempt identity, plan reference/digest, step, operation, host capability reference, effect class, resource offer and active lease reference when present.
4. The Broker derives `activityRef` from a per-plan-admission random namespace plus `planRef` and `stepRef`. This keeps references unique even if a host-supplied plan-reference generator reuses a retired `planRef`; the activity reference is stable across the invocation's subsequent dispatched/settled/reconciled events.
5. Only after the intent append succeeds does the Broker call `step.adapter.execute`. It then appends `capability_invocation_dispatched` after control has entered adapter code. The adapter Promise rejection handler is attached immediately, so a fast rejection is observed while the dispatched receipt is being written.
6. Once the adapter returns or throws, the Broker appends `capability_invocation_settled`: `returned` carries the digest of the bounded JSON result; `threw` carries a null result digest. This is an observation of the invocation boundary, not proof that the operation had no effect or completed semantically.
7. The Broker follows settlement with `activity_reconciled`, setting `dispatchStatus: dispatched` and `effectDisposition: unknown` with no evidence references. This is an explicit uncertainty marker, not an independent effect reconciliation. The Activity Journal's `unknownEffectDispositionCount` still counts it after reconciliation. It is not a no-effect receipt, an idempotency finding, or retry authorization.
8. The current `capabilityRef` identifies the host operation-adapter slot (`operation-adapter:<operation>`); it is not a digest or immutable identity of the adapter implementation. Qualified executor and capability-catalog digests remain unavailable.

Append-failure handling is fail-closed at each boundary:

- If `capability_invocation_intended` fails, the adapter is not invoked.
- If `capability_invocation_dispatched` fails after adapter entry, the Broker drains the observed Promise to avoid an unhandled rejection but leaves the durable intent without a dispatched or settled receipt. The activity remains outstanding.
- If `capability_invocation_settled` fails, the dispatched receipt remains durable and the activity remains outstanding.
- If the explicit unknown-classification append fails, the intent and settlement remain durable but the activity is still outstanding. The Attempt Activity Journal refuses `attempt_closed` while any activity lacks reconciliation.
- Broker execution returns a failed result for these append errors. B3's Supervisor can persist the Task Store attempt outcome, but cannot produce a valid Activity Journal close while a Broker activity remains outstanding. Startup remains fail-closed rather than fabricating a terminal effect state.

The nine B4 Broker tests cover exact intent/adapter-entry/dispatched/settled/reconciliation ordering; mandatory Supervisor attempt binding; intent append failure preventing adapter entry; dispatch append failure after adapter entry; settlement append failure; thrown adapter settlement with unknown effects; stable references across multi-step plans; unmapped effect-class rejection; and unique activity references when a retired plan reference is reused.

C-06 qualification on B4 code/test head:
- pull_request run [#52963768239](https://github.com/LiberoNuvola/Cormia/actions/runs/52963768239): **4/4 jobs passed**.
- push run [#52963762887](https://github.com/LiberoNuvola/Cormia/actions/runs/52963762887): **4/4 jobs passed**. The first native Windows Docker attempt could not connect to `npipe:////./pipe/docker_engine` because the runner's Docker daemon was unavailable; isolated job retry `163983391816` then passed.
- Linux contracts: **204/204 passed**, 0 failed, 0 skipped.
- Windows contracts: **204/204 passed**, 0 failed, 0 skipped.
- Ubuntu real Docker + Supervisor crash/restart: **PASS** in both events.
- Native Windows container + Supervisor crash/restart: **PASS** in both events after the successful retry.

B4 supplies Broker-boundary activity evidence only. It does not prove the adapter's underlying effects, absence of ambient I/O, whole-attempt completeness, semantic task completion or no-effect retry safety. Gate B5 adds bounded cross-journal/restart evidence described below; it does not change those limitations or enable retry.

**B5 bounded failure/restart qualification implemented and C-06 qualified on test head `3b9e9f70e378f48fa7996fdd2dcbb0eab9f20f7c`.**

The existing B5-scope contracts cover:

- concurrent project-local appenders serializing sequence allocation under the Attempt Activity Journal lock;
- capacity reservation for dispatch, settlement, reconciliation and attempt closure, including rejection before intent when capacity is exhausted;
- idempotent replay of attempt-open, invocation-intent and reconciliation commands, plus rejection of conflicting event-ID reuse;
- Supervisor failure handling for `attempt_opened`, `attempt_interrupted` and `attempt_closed` append failures;
- Broker failure handling for invocation intent, dispatch, settlement and explicit unknown-classification appends.

Two additional Supervisor/Task Store/Attempt Activity Journal restart tests were added:

1. A durable `dispatched` activity survives task interruption. Startup records the Task Store interruption but refuses to close the activity attempt while the Broker activity is outstanding. After an explicit `activity_reconciled` record with `effectDisposition: unknown`, startup can close the administrative attempt; the task remains `recovery_required`, the unknown count remains one, and no retry is authorized.
2. If the Task Store task's `manifestDigest` differs from the open Activity Journal attempt, startup fails closed and leaves the activity attempt open rather than synthesizing a matching outcome.

C-06 qualification on the B5 test head:
- push run [#52966387556](https://github.com/LiberoNuvola/Cormia/actions/runs/52966387556): **4/4 jobs passed**.
- pull_request run [#52966392348](https://github.com/LiberoNuvola/Cormia/actions/runs/52966392348): **4/4 jobs passed**.
- Linux contracts: **206/206 passed**, 0 failed, 0 skipped in both events.
- Windows contracts: **206/206 passed**, 0 failed, 0 skipped in both events.
- Ubuntu real Docker + Supervisor crash/restart: **PASS** in both events.
- Native Windows container + Supervisor crash/restart: **PASS** in both events.

**Qualification boundary:** these tests verify durable API-level append failures, journal replay/capacity behavior and Supervisor restart reconciliation while the host OS/filesystem remain available. The two new cross-journal tests seed the persisted Broker activity trace through the same host journal contract; they do not execute a real Broker adapter inside the Supervisor fixture. Broker adapter dispatch/failure ordering remains covered by the dedicated Broker tests. This does not simulate abrupt process termination in the middle of every physical `writeFile`/`fsync` sequence, kernel crash, power loss or filesystem corruption; nor does it comprehensively reconcile every Effect Journal/Docker Journal state against every Activity Journal state. Those remain separate qualification work. `unknown` remains unknown and is not a no-effect or retry-safe result.

The minimum ordering for B3/B4 is:

- B3 Supervisor events follow the Task Store as described above. The Task Store event is the authoritative source for the close state, sequence and digest.
- B3 Supervisor events follow the Task Store as described above. The Task Store event is authoritative for close state, sequence and digest.
- B4 Broker appends `capability_invocation_intended` after final authority/lease checks and before adapter entry. After the adapter function is entered it records `capability_invocation_dispatched`; after return/throw it records `capability_invocation_settled` and an explicit `activity_reconciled` event with `effectDisposition: unknown`.
- An append failure after adapter entry leaves the activity unresolved. The Activity Journal's attempt-close guard prevents B3 from closing that attempt until the activity has a reconciliation event; an explicit unknown disposition is still unknown, not a no-effect result.
- If the Task Store outcome commits but a Supervisor lifecycle append fails, Task Store and Activity Journal remain in an unresolved cross-journal state. B3 startup reconciliation can repair only from exact Task Store event history and does not override outstanding Broker activities.

The journal must reserve capacity for the required dispatch and terminal records before admitting an invocation. It must use stable activity identities, idempotent duplicate handling, append-only sequence/digest validation and host-controlled locking. Keep filesystem and Docker receipts as adapter-specific journals referenced by identity/snapshot; do not flatten their distinct recovery semantics.

**Still unavailable:** current Supervisor/Registry composition does not expose a qualified `executorArtifactDigest` or immutable `capabilityCatalogDigest`. Gate B events therefore cannot justify a positive no-effect/retry verdict even after instrumentation. Gate C must introduce and qualify those host-generated identities and close the capability surface. Until then, the attempt journal is evidence of activity observed through its recording boundary only.

**Implementation gate status:** (B1) durable journal candidate implemented and C-06 qualified; (B2) shared host-side instance wiring implemented and C-06 qualified; (B3) Supervisor open/interruption/close events implemented and C-06 qualified; (B4) Broker intent/dispatched/settled/unknown-classification events implemented and C-06 qualified; (B5) bounded concurrent append/capacity/idempotency, Supervisor/Broker append-failure contracts and Task Store–Activity Journal restart/mismatch tests are C-06 qualified. Destructive termination at every physical append/fsync boundary and comprehensive cross-checks against all adapter journals remain open. No retry or completion verifier is enabled by these changes.

### Gate C — qualify capability closure

Produce the immutable capability manifest and a dependency/process/network boundary assessment. Reject uninstrumented extension ports. Demonstrate that direct filesystem, process and network access cannot bypass the broker for the selected workload.

### Gate D — integrate lifecycle and evidence providers

Integrate the filesystem journal, Docker journal, resource lease lifecycle, host worktree lifecycle and model-provider data-egress observations. Explicitly document which lifecycle operations occur outside the attempt interval and how their separate evidence is reconciled.

### Gate E — qualify one bounded workload

Build the independent verifier for one narrowly scoped task class. Add adversarial tests for:

- interruption after parent directory creation but before file intent;
- interruption after effect intent but before observation;
- process spawn with missing/ambiguous PID receipt;
- Docker container created but not terminal/removed;
- an adapter that attempts direct filesystem, process or network access;
- an injected port with an incomplete or mismatched journal;
- catalog or executor digest drift;
- missing/duplicated/reordered/tampered journal events;
- journal-capacity exhaustion and terminal-record reservation;
- lease expiry/revocation immediately before dispatch;
- snapshot change between verification and the fenced Task Store commit.

Only after these tests and the host-specific isolation qualification pass may a verifier be enabled for that exact workload.

## 7. Current gate result

**BLOCKED — B1/B2/B3/B4 Activity Journal infrastructure is implemented and C-06 qualified, but no closed-world executor boundary or qualified attempt-coverage verifier is established by this source audit.**

Gate A remains corrected and tested in the PR #15 candidate: the `workspace.create` write-ahead intent precedes missing-parent creation, and interruption leaves the pending intent available for reconciliation. The later `safe_to_retry` classification is not a no-effect verdict because the parent directory may remain.

Gate B now includes the attempt-binding prerequisite and five journal gates: (1) B1 durable Attempt Activity Journal candidate; (2) B2 same project-bound instance wiring through Broker and Supervisor; (3) B3 Supervisor open/interruption/close lifecycle; (4) B4 Broker intent/dispatch/settlement/unknown-classification lifecycle; and (5) B5 bounded failure, capacity/concurrency/idempotency and Task Store–Activity Journal restart/mismatch qualification. These remain bounded recording-boundary claims, not whole-attempt completeness. The Project Task Store remains a separate task-transition journal. Capability closure is not established.

The whole-attempt verifier remains unconfigured. Neither this attempt-binding correction nor the existing filesystem/Docker journals establish closed-world coverage; automatic retry and positive no-effect claims remain fail-closed.

**Immediate next engineering item:** close the remaining B5 evidence gaps with destructive worker-process termination at the physical append/fsync boundaries and explicit Task Worktree Effect Journal/Docker Task Execution Journal cross-checks under the recovery fence. Then Gate C must establish a sealed capability catalog and a genuinely closed execution boundary; Gates D–E must integrate adapter-specific effect evidence and qualify a bounded workload with an independent verifier. Continue to treat the directory receipt as composite adapter evidence, not proof that arbitrary process filesystem activity is fully mediated. Do not enable automatic retry or promote this candidate into Host Authority.

## 8. Explicit non-decisions

- B1/B2 provide the qualified store and exact host-side instance wiring; B3 adds Supervisor attempt lifecycle records; B4 adds Broker invocation lifecycle records and explicit unknown-effect classification. No attempt-coverage verifier is enabled.
- It does not authorize reuse of IMMORTAL Agent v1 task/evidence sidecars for the Cormia Project Task Store.
- It does not turn the Resource Provider into an OS quota or process-preemption mechanism.
- It does not claim that Docker test-runner coverage proves coverage of arbitrary child processes.
- It does not treat the mandate operation vocabulary as proof of adapter registration.
- It does not activate Host Authority, merge PR #15, or modify `integration` or `main`.
