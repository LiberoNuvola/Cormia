# Windows Host Authority Read-only Inventory — live observation

**Observed at:** 2026-12-16T19:29:10.386Z  
**Candidate:** `work/reconcile-exp-generalization-20261212`  
**Probe:** `scripts/probe-windows-host-authority-readonly-inventory-v0.1.mjs`  
**Classification:** `observed-untrusted-candidate` / `not-authorized`

## Summary

The live read-only collector observed all 43 required Host Authority provider roles:

| Source inventory classification | Roles |
| --- | ---: |
| Mapped and all mapped source artifacts present | 33 |
| Not mapped | 10 |
| Mapped source absent | 0 |
| Source unreadable / otherwise unclassified | 0 |
| **Total required roles** | **43** |

This counts source-map presence only. It does not mean 33 providers are implemented, available, independently verified, host-owned or production eligible.

## Source checkout identity and evidence scope

The probe ran from the local Windows checkout on branch `work/reconcile-exp-generalization-20261212`, local HEAD `321ab23e5594572f49880e15f51809c95727ac6c`. That worktree was dirty and contained unrelated modified and untracked files during this observation.

Therefore this inventory and its source-file digests describe the **on-disk local candidate snapshot at the observed timestamp**. They must not be treated as a clean-checkout attestation or as proof that every digest equals the GitHub branch tip. The GitHub-published source-map bundle and its Windows regression gate are separately evidenced by commit `f0f59b0980726445f144bf29e795defc963a374d`, test-fix commit `6072a6493d2b7f74d069016dd5b35a37252a8352`, and CI run #2 success. No local worktree synchronization, cleanup, staging or commit was performed for this observation.


## Host observation

- Current process principal resolved as an authenticated non-System Windows account. This is an OS process identity only; it does not prove a human operator, project steward or project authority.
- Windows installation scope resolved with status `verified`; `isTrustAnchor=false`. It is an installation identifier, not a trust anchor.
- `CormiaHostAuthority` and `CormiaRuntime` are both not registered. Consequently service identity, service ACL and package-integrity proof are classified as missing.
- The protected provider composition module `runtime/authority/windows/host-authority-provider-composition.mjs` is absent from the candidate repository and was not imported or executed.

## Ten unmapped roles

1. `host.operator.consent`
2. `project.registration-verifier`
3. `project.consent.receipt-verifier`
4. `project.mandate.revocation`
5. `project.host-policy`
6. `immortal.gov29.canonical-replay`
7. `immortal.operation-decision-evidence`
8. `task.result-verifier`
9. `task.evidence-writer`
10. `resource.independent-lease-provider`

## Revocation anti-rollback source map

The role `host.revocation.anti-rollback-anchor` reports `source-present` for all four mapped artifacts:

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| `runtime/reference-worker/local-revocation-anchor-model.mjs` | 10,614 | `9ee3a7fbbb46040d88c350eb93f932400be5152ea98fc35b09553601394b8dbe` |
| `runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs` | 7,597 | `69dcbc1059764668ff82d92da9926e601cec34e3d1c62f59659fc991b5b5f650` |
| `runtime/host/persistent-local-revocation-store.mjs` | 25,780 | `122f014e97f447fb882c49caa63d9e7ee3c41e49ee5da052c9f5e883c06ce9be` |
| `runtime/host/windows-tpm-nv-dual-index-anchor-controller.mjs` | 19,693 | `a0782926edf5ff7f2c9e7d3c89ed47235c2b64a949e2eec8991cb1f0d951748c` |

Despite source presence, the preflight snapshot for this role remains:
- `availability=unavailable`
- `productionEligible=false`
- `hostOwned=false`
- `identityVerified=false`
- `evidenceStatus=none`
- `providerRef=null`, `contractVersion=null`

No TPM provider activation or hardware/TBS call is implied by this inventory.

## Preflight result

**Status:** `BLOCKED`  
**Blockers:** 304

| Blocker | Count |
| --- | ---: |
| `PROVIDER_UNAVAILABLE` | 43 |
| `PROVIDER_NOT_PRODUCTION_ELIGIBLE` | 43 |
| `PROVIDER_NOT_HOST_OWNED` | 43 |
| `PROVIDER_IDENTITY_UNVERIFIED` | 43 |
| `INDEPENDENT_PROVIDER_EVIDENCE_MISSING` | 43 |
| `PROVIDER_HOST_CONTEXT_MISMATCH` | 43 |
| `PROVIDER_IDENTITY_METADATA_INCOMPLETE` | 43 |
| `HOST_PACKAGE_PROOF_MISSING` | 1 |
| `HOST_SERVICE_IDENTITY_MISSING` | 1 |
| `HOST_SERVICE_ACL_PROOF_MISSING` | 1 |

The counts are intentionally retained by blocker class. The three host-level blockers remain distinct from the 301 per-provider blockers.

## Read-only assertions

The inventory reported:
- source files remained read-only;
- Windows service queries were read-only;
- no service configuration changes;
- no services started;
- no keys or pins created;
- no projects registered;
- no task sessions opened;
- no Resource Leases acquired;
- protected provider graph not imported;
- no workspace files written by the probe.

## Interpretation and next gate

The source-map synchronization and Windows CI test gate are complete. The actual host is still not authorized: neither Windows service exists, package/identity/ACL proof is missing, the protected provider-composition module is absent, and all 43 provider records lack independently verified evidence and host binding.

The next work must address the ten unmapped roles and the real host ownership/evidence path without weakening the metadata-only evaluator. Do not install/start services, provision TPM NV state, or set any provider to production eligible as part of source-map reconciliation.
