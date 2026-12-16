# Persistent Task Route Catalog and Authenticated Issuer — candidate reconciliation

**Date:** 2026-12-16  
**Branch:** `work/reconcile-exp-generalization-20261212`

## Purpose

Record the existing candidate route-source work discovered during reconciliation of the Windows Host Authority inventory. This note supersedes the 15 December statement that no durable route catalogue or authenticated issuer candidate existed. It does not declare the Host Authority route role production-qualified.

## Candidate components now included

- `runtime/host/signed-task-route-provider.mjs`: read-only ES256 route receipt verifier implementing the existing Core `resolveVerifiedTaskRoute({ taskRef })` contract.
- `runtime/host/persistent-task-route-catalog.mjs`: append-only local journal mapping one taskRef to one immutable signed route; canonical record validation, event digest chain, exclusive lock, revision compare-and-set, idempotency, torn-tail rejection and read-back.
- `runtime/host/authenticated-task-route-issuer.mjs`: candidate host-side issuance coordinator; obtains task admission and project descriptor from host ports, resolves Project Binding, operator principal, issuer/key identity and installation scope, checks mandate/operation coverage, consent and mandate revocation, signs the exact route receipt, persists it and verifies read-back.
- `runtime/reference-worker/local-es256-jws-profile-async-v0-1.mjs`: shared async ES256 profile used by signing and verification.
- Existing mandate authority and canonicalization dependencies required by the issuer are included as source dependencies; their independent authority roles remain separate.

The route-specific source map for `task.route-provider` now names the verifier, catalog, issuer and shared JWS profile. The mandate verifier remains a separate Host Authority role; the route issuer does not replace or subsume mandate authority.

## Verification

On the local Windows candidate worktree:

- Syntax checks passed for the route verifier, persistent catalog, authenticated issuer, async JWS profile and mandate/canonicalization dependencies.
- Candidate route + inventory regression: **72 passed / 0 failed / 0 skipped**.
  - 43 tests: Host Authority metadata preflight, Windows process principal, installation scope and read-only inventory.
  - 16 tests: signed Task Route verification and failure cases.
  - 13 tests: persistent catalog and authenticated route issuer, including idempotency, no-rebind, compare-and-set, Project Binding mismatch, mandate operation coverage, consent/revocation requirements and rejection of missing/non-production trust ports.

The dedicated GitHub Actions workflow runs the same combined suites on `windows-latest`. Its new CI run must be inspected separately; the local 72/72 result is not a CI result.

## Explicit qualification limits

All three route components remain candidate-only. The catalog reports `testOnly=true` and `productionEligible=false`; the issuer reports `productionEligible=false`. Tests use temporary directories, ephemeral software P-256 keys and explicit test-only authority ports.

Not qualified:
- protected Windows service identity and exclusive service DACL;
- native protected storage, ProgramData ownership, reparse-resistant handle/locking semantics and durability across power loss;
- a real CNG-backed non-exportable production signing key, pinned issuer and key lifecycle;
- anti-rollback and backup/restore/fork reconciliation for the route catalogue;
- an independently approved final Task Manifest canonicalization/signing contract (the issuer consumes a host-verified admission/digest; it does not make the draft AEP schema normative);
- protected Host Authority composition or Runtime/Supervisor wiring.

The route is immutable per taskRef in the candidate catalog. A changed project binding or manifest cannot silently replace an existing route; it fails closed. The signed route does not authorize task execution by itself: Registry/Supervisor still revalidate project binding, mandate, consent, revocation, normative policy, manifest and workspace context.

## Inventory and authority status

The inventory source map now lists the route verifier, persistent catalog, authenticated issuer and async JWS profile under the existing `task.route-provider` role. This increases the fidelity of source discovery only.

The provider snapshot must remain:
- `availability=unavailable`
- `productionEligible=false`
- `hostOwned=false`
- `identityVerified=false`
- `evidenceStatus=none`

The Host Authority preflight remains **BLOCKED** with its 43 roles and current 304 blockers until real production providers, host identity, independent evidence and protected package/service boundaries are qualified. No route was issued to a real project, no service/key/pin/mandate/consent was created, no task session or Resource Lease was opened, and the protected provider graph was not imported.

## Non-changes

No `main`, other branch, local checkout, unrelated dirty/untracked file, active schema or ADR was changed. No runtime, service, key, pin, project, route, mandate, consent, task session, lease, TPM/TBS or provider activation occurred.
