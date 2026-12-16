# Revocation Anchor vs Execution Ledger Anchor — Domain Crosswalk

**Date:** 2026-12-16
**Status:** architecture boundary reconciliation; no new provider approval or TPM provisioning

## Decision

Two distinct anti-rollback domains are now explicitly tracked. The completed fake-port work belongs only to ADR-0009's signed revocation journal. It does not implement, qualify or provision the Execution & Budget Ledger anchor.

## Domain comparison

| Dimension | ADR-0009 revocation anchor | Execution & Budget Ledger anchor |
|---|---|---|
| Protected state | Signed revocation events and signed checkpoint | Atomic Ledger transactions: admissions, reservations, execution bindings, usage and settlement |
| Commit unit | One revocation-journal event/sequence and exact checkpoint digest | One fully durable atomic logical Ledger transaction/batch; partial batch anchoring prohibited |
| Current design | Existing revocation model, persistent journal/checkpoint store, fixed 136-byte dual-index profile | Separate candidate contract plus proposed ADR-0017/0018 receipt profiles |
| Host Authority role | `host.revocation.anti-rollback-anchor` already appears in the 43 required roles | Proposed roles `host-authority.execution-ledger.anchor-provider` and `host-authority.execution-ledger.anchor-bootstrap-pin`; not in current 43-role list |
| Provider identity/domain | Revocation-specific provider ID, generation and pinned Names | Distinct `anchorDomainId`, provider ID, installation scope, Ledger namespace, generation and bootstrap descriptor |
| NV profile | Candidate counter + ordinary 136-byte digest record | No NV profile selected; if TPM NV is selected, a new separately approved index pair is mandatory |
| Evidence | 66/66 fake-port conformance only; no TBS/hardware | No provider implementation, no hardware, no Ledger receipt or transaction-level anchor qualification |

## Non-reuse invariants

1. Do not reuse revocation NV handles, Names, `authValue`s, counter baseline, generation ID, record, journal, checkpoint, provider ID or receipt as Ledger anchor state.
2. Do not route Execution Ledger transactions through `createPersistentLocalRevocationReconciler`; it verifies revocation tokens and revocation checkpoints, not accounting transactions or overlapping reservation projections.
3. Do not add a Ledger anchor to the current Host Authority 43-role inventory without an explicit design/owner decision. Its proposed role IDs remain candidates only.
4. Do not expose either anchor's raw methods, TPM handles or authorization references through the generic Runtime IPC surface.
5. Do not create the protected `host-authority-provider-composition.mjs` with fake providers. It remains intentionally absent until every required independent authority is actually available and verified.

## What was qualified on 16 December

The revocation candidate now composes the existing persistent revocation store/reconciler with the dual-index controller through the controller's existing `readAnchor()` / `advanceAnchor()` monotonic-provider interface. Integration test verifies one canonical revocation journal event and matching signed-checkpoint fixture, exactly one 136-byte record write, exactly one counter increment and exact readback of the event digest. Dedicated GitHub Actions [run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206) passed 66 tests under Node 22.24.0.

This is fake-port-only evidence. No TBS context, Windows service, DPAPI, actual NV index, key, service SID or hardware TPM was accessed or provisioned. The revocation controller/store remain `testOnly` / `productionEligible=false`.

## What remains open for the Execution Ledger

- Freeze the Ledger's transaction-level commit unit and its link to overlapping reservation/projection updates.
- Approve canonical transaction/head digest and ADR-0017 `LedgerCommitReceipt` fields.
- Approve ADR-0018 `DurableCreateReceipt` and `AuthenticatedAnchorReceipt` envelopes; their receipt digests do not substitute for provider-native authentication.
- Select the independent trust-root family and threat model: new dedicated TPM NV pair, protected OS primitive, remote witness or separately reviewed composition.
- Define distinct Ledger domain/provider/generation/namespace/bootstrap pin, and recovery/migration ceremony.
- Only then propose the additional Host Authority provider role(s), preserving the existing 43-role inventory until approved.

## Source records

- `docs/adr/0009-proposed-local-authority-bootstrap-consent-and-revocation-anchor.md` — revocation authority model.
- `docs/architecture/WINDOWS_TPM_NV_DUAL_INDEX_REVOCATION_ANCHOR_2026-12-12.md` — revocation NV profile.
- `docs/operations/EXECUTION_LEDGER_ANTI_ROLLBACK_ANCHOR_PROVIDER_CONTRACT_V0.1_CANDIDATE_2026-12-13.md` — separate Ledger anchor contract candidate.
- `docs/adr/0017-proposed-ledger-commit-receipt-profile.md` — proposed external Ledger commit receipt.
- `docs/adr/0018-proposed-ledger-provider-receipt-envelopes.md` — proposed internal provider receipts.
- `docs/operations/HOST_AUTHORITY_PROVIDER_GRAPH_CONTRACT_2026-12-13.md` — 43-role graph and fail-closed composition boundary.
## Source inventory synchronization gap — 2026-12-16

The local worktree's 43-role preflight and read-only Windows inventory collector are not yet present on this remote candidate branch. The current local source-artifact map for `host.revocation.anti-rollback-anchor` still lists only `local-revocation-anchor-model.mjs` and `windows-tpm-nv-anchor-record-codec.mjs`; it needs to add `runtime/host/persistent-local-revocation-store.mjs` and `runtime/host/windows-tpm-nv-dual-index-anchor-controller.mjs`.

The four preflight/inventory source and test files were checked on the branch and returned not found. They were not copied in isolation because the inventory collector imports additional Windows authority/provider dependencies that also need a coordinated source/test bundle. Publish that bundle as a separate reconciliation step; do not mark the role available merely from source-file presence.

Until then the remote branch's fake-port tests establish code-level revocation integration only. The production provider role remains unavailable; the protected Host Authority provider composition remains absent. This is a repository synchronization gap, not an additional production readiness claim.
