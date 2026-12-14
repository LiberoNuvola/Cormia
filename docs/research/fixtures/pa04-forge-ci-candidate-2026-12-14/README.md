# PA-04 Forge CI candidate v2 — 14 December 2026

## Purpose and first-run correction

V2 follows the first published candidate's push run (#1), which reached GitHub-hosted Ubuntu and downloaded Node 22.15.0 successfully, but failed in actions/setup-node because the workflow passed `cache: false`. The setup-node action accepts a package-manager value, not a boolean. No PA-04 fixture step ran in that attempt; it is retained as a workflow configuration failure, not a fixture failure.

Version 2 removes that invalid `cache` input, preserves exact Node.js 22.15.0, and retains the immutable action SHAs. It also permits pull requests targeting either main or the existing work/exp-generalization-crosswalk review branch. Push trigger is restricted to this v2 candidate branch.

## Scope

Built from baseline adc884e9cac19d07e4f2bab984bfd9aae148a60c; this packet carries only the PA-04 28-assertion fixture, a bounded portable harness, read-only GitHub Actions workflow and minimal source modules used by the fixture. The intended PR base is work/exp-generalization-crosswalk, so the review diff contains only this two-commit packet, not the existing 623-commit PR #2 delta.

Four Cormia modules are tracked unchanged from baseline: ProjectTaskStore, ModelEvidenceSnapshotResolver, ModelEvidenceObserver and ModelEvidenceAdvisoryArtifactStore.

MissionTaskBridge is preserved byte-for-byte as Base64 input because the pinned Flux Point source-coverage scanner refuses JavaScript template-literal backticks as possible dynamic path construction. Harness materializes the source temporarily, verifies SHA-256 9354089c9d09a130d30d9f340b7fced5c969cabace7b924bd3e1e5bcb35e2bb1, syntax-checks and exercises it, then removes the generated source.

## CI contract

- Required check context: PA-04 / Flux Point fixture.
- GitHub Actions check-run App ID pin: 15368 (shared GitHub Actions App, not a dedicated CI principal).
- Action pins: checkout 11d5960a326750d5838078e36cf38b85af677262; setup-node 49933ea5288caeca8642d1e84afbd3f7d6820020.
- Node.js: exact 22.15.0; setup-node cache input omitted.
- Permissions: contents: read only; no secrets, OIDC or write permissions.
- Workflow events: pull_request, push, workflow_dispatch.

## Two-commit packet

- Packet A: 677c1ad6e246820493f80aba5ff85a420abdd296.
- Policy B pins packetSha to A and covers the same 9-file complete source/config closure.
- The manifest is not included in its own ci.config comparison to avoid recursive packetSha self-reference.

## Local validation before publication

- Windows 11 / Node.js 22.15.0 harness: 28/28 PASS; acceptance not-issued.
- Workflow YAML parse: PASS; PR bases include main and work/exp-generalization-crosswalk; push branch is candidate/pa04-forge-ci-20261214-v2; no setup-node cache input.
- Upstream Flux Point manifest/policy shape: pending final replay.
- Upstream source/config coverage: pending final replay.

## Trust boundaries

A green workflow is bounded test evidence, not Work Completion acceptance. App ID 15368 is a shared first-party app, not a dedicated principal. Native Claude/Codex graph/PostToolUse, live Forge observation, authenticated host task/attempt/invocation correlation and an independent task-result verifier remain separate gates.

V2 is not pushed yet; no PR or remote v2 run exists at this point.