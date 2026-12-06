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

The controller requires a new host-manager port and has **no fallback** to the legacy `evaluate()` method:

```js
await manager.evaluateIfCandidateSnapshot(runId, {
  expectedCandidateDigest,
  candidateSnapshot,
  evidence: {
    workspaceVerify,
    workspaceTest,
    benchmark,
    capabilityEvidence,
    evaluationProfileId
  }
});

// Required return shape:
{
  runId,
  candidateDigest, // digest actually checked under the manager lock
  evaluation      // existing evaluation result
}
```

The controller calls this port only after checking:
- the run is still `candidate_open`;
- `workspace_verify` contains exactly one successful SHA-256 entry for each implementation module, with no duplicate, missing or extra path;
- the controller re-reads both candidate files and both hashes match the syntax receipt;
- both receipts bind the same run ID, fixed source-map digest and candidate digest;
- receipt IDs are distinct and include runner/job IDs and UTC time windows;
- the test receipt identifies the candidate-only, read-only, no-network profile, has an image digest that exactly matches the immutable `expectedImageDigest` supplied by trusted host configuration, and binds the mount to the candidate digest. The host runner must independently confirm that the local Docker image ID/RepoDigest corresponds to that approved digest before starting the container; the controller rejects a merely well-formed but unapproved digest.

**The manager-side port is the atomic boundary.** Its implementation must acquire one exclusive per-run lock, then inside that same critical section:
1. reload the run state and require `candidate_open`;
2. re-read the exact candidate implementation files from disk, recompute their SHA-256 values and the canonical candidate digest from the file bytes (not from caller-provided metadata);
3. compare that digest with `expectedCandidateDigest` and the supplied snapshot;
4. validate the evidence binding and compute the evaluation;
5. append the evaluation event and save the state before releasing the lock;
6. return the run ID, digest actually checked and evaluation result.

Every operation that can create, replace, patch or otherwise mutate candidate files/state — including `writeCandidate` and `patchCandidate` — must acquire the **same per-run lock**. A controller-only lock is insufficient. If more than one manager process can access the same runs directory, the lock must also serialize across processes. The manager must never call the legacy read-then-evaluate sequence outside this critical section.

The host controller verifies the manager's return envelope and refuses a missing or mismatched digest. Contract tests use a fake manager to exercise the port and simulate candidate drift between controller pre-read and the manager compare-and-set. They do not prove that the local manager's lock implementation is correct.

## Trust limits that remain

The receipt fields are host-generated evidence objects, not digital signatures. The controller checks that the test receipt's `imageDigest` exactly equals a host-supplied `expectedImageDigest` with SHA-256 digest form; it cannot itself establish who produced a JSON receipt or whether the host runner truthfully inspected and executed that immutable local image. The trusted host runner must verify the image ID/RepoDigest before invocation and keep receipt construction outside model-controlled code. The historical local manager interface exposed `evaluate()`, not `evaluateIfCandidateSnapshot()`; the new controller therefore rejects that legacy manager until the local source implements the required shared-lock compare-and-set port. The currently available source excerpts are historical and are not a live audit of the present PC files. R1 remains **OPEN** until the port is implemented and tested against the actual manager and runner.

R2 is only partially addressed at the interface boundary: the candidate object no longer carries privileged evaluation/promotion methods, and tests assert its exact keys. A real Agent/Runtime tool registry has not been found or wired; before integration it must register only the candidate allowlist and exclude the host-controller module. No code change here enables a new Agent loop.

## Promotion boundary

Candidate eligibility is not production approval, code safety proof or authority to change the running Agent. The reference adapter has no promotion method. Human review remains external and independent.

## Verification scope

The GitHub Actions compatibility workflow runs syntax checks and both Node-native adapter suites. These are isolated contract tests using fake managers and synthetic receipts. They do not run the local Windows Agent, Granite, Docker, the user's actual Evolution Manager, or an actual candidate lifecycle. The aggregate local probe continues to inspect existing journals and read a bounded candidate excerpt only; it does not evaluate or promote.


## Exact Docker image pin — 6 December 2026

The host controller now requires an explicit `expectedImageDigest` argument from trusted host configuration. The test receipt is accepted only when its `imageDigest` is exactly equal to that approved value and both have the full `sha256:<64 lowercase hex>` form. A floating image tag or an arbitrary syntactically valid digest is insufficient. The host runner remains responsible for confirming the local image's RepoDigest and executing by immutable image ID with image pulling disabled. This binds the controller's evaluation profile to an approved image reference; it does not cryptographically authenticate the host process or Docker daemon.

## Full candidate-tree snapshot v2 — 5 December 2026

The host controller requires `manager.readCandidateSnapshot(runId)`. Its result contains:
- `schema: cormia-evolution-candidate-snapshot-v2`;
- `runId` and the fixed `sourceMapDigest`;
- `candidateDigest`, calculated over the complete candidate file set;
- `files`, with one `{path, bytes, sha256}` entry for every file currently in the candidate tree.

The complete tree includes both implementation modules, the duplicated baseline test entries created by the source map, and any candidate-authored test files. The `workspace_verify` receipt still lists exactly the two implementation modules, while its `candidateDigest` and the `workspace_test.mountDigest` bind the full candidate tree. This prevents a test-only edit after the isolated test run from reusing an older passing receipt.

The local `SelfImprovementManager` source supplied for this change implements the v2 snapshot contract. Its compare-and-set operation re-reads all candidate files and recomputes the digest under the same per-run lock as writes and patches. The Cormia controller and fake-manager contract tests have been aligned to v2.

Verification performed in the isolated Node.js verification environment: 57/57 local Evolution Manager tests passed, including a separate Node process writing to the same run and a patch/evaluation race; 14/14 Cormia host-controller contract tests passed. A synthetic bridge check exercised the Cormia host controller against the modified manager source and matched the source-map/full-tree digests. These are not a native Windows execution of the user's installed Agent or Docker runner, and they do not authenticate real runner receipts or pin verification.

R1 remains open until the modified manager files are installed and tested on the Windows host with the actual runner and receipt producer. R2 remains not integrated until the real Agent/Runtime registry is tested with the explicit candidate allowlist and the host controller excluded.
