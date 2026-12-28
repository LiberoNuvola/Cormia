# Cormia G0 integration branch — selective port report

- Date: 28 December 2026
- Integration branch: `integration/cormia-core-host-convergence-20261228`
- Base branch: `work/reconcile-exp-generalization-20261212`
- Exact base commit: `7a6dad61e12e952c6290b85da17483ba79c2b0f4`
- Status: isolated integration candidate; not merged; not production-ready.

## Scope of this port

This branch selectively combines the current Colibrì / ModelProvider / per-attempt Router slice from PR #5 and the G2 task-scoped read-only Worktree slice from PR #6. It is not a PR-wide merge. PR #3 remains historical/older. PR #8 is used for crosswalk context only; its pre-G2 duplicate worktree files are not selected. PR #9 remains separate and is not copied into this branch.

## Integration choices

- Application Composition Root and Model Task Router come from PR #5. The Root keeps exactly one of fixed llama.cpp, one injected ModelProvider, or a preconstructed task-executor Router. The Router file includes the later provider-health timestamp handling correction and retains host-approved binding selection, durable selection receipt/read-back, Supervisor checkpoint and no in-attempt fallback.
- Colibrì is added as a Core ModelProvider and a narrow loopback transport adapter with tests; no Colibrì engine or model weights are vendored.
- The PR #6 G2 Manager, Factory and read-only Adapter are ported together, with all G2, compatibility, scope and real Project Runtime composition tests. The selected Factory contract is v0.2 with host-pinned `projectRootRelativePath`. The workspace API remains only `workspace.list` and `workspace.read`.
- PR #8's pre-G2 copies of the Worktree Manager/Factory/Adapter are not selected.
- PR #9 IPC contract/dispatcher is not merged. It remains a separate transport-neutral candidate and does not provide production Named Pipe, authenticated OS peer identity or durable replay/session recovery.
- Existing Host Authority provider graph, operator bootstrap, mandate/consent/revocation providers and native write boundary are not activated by this integration.

## Test workflows

Two workflows are included and their push filters are extended to this integration branch; pull-request filters also include the Host Authority base branch:
1. Colibrì ModelProvider Integration — contract and composition suites.
2. Task Worktree Read-only Workspace Adapter — Ubuntu 24.04 and Windows 2022 contract / integration / G2 suites.

The PR #5 source head previously had a passing 109/109 suite; PR #6 source head previously passed 61/61 on Ubuntu 24.04 and 61/61 on Windows 2022. These are source-branch evidence only. A successful workflow on this integration commit is required before this port is considered verified.

## Explicit non-claims

- No live two-provider Granite/Colibrì routing qualification.
- No production catalog, trusted selection resolver or production durable evidence writer.
- No production Host Authority provider graph or operator bootstrap.
- No OS sandbox proof; a Git worktree is not a sandbox.
- No effective Service SID DACL / AccessCheck qualification.
- No write, patch, shell, test or process-execution capability in the read-only Worktree surface.
- No service install, SCM mutation, ProgramData write, key/trust provisioning, ACL change or host activation.
- No change to `main`, source PR branches, or protected branch state.

## Promotion conditions

1. Both integration-branch workflows pass on the exact new commit.
2. The same integration commit passes Windows 11 local qualification for G2; source-branch Windows evidence is not inherited automatically.
3. Review the merged Application Composition Root and Router as one composition; preserve one Supervisor, Runtime Registry, Task Store and Capability Broker.
4. Review the read-only Worktree Manager/Factory/Adapter and preserve G2 project-root pin, lifecycle lock, operation leases and fail-closed behavior.
5. Keep this PR in draft until source-specific review and all required gates pass.
