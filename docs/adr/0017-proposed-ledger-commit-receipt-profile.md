# ADR-0017 — Proposed LedgerCommitReceipt v0.1 profile

**Date:** 2026-12-13  
**Status:** Proposed candidate — not approved, implemented, provisioned or production-qualified  
**Scope:** the local Host Authority receipt presented to the Execution Ledger Remote Witness.  
**Depends on:** ADR-0011 ES256 JWS candidate; Execution & Budget Ledger interface; Generic Host Authority Persistence Port; Execution Ledger Anti-Rollback Anchor Provider; Remote Witness Protocol.

## 1. Decision sought

Define one narrow, signed receipt that lets the Remote Witness verify that Host Authority has committed one exact Ledger transaction locally and has verified the corresponding local anti-rollback anchor advancement.

The receipt is not a storage API, a raw persistence receipt, a witness receipt, a Work Completion Receipt, or a general-purpose attestation. It carries no Ledger event contents, budgets, task payloads, process observations, credentials or private material.

This ADR chooses a transaction-level commit unit: one atomic logical Ledger transaction (which may contain multiple event/projection writes) advances one monotonically increasing Ledger sequence and one head digest. The independent local anchor must advance to that exact sequence/head. Partial event-batch anchoring is prohibited.

## 2. Three distinct receipts

1. **DurableCreateReceipt** — internal persistence-provider result proving that the immutable transaction record was created exclusively, flushed and read back/digest-verified. It is consumed inside Host Authority. Its provider-specific schema remains a separate persistence contract.
2. **AuthenticatedAnchorReceipt** — local anchor-provider result proving that CAS advanced the registered Ledger anchor and that the resulting state was read back/verified. It is consumed inside Host Authority. Its provider-specific schema remains a separate anchor contract.
3. **LedgerCommitReceipt** — Host Authority-signed assertion emitted only after validating both prior receipts and the exact transaction binding. This is the only one submitted to Remote Witness.

The third receipt contains domain-separated digests of the durable-record and anchor receipts, not their opaque provider objects. Host Authority remains responsible for validating those objects before signing.

## 3. Proposed compact JWS profile

- Serialization: JWS Compact Serialization, three segments, no detached payload.
- Protected header exact keys: `alg`, `kid`, `typ`.
- `alg`: exactly `ES256`.
- `kid`: Host Authority key ID, 1–256 ASCII identifier bytes, resolved only through the independently pinned Host Authority trust profile.
- `typ`: exactly `application/cormia-ledger-commit+jwt`.
- Signature: exactly 64 bytes, IEEE-P1363 (32-byte R || 32-byte S), base64url without padding; DER signatures are rejected.
- Payload: canonical JSON under the existing restricted local-claims canonicalizer. The Remote Witness validates the exact claim allowlist and every bound field before accepting the receipt.
- Issuer: `issuerId` must equal the trusted Host Authority issuer bound to the enrolled installation. It is not accepted from request context alone.

### 3.1 Exact payload claim set

| Claim | Type and bound | Meaning |
|---|---|---|
| `schemaVersion` | literal `"0.1"` | Receipt schema |
| `receiptType` | literal `"cormia.execution-ledger-commit"` | Domain/type separation |
| `issuerId` | ASCII identifier, 1–256 bytes | Trusted Host Authority issuer |
| `installationScopeRef` | ASCII identifier, 1–256 bytes | Exact local installation scope |
| `ledgerNamespaceRef` | ASCII identifier, 1–256 bytes | Registered Ledger namespace |
| `ledgerGenerationRef` | ASCII identifier, 1–256 bytes | Local Ledger generation |
| `anchorDomainRef` | ASCII identifier, 1–256 bytes | Dedicated Ledger anchor domain |
| `anchorProviderId` | ASCII identifier, 1–256 bytes | Qualified provider identity |
| `anchorGenerationRef` | ASCII identifier, 1–256 bytes | Exact anchor generation |
| `transactionRef` | ASCII identifier, 1–256 bytes | Host-generated logical transaction reference |
| `operationId` | ASCII identifier, 1–256 bytes | Stable idempotency/operation identity |
| `sequence` | positive safe integer | Ledger transaction sequence; anchor sequence must equal it |
| `previousHeadDigest` | `sha256:` + 64 lowercase hex | Exact prior Ledger head |
| `headDigest` | `sha256:` + 64 lowercase hex | Resulting Ledger transaction head |
| `transactionDigest` | `sha256:` + 64 lowercase hex | Digest of canonical logical transaction/batch |
| `durableRecordDigest` | `sha256:` + 64 lowercase hex | Digest of the persisted immutable transaction record |
| `anchorReceiptDigest` | `sha256:` + 64 lowercase hex | Digest of the verified canonical anchor receipt |

No undeclared claims are accepted. Identifiers use the ASCII grammar `[A-Za-z0-9._:-]` so their 256-byte bound is unambiguous and cannot expand under UTF-8. Digests are lowercase and fixed length. All numeric values are safe integers; no floating point or negative zero.

### 3.2 Deliberate exclusions

No wall-clock timestamp, expiry, nonce, challenge, caller-selected path, file name, storage bytes, raw event body, budget quantity, task/project/worker payload, arbitrary metadata, local secret, provider credential or private key is included. Freshness and replay are provided by operation identity, monotonic sequence/head binding, local anchor evidence and Remote Witness challenge/CAS—not by a timestamp.

## 4. Issuance and verification rules

Host Authority may issue the JWS only after all of the following are true:

1. The complete logical Ledger transaction and every overlapping reservation/projection update have passed validation as one atomic commit unit.
2. The persistence provider has returned a successful create-exclusive durable receipt; Host Authority has verified the exact namespace, transaction reference, canonical record digest, flush/read-back status and idempotency binding.
3. The local anchor provider has CAS-advanced from the exact prior state to the same transaction sequence and resulting head digest; the returned authenticated receipt has been read back and verified.
4. The issuer, installation, Ledger namespace/generation, anchor domain/provider/generation, operation ID and transaction reference all match protected Host Authority composition and registered namespace policy.
5. The JWS is signed using a Host Authority key whose issuer, key ID, ES256 algorithm, active status and public-key fingerprint match an independently pinned trust descriptor.

A record written but not anchored does not qualify. An anchor advanced but not read back/verified does not qualify. An ambiguous provider outcome does not qualify. The same operation ID with a different payload is a conflict. A lost response is recovered by reading the durable record and anchor and reissuing/recovering the same exact receipt idempotently; it must not create a new transaction or sequence.

The Remote Witness independently verifies the JWS signature and exact claim schema, then checks every claim against the enrolled installation/namespace/generation and the advance request's operation ID, sequence, previous head and candidate head. A valid signature authenticates Host Authority's assertion; it does not make the witness a verifier of Ledger arithmetic or task truth.

## 5. Proposed size bounds and reproducible evidence

Candidate limits:
- Every identifier and `kid`: at most 256 ASCII bytes.
- Canonical claims payload: at most 4,096 UTF-8 bytes.
- Complete compact JWS: at most 6,144 ASCII bytes.
- ES256 signature: exactly 64 bytes / 86 base64url characters.

A test-only maximum-shape probe was added:
- `runtime/reference-worker/testing/measure-ledger-commit-receipt-size-v0.1.mjs`
- `runtime/reference-worker/testing/evidence/ledger-commit-receipt-size/size-report.json`

It builds all 17 claims at their maximum identifier bounds, uses the maximum safe integer, signs with an ephemeral P-256 key in IEEE-P1363 form and self-verifies the synthetic signature. Measured maximum shape: 3,064 canonical payload bytes and 4,608 compact-JWS ASCII bytes. The candidate ceilings leave 1,032 payload bytes and 1,536 token bytes of profile headroom. No key, token, signature or private material is persisted.

The Remote Witness sizing probe now embeds this maximum-shaped compact JWS string in the fake advance request. It measures 14,556 canonical UTF-8 bytes for ADVANCE request, leaving 1,828 bytes under the proposed 16,384-byte Remote Witness body ceiling. The maximum response remains 11,140 bytes. This is stronger evidence than the earlier minimal synthetic object, but it remains FAKE_ONLY sizing: the receipt profile and Remote Witness wire envelope are still candidates, and no real Host Authority signer, persistence provider, anchor or transport is qualified.

## 6. Canonical body versus transport framing

The proposed Remote Witness application body is the UTF-8 encoding of the exact canonical JSON request object. The application body limit counts those bytes after strict streaming byte-count enforcement and before JSON parsing; non-canonical JSON, invalid UTF-8, duplicate keys and undeclared fields are rejected. A transport adapter must not buffer an unbounded body before applying the limit.

The 16,384-byte proposal is an application-body limit, not an IPC frame size and not a limit on HTTP headers, TLS records, TCP segments or network packets. Transport/framing overhead is separately bounded by the selected transport contract. The existing 16 KiB Windows IPC and Native Trust Store limits are not normative sources for this value.

## 7. Open approvals and gate status

Before approval:
- Ledger transaction sequence/head semantics and transaction-level anchor unit must be approved by the Ledger/anchor owners.
- The canonical encoding and exact digest domains for transaction, persisted record and anchor receipt must be frozen.
- The actual Host Authority signing key resolver/pin and ES256 production profile must be independently qualified; ADR-0011 remains candidate-only.
- The exact anchor receipt canonical form and digest procedure must be specified by the selected provider.
- The largest valid receipt and Remote Witness request fixtures must be validated by an independent implementation.
- Exact-limit and one-byte-over tests, malformed canonical JSON/UTF-8, slow-stream/oversized-body, memory/concurrency/deadline tests and transport framing limits must be added.
- The 16 KiB application-body limit must be reviewed with the resulting 1,828-byte current fake-shape headroom.

**No production API, runtime provider, IPC method, remote service, key, database or dependency is created by this ADR.** It is a candidate contract only. RW-C1 and SCHEMA-03 remain OPEN/PARTIAL until these approvals and qualification tests are complete.

## 10. Internal provider receipt dependency — ADR-0018

The normalized internal receipt envelopes are now proposed in `docs/adr/0018-proposed-ledger-provider-receipt-envelopes.md`. This ADR's `durableRecordDigest` must use the ADR-0018 persisted-record digest formula and the verified `DurableCreateReceipt.recordDigest`. Its `anchorReceiptDigest` must use the ADR-0018 normalized anchor-receipt digest formula and the exact verified `AuthenticatedAnchorReceipt.receiptDigest`.

Host Authority may issue this external JWS only after both internal receipts pass exact schema, digest, provider identity/profile and transaction binding checks. The internal receipts are trusted in-process provider results; their receiptDigest fields are integrity commitments, not signatures. Anchor authenticity comes from independently verified provider-native proof. Persistence authenticity comes from the protected provider boundary, verified native storage operation and read-back.

This dependency clarifies the meaning of the two digest claims; it does not qualify a provider, filesystem, directory flush, production key, or anchor trust root. ADR-0017 remains proposed.
## Scope clarification — revocation anchor is not the Ledger anchor — 2026-12-16

The 16 December fake-port qualification for ADR-0009 revocation journal/checkpoint and the dual-index revocation controller does not satisfy this ADR. The test anchors one signed revocation-journal event; this ADR requires one atomic Execution & Budget Ledger transaction/batch to advance one separate Ledger sequence/head and bind distinct durable-record and anchor receipts.

No `LedgerCommitReceipt` was issued or verified by the fake revocation-port test. The proposed transaction claims, anchor domain/provider/generation and Remote Witness binding in this ADR remain unchanged and unapproved. The separate Execution Ledger anchor contract explicitly prohibits reuse of the revocation profile's handles, Names, authorization values, checkpoint or generation.

Status remains PROPOSED CANDIDATE — no production API, runtime provider, key, storage namespace, Ledger anchor or Remote Witness was created by this work.
