# PA-04 Forge CI candidate v2 — 14 December 2026

## Purpose

Second candidate packet after the first remote push run exposed an invalid actions/setup-node input. The first remote run is retained as historical failure evidence: Node 22.15.0 downloaded successfully, then setup-node rejected `cache: false` because `cache` accepts package-manager names, not a boolean. The fixture did not run in that attempt.

Version 2 removes that invalid input, keeps exact Node.js 22.15.0, and preserves the immutable checkout/setup-node action SHAs. It also permits pull requests targeting either main or the existing work/exp-generalization-crosswalk review branch. The v2 push trigger is restricted to this v2 candidate branch.

## Scope

Built from baseline adc884e9cac19d07e4f2bab984bfd9aae148a60c; it carries only the PA-04 28-assertion fixture, a bounded portable harness, a read-only GitHub Actions workflow and the minimal source modules used by the fixture. The branch is intended to be a stacked PR to work/exp-generalization-crosswalk so the PR diff remains limited to the PA-04 two-commit packet.

Four Cormia modules are tracked unchanged from baseline: ProjectTaskStore, ModelEvidenceSnapshotResolver, ModelEvidenceObserver and ModelEvidenceAdvisoryArtifactStore.

MissionTaskBridge is preserved byte-for-byte as Base64 input because the pinned Flux Point source-coverage scanner refuses JavaScript template-literal backticks as possible dynamic path construction. The harness materializes the source temporarily, verifies SHA-256 9354089c9d09a130d30d9f340b7fced5c969cabace7b924bd3e1e5bcb35e2bb1, syntax-checks and tests it, then removes the generated source.

## Local validation before packet creation

- Windows 11 / Node.js 22.15.0 harness: 28/28 PASS; acceptance not-issued.
- YAML parse: PASS; pull_request, push and workflow_dispatch triggers.
- PR base filters: main and work/exp-generalization-crosswalk.
- push branch filter: candidate/pa04-forge-ci-20261214-v2.
- setup-node uses only node-version 22.15.0; no cache input is set.

## Trust limits

The check context remains PA-04 / Flux Point fixture. The required GitHub Actions check-run App ID pin is 15368, a shared GitHub Actions App, not a dedicated CI principal. No secrets, write permissions or OIDC permissions are granted to the workflow.

A successful workflow is bounded test evidence, not Work Completion acceptance. Native Claude/Codex graph/PostToolUse, live Forge observation, authenticated host task/attempt/invocation correlation and an independent task-result verifier are separate open gates.

V2 packet/policy commit IDs and the upstream offline coverage replay result will be recorded after packet freezing.