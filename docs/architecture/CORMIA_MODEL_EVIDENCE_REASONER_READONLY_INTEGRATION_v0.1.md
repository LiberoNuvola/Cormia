# Cormia Model Evidence Reasoner — Read-only Integration v0.1

- **Date:** 2026-11-29
- **Status:** experimental observer, bounded evidence resolver, separate local advisory journal, IMMORTAL Agent v1 evidence adapter and pinned-root filesystem reader contract implemented; production authorization, native Windows reparse-point/ACL verifier, source-specific sanitizer policy, host journal configuration and Agent/UI wiring are not implemented.
- **Related implementation:** `runtime/core/model-evidence-reasoner.mjs`, `runtime/core/model-evidence-observer.mjs`, `runtime/core/model-evidence-snapshot-resolver.mjs`, `runtime/core/model-evidence-advisory-artifact-store.mjs`, `runtime/core/model-provider-contract.mjs`, `runtime/core/llama-cpp-model-provider.mjs`
- **Operator smoke:** `runtime/core/run-jev-reveal-reasoning-smoke.mjs`
- **Planning/execution boundary:** [Model Task Planner and Read-only Workspace Execution](./CORMIA_MODEL_TASK_PLANNER_AND_READONLY_EXECUTION_v0.1.md)
- **Authority boundary:** [Model Provider Independence and Core Authority Boundary](./CORMIA_MODEL_PROVIDER_INDEPENDENCE_AND_CORE_AUTHORITY_BOUNDARY_v0.1.md)

## 1. Purpose

The Model Evidence Reasoner turns a bounded, host-acquired evidence snapshot into a structured advisory analysis. It is a read-only observer for humans and host software. It is not a task planner, verifier, policy engine, task-state authority or executor.

The reasoner may identify observed facts, qualified inferences, unknowns, limitations, open questions, non-conclusions and suggested next checks. Its output can help an operator decide what to inspect next. It cannot certify that the underlying evidence is true, decide that a task is complete, authorize a next check or perform that check.

The initial integration target is a sidecar for local Agent/Cormia task evidence. It must not replace or modify the existing IMMORTAL Local Agent v0.7 task store, `/resume` behavior, MCP allowlist, prompts or approval flow.

## 2. Current implementation boundary

Implemented in the Cormia repository:

- `createModelEvidenceReasoner()` accepts `taskRef`, `attempt`, a bounded goal and a supplied evidence array.
- Each supplied item is validated for `evidenceRef`, `sourceRef`, `observedAt` and text content. The reasoner rejects duplicate references and over-sized snapshots.
- The host computes content digests and a digest for the evidence index before inference.
- The reasoner uses the generic ModelProvider port, pins the generation profile and defaults to requiring a local provider.
- The llama.cpp adapter is restricted to a host-configured loopback endpoint and pinned model/profile. It sends no tool definitions; tool-call-shaped provider output remains inert.
- The returned result binds provider/model identity, task/attempt, evidence-set digest, response digest and analysis digest to a validated report.
- The local JEV smoke harness reads a checked-in fixture and may write a separate operator-selected JSON report. It does not access GitHub, the IMMORTAL working tree, the local Agent task store, Dagu, Cardano or any dispatch interface.
- `createModelEvidenceObserver()` is an experimental host-side orchestration slice. It requires a host authorization result and explicit analysis opt-in before resolving evidence; binds the snapshot and reasoner result to the same task/attempt; and writes a digest-bound advisory artifact through a separate injected store port. It has no Task Store, Supervisor, Broker, executor, workspace or dispatch dependency.
- Nine observer contract tests use synthetic host ports to verify authorization-before-evidence ordering, opt-in, task/attempt binding, independent evidence-index/digest recomputation, failure isolation, advisory-only persistence, raw-evidence minimization and per-attempt in-flight fencing.
- `createModelEvidenceSnapshotResolver()` validates a trusted task-attempt evidence index, preflights every source against a constructor-fixed allowlist, reads only through the selected host adapter, and requires a positive sanitizer decision for every source payload before it returns bounded content. Its tests use synthetic ports.
- `createImmortalAgentV1EvidenceAdapter()` maps a coherent host-supplied Task Store v1 + exact attempt-sidecar snapshot into the resolver's index/source ports. It checks task ID, current attempt, non-running status, exact relative evidencePath and sidecar binding; exposes only known v1 evidence item fields; and releases the bounded in-memory snapshot after resolution.
- `createImmortalAgentV1FilesystemSnapshotReader()` pins an absolute host-configured Agent root, reads only the exact Task Store and attempt sidecar through bounded read-only handles, rechecks file identity/version, rejects symlinks/path escapes and hard links, and requires two identical byte-read passes. A trusted native Windows path-security verifier is a mandatory port for reparse-point and ACL inspection through opened handles. No production native verifier, source-specific sanitizer or Agent/UI wiring is included.
- `createModelEvidenceAdvisoryArtifactStore()` persists only the strict `advisory_only` artifact contract to a separate append-only local NDJSON journal. It verifies the evidence-set digest and report-reference membership, hashes each artifact and the journal chain, fences local readers/writers with an exclusive lock, and provides exact task/attempt reads.
- `model-evidence-observer-persistence.integration.test.mjs` composes the real resolver, observer and local journal with synthetic trusted ports. It asserts authorization→index→read→sanitize→reason→persist ordering, exact attempt binding, raw-source minimization and no persistence after denied authorization. This is an in-process contract regression, not the Windows Agent or production provider deployment.

The reasoner does **not** acquire evidence, resolve arbitrary references, browse URLs, read files, call MCP, write task records or dispatch operations. It trusts the host to supply the bounded evidence snapshot.

## 3. Separation from planning, verification and execution

The existing Model Task Planner and Plan–Execute Capability Broker have different responsibilities:

| Component | Responsibility | May determine task completion? | May dispatch? |
| --- | --- | ---: | ---: |
| Model Task Planner | Produce an inert operation proposal from a verified planning context | No | No |
| Capability Broker + host adapters | Validate, authorize and dispatch permitted operations | No, not by model claim | Yes, only through fixed host adapters |
| Independent result verifier | Inspect actual effects and issue evidence references | Its verified result is required by the host completion path | No model dispatch |
| Model Evidence Reasoner | Explain a supplied evidence snapshot and suggest human next checks | **No** | **Never** |

The reasoner must remain outside `createModelBackedTaskExecutor()`, the Supervisor's `taskExecutor.executeTask()` result path, `preparePlan()`, `executePlan()` and the Capability Broker.

The task executor must continue returning completion only from the independent host `resultVerifier` and its durable evidence references. A reasoner failure, warning, refusal, incomplete generation or low-quality analysis must not change task state, retry policy, recovery state or verified completion.

## 4. Proposed host-side observer flow

The first integration should be an explicit operator-triggered analysis action after the relevant task/attempt and its deterministic evidence have been persisted. A later passive observer may subscribe to a host-owned task-result event, but no such event subscription is assumed to exist today.

```text
Operator explicitly requests analysis for taskRef + attempt
    |
    v
Model Evidence Observer  [ORCHESTRATOR IMPLEMENTED]
    |
    +--> Host Authorization / Opt-in Provider  [PORT ONLY]
    |      authorized operator + explicit local-analysis consent
    |
    +--> Host Evidence Snapshot Resolver  [ORCHESTRATION IMPLEMENTED]
    |      trusted attempt index + fixed source allowlist
    |      host reader ports + mandatory content sanitizer
    |
    +--> Model Evidence Reasoner  [IMPLEMENTED]
    |      local, pinned ModelProvider; JSON only; no tools
    |      validate report and evidenceRef membership
    |
    +--> Advisory Analysis Artifact Store  [LOCAL JOURNAL COMPONENT IMPLEMENTED]
           separate file; digest chain; exact task/attempt reads

Read-only operator view / Agent UI panel  [NOT IMPLEMENTED]
```

The observer, resolver and local advisory-journal components are code, but their upstream/downstream trust ports remain host-supplied. The task-attempt index provider must derive references from the authoritative persisted task attempt; source adapters must be fixed read-only readers; the sanitizer must apply a source-appropriate privacy policy; and a host must pin a dedicated journal path and OS access policy. No production providers or Windows Agent composition are claimed.

The observer receives no callable task-store mutation methods, task executor, broker, workspace writer, shell, MCP dispatcher, wallet, credentials or signing interface. The resolver is a host-only adapter; the model never chooses which evidence reference is fetched or which local path is opened.

The first trigger should be explicit and local. Do not automatically run analysis on every task or retry until privacy, cost, cancellation, retention and stale-attempt behavior have an accepted host policy.

## 5. Evidence snapshot and reference rules

The host resolver must:

1. Accept only evidence references already attached to the selected task/attempt by the trusted host or verifier. It must not accept model-generated URLs, paths or reference names.
2. Resolve each reference using a fixed source registry/allowlist. The resolver passes only taskRef, attempt and an opaque evidenceRef to the selected adapter; it never accepts or forwards a caller/model path, URL, endpoint or adapter selector. Arbitrary URL fetching and arbitrary filesystem reads are out of scope.
3. Preserve the source's stable reference, observation timestamp and exact content identity. If content is transformed or redacted, record that as a distinct derived snapshot and do not present it as the original source bytes.
4. Pass source content through a mandatory host-configured sanitizer. It must remove credentials, bearer tokens, private keys, personal data and unrelated project content; it must return safeForModel=true only when its source-specific policy has completed. If safe redaction cannot be established, the resolver rejects the source.
5. Enforce the existing item-count, per-item and total-snapshot bounds before calling the provider.
6. Bind the snapshot to taskRef and attempt. The observer independently calculates every content digest, the evidence index and the evidence-set digest, then requires an exact match with the reasoner's result before storing an artifact. A late result for a different attempt or changed snapshot must not be attached to the current attempt.

The reasoner checks that each returned `evidenceRef` exists in the supplied snapshot. This is a deterministic membership check only; it does not establish semantic entailment, source authenticity, truth, completeness or correctness. The model must not be able to mint a new source reference.

For the JEV profile, every finding, limitation, open question and non-conclusion must cite one or more supplied references. The contract now rejects empty or unknown `evidenceRefs` on these report sections. This proves reference membership, not that the cited source fully supports the wording.

The reasoner's `nextChecks` are advisory descriptions and required-input lists only. They are not jobs, plans, tool calls, approvals or queued tasks.

## 6. Advisory artifact and presentation

The observer orchestrator now defines the write boundary `advisoryArtifactStore.writeAdvisoryArtifact(artifact)`. The local journal adapter persists the advisory artifact as a separate record containing:

- taskRef and attempt;
- exact source evidence references and evidence-set digest;
- provider instance, observed model identity and generation profile reference;
- requestRef, analyzedAt, response digest and analysis digest;
- the bounded report and its contract version;
- an explicit status such as `advisory_only` and the reasoner limitations.

This artifact must not be inserted into the task's verifier-issued `evidenceRefs`, be treated as a result-verification receipt, or be used as a terminal-state transition. The UI must visibly distinguish source evidence from model-authored analysis. A reference to the advisory artifact may be attached to an operator note only through a separate host action.

Do not persist the raw prompt, secrets, unrestricted evidence payloads or provider credentials by default. The journal persists only the validated advisory artifact and evidence digest index, not the source payloads. It is bounded to 10,000 records / 64 MiB and stops accepting writes when full; compaction, deletion, encryption at rest, backup and retention administration are not implemented and must be handled by host policy/OS controls.

## 7. Failure, privacy and authority rules

- **Locality:** the initial profile is local-only and uses the host-pinned loopback endpoint/model. Provider failure has no silent remote fallback.
- **No tools:** no tool definitions, filesystem handles, network fetcher, MCP access, operation adapter or dispatch callback is passed to the model.
- **No authority:** a reasoner report cannot add operations, widen a mandate, satisfy an approval, set a task to completed, unblock a task or authorize a suggested check.
- **Failure isolation:** inference timeout, invalid JSON, evidence-binding failure, provider warning or schema failure affects only the advisory analysis request.
- **No retries of side effects:** re-running analysis must not repeat a task operation or alter task attempt count.
- **Attempt binding:** every advisory artifact records the exact taskRef, attempt and evidence-set digest returned by the reasoner. The observer does not attach artifacts to the task journal. A future UI/host query must display an artifact only when it matches the selected task attempt; a persistent current-attempt lookup is not implemented by the observer itself.
- **Human review:** operators inspect cited source material before acting on an inference or next-check suggestion.
- **No self-certification:** model analysis is not independent verification and is not a certification or protocol verdict.

## 8. Acceptance tests for the future integration

The adapter and Agent/UI composition must prove:

| ID | Scenario | Required result |
| --- | --- | --- |
| MER-01 | Operator requests analysis for a persisted task attempt | Observer checks host authorization/opt-in before calling the snapshot resolver; production task-to-evidence binding remains a resolver responsibility |
| MER-02 | Model emits an unknown or invented evidenceRef | Report rejected; no artifact is published |
| MER-03 | Any note section has empty or unknown evidenceRefs | Report rejected |
| MER-04 | Evidence reference resolves outside the fixed source allowlist | No file/URL is read; request rejected |
| MER-05 | Prompt/evidence contains malicious tool or path instructions | Treated as data; zero tool/dispatch calls |
| MER-06 | Provider is unavailable, remote or returns incomplete output | Analysis fails closed; task status and task journal remain unchanged |
| MER-07 | Task attempt changes while inference is in flight | Stale advisory result is not attached to the newer attempt |
| MER-08 | Analysis suggests a next check | No task is enqueued and no operation is dispatched |
| MER-09 | Analysis artifact is stored | It is separate from verifier evidence and terminal-state evidenceRefs |
| MER-10 | Provider is replaced under the same host policy | Task authority, task state, broker dispatch and verifier acceptance remain invariant |
| MER-11 | User has not opted into model analysis | No evidence snapshot is exported to the model |
| MER-12 | Operator opens the report | Source evidence, model-authored analysis, unknowns and non-conclusions are clearly distinguished |
| MER-13 | Reasoner returns an evidence-set digest/index from a different snapshot for the same task/attempt | Observer rejects it before advisory persistence |

The tests must assert observable dispatch count, task-store revision and verifier evidence references. Prompt wording alone is not a security control.

## 9. Implementation sequence and current status

| Slice | Status |
| --- | --- |
| Bounded ModelProvider reasoner and JEV JSON report contract | Implemented |
| Loopback llama.cpp adapter and operator-run Granite inference | Implemented; JEV v6 live smoke passed on 2026-11-29 |
| Evidence references on all report sections | Implemented; [reasoner CI run #46232540631](https://github.com/LiberoNuvola/Cormia/actions/runs/46232540631) passed 167 tests; operator JEV v6 report confirms all note sections cite known fixture references |
| Host-side Model Evidence Observer orchestrator | Implemented as injected-port slice; no production Agent integration |
| Authorization and local-analysis opt-in | Required and checked by observer; production provider not implemented |
| Host Evidence Snapshot Resolver | Generic fixed-allowlist/read/sanitize orchestration implemented behind injected ports; production task-attempt index provider, source readers and source-specific sanitizer policies not implemented |
| Separate Advisory Analysis Artifact Store | Generic append-only local NDJSON journal with hash chain, exclusive local lock, exact task/attempt reads and explicit torn-tail repair implemented; production path/ACL, retention and Agent read route not configured |
| Explicit host trigger/API | Observer method exists; UI/API authorization and Windows host route not implemented |
| Observer contract tests | 9 synthetic host-port tests included in [GitHub Actions run #46233611246](https://github.com/LiberoNuvola/Cormia/actions/runs/46233611246); full Core suite 176 PASS / 0 FAIL |
| Snapshot resolver contract tests | Synthetic task-index, allowlist, source-binding, sanitization and size-bound tests; included in Core CI run #46234409133 (191 PASS / 0 FAIL) |
| Advisory artifact store contract tests | 16 local-journal tests for validation, digest chain, idempotency, locking, exact attempt reads and explicit torn-tail repair; included in Core CI run #46236421555 (207 PASS / 0 FAIL) |
| Observer → resolver → persistent store composition | Two synthetic-port integration tests for ordering, sanitization, persistence and denied-consent isolation; CI pending for this new slice |
| Cormia-side IMMORTAL Agent Task Store v1 evidence bridge | Adapter and pinned-root filesystem reader implemented; Windows native reparse-point/ACL verifier remains a required host port |
| IMMORTAL Local Agent v0.7 adapter / read-only UI panel | Not implemented |
| End-to-end read-only integration tests against Windows Agent | Not run |

The current JEV smoke harness is a fixture-driven local inference test. It is not the proposed observer and does not prove that an Agent task record, Cormia Project Task Store or verifier evidence source is wired to the reasoner.

## 10. Non-goals

This v0.1 integration contract does not:
- modify the IMMORTAL Local Agent v0.7/v0.8, its task store, prompts, `/resume`, MCP allowlist or approval flow;
- modify IMMORTAL Protocol, AEP semantics, validators, V3, Reveal or economic rules;
- add a new planner, workflow engine, job queue, capability, permission or verifier;
- let model-authored `nextChecks` execute automatically;
- replace the independent result verifier or treat a report as completion proof;
- enable remote inference, distributed inference or resource-market access;
- create a new evidence-signature/certification format.

The intended first deployment remains a manually invoked, local, read-only analysis sidecar. The Cormia-side Task Store v1 bridge is implemented, but it only accepts a host-supplied coherent pair of task-store and sidecar data; it does not open the Agent directory. Integration with an Agent UI still requires production authorization/opt-in, a trusted Windows host reader that pins the Agent root and safely reads the paired files, source-specific sanitization policy, host configuration of the separate journal and the stale-attempt display fence. The generic journal does not yet provide encryption, deletion/retention administration or an Agent read route.
