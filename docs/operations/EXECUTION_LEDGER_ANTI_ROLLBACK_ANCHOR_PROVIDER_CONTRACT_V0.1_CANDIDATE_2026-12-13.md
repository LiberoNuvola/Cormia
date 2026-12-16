# Execution Ledger Anti-Rollback Anchor Provider — contract candidate v0.1

**Date:** 2026-12-13
**Status:** source-grounded design candidate; not normative, provisioned or implemented
**Scope:** independent continuity/anti-rollback anchor for the host-wide Cormia Execution & Budget Ledger.

## 1. Purpose and security claim

The Execution & Budget Ledger is an append-only logical record of admissions, reservations, task-claim bindings, execution identities, observations, cancellation, usage and settlement. A hash chain can detect a malformed or internally inconsistent history, but it cannot detect replacement of the complete store with an older, internally valid prefix.

This contract defines a separate Host Authority-owned anchor whose protected state identifies the latest committed Ledger head. Its purpose is to make rollback, fork, unauthorized reinitialization and ambiguous recovery detectable before the Ledger is allowed to admit new work or commit new accounting state.

The anchor does **not** prove that every event is true, that a worker stopped, that usage was measured correctly, that a mandate is valid, or that the host clock is UTC. Those claims remain with their respective qualified providers and evidence. The anchor protects continuity of the Ledger's committed history only.

## 2. Separation from existing revocation and TPM work

The following existing components are references, not implementations to reuse:

- `local-revocation-anchor-model.mjs` is an injected-port reconciliation model for a signed revocation journal. It expects a `readAnchor()` and atomic `advanceAnchor(expected,next)`; it has no storage provider, hardware I/O, service identity or production qualification.
- `windows-tpm-nv-anchor-record-codec.mjs` is a pure 136-byte codec/classifier for a proposed dual-index **revocation** profile. It performs no TBS/TPM calls, authorization handling, provisioning or persistence.
- `WINDOWS_TPM_NV_DUAL_INDEX_REVOCATION_ANCHOR_2026-12-12.md` is a separate revocation-anchor candidate, not an Execution Ledger deployment authorization.
- The six currently observed TPM NV indexes include unknown-purpose/manufacturer-range entries. They must remain untouched. No existing revocation index, unknown-purpose index, key, authorization value or checkpoint is shared with the Execution Ledger.

The Ledger anchor requires a distinct domain, provider identity, generation, bootstrap ceremony, protected descriptor, namespace and independently reviewed trust root. If a future implementation uses TPM NV, it must provision a separately approved pair of new Cormia-owned indices for this purpose; it must not borrow the revocation profile's live state or silently reuse its handles, Names, secrets or generation.

## 3. Threat model and limits

### In-scope threats

- Restore of an older but internally valid Ledger backup.
- Replacement of the current Ledger with a shorter valid prefix.
- Forked histories that share a prefix and then diverge.
- Replay of an old anchor receipt or stale compare-and-set request.
- Duplicate writers, concurrent advance attempts and lost responses.
- Process/host crash between durable Ledger-record write, anchor advance and response delivery.
- Accidental or malicious deletion/recreation of an anchor object, including same-name or new-generation confusion.
- Copying a Ledger and its ordinary local metadata to another host or installation scope.
- Restore of a backup whose anchor generation, provider identity, namespace or head does not match the current protected anchor.

### Out of scope unless separately qualified

- Compromise of the Host Authority service identity or its full trust root.
- Physical TPM replacement, firmware compromise or malicious hardware.
- Administrator/owner-level deletion if the bootstrap trust root and all independent witnesses are also compromised.
- False but correctly authenticated event content or incorrect metering.
- Trusted UTC, expiry evaluation, process termination or Docker daemon truth.
- Availability during anchor outage.

No single local file, hash chain, mutable head file, DPAPI envelope or backup stored beside the Ledger is an independent anti-rollback root merely because it is ACL-protected or encrypted.

## 4. Trust domains and identities

A production profile must bind, at minimum:

- `anchorDomainId`: fixed domain string for the Execution & Budget Ledger; domain-separated from revocation, mandate, project lifecycle and host package state.
- `providerId`: stable identity of the independently qualified anchor provider implementation and its protected service instance.
- `installationScopeRef`: immutable host installation identity, not a caller-selected path.
- `ledgerNamespaceRef`: host-generated fixed namespace identity registered in protected Host Authority composition.
- `generationId`: random, non-reusable generation identifier created only during the authorized bootstrap ceremony.
- `anchorObjectIdentity`: hardware object Name/handle profile, remote witness identity, or other provider-native identity pinned in the bootstrap descriptor.
- `bootstrapDescriptorDigest`: digest of the exact protected descriptor that binds the identities and policy.
- `sequence` and `headEventDigest`: committed Ledger sequence and digest.
- `previousAnchorDigest`: digest of the immediately prior anchor state, or the defined genesis sentinel.
- `policyVersion` and `recordSchemaVersion`.

All canonical digests must use explicit domain separation and a versioned canonical encoding. Identity values are host-generated and must not be supplied or rebound by Runtime, task, model, Mission or worker input.

The provider must authenticate its read and advance receipts to the protected Host Authority caller. A receipt must bind provider/domain/generation/installation/namespace, expected prior state, resulting state, operation identity, outcome and provider evidence. A bare JSON object returned by an untrusted process is not an authenticated anchor receipt.

## 5. Independence requirements

The anti-rollback trust root must be outside the rollback domain it protects. Merely placing the anchor file in another folder on the same restorable volume is insufficient.

A provider qualification dossier must state precisely which attacker can roll back which storage domains and what remains independent. Candidate trust-root families include:

1. **Dedicated TPM NV anchor:** newly provisioned Cormia-owned hardware state, with exact Names and attributes pinned by a separately protected bootstrap descriptor. This may resist ordinary disk-image rollback, but does not by itself resist deletion/recreation by an actor able to destroy both the NV objects and the bootstrap trust root.
2. **Protected service/OS anchor:** only acceptable if the relevant state is backed by a hardware-protected or otherwise non-rollbackable primitive and its service identity, ACL, recovery and anti-rollback behavior are independently demonstrated. An ordinary local file or DPAPI encryption alone is not sufficient.
3. **Remote witness:** independently administered service that stores a monotonic per-installation head and authenticates compare-and-set receipts. Its availability, identity, operator separation, retention and split-brain behavior must be qualified.
4. **Threshold or quorum witness:** possible only with independently controlled failure domains and an explicit quorum/availability policy. Multiple copies under the same administrator, host image or cloud account are not independent witnesses.

These are alternatives for investigation, not selected providers. A composite design may be considered only when the trust independence and failure semantics of each component are explicit. No quorum size, provider technology or fallback order is approved here.

A TPM clock, TPM2_ReadClock, QPC, Windows wall clock or NTS time source is not an anti-rollback ledger anchor. Time and sequence continuity are different properties.

## 6. Bootstrap and generation ceremony

The first anchor state is security-critical. It must never be inferred from the first Ledger file found on disk or silently initialized when an anchor is missing.

A future bootstrap ceremony must require:

1. A qualified Host Authority service identity and protected installation scope.
2. An authenticated operator identity and explicit, scoped consent for creating a new Ledger anchor generation.
3. Verified package integrity and independently pinned provider identity/trust root.
4. Confirmation that the target Ledger namespace is new and empty, or an independently verified import/migration manifest explicitly authorized for that namespace.
5. Creation of a cryptographically random generation ID and immutable bootstrap descriptor binding domain, provider, installation, namespace, anchor object identities, schema and policy.
6. An authenticated genesis receipt binding sequence zero and the defined genesis digest.
7. Durable storage of the descriptor and independent pin, with read-back and evidence of the protection boundary.
8. An auditable completion record outside the Ledger's ordinary backup domain.

Bootstrap is one-time for a generation. If the anchor is missing, has an unexpected identity, is uninitialized after enrollment, or the descriptor/pin is unavailable, the provider must return an integrity/continuity failure. It must not create a replacement generation, reset sequence to zero, accept a restored Ledger as genesis, or fall back to a weaker provider.

A new generation requires a separately authorized migration/recovery ceremony that references the prior generation and proves why continuity can be transferred. It is not a routine repair, retry or operator convenience path.

## 7. Abstract provider contract

The future Host Authority provider exposes only narrow typed operations to the protected Ledger coordinator:

    readAnchor({ anchorDomainId, installationScopeRef, ledgerNamespaceRef })
      -> AuthenticatedAnchorReceipt

    advanceAnchor({
      expectedAnchor,
      nextAnchor,
      operationId,
      ledgerCommitReceipt
    })
      -> AuthenticatedAnchorReceipt

    inspectAnchorIdentity({ anchorDomainId, installationScopeRef, ledgerNamespaceRef })
      -> AuthenticatedProviderIdentityReceipt

    verifyAnchorReceipt({ receipt, expectedBinding })
      -> { valid: true, evidenceRef } | { valid: false, reasonCode }

This is a conceptual contract, not an implemented API. The Runtime, model, task planner and worker must never receive these provider methods or raw TPM/remote-witness credentials. They call typed business operations through the authenticated Host Authority boundary.

### Read receipt

A successful read receipt binds the exact current provider identity, generation, namespace, sequence, head digest, prior-anchor digest, descriptor digest, provider-native counter/object state and freshness/anti-replay evidence. The receipt is authenticated by the provider's qualified mechanism.

If the provider cannot establish that the response is current (rather than replayed or cached), the read is not qualified and must fail closed.

### Advance receipt

Advance is a compare-and-set operation over the complete expected state, not just a sequence number. It must reject stale expected state, wrong domain/generation/namespace, non-successor sequence, invalid predecessor digest, wrong Ledger commit receipt, duplicate operation with changed payload and any attempt to move backward.

Success is returned only after the provider's durable monotonic state is read back or otherwise independently proven committed. A transport timeout is an ambiguous outcome, not a failed commit; the coordinator must read and reconcile before retrying.

## 8. Commit ordering and crash protocol

The Execution & Budget Ledger and anchor are separate durability domains. There is no assumed distributed atomic transaction between them.

Candidate commit sequence:

1. Validate the complete Ledger event batch, idempotency, state transition, budget scopes and predecessor.
2. Durably create the immutable Ledger event/transaction record and its required reservation/accounting projection, with a stable `operationId`. The persistence port returns a durable record receipt.
3. Construct the candidate anchor state for exactly that committed Ledger transaction: next sequence, resulting head digest, prior anchor digest, domain, generation and namespace.
4. Invoke anchor compare-and-set using the exact prior anchor receipt and durable Ledger commit receipt.
5. Read back/verify the resulting anchor receipt and require exact equality with the candidate.
6. Only then expose the operation as fully committed to dependent Task Store, process lifecycle or caller transitions, according to the Ledger cross-journal protocol.

The anchor advance is the **continuity commit point**. The Ledger record must be durable before the anchor can point to it. A durable Ledger record not yet anchored is a prepared/orphan candidate, not an externally committed Ledger operation.

Crash classification:

| Crash boundary | Required recovery |
|---|---|
| Before durable Ledger record | No Ledger commit; retry same idempotency key after verifying absence |
| After durable Ledger record, before anchor request | Verify exact record and prior anchor; attempt same CAS idempotently |
| During anchor request / response lost | Read anchor; if it equals candidate, treat as committed; if it equals exact prior state, retry same CAS; otherwise quarantine |
| Anchor advanced, response lost | Recover by authenticated read-back; never create a second event or decrement sequence |
| Anchor advanced but referenced Ledger record missing/corrupt | Integrity quarantine; no fallback to prior prefix |
| Ledger contains one or more records ahead of anchor | Verify every record and transaction boundary; only a single explicitly authorized in-flight candidate may be completed. Multiple/unexplained ahead records quarantine |
| Anchor is ahead of available Ledger backup | Rollback detected; deny admissions/settlements and require authorized restoration of the exact anchored history |
| Equal sequence but different head digest | Fork/tamper quarantine |
| Wrong generation/provider/domain/namespace | Identity mismatch quarantine; no automatic rebootstrap |

The exact unit of anchoring (one event or one atomic Ledger transaction/batch) must be frozen with the Ledger event model. It must not permit a multi-event reservation transaction to be partially anchored.

## 9. Backup, restore, migration and fork handling

- Backups include Ledger records and projections, but never replace or roll back the independent anchor.
- A restore must read the live anchor from its independent trust domain before any Ledger replay is accepted.
- If the restored Ledger head is behind the anchor, restore is incomplete/rolled back. Recover the exact missing committed records from a trusted backup/replica or enter quarantine; do not lower the anchor.
- If a restored Ledger is ahead of the anchor, validate the full chain and exact in-flight commit protocol. Only the narrowly specified pending transaction may be completed; unexplained divergence is quarantined.
- If two replicas share an anchored prefix and then diverge, the anchor's compare-and-set allows at most one successor. The losing branch is a fork, not an alternate valid history.
- Cloning a host image to another machine must not clone anchor identity or permit both copies to advance the same installation namespace. The installation scope and provider identity must reject the clone or require a separately authorized new installation/generation.
- Migration to new hardware/provider requires dual-control or operator-approved ceremony, authenticated export/import receipts, exact old anchor state, new provider identity and a one-way generation transition. No rollback to the old provider after cutover unless a separately reviewed recovery protocol proves it safe.
- Compaction may change physical layout, not logical sequence/head identity. A checkpoint/snapshot must bind the exact anchored prefix and be independently verified before old records are pruned.
- Retention must preserve enough evidence to prove every anchored head and recover outstanding Ledger obligations. Retention values and compaction rules remain undecided.

No backup restore, migration, compaction or pruning operation may silently reset the anchor or refund reservations.

## 10. Failure policy and autonomy continuity

Anchor unavailability, stale receipts, identity mismatch, CAS conflict, corruption, fork or unproven continuity must block new Ledger commits and any operation whose safety depends on current budget/accounting state. The failure must be scoped to the affected Ledger/installation domain.

This is not a global Cormia uptime limit. It does not terminate unrelated local reasoning or automatically revoke independent project mandates. It does prevent new task admission, execution start, usage settlement or authority transitions that depend on a trustworthy Ledger state until continuity is restored. Already running processes follow the separate execution controller's authority/cancellation and settlement rules; anchor outage alone must not be misreported as proof of process termination.

No fallback to process-local counters, wall-clock timestamps, ordinary backup copies, another project's Ledger or the revocation anchor is allowed. A read-only diagnostic/recovery mode may remain available if it cannot mutate protected state or authorize new work.

## 11. Preflight and evidence requirements

The existing Host Authority preflight has 43 required provider roles and currently no dedicated Execution Ledger anchor role. This document proposes new design roles only; it does not modify the role inventory.

Future role candidates:

- `host-authority.execution-ledger.anchor-provider`: protected provider implementation and authenticated read/CAS contract.
- `host-authority.execution-ledger.anchor-bootstrap-pin`: independently protected bootstrap descriptor/pin and generation binding.
- `host-authority.execution-ledger.anchor-recovery-witness`: required only if the selected trust-root design needs a separate witness or remote authority.

Qualification evidence must include:

- independently reviewed threat model and exact rollback attacker capabilities;
- provider binary/package integrity, service identity, ACL and cross-process writer ownership;
- bootstrap and rebootstrap denial tests;
- authenticated receipt verification and anti-replay/freshness proof;
- CAS concurrency, stale writer, duplicate idempotency and fork tests;
- power-loss/process-kill tests at every commit boundary;
- disk image rollback, old backup restore, clone, provider replacement and generation mismatch tests;
- missing/corrupt anchor, lost response and unavailable witness behavior;
- recovery of anchored Ledger records without refund or duplicate settlement;
- proof that ordinary project/runtime/model/worker callers cannot access provider credentials or raw methods;
- independent review that the anchor trust root is outside the Ledger backup/restore domain.

A metadata-only preflight PASS is never sufficient. Provider availability, production eligibility, host ownership, identity, independent evidence and installation-context binding must all be verified on the actual host.

## 12. Decisions still open

1. Physical trust-root/provider choice: dedicated new TPM NV pair, protected OS primitive, remote witness or qualified composition.
2. Whether the selected anchor is local-only or requires a remote independent witness for the threat model.
3. Exact bootstrap authority, operator consent evidence and recovery/migration ceremony.
4. Anchor object identity/pinning format and where the bootstrap root itself is protected.
5. Canonical event/transaction batch boundary and digest encoding.
6. Provider receipt authentication, anti-replay mechanism and freshness proof.
7. Exact behavior when anchor is unavailable during already-running work and settlement.
8. Backup retention, compaction and migration policy.
9. Whether an additional preflight role is sufficient or separate anchor identity/bootstrap roles are required.

No provider, trust root, quorum, numeric policy, fallback, bootstrap process or generation is selected or frozen.

## 13. Explicitly not implemented or authorized

- No runtime, schema, test, dependency, IPC or preflight role-list changes.
- No Execution Ledger anchor provider, TPM index, key, secret, pin, service, remote account or witness created.
- No TPM NV index was read, written, defined or deleted for this work.
- Existing unknown-purpose TPM NV indexes and revocation anchor state remain untouched.
- No changes to IMMORTAL Protocol, PRE-RICH or Arb Agent repositories.
- No commit, push, reset, stash or merge.
- Host Authority, trusted UTC, durable Ledger persistence and anchor provider remain unqualified.
- No global Cormia uptime/time limit introduced.

## 14. Source files and design records reviewed

- `runtime/reference-worker/local-revocation-anchor-model.mjs`
- `runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs`
- `runtime/authority/host-authority-provider-preflight-v0.1.mjs`
- `docs/architecture/WINDOWS_TPM_NV_DUAL_INDEX_REVOCATION_ANCHOR_2026-12-12.md`
- `docs/operations/GENERIC_HOST_AUTHORITY_PERSISTENCE_PORT_CONTRACT_V0.1_CANDIDATE_2026-12-13.md`
- `docs/operations/EXECUTION_AND_BUDGET_LEDGER_INTERFACE_CONTRACT_V0.1_CANDIDATE_2026-12-13.md`
- `docs/operations/EXECUTION_BUDGET_LEDGER_PERSISTENCE_ASSESSMENT_2026-12-13.md`
## Status reconciliation after ADR-0009 revocation-anchor qualification — 2026-12-16

The ADR-0009 revocation anchor and its two-index 136-byte profile now have a candidate persistent journal/checkpoint store, a dual-index controller and 66/66 fake-port conformance tests. This remains a separate revocation implementation only. The revocation journal's event sequence and checkpoint are not the Execution & Budget Ledger's atomic transaction sequence or `LedgerCommitReceipt` domain.

The current revocation candidate's provider role is `host.revocation.anti-rollback-anchor`, already present in the existing 43-role Host Authority preflight. This does **not** create or satisfy the Execution Ledger role candidates proposed in this contract. The proposed `host-authority.execution-ledger.anchor-provider`, `host-authority.execution-ledger.anchor-bootstrap-pin` and optional recovery-witness roles remain design candidates and are not added to the 43-role inventory.

If the Execution Ledger later selects TPM NV, it must receive a separately approved Cormia-owned index pair, distinct anchorDomainId/providerId/generation/namespace, descriptor and independent bootstrap/recovery ceremony. No revocation handle, Name, authValue, baseline, generation, journal, checkpoint or provider receipt may be reused. No existing manufacturer/unknown-purpose index may be repurposed.

ADR-0017 and ADR-0018 remain proposed and unapproved. The 66/66 revocation fake-port run does not qualify `DurableCreateReceipt`, `AuthenticatedAnchorReceipt`, `LedgerCommitReceipt`, transaction-level anchoring, Ledger persistence durability or an Execution Ledger provider. This contract remains not normative, not implemented and not production-qualified.
