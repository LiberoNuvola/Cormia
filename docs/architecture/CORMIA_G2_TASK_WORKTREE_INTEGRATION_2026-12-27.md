# G2 Task Worktree Integration — PR #6

Date: 27 December 2026  
Integration line: existing PR #6, `work/task-worktree-readonly-20261219`  
Source baseline: `d7f8d4a41c8acb8d7a9692434b27d0df8a9fc5c2`

## Integrated unit

The Manager, host Factory and read-only Adapter are one coordinated semantic unit:

- Manager: cross-process lifecycle gate, operation leases, bounded path locks, fail-closed stale marker handling and host-pinned project subpath.
- Factory: host-owned `projectRootRelativePath` pin and sanitized workspace receipt; no model-controlled project root.
- Adapter: read/list rooted at the host-pinned project root, with revalidation of the repository root and project root under the task path lock.

The original PR #6 fixture contract is updated to supply the explicit host project-root pin. New regressions cover Manager lifecycle, project-root confinement, fixture compatibility and the Factory through the real Project Runtime.

## Verification

The target Windows 11 host ran the R2 integrated candidate overlay against the exact PR #6 source commit. The recorded result was `passed: true`, exact source head true, `allowDifferentHead: false`, 61 tests passed, zero failed and zero skipped. This is local Windows 11 qualification, not Windows Server 2022 CI.

The existing PR #6 baseline Actions run #20 passed the original PR tests on Ubuntu 24.04 and Windows 2022. It predates the G2 integration and is not evidence for the G2 commit. The updated workflow now runs the original three PR #6 suites plus the original Manager suite and the G2 Manager, Project Scope, Adapter Compatibility and real Factory composition suites. CI results for this new commit must be reviewed before the PR is marked ready.

## Explicit limits

- A Git worktree is not an OS sandbox.
- No production Host Authority provider graph or active host bootstrap is introduced.
- No ACL, Service SID, service, process, signing key, mandate or credential is configured here.
- NTFS DACL and effective `AccessCheck` under the actual Service SID remain open.
- Old Manager processes must be quiesced before any activation.
- Stale gate/lease recovery remains a host-owned audited procedure; the Manager intentionally fails closed rather than deleting unknown residue.
- Windows Server 2022 G2 CI remains a required gate.

This integration does not authorize Host Authority activation, service installation, ACL changes or merge.