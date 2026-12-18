# PA-04 denial and signing-key history — source reconciliation

**Date:** 18 December 2026
**Scope:** documentation and evidence provenance only. No schema, resolver, ADR, runtime, trust store, or provider changes.

## 1. Why this note exists

The Notion page **Cormia Core Architecture Baseline v1.0 — 2026-12-06** records a 15 December 2026 owner-decision packet and two repository paths:

- `docs/operations/PA04_DENIAL_AND_KEY_HISTORY_OWNER_DECISION_PACKET_2026-12-15.md`
- `docs/operations/PA04_DENIAL_AND_SIGNING_KEY_HISTORY_CROSSWALK_2026-12-15.md`

Those exact paths were not found on any of the following GitHub refs: `work/reconcile-exp-generalization-20261212`, `work/exp-generalization-crosswalk`, or `main`. The same check returned not-found for the cited DEN-01b model files under `docs/research/candidates/pa04-consent-v02-2026-12-13/` and for the cited `evidence/windows/2026-12-15-pa04-den-01b-classification-regression.txt` path.

The current branch does contain `PA04_OPERATOR_IDENTITY_ADR0009_ADR0010_ENROLLMENT_DECISION_RECONCILIATION_2026-12-17.md` and the current PA-04 crosswalk, but neither is the missing 15 December packet. This note is a provenance reconciliation, **not** a recovered verbatim copy of that packet. It does not recreate source files or assert that absent evidence was rerun.

## 2. Source that is present in Notion

The Core Architecture Baseline page contains the following dated decision/evidence record: [Notion Core Architecture Baseline](https://app.notion.com/p/42ec4454d6d581639d59c0907ab9d5ea).

### DEN-01b — bounded owner ruling, partial acceptance

The only explicit owner decision identified in the Baseline is partial acceptance of this classification rule:

> Only an explicit operator `deny` action, authenticated through the broker/operator trust boundary and bound to the exact mandate intent, interaction, and challenge, may be classified as an authenticated user denial.

The same record says the following are separate typed fail-closed outcomes and must not be fabricated as denial: timeout, UI closure, pre-decision cancellation, lost session, broker unavailability or failed authentication, operator identity unavailability or failed authentication, challenge mismatch, host signing-key/provider unavailability, trusted-time unavailability, and stale-before-PREPARED.

Still open within DEN-01b: durable disposition/journal per failure class, replay/sequence consumption, terminalization/recovery, evidence retention, and whether authenticated cancellation is abandonment or another terminal outcome. The ruling is partial; it does not select a complete journal or receipt protocol.

### DEN-01a / DEN-01c / KEY-01a–e

The Baseline records these as OPEN/Pending. ADR-0009 separates `canSign` from `canVerifyHistorical`; routine key retirement may preserve historical public-key verification, while suspected compromise requires an independently trusted cutoff and out-of-band re-pin. Exact PREPARED recovery, operator disablement, and broker lifecycle details remain open.

### Non-binding research alternatives recorded

The Baseline describes, without owner adoption:

- for failed ceremonies: no durable record; a separate non-authority audit record; or a typed anchored terminal non-approval event backed by a distinct independent host-security-event authority;
- for cancellation anti-replay: non-resumable session binding versus a durable interaction-lifecycle tombstone with its own authority/sequence;
- for challenge mismatch: exact-session handling and possible session-local rate limiting; no numeric threshold, cross-session policy, or production event authority is selected.

The Baseline reports multiple fake-only model regressions (including 22/22, 86/86, 108/108, 120/120, 138/138, 157/157, and 174/174 PASS snapshots). These are recorded as in-memory/research evidence only; they do not prove a durable Windows provider, real host clock, protected ACL, power-loss/rollback resistance, or production broker.

## 3. Decision and adoption boundary

No additional owner decision is inferred from candidate recommendations or test results. ADR-0009/0010 remain proposed/non-normative; the active PA-04 v0.1 schema/resolver remain unchanged; PA-04 v0.2 remains NOT ADOPTED. No denial writer, key-history provider, independent terminal-event authority, broker, service, DACL, enrollment, mandate, consent receipt, or production trust root is activated.

## 4. Reconciliation action

Use this note as the GitHub-side pointer to the extant Notion record. If the original 15 December packet or its raw model/evidence files are later recovered from a historical worktree or backup, compare hashes and restore those exact artifacts separately; do not silently replace this reconciliation note with an inferred reconstruction.

## Controlled owner ruling update — 18 December 2026

The owner has since approved the bounded DEN-01b classification wording. ADR-0009 §4.2/§4.4 now reflects that partial ruling in commit `5be419d14a4d7b7f0945f14740d8a5e771f070f1`; this does not recover the missing 15 December packet or its raw model/evidence files. The semantic labels are not new v0.1 schema/resolver enums. The remaining DEN-01a/c, DEN-01b journal/replay/sequence/recovery/retention, KEY-01a–e and OI-01–OI-07 decisions remain open; PA-04 v0.2 remains NOT ADOPTED.
