# Windows-native Task Route Catalog storage and writer boundary — candidate contract

**Date:** 2026-12-16  
**Status:** design candidate only; not an ADR and not adopted  
**Branch:** `work/reconcile-exp-generalization-20261212`

## 1. Why this contract is needed

The candidate route source now has three distinct parts:

- `signed-task-route-provider.mjs`: read-only signature and claims verifier;
- `persistent-task-route-catalog.mjs`: a local append-only journal;
- `authenticated-task-route-issuer.mjs`: a coordinator that validates host-resolved task admission and trust ports before signing, persisting and reading back one immutable route.

The local candidate tests pass (13 catalog/issuer tests and 16 signed-route tests). The complete Host Authority + route candidate CI run passes 72/72 on `windows-latest`. This is source/test qualification, not a production storage or service qualification.

The current catalog is deliberately `testOnly=true` / `productionEligible=false`. Its implementation uses a Node local filesystem journal, lock file opened with `wx`, append writes, file-handle `sync()` and best-effort directory sync. These mechanisms do not establish protected Windows ACLs, service ownership, cross-process crash recovery, write-through durability, reparse-safe handle semantics or anti-rollback. The candidate must not be activated as a service provider.

## 2. Reuse boundaries — no second Windows service

The 14 December Host Authority design already records a separate native **read-only Project Mandate Store** path: fixed-root native C# reader, Host Authority service-host command, protected Node client and adapter to the signed-mandate verifier. Its candidate has no list/create/replace/delete operation; Host Authority is read-only, Runtime is excluded, and a separate authenticated operator writer is still missing. Its service ACL, real SCM identity, ProgramData root and live service execution are not qualified.

Therefore:

- Reuse the existing planned Host Authority Windows service and authenticated Named Pipe boundary as the single host process boundary; do not create a second service, Supervisor, Registry or generic storage daemon.
- Do **not** broaden the Project Mandate Store reader, descriptor store or bootstrap-pin Trust Store into a route writer.

The 14 December Mandate Store candidate has a deliberately different writer model: SYSTEM and a separately enrolled operator user SID are the write principals; Host Authority is read-only, Administrators are read-only and Runtime is excluded. The operator SID is not trusted from a shape check; it must come from a host-owned enrollment source and an authenticated interactive consent-channel token. This ACL must **not** be copied wholesale to the route catalog. A Task Route record is committed by the Host Authority issuer only after it has verified task admission, project binding, mandate, operator consent and revocation. The proposed route namespace therefore requires a separately reviewed DACL in which only the authenticated Host Authority service can append; Runtime receives only the read-only verified route result through the pipe and has no direct filesystem access. The exact SYSTEM/Administrators/service SID ACE set remains open for owner/security review.

The 14 December native Mandate Store reader and service-host code are still candidate-only and not present in the published branch snapshot as of this design review; the service is not registered on the machine. Their existence in the dirty local worktree or Notion history is not proof of a deployed service or qualified ACL.
- Keep a physically/logically separate Task Route Catalog namespace and API. Mandate records, descriptor/pins, PA-04 consent state, revocation state and route records must not share an interchangeable record namespace or authority.
- Runtime/Core may receive only the read-only verified route result through the existing Core port contract. It must not receive the catalog writer, catalog path, signing-key handle or arbitrary storage commands.
- Route issuance remains an Host Authority operation, called only after independent host resolution of task admission, active project registration, Project Binding, mandate, operator identity/consent, revocation and issuer/key identity.

## 3. Proposed production port separation

This section specifies requirements, not frozen method names or a committed API.

### Read-only route reader

A Host Authority-owned reader accepts only a bounded `taskRef`, resolves the record within the installation-scoped route namespace, validates canonical record framing and returns the signed receipt bytes. The existing ES256 verifier continues to validate signature, issuer, type, task binding, project binding digest, manifest digest, installation scope and validity interval. A missing route is distinct from a corrupt, inaccessible or incomplete record.

The Runtime-facing adapter exposes only `resolveVerifiedTaskRoute({ taskRef })`. It must not expose raw JWS bytes, file paths, catalog snapshots, revisions, writer functions or a caller-selected project/repository.

### Authenticated append writer

The writer is private to Host Authority. It accepts a complete signed route receipt plus the expected catalog revision, and performs a create-exclusive append/commit. It rejects:
- a taskRef already bound to different signed route bytes;
- the same event ID reused with a different token digest;
- stale expected revision or stale chain predecessor;
- a receipt whose task, project, manifest, Project Binding or installation-scope claims do not match the already verified host admission;
- writes from Runtime, the model, arbitrary user processes or callers without the required host-side authorization.

The issuer performs post-commit read-back through the read-only verifier and returns success only after exact task/project/manifest/binding/readback agreement. A crash after a durable commit but before the response must be retry-safe: the next request revalidates current authorities and returns the same immutable route, never a second binding.

The current `authenticated-task-route-issuer.mjs` itself is hard-coded `productionEligible=false`, even when its injected ports are marked production-eligible. This is an intentional candidate ceiling, not a defect to bypass with a wrapper flag. A production adoption would require a separately reviewed, versioned composition/issuer contract whose eligibility is derived from all required real provider identities, service ownership and evidence; the current candidate must remain non-production.

## 4. Storage and recovery requirements before implementation

The production backing store must be rooted at an installation-scoped, host-owned protected directory. No path, filename, projectRef, repositoryRef, issuer, manifest digest or ACL is selected by model/caller input.

The selected native implementation must establish:
1. **Windows object safety:** handle-based rejection of reparse points, parent-directory substitution and time-of-check/time-of-use races; explicit owner and DACL review.
2. **Single-writer semantics:** cross-process serialization and revision compare-and-set, not only a same-process promise queue or an unowned lock file.
3. **Durable commit:** documented write-through/flush ordering for data and directory/metadata, with explicit behavior on power loss and filesystem errors.
4. **Canonical records:** fixed encoding, exact field set, domain-separated event digest, monotonic sequence, prior-event link and signed receipt digest. Do not silently truncate or repair malformed/torn tails.
5. **Crash/retry contract:** crash points before write, partial write, after durable write, after anchor commit and before ACK; retry/idempotency and quarantine behavior are specified and tested.
6. **Rollback/restore detection:** the journal hash chain detects modification and broken linkage, not restoration of a previous fully valid snapshot. A separate high-water/anti-rollback contract is required. Do not silently reuse the revocation anchor, PA-04 consent sequence or trusted-time state; those are distinct continuity domains. The exact physical anchor technology remains undecided.
7. **Key custody:** production route receipts require a host-owned CNG non-exportable signing identity, independently enrolled trust pin and lifecycle/revocation policy. Test P-256 keys and a test signer never satisfy this gate.

## 5. Manifest and authority assumptions

The issuer may accept only a host-produced Task Admission result whose manifest verification reference and canonical manifest digest have already been independently established. The route candidate does not make the current draft IMMORTAL-AEP Task Manifest schema a finalized normative signing contract. A route receipt is routing metadata, not a Task Authority grant and not a normative IMMORTAL allow decision.

The route does not replace the pre-PLAN, pre-EXECUTE and pre-write rechecks already performed by the Project Runtime Registry and Supervisor. It cannot grant operations, widen a mandate, bypass consent/revocation or decide which project the model should work on.

## 6. Required qualification matrix

Before a production implementation may be considered:
- same-task concurrent append from distinct processes, stale revision, lock owner death and restart;
- crash injection at every write/flush/commit/ACK boundary;
- truncated tail, modified event, duplicate event, sequence gap, replay of an old but valid journal snapshot and VM/backup restore;
- parent-directory junction/reparse substitution and symlink/reparse swaps between checks and open;
- actual ProgramData ACL, service SID membership, Host Authority service identity, Runtime denied write, operator writer separately authenticated;
- real CNG key identity, signing/verification, pin enrollment, key retirement and compromise cutoff;
- route retry after a lost ACK, immutable duplicate response and rejection after Project Binding/mandate/consent/revocation changes;
- protected composition integration while the Runtime receives only the read-only route verifier.

No one of these qualifications is implied by the present 72/72 candidate test result.

## 7. Current status and non-actions

- Existing Host Authority role `task.route-provider` now maps verifier, catalog, issuer and shared async JWS profile.
- The candidate catalog and issuer remain `productionEligible=false`; the provider snapshot stays unavailable, not host-owned, identity-unverified and evidence-free.
- The 43-role Host Authority preflight remains **BLOCKED** with the observed 304 blockers.
- The Project Mandate Store remains its own read-only path; its separate writer and real operator identity are not qualified.
- The planned Host Authority service is not registered on the machine. No service, DACL, ProgramData store, route record, project, mandate, consent, key, pin, task session, Resource Lease, TPM/TBS operation or protected provider composition has been activated.

This contract is a decision/review basis for the next implementation slice only. No ADR, schema, active resolver, Supervisor, Registry or runtime composition is changed by this note.
