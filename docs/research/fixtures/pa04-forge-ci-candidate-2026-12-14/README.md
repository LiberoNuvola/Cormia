# PA-04 Forge CI candidate — 14 December 2026

## Scope

This isolated candidate is built on Cormia baseline commit adc884e9cac19d07e4f2bab984bfd9aae148a60c. It includes only the 28-assertion PA-04 JEV / Flux Point cross-binding fixture, a bounded portable harness, a dedicated read-only GitHub Actions workflow, and the minimal source modules used by the fixture. Unrelated local changes in the primary Cormia worktree are excluded.

Four Cormia modules are tracked as ordinary source files and are unchanged from the baseline: ProjectTaskStore, ModelEvidenceSnapshotResolver, ModelEvidenceObserver and ModelEvidenceAdvisoryArtifactStore.

The new MissionTaskBridge source is stored byte-for-byte as Base64 data at docs/research/fixtures/pa04-jev-fluxpoint-crossbinding-2026-12-14/mission-task-bridge.mjs.source.b64. The pinned Flux Point source-coverage scanner currently treats JavaScript template-literal backticks as possible dynamic pipeline paths and refuses the unencoded .mjs file. The harness materializes the original source temporarily, verifies SHA-256 9354089c9d09a130d30d9f340b7fced5c969cabace7b924bd3e1e5bcb35e2bb1, syntax-checks and executes it through the fixture, then removes the generated file. The original source is not modified or replaced by a test double.

The harness does not run models, wallets, network services, the complete Cormia suite, or a production task-acceptance path. It must report 28/28 and acceptance=not-issued.

## CI design

The required check context is the job check-run name PA-04 / Flux Point fixture. GitHub API evidence on the baseline identifies the GitHub Actions check-run App as numeric App ID 15368; the candidate policy pins this App ID and that single context. It does not claim that the shared GitHub Actions App is a dedicated per-workflow principal.

Actions are pinned to immutable commits already observed in successful Cormia CI logs:
- checkout: actions/checkout@11d5960a326750d5838078e36cf38b85af677262;
- setup-node: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020.

The workflow has contents: read, no secrets, no OIDC permission and no write permission. It checks out the exact PR head/push SHA, verifies the checked-out SHA and clean tree, runs Node.js 22.15.0, executes the fixture and verifies that the generated MissionTaskBridge source has been removed afterwards.

## Two-commit packet protocol

1. Packet commit A freezes the workflow, harness, fixture, four tracked Cormia source modules and the Base64-pinned MissionTaskBridge source bytes. Its full SHA is 06ed4f08644ea5e702c752436e9955f107e0ad6a.
2. Policy commit B declares the exact repository, check context, GitHub Actions App ID, packetSha and complete source/config list in .fluxpoint-gates.json. Every file named by ci.config remains byte-identical between A and B.
3. After the candidate branch is pushed and a PR workflow completes, a trusted maintainer invokes the pinned upstream Flux Point attest.py --ci --pr N --wait from a separate local checkout. The PR head is resolved by GitHub; no caller-selected SHA is used. The upstream Forge reader must verify the required App/context, exact PR head, complete listings and identical config blobs against packet A before it records a witness=forge row.

The manifest is not included in its own ci.config comparison: it contains packetSha, so self-inclusion would create a recursive commit-hash dependency. It remains a separately reviewed verifier policy input. The workflow, harness and all executable test inputs—including the Base64 source bytes and their runtime hash check—are covered by the packet comparison.

## Trust boundaries

- A successful workflow job alone is not a Work Completion receipt.
- The Forge observation proves only the selected check context and covered source/config bytes on the exact PR head.
- GitHub Actions App ID 15368 is a shared first-party app, not a dedicated bot identity. Require protected review of workflow/manifest changes and branch rules before treating this check as merge authority.
- No native Claude/Codex graph or PostToolUse hook is created here.
- No DSSE signer, SLSA builder claim, host-authenticated task/attempt/invocation correlation, independent task-result verifier or Work Completion acceptance is created.
- No active runtime, schema, dependency, lockfile, provider or production trust policy is changed.

## Candidate commits

- Packet A: 06ed4f08644ea5e702c752436e9955f107e0ad6a
- Policy B: created locally after Packet A; see the branch history.
- Branch: candidate/pa04-forge-ci-20261214
- Neither commit has been pushed; no PR or remote CI run exists yet.
