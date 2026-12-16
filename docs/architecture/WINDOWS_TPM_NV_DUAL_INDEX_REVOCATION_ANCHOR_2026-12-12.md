# Windows TPM NV dual-index revocation anchor — v0.1 candidate

- **Status:** protocol/profile candidate; codec tested; no TPM index provisioned
- **Date:** 2026-12-12
- **Related:** ADR-0009 §5–§8; `local-revocation-anchor-model.mjs`
- **Scope:** Windows TPM NV implementation profile for the existing abstract monotonic-anchor port

## Decision

Use **two Cormia-owned TPM NV indices**:

1. a `TPM_NT_COUNTER` index as the non-repeating monotonic sequence;
2. a `TPM_NT_ORDINARY` index containing one complete, fixed-size record that binds the counter baseline, journal sequence, previous/head event digests and signed-checkpoint digest.

Do not use the already discovered manufacturer-range counters `0x01410001` or `0x01410002`. Do not use a lone `TPM_NT_EXTEND` index as the v0.1 authority.

### Why not one NV_EXTEND index?

An NV Extend index is attractive: the TPM initializes it to a zero digest and updates it as `H(oldDigest || input)`; with `TPMA_NV_ORDERLY` clear, the resulting value is persistent when the command completes. It gives a compact TPM-maintained digest chain. However, the TCG architecture specification explicitly gives NV counters a delete/redefine anti-rollback property for the same Name; it does not state an equivalent monotonic redefinition guarantee for NV_EXTEND. For this protocol, preserving a monotonic sequence across same-Name counter deletion/recreation is more important than avoiding a second index.

The dual-index profile adds a recoverable two-command commit protocol. Its intermediate state is explicit and fail-closed; it is not misrepresented as hardware atomic compare-and-set.

## TPM index profile

Both index Names (not only their numeric handles) are pinned by the host bootstrap descriptor. Handles are allocated during an operator-controlled enrollment after a fresh inventory and reserved-range check; this document assigns no numeric handle.

| Property | Counter index | Digest-record index |
|---|---|---|
| NV type | `TPM_NT_COUNTER` | `TPM_NT_ORDINARY` |
| Name algorithm | SHA-256 | SHA-256 |
| Data size | 8 bytes | 136 bytes |
| Read/write authorization | `AUTHREAD` + `AUTHWRITE` | `AUTHREAD` + `AUTHWRITE` |
| Additional attributes | `NO_DA` | `NO_DA` + `WRITEALL` |
| `ORDERLY` | CLEAR | CLEAR |
| Owner/platform read/write | CLEAR | CLEAR |

The digest index's `WRITEALL` attribute requires each update to provide the complete index size in one `TPM2_NV_Write`; it prevents fragmented record updates. Before enrollment, read `TPM_PT_NV_BUFFER_MAX` and require support for the full 136-byte command payload. If the device cannot accept the entire record in one write, this profile is unsupported; do not fall back to partial writes.

`ORDERLY` must remain CLEAR on both indexes. The TCG definition says that when it is CLEAR, the NV state must be persistent when the modifying command completes; with `ORDERLY` set, the state may remain only in RAM until orderly shutdown. The counter's first increment initializes its value to one greater than any prior value held by a counter with the same Name, protecting against deleting and redefining that same counter with a lower value.

### Authorization

- Generate separate, high-entropy 32-byte `authValue` values for the two indices. They are machine secrets, not operator passwords.
- Store only DPAPI-protected envelopes under the eventual dedicated Host Authority service identity, with ACLs restricted to that service. The exact service identity, profile loading and DPAPI access path remain unverified and are a provisioning blocker.
- Use HMAC authorization sessions for TPM commands. Do not put an authorization value into logs, JSON, task context, environment variables, command-line arguments or a password authorization packet.
- Do not set `OWNERREAD`, `OWNERWRITE`, `PPREAD` or `PPWRITE`. The service obtains data access through each index's own authorization.
- `NO_DA` is acceptable only because the authorization values are random high-entropy values, not guessable passwords.
- Owner-level deletion of an index is treated as denial/corruption, never as permission to initialize it again. A missing index, unexpected Name, or `WRITTEN=false` after enrollment is a hard failure. A new generation requires a new operator bootstrap and pin.
- Do not retrieve, cache or expose TPM Owner authorization. Do not call `Tbsi_Get_OwnerAuth` as part of this implementation.

The Host Authority service is the only process permitted to hold the index authorizations or issue anchor commands. Runtime and model workers use the existing bounded IPC port; they do not talk to TBS directly. A cross-process single-writer lease is mandatory.

## 136-byte digest-record encoding

The JSON schema `schemas/windows-tpm-nv-anchor-record-v0.1.schema.json` describes the logical projection. The TPM index stores a fixed binary record:

| Byte offsets | Size | Field | Encoding |
|---|---:|---|---|
| 0–7 | 8 | Magic | ASCII `CORMIA01` |
| 8–23 | 16 | Generation ID | raw UUID bytes |
| 24–31 | 8 | Counter baseline | unsigned 64-bit big-endian |
| 32–39 | 8 | Journal sequence | unsigned 64-bit big-endian |
| 40–71 | 32 | Head event digest | raw SHA-256; zero digest only at genesis |
| 72–103 | 32 | Previous event digest | raw SHA-256; zero at sequence 0 or 1 |
| 104–135 | 32 | Checkpoint digest | raw SHA-256 of the exact compact checkpoint JWS, with profile domain separation |

The counter baseline is **not zero by assumption**. After defining the counter index, its first `TPM2_NV_Increment` establishes an opaque TPM-selected baseline. The genesis record stores that exact 8-byte value with sequence zero. For every later revocation sequence `N`, the required counter value is:

`counterValue = counterBase + N`

The addition is performed as unsigned 64-bit arithmetic (BigInt in the reference codec); overflow is rejected. The current journal implementation uses safe integer sequence values, so values above `Number.MAX_SAFE_INTEGER` are rejected until the journal model is separately upgraded.

The checkpoint digest is domain-separated and binds the exact compact signed checkpoint token. The codec does not verify that JWS: the existing trusted checkpoint verifier must do so before any anchor transition.

## Commit protocol

Exactly one transition may be in flight:

1. Acquire the Host Authority cross-process single-writer lease.
2. Read both NV public areas and verify the pinned Names, attributes, data sizes and `WRITTEN` state. Read the counter and full digest record using the index authorizations.
3. Reconcile the current pair with the verified journal/checkpoint. Deny if the pair is not healthy or is the one explicitly recoverable pending state.
4. Create and sign one revocation event and its checkpoint. Append the event to the host-owned journal, flush the file and required directory metadata, then write/flush the signed checkpoint.
5. Construct the next 136-byte record. It contains the same `counterBase`, the next sequence/head/checkpoint digest and the previous event digest.
6. Submit one full-size `TPM2_NV_Write` to the digest-record index. Read it back and require byte-for-byte equality.
7. Submit exactly one `TPM2_NV_Increment` to the counter index. Do not blindly retry an ambiguous result.
8. Read back both NV values and public metadata. Require the counter to equal `counterBase + sequence`, the record to equal the candidate bytes, and the verified journal/checkpoint to match the record.
9. Only then return a committed success to the caller and release the lease in `finally`.

The order is deliberate: the journal is durable first, the full digest record is written second, and the counter is incremented last. A TPM write and counter increment are two distinct commands, not one atomic transaction. A successful TBS submission is not proof of TPM command success: the TPM response code in the returned response buffer must also be parsed and checked.

## Recovery protocol

| Observed state | Decision |
|---|---|
| TPM counter = `base + record.sequence`; journal/checkpoint head and exact checkpoint digest match | **COMMITTED / HEALTHY** |
| TPM counter = `base + record.sequence - 1`; record has a valid predecessor; journal and checkpoint contain exactly this one candidate event | **PENDING** — verify all signatures/bindings, issue one increment, read back, then allow |
| Journal is exactly one event ahead of the committed record; its prefix at the anchored sequence matches the record head | **RECOVERABLE AHEAD** — prepare the candidate record, increment once, read back, then allow |
| Counter is ahead of `base + sequence`, or more than one count behind | **QUARANTINE** |
| Journal is behind the anchor, equal sequence has a different digest, checkpoint digest differs, or the anchored prefix does not match | **QUARANTINE** |
| More than one unanchored journal event, missing record, `WRITTEN=false`, unexpected index Name/attributes, invalid TPM response or unavailable TPM | **QUARANTINE** |
| Counter was deleted/redefined with the same Name and returns a value inconsistent with the pinned baseline/sequence | **QUARANTINE**; require operator recovery and a new generation |

After an ambiguous `TPM2_NV_Increment` result, always read the counter first. If it equals the target, the increment already committed. If it equals the exact predecessor, one retry may be made after re-validating the pending record and journal. Any other value is a hard failure. Never retry an increment merely because the TBS call timed out.

Only one journal event may be outstanding across a crash boundary. The service must not start another revocation commit until the previous pair has been reconciled. The current abstract `advanceAnchor(expected, next)` port is implemented by this ordered, crash-recoverable operation; the port must not report success until readback establishes the committed pair.

## Codec and test status

The new reference codec:
- encodes/decodes the fixed 136-byte record;
- uses big-endian unsigned 64-bit fields and BigInt arithmetic;
- binds the exact signed checkpoint token through a domain-separated digest;
- classifies hardware state as `COMMITTED`, `PENDING`, `COUNTER_AHEAD` or `COUNTER_BEHIND`;
- rejects malformed shapes, accessors, extra fields, bad digests, unsupported profiles, invalid sentinels, oversized sequence values and counter overflow.

Dedicated tests: **14 PASS / 0 FAIL**. The module is a pure codec/classifier only; it has no TBS calls, no persistence, no secret handling and no provider eligibility flag. It is not a fake production provider.

## Provisioning gates still open

Before implementing or activating the real Windows provider:

1. Review the threat model and obtain explicit operator approval for creating two dedicated indices; the existing six NV indices remain untouched.
2. Select unused owner-hierarchy NV handles after a fresh read-only inventory and TCG reserved-handle review. Pin both exact NV Names and every expected public attribute in a separately protected bootstrap descriptor.
3. Prove which trusted provisioning path can define the indexes without exposing Owner authorization to the agent. The current account is non-administrative.
4. Prove that the actual Host Authority service identity can load two DPAPI-protected authorizations while the Runtime and interactive user cannot.
5. Query `TPM_PT_NV_BUFFER_MAX`; require at least 136 bytes. Verify the device supports the selected NV attributes and SHA-256.
6. Implement authenticated TPM command encoding, HMAC sessions, response-code parsing and a strict command allow-list. The read-only probe's current allow-list must not be widened in place without separate tests/review.
7. Add crash/restart tests at every boundary, including ambiguous TBS completion, process termination after record write and after increment, service restart, and same-Name counter recreation.
8. Run only on a disposable test TPM or a separately approved test namespace before any production enrollment. Validate owner hierarchy and recovery behavior without retrieving Owner authorization into model memory.
9. Only after independent review and explicit operator approval, run the bootstrap ceremony and pin the resulting generation.

No TPM command beyond read-only capability/public-area inspection is authorized by this design note. No NV index, key, pin, DPAPI secret envelope or service configuration was created.
## Follow-on qualification update — 2026-12-16

The existing ADR-0009 revocation anchor candidate now has a candidate persistent journal/checkpoint store, dual-index controller and fake-port integration test. These are implementation/test artifacts for this **revocation profile only**. Dedicated CI [run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206) passed 66/66 tests on Node 22.24.0, including the integration from the persistent revocation reconciler to the dual-index controller. The fake controller verifies a single 136-byte record write, one counter increment and readback of the exact revocation event digest.

Source/test files were published in commit `08a677a6d9b2b913d962d4c9c29b5fea9970a3d0`; the canonical JSON schema and dedicated workflow were added in `8ff25e8010218acf3ea3e320907780989eaea336`. The final documentation crosswalk and history are recorded in the later branch docs.

**No TPM NV index has been provisioned and no Windows TBS/hardware operation was performed.** The 66/66 result is fake-port-only; the controller remains test-only and `productionEligible=false`. This update does not authorize or qualify the Execution & Budget Ledger anchor described in the separate contract.
