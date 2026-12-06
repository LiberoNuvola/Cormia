# Cormia Autonomous Project Portfolio — Execution Plan v0.1

- **Status:** implementation plan; non-normative
- **Date:** 2026-12-06
- **Objective:** make one local Cormia instance autonomously advance four operator-owned projects: IMMORTAL Protocol, PRE-RICH, Arb Agent, and Cormia itself.
- **Architecture anchors:** ADR-0010, Project Runtime Registry, Project Task Store, Project Supervisor, Model Task Planner, Plan–Execute Capability Broker, and Git worktree adapters.
- **Non-goal:** unrestricted host access or one mandate shared across all projects.

## 1. Operating objective

Cormia is the portfolio supervisor and autonomous engineering worker. The operator sets direction, priorities, project mandates, protected boundaries and acceptance goals. Cormia decomposes goals into tasks, schedules them, works in isolated project worktrees, runs approved tests, repairs failures within bounded retry/resource budgets, records evidence and continues with independent in-scope work.

The operator must not be asked to approve each read, edit, patch, build or test. Routine work is authorized by a previously approved standing mandate and an internally derived task authority. Further intervention is reserved for widening a mandate, resolving a trust failure, or performing a protected action.

## 2. Four isolated project registrations

Every registration owns its own project identity, repository/worktree binding, mandate, queue, task journal, evidence references, execution profiles, network policy and resource budget.

| Project | Initial registration | Isolation and non-regression |
|---|---|---|
| IMMORTAL Protocol | project:immortal-protocol | Bind to the verified LiberoNuvola/Immortal-Protocol clone and a dedicated feature worktree. Preserve current branch/checkpoint discipline. Do not edit Plutus V3, Reveal semantics or the 500× payout multiplier. |
| PRE-RICH | project:pre-rich | Treat as a distinct logical project even where its code lives inside Immortal-Protocol. Give it a dedicated worktree/branch and a path/test allowlist derived from a repository audit. Preserve EEV/USDM evidence rules and first-ticket constraints. No production/on-chain actions. |
| Arb Agent | project:arb-agent | Registration pending exact repository identity, local workspace root, active branch and test profiles. Do not infer repository or grant access by name alone. |
| Cormia | project:cormia | Bind to LiberoNuvola/Cormia and the selected development branch/worktree. Keep main untouched until an explicit integration decision. Cormia's own agent/runtime cannot alter its trust root or widen its mandate. |

IMMORTAL and PRE-RICH may refer to the same Git repository, but must not share a mutable worktree, queue or task authority. Cross-project dependencies are represented by task/evidence references and explicit coordination tasks; they never transfer filesystem or tool permissions.

## 3. Portfolio supervisor and project runtime

Reuse the existing Cormia Core components before creating new generic orchestration machinery:

- **Project Runtime Registry:** resolves a verified task route to exactly one registered Project Runtime. The model cannot select or override projectRef.
- **Project Task Store:** persists queue state, attempts, checkpoints, evidence references, recovery state and revisioned events separately for each project.
- **Project Supervisor:** schedules fairly across project queues, respects per-project and global concurrency, and reconciles interrupted tasks after restart. A task left running after a crash remains recovery_required until host evidence supports a safe recovery decision.
- **Model Task Planner:** converts bounded task context into a structured proposal. The model proposes; trusted Runtime validates, authorizes and executes.
- **Plan–Execute Capability Broker:** checks every operation against the verified task route, task authority, resource admission and fixed operation adapters.
- **Worktree and test adapters:** isolate each attempt in a dedicated Git worktree and run only host-pinned execution profiles inside the approved container/OS boundary.

The first live composition must include one shared local Model Provider, four project registrations, four independent task stores, one Supervisor and a bounded global Resource Manager. Local Granite remains the default inference path; no silent cloud fallback is allowed.

## 4. Standing project mandate

Each project receives a separate one-time operator-approved mandate. A mandate binds:

- project, repository, default/base branch, trusted local clone, worker and Runtime identities;
- a host-created isolated project/task worktree and canonical workspace root;
- allowed operation families and named build/test/lint profiles;
- permitted feature-branch operations and explicit default/release-branch restrictions;
- permitted network destinations and the separate remote-credential broker;
- CPU, memory, concurrency, attempt, runtime and storage budgets;
- excluded paths (wallets, secrets, credentials, personal profile data and unrelated repositories);
- expiry, suspension, revocation and protected-action list.

The model receives no mandate signing key, PAT, API token, wallet key, bearer token or credential bytes. The host verifies mandate signature, operator consent and revocation state before deriving a task-scoped child authority. Task authority is always narrower than the project mandate.

A change that widens repository/workspace scope, operations, network destinations, branch policy, resource budget or expiry requires a new operator delegation. A narrowing change may be applied under trusted host policy.

## 5. Autonomous task loop

For each project, Cormia follows the same auditable loop:

1. Read the project's durable backlog and the next dependency-ready task.
2. Resolve and verify its task route, manifest, project mandate and execution budget.
3. Derive an internal task authority; reject any requested operation outside the project mandate.
4. Create or resume an isolated task worktree from a recorded base commit.
5. Ask the local model for a structured implementation plan.
6. Execute bounded reads, edits, patches, builds and tests through fixed adapters.
7. Inspect real outputs; classify failures; create repair subtasks or retry within the task's budget.
8. Verify the exact resulting tree and run the project's approved test profile.
9. Persist attempt evidence, diff, commit, test receipts, checkpoint and outcome in the project's journal.
10. Continue with the next dependency-ready task, including other projects if one project is blocked for a project-local reason.
11. Produce a progress report containing completed work, changed files, commits, test evidence, unresolved risks and the next task.

A trust/integrity failure, revoked/expired mandate or uncertain side effect stops the affected project at a safe boundary. A protected action blocks only the task that needs it; independent work may continue unless the failure affects a shared trust root or global host integrity.

## 6. Autonomy versus protected actions

**Allowed autonomously inside a valid mandate:** source/document/test reads, file creation and replacement, patches, refactors, local builds, named tests, bounded debugging/repair, task creation, local feature branches and local commits.

**Allowed only when separately included in the mandate and brokered by the trusted host:** feature-branch push and pull-request create/update. If the GitHub credential broker is unavailable, local work continues and remote delivery is reported unavailable.

**Outside the ordinary project mandate:** merging protected branches, release tags, package publication, production deploys, changing trust anchors, reading raw secrets, signing wallets/transactions, transferring funds, Cardano settlement, changing production governance, and widening/replacing the mandate. These require distinct authority and/or a separate operator decision.

For IMMORTAL/PRE-RICH, the worker may prepare, modify and test feature-branch code and evidence autonomously, but may not sign transactions or cause on-chain settlement. Plutus V3, Reveal semantics and the 500× multiplier remain explicitly excluded from the current work mandate.

## 7. First proof: Cormia works on Cormia

Before enrolling all projects for write authority, complete one real end-to-end task against Cormia itself:

- load the real local Granite provider without remote fallback;
- resolve one real Cormia task from a durable project queue;
- obtain a host-verified project mandate and derive task authority;
- create a disposable feature worktree;
- let the model plan and make a bounded change without per-edit prompts;
- run the actual repository test profile;
- deliberately exercise a failing test, diagnose it, repair it and rerun;
- produce a diff, local commit and evidence/checkpoint packet;
- stop before protected-branch merge or release.

This must run on the Windows/Docker host with the real local Resource Manager, actual Docker image digest, actual worktree manager and real task/evidence journal. Synthetic fakes remain useful for unit tests but do not count as this end-to-end proof.

## 8. Rollout order

### Phase A — close the current host trust boundary
- Finish the Self-Improvement Manager v0.2 integration without exposing host evaluation to model tools.
- Keep exact candidate-tree snapshot v2, shared-lock compare-and-set, read-only/no-network Docker testing, and exact host-approved image digest matching.
- Keep promotion disabled and require human review of any eligible self-improvement candidate.

### Phase B — prove one autonomous Cormia task
- Integrate the actual Agent/Runtime with the existing Project Task Store, Project Runtime Registry, Supervisor and local Model Provider.
- Replace the interactive per-operation approval path only for the new mandate-backed autonomous mode; preserve the old /code + APPROVO compatibility path until parity and safety tests pass.
- Complete the real Windows self-hosting proof in section 7.

### Phase C — activate the portfolio supervisor
- Register all four project identities with separate stores, worktree roots, mandates and resource budgets.
- Start with read-only inventory/backlog reconciliation for each project.
- Enable write authority one project at a time after a disposable end-to-end task passes.
- Apply fair scheduling and a global resource cap so no single project can starve the rest.

### Phase D — autonomous multi-project delivery
- Enable cross-project dependency references without cross-project authority inheritance.
- Allow the Supervisor to continue independent project queues when another project blocks.
- Add restart/resume, revocation, lease expiry, retry-budget and concurrent-worktree recovery tests.
- Produce one consolidated portfolio report while retaining per-project journals and evidence.

## 9. Acceptance criteria

Cormia is operationally autonomous for a project only when demonstrated on the real host:

1. One standing project mandate is approved once; no prompts occur for individual in-scope reads, edits, builds, tests or repairs.
2. The model cannot choose project identity, workspace root, source allowlist, execution profile, credential or authority.
3. Every tool operation is checked by the trusted Runtime against one verified project/task authority.
4. Edits occur only inside the host-resolved task worktree; path/symlink/junction escapes and cross-project access fail closed.
5. Test/build execution uses host-pinned profiles, immutable image digests, bounded resources and durable receipts.
6. Candidate/test drift, stale evidence, task-route substitution, revoked authority and expired leases are rejected.
7. Failed tests can be diagnosed and repaired within bounded attempts, and a passing rerun is recorded against the exact final tree.
8. Crash/restart does not silently re-run uncertain side effects; tasks enter explicit recovery.
9. A project can be paused/revoked without granting or revoking authority in another project.
10. Protected branch merge, release, deployment, wallet signing, fund transfer and on-chain settlement remain outside the ordinary coding mandate.

Portfolio-level acceptance requires the same guarantees for all four project registrations and evidence that fair scheduling advances independent tasks within the configured global resource budget.

## 10. Current evidence and open blockers

The current branch contains useful building blocks: Project Task Store, Project Runtime Registry, Project Supervisor, Model Task Planner, Plan–Execute Capability Broker, multi-project integration tests, the isolated autonomous project authority policy engine, Git worktree manager and Docker test-operation adapter.

The existing multi-project integration tests use synthetic task stores/providers/runtimes and temporary test workspaces. They show that the composition contracts can schedule two isolated synthetic projects; they do not prove that the local Agent, Granite, real repository clones, mandate verifier, credential broker, Windows isolation and actual test runner are wired together.

The autonomous project authority tests also use synthetic already-trusted mandate objects. A production path still needs signed mandate/consent persistence, key-provider and revocation/anti-rollback verification, host-owned project identity resolution, real workspace binding and actual Agent integration. The task execution and evidence pipeline must be connected to the Supervisor, not inferred from passing contract tests.

The exact local Arb Agent repository/workspace has not yet been registered in the current inventory. It must be discovered and bound by verified repository identity and root before enabling any authority.

Prior-art Gate 0A remains applicable: prefer proven existing components for durable workflows, authority/delegation, isolation and evidence. Do not create a second generic scheduler, workflow engine, policy language, sandbox or bespoke provenance envelope without a documented gap and a focused spike.

## 11. Non-regression and governance

- Cormia Core remains general-purpose and independent of Cardano, IMMORTAL economics, PRE-RICH, tokens, CRC, settlement and payment services. Those are optional project adapters/profiles.
- IMMORTAL Protocol and PRE-RICH remain separate project scopes even if they share a repository.
- No changes to IMMORTAL V3, Reveal semantics or the 500× multiplier under the current mandate.
- No silent edits to protected default branches, no automatic production deployment, no wallet signing and no on-chain settlement.
- Cormia's own agent cannot widen its mandate, alter its trust root, disable evidence checks or self-promote.
- This document is an implementation plan, not evidence that these capabilities are already integrated or production-ready.
