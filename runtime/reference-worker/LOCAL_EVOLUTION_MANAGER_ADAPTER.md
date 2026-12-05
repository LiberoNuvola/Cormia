# Local Evolution Manager adapter

**Status:** host-only evaluation contract; still not connected to the existing Agent or Runtime tool registry.

The existing SelfImprovementManager has a deliberately narrow candidate lifecycle:
- fixed source snapshot and baseline/candidate trees;
- candidate-only writes and SHA-preconditioned patches;
- append-only hash-linked journal checked on read;
- host syntax verification and isolated read-only Docker testing;
- evidence-gated evaluation;
- human review packet;
- automatic promotion disabled.

Cormia keeps the candidate API and evaluation controller separate. The candidate API never contains an evaluation or promotion method.

## Fixed source profile

The candidate adapter accepts exactly four source-map keys:
- `resource-manager.mjs`
- `evolution-manager.mjs`
- `resource-manager.test.mjs`
- `evolution-manager.test.mjs`

The two baseline test entries must both map to the existing `self-improvement.test.mjs`. Source paths must be the corresponding files under `<workspaceRoot>/self-improvement`. The LLM cannot choose source paths.

## Candidate-facing operation allowlist

`bindEvolutionRun(manager, runId)` returns only:
- `readCandidate`: allowlisted source/baseline/candidate-test reads, at most 120 lines;
- `writeCandidate`: candidate-specific tests only, at most 64 KiB, credential-pattern scan;
- `applyPatch`: two implementation modules or candidate-specific tests, full SHA-256 precondition and exact anchor count;
- `reviewPacket`: bounded human-review packet;
- `runId`: fixed run identity.

The returned object's exact keys are contract-tested. It has no `evaluateFromTrustedHost`, `evaluate` or `promote` operation. Do not construct model tools by enumerating every export in the reference-worker directory: register this explicit allowlist only.

## Host-only evaluation controller

Evaluation is isolated in `immortal-evolution-manager-host-controller.mjs`. The only intended caller is trusted host orchestration code. It must not be registered as a model tool or exposed through a generic tool-discovery surface.

Before calling the existing `SelfImprovementManager.evaluate`, it fails closed unless:
- the run is still `candidate_open`;
- `workspace_verify` contains exactly one successful SHA-256 entry for each of the two implementation modules, with no duplicate, missing or extra path;
- the controller re-reads both current candidate files and both hashes match the syntax receipt;
- the syntax receipt and test receipt bind the same run ID, fixed source-map digest and current candidate digest;
- receipts carry distinct IDs, runner/job identifiers, and bounded UTC start/end times;
- the test receipt identifies the fixed candidate-only, read-only, no-network profile, records a SHA-256 image digest and binds its read-only mount to the candidate digest;
- the run remains open immediately before evaluation.

The controller passes a normalized candidate snapshot and its digest into the manager evaluation evidence. This reduces stale/mismatched evidence acceptance at the Cormia adapter boundary.

## Trust limits that remain

The receipt fields are not digital signatures. This adapter cannot establish who produced a JSON receipt, whether the recorded image digest is the host's approved pinned digest, or whether the local manager atomically rechecks the candidate digest while transitioning to evaluation. The host integration must obtain receipts directly from the actual isolated runner, keep the controller host-only, pin/verify the expected image digest in trusted host configuration, and make the manager's evaluation transition compare-and-set against the same immutable candidate snapshot. Until those host-side conditions exist and are tested, R1 is **improved but not fully closed** and the adapter is not production evidence.

R2 is only partially addressed at the interface boundary: the candidate object no longer carries privileged evaluation/promotion methods, and tests assert its exact keys. A real Agent/Runtime tool registry has not been found or wired; before integration it must register only the candidate allowlist and exclude the host-controller module. No code change here enables a new Agent loop.

## Promotion boundary

Candidate eligibility is not production approval, code safety proof or authority to change the running Agent. The reference adapter has no promotion method. Human review remains external and independent.

## Verification scope

The GitHub Actions compatibility workflow runs syntax checks and both Node-native adapter suites. These are isolated contract tests using fake managers and synthetic receipts. They do not run the local Windows Agent, Granite, Docker, the user's actual Evolution Manager, or an actual candidate lifecycle. The aggregate local probe continues to inspect existing journals and read a bounded candidate excerpt only; it does not evaluate or promote.
