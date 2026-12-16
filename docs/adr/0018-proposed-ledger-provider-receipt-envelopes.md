# ADR-0018 — Proposed internal Ledger provider receipt envelopes

**Date:** 2026-12-13  
**Status:** Proposed candidate — not approved, implemented or production-qualified  
**Scope:** Internal receipts exchanged only between trusted Host Authority Ledger coordinator and its injected persistence/anchor provider adapters.  
**Depends on:** ADR-0017; Generic Host Authority Persistence Port; Execution Ledger Anti-Rollback Anchor Provider; Execution & Budget Ledger interface.

## 1. Decision sought

Freeze the Host Authority-facing receipt envelopes and verification boundaries for the two independent local durability domains:

- `DurableCreateReceipt`: immutable Ledger transaction record persistence.
- `AuthenticatedAnchorReceipt`: independent monotonic anchor read/CAS/read-back.

These are deliberately not the same object and neither is a Remote Witness credential. Host Authority validates both, then issues the external `LedgerCommitReceipt` defined in ADR-0017.

This ADR defines normalized port-level envelopes only. It does not choose a filesystem, database, TPM index, hardware trust root, provider-native receipt format, ACL model, or cryptographic provider.

## 2. Trust boundary and representation

Both receipts are internal typed results returned by pre-registered provider adapters to the Host Authority coordinator. They are not accepted from the model, Runtime, task, worker, caller payload, or Remote Witness. They are never exposed over the general Host Authority IPC dispatcher and are not serialized as arbitrary caller-controlled objects.

The normalized receipt is an immutable, exact-key data object. Its `receiptDigest` is a deterministic integrity/checksum commitment to the normalized fields; it is **not** a digital signature and does not authenticate an untrusted provider. Provider authenticity comes from the protected composition boundary, service/package identity and, for the anchor, successful verification of the selected provider's native anti-replay/monotonic proof by its qualified adapter.

If a provider is out-of-process, the adapter must authenticate that provider channel and validate the exact response schema before constructing the normalized receipt. A checksum alone is never accepted as proof of provider identity, durability or monotonicity.

## 3. Shared canonicalization and identifier rules

- Canonical JSON uses the existing restricted `canonicalizeLocalClaims` rules: plain data objects only, exact keys, no accessors/symbols/non-JSON values, safe integers only, deterministic Unicode code-point key ordering, well-formed strings.
- All identifiers/references in these receipts use ASCII `[A-Za-z0-9._:-]`, 1–256 bytes. No paths, filenames, drive letters, SIDs, arbitrary metadata or caller-selected provider arguments are allowed.
- Digests are exactly `sha256:` plus 64 lowercase hexadecimal characters.
- Byte counts and sequences are non-negative safe integers; no floats, negative zero or coercion.
- Receipt digests are computed over canonical JSON of the complete receipt payload excluding the `receiptDigest` member itself.
- Domain-separated digest formulas:
  - Persisted bytes: `SHA256("CORMIA|HOST-AUTHORITY|PERSISTED-RECORD|v0.1|" || canonicalRecordBytes)`.
  - Content-address reference: `SHA256("CORMIA|HOST-AUTHORITY|PERSISTED-RECORD-REF|v0.1|" || ASCII(namespaceRef) || 0x00 || ASCII(recordDigest))`.
  - Durable receipt: `SHA256("CORMIA|HOST-AUTHORITY|DURABLE-CREATE-RECEIPT|v0.1|" || UTF8(canonicalReceiptPayload))`.
  - Anchor provider evidence: provider-specific canonical proof bytes are hashed with a provider/profile-specific domain. No generic domain is substituted for the provider's own authenticated proof.
  - Normalized anchor receipt: `SHA256("CORMIA|HOST-AUTHORITY|AUTHENTICATED-ANCHOR-RECEIPT|v0.1|" || UTF8(canonicalReceiptPayload))`.

The namespace and record schema/version are also included in the canonical Ledger record itself. The content-address reference is derived from the namespace and persisted-record digest; it is not a caller-selected filename.

## 4. DurableCreateReceipt v0.1

### 4.1 Exact normalized payload keys

| Field | Type / constraint | Meaning |
|---|---|---|
| `schemaVersion` | literal `"0.1"` | Envelope version |
| `receiptType` | literal `"cormia.durable-create"` | Domain/type separation |
| `providerId` | ASCII identifier, 1–256 | Registered persistence provider |
| `providerProfileRef` | ASCII identifier, 1–256 | Qualified implementation/profile identity |
| `namespaceRef` | ASCII identifier, 1–256 | Pre-registered Ledger namespace |
| `operationRef` | ASCII identifier, 1–256 | Host-generated stable operation/idempotency reference |
| `recordRef` | ASCII identifier, 1–256 | Namespace-bound content-address reference |
| `recordDigest` | SHA-256 digest | Domain-separated digest of exact canonical record bytes |
| `recordBytes` | positive safe integer | Exact canonical record byte count |
| `createOutcome` | `"created"` or `"existing-identical"` | Exclusive create result or exact idempotent replay |
| `fileFlushStatus` | literal `"confirmed"` | Record file data flush completed successfully |
| `readBackStatus` | literal `"digest-match"` | Stored record bytes were independently read back and digest-verified |
| `readBackDigest` | SHA-256 digest | Digest recomputed from read-back bytes; must equal `recordDigest` |
| `directoryEntryDurability` | `"confirmed"`, `"unsupported"`, or `"unknown"` | Separate directory/name durability result |
| `receiptDigest` | SHA-256 digest | Digest of all preceding normalized receipt claims |

No extra keys are accepted. The record-size ceiling is not invented here: `recordBytes` must be within the exact pre-registered namespace policy, whose maximum remains an explicit open decision until the Ledger record schema and quota policy are approved.

### 4.2 Success conditions

Host Authority may treat the record as eligible for anchor advancement only if:

1. The provider identity/profile is the one pinned in the protected composition and installation inventory.
2. Namespace, operationRef, recordRef, recordDigest and recordBytes exactly match the coordinator's pending transaction.
3. `fileFlushStatus` is `confirmed`.
4. `readBackStatus` is `digest-match` and `readBackDigest === recordDigest`.
5. `directoryEntryDurability` is `confirmed` for the proposed v0.1 commit path.
6. The normalized receipt digest recomputes and the object has exact keys/data properties.
7. The provider's create-exclusive result is either a new create or a verified identical replay. Same reference with different bytes is a collision/tamper failure, never overwrite.

If directory-entry durability is unsupported or unknown, the record may be retained as a prepared/unresolved candidate for recovery, but Host Authority must not advance the independent anchor or expose the transaction as committed. It must not relabel the result as durable.

### 4.3 Idempotency and read-back

For `existing-identical`, the provider must reopen/read the exact registered namespace record, verify its canonical bytes and digest, and return a receipt bound to the same namespace, operationRef, recordRef and recordDigest. A mere file-exists response is insufficient. A different operationRef referencing the same content may be allowed only if the repository's idempotency map independently proves the original operation binding; the provider cannot infer operation identity from content equality alone.

The current native Trust Store create-exclusive response proves a successful file flush and reports directory flush separately, but does not itself establish this complete Ledger receipt. The generic Ledger adapter must perform a verified read-back and bind the namespace/operation/record context before constructing this receipt.

## 5. AuthenticatedAnchorReceipt v0.1

### 5.1 Exact normalized payload keys

| Field | Type / constraint | Meaning |
|---|---|---|
| `schemaVersion` | literal `"0.1"` | Envelope version |
| `receiptType` | literal `"cormia.authenticated-anchor"` | Domain/type separation |
| `providerId` | ASCII identifier, 1–256 | Registered independent anchor provider |
| `providerProfileRef` | ASCII identifier, 1–256 | Qualified provider verification profile |
| `providerGenerationRef` | ASCII identifier, 1–256 | Provider/anchor generation |
| `anchorDomainRef` | ASCII identifier, 1–256 | Dedicated Ledger anchor domain |
| `installationScopeRef` | ASCII identifier, 1–256 | Exact local installation |
| `ledgerNamespaceRef` | ASCII identifier, 1–256 | Exact Ledger namespace |
| `sequence` | positive safe integer | Monotonic Ledger transaction sequence |
| `previousHeadDigest` | SHA-256 digest | Exact prior Ledger head digest; the registered genesis head is deterministic |
| `headDigest` | SHA-256 digest | Exact new/current Ledger head |
| `operationRef` | ASCII identifier, 1–256 | Host-generated operation binding |
| `ledgerCommitReceiptDigest` | SHA-256 digest | Digest of the exact candidate LedgerCommitReceipt accepted by the provider |
| `providerMonotonicStateRef` | ASCII identifier, 1–256 | Provider-native monotonic object/counter identity |
| `providerMonotonicValue` | bounded canonical ASCII value, 1–256 | Provider-native monotonic value, interpreted only under its pinned profile |
| `providerProofDigest` | SHA-256 digest | Digest of provider-native authenticated anti-replay/freshness proof |
| `readBackStatus` | literal `"confirmed"` | Post-CAS provider state read-back verified |
| `antiReplayStatus` | literal `"confirmed"` | Provider-specific freshness/anti-replay proof verified |
| `receiptDigest` | SHA-256 digest | Digest of all preceding normalized receipt claims |

No extra keys are accepted. Genesis is a distinct bootstrap/read state and cannot be used as a successful advance receipt; every successful advance has sequence >= 1 and non-null prior/new head digests.

### 5.2 Provider proof boundary

The selected provider profile must define the exact native proof bytes, authentication algorithm, key/descriptor pin, generation semantics, anti-replay/freshness mechanism and canonical digest procedure. The generic envelope does not invent or reinterpret provider-native counters, TPM values, remote witness receipts or checkpoint tokens.

The trusted adapter verifies the provider-native proof and constructs the normalized receipt only after successful verification. It must fail closed on stale/replayed proof, wrong provider/profile/generation/domain/installation/namespace, counter rollback, CAS conflict, ambiguous outcome, or mismatch between the requested successor and the authenticated read-back.

A provider that cannot demonstrate current (non-replayed) state and durable monotonic CAS is not eligible. A local normalized `receiptDigest` is not a substitute for provider proof.

### 5.3 Exact advance binding

For one successful transaction, Host Authority requires equality across:
- `DurableCreateReceipt.namespaceRef` and anchor `ledgerNamespaceRef`;
- protected installation scope and anchor `installationScopeRef`;
- the registered anchor domain and provider/generation;
- the transaction's operationRef;
- candidate sequence and anchor `sequence`;
- candidate prior head and `previousHeadDigest`;
- candidate resulting head and `headDigest`;
- digest of the exact `LedgerCommitReceipt` submitted to the provider and `ledgerCommitReceiptDigest`.

The provider's read-back must equal the complete requested successor state, not only its sequence. A successful return is permitted only after durable CAS and read-back/proof verification. A timeout is an ambiguous result: Host Authority reads the anchor and reconciles before any retry.

## 6. Ordering, recovery and state classification

The only permitted success ordering is:

1. Validate the complete atomic Ledger transaction/batch.
2. Persist the immutable canonical record using create-exclusive.
3. Verify file flush, read-back digest and directory-entry durability; construct `DurableCreateReceipt`.
4. Construct the candidate `LedgerCommitReceipt` from the verified record receipt and exact candidate anchor transition.
5. Submit the exact candidate receipt and complete expected/successor state to the independent anchor provider.
6. Verify provider-native authentication, durable monotonic CAS, anti-replay/freshness and full post-CAS read-back; construct `AuthenticatedAnchorReceipt`.
7. Verify all cross-receipt bindings and only then report the Ledger transaction committed / issue or recover the external Remote Witness receipt.

| Observed state | Classification | Permitted action |
|---|---|---|
| No durable record, anchor unchanged | Not committed | Retry same operation after verified absence |
| Record flushed/read-back, directory durability not confirmed, anchor unchanged | Prepared / durability unresolved | Do not anchor; retain evidence and recover |
| DurableCreateReceipt valid, anchor exactly prior | Prepared | Retry same exact CAS only after revalidating the same record |
| Anchor request outcome ambiguous | Unknown | Authenticated read/reconcile; no new operation ID |
| Anchor equals exact requested successor and provider proof verifies | Committed | Recover original result; do not append again |
| Anchor has different successor, generation or namespace | Integrity conflict | Quarantine affected Ledger domain |
| Anchor ahead of available record or record missing/digest-invalid | Integrity failure | Quarantine; no fallback to earlier prefix |
| Same operationRef with different transaction/receipt digest | Idempotency conflict | Reject without mutation |

An orphan/prepared record is not counted as committed usage. It is not silently deleted, rewritten, or used to refund/restore capacity until recovery proves the anchor state and the full cross-journal transaction state.

## 7. Relationship to ADR-0017

ADR-0017's `LedgerCommitReceipt` is the signed Host Authority assertion presented to Remote Witness. This ADR defines the two internal normalized provider receipts whose verified claims it binds.

- `DurableCreateReceipt` is not signed by the Remote Witness key and is not sent to Remote Witness.
- `AuthenticatedAnchorReceipt` remains provider-authenticated and internal; its native proof is verified by the selected adapter.
- `LedgerCommitReceipt` contains only domain-separated digests of these normalized verified receipts plus exact transaction/anchor bindings. It does not embed provider-native proof blobs or credentials.

Before ADR-0017 can be approved, its `durableRecordDigest` and `anchorReceiptDigest` must use the exact formulas and validated payloads frozen here, and the provider profiles must be independently qualified. If a future provider requires different proof fields or canonicalization, version the provider profile/receipt schema; do not add unbounded extension fields.

## 8. Explicit gaps and non-actions

Still open:
- Registered namespace maximum record bytes and record schema/version.
- Actual generic persistence provider, storage root, Windows filesystem and power-loss qualification.
- Native provider read-back implementation on the same verified boundary.
- Directory-entry durability support on the target filesystem.
- Provider identity/profile pinning and service-token/package integrity.
- Independent anchor trust root/provider selection and provider-native proof format.
- Anchor bootstrap/recovery/migration authority and anti-replay semantics.
- Exact relationship between Ledger sequence/head and the atomic event/projection batch.

No runtime schema, provider, test, database, dependency, service, key, pin, TPM index or IPC operation is created by this ADR. No existing Trust Store is widened. No existing journal is repurposed. No provider is activated. No IMMORTAL Protocol, PRE-RICH or Arb Agent repository is modified. No commit, push, reset, stash or merge is performed.

## 9. Source-grounded implementation gaps

- `runtime/authority/windows/native/windows-host-trust-store-native-io-v0.1.cs` returns create-exclusive operation, filename, byte count, SHA-256 of input bytes, file flush, directory flush and verification scope. It is specialized for descriptor/pin stores and reports `ProductionEligible = false`.
- `runtime/authority/windows/windows-native-host-trust-store-io-client-v0.1.mjs` validates the native response shape and exposes `fileFlush: "confirmed"` plus the separate directory-flush result.
- `runtime/authority/windows/windows-persistent-host-trust-stores-v0.1.mjs` requires both file and directory flush to be confirmed for its trust-store native commit path, but that path does not supply a generic Ledger read-back receipt.
- `runtime/reference-worker/local-revocation-anchor-model.mjs` is a pure injected-provider model. It is not a physical anchor provider.
- `runtime/reference-worker/windows-tpm-nv-anchor-record-codec.mjs` defines a 136-byte candidate record for a separate TPM NV anchor profile. It must not be silently reused for the Execution Ledger; existing unknown-purpose TPM indexes remain untouched.

This ADR closes no provider qualification gate. Host Authority persistence and the independent Ledger anchor remain design-only.

## 10. Clarifications for exact field semantics

The following clarifications supersede any ambiguity in sections 4 and 5:

1. `recordRef` is the lowercase `sha256:` plus 64-hex representation of the content-address digest formula in section 3. It is not a path or filename. The formula includes the registered namespace and the domain-separated persisted-record digest.
2. `previousHeadDigest` in `AuthenticatedAnchorReceipt` is the exact prior Ledger head digest, not a hash of the provider receipt or a separately invented anchor-state hash. It is non-null for every successful advance, including sequence 1, because the registered genesis head has a deterministic digest. A genesis read/bootstrap state is not an advance receipt.
3. `providerMonotonicValue` uses the ASCII grammar `[A-Za-z0-9._:-]`, 1–256 bytes. Its semantics are defined only by the pinned provider profile; generic Host Authority code must not compare opaque values lexically or numerically.
4. The digest binding for the exact compact JWS submitted to the anchor provider is `SHA256("CORMIA|HOST-AUTHORITY|LEDGER-COMMIT-JWS|v0.1|" || ASCII(compactJws))`. This is the value carried as `ledgerCommitReceiptDigest`. It is a binding digest, not a signature verification result.
5. `providerProofDigest` is computed only after the selected adapter has validated the provider-native proof. Its domain and canonical proof encoding are fixed by that provider profile and must be recorded there; the generic adapter cannot fabricate a provider proof from the normalized receipt.

The anchor receipt field is named `previousHeadDigest` to match the Ledger transaction predecessor in ADR-0017 and avoid conflating Ledger chain state with provider-native monotonic counter state.
## Scope clarification — separate provider receipt domains — 2026-12-16

The revocation anchor integration proof from 16 December uses ADR-0009's persistent revocation journal/checkpoint and the revocation dual-index controller only. It does not construct either internal Execution Ledger receipt defined here: `DurableCreateReceipt` or `AuthenticatedAnchorReceipt` for a Ledger transaction. Its readback is a fake-port revocation-anchor result, not a provider-authenticated Ledger receipt.

The Execution Ledger anchor receipt must bind its own provider/profile/generation, anchor domain, installation and Ledger namespace, exact transaction sequence/head, `LedgerCommitReceipt` digest and provider-native anti-replay proof. It must not be inferred from, substituted by or normalized from a revocation checkpoint or revocation counter.

Status remains PROPOSED CANDIDATE — no normalized Ledger provider receipt, production persistence provider, Ledger anchor provider or signing API was implemented or qualified by the revocation tests.
