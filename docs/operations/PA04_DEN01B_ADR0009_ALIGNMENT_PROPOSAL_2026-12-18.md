# PA-04 DEN-01b — ADR-0009 §4.2 alignment proposal

**Date:** 18 December 2026  
**Status:** bounded wording accepted by the owner on 18 December 2026 and incorporated into proposed ADR-0009 §4.2/§4.4; remainder of this ADR and all unresolved lifecycle choices remain non-normative/open  
**Scope:** wording and terminology alignment only. This document does not modify ADR-0009, ADR-0010, any schema, resolver, runtime, broker, persistence provider or consent receipt implementation.

## 1. Purpose

ADR-0009 is still marked Proposed / non-normative. Its §4.2 currently classifies timeout, closed window, missing authenticated operator identity, mismatched challenge and unavailable consent broker as a denial. The 15 December DEN-01b owner ruling recorded in the Notion Core Architecture Baseline was a partial acceptance and narrows **authenticated user denial** to one case: an explicit operator `deny` action authenticated through the broker/operator trust boundary and bound to the exact mandate intent, interaction and challenge.

This proposal removes the semantic conflict without pretending that the unresolved journal/receipt policy has been decided.

## 2. Source-bound invariants

1. The operator delegates the complete displayed project mandate once; in-scope child tasks are derived automatically by the Runtime. Routine edits, builds and tests do not require per-operation human prompts.
2. A model, task, task manifest or Runtime payload cannot manufacture operator identity, consent, denial or a broker action.
3. Operator OS-session authentication, broker-package trust, explicit user action and signed consent receipt are separate trust facts. None substitutes for another.
4. `USER_DENIAL` is reserved for an explicit, authenticated `deny` action bound to the exact intent/interaction/challenge and valid operator session.
5. Timeout, UI closure, pre-decision cancellation, lost focus/session, WTS disconnect, broker exit/restart, Host Authority restart, broker/identity authentication failure, challenge mismatch, missing signing-key/provider or trusted-time provider, and stale-before-PREPARED are typed fail-closed non-approval outcomes. None is evidence that the operator chose `deny`.
6. The partial DEN-01b ruling does not choose whether those outcomes are journaled, consume replay/sequence identifiers, terminalize an interaction, or are retained as audit evidence.

## 3. Proposed replacement for ADR-0009 §4.2

The following text was accepted in bounded scope and incorporated into ADR-0009 §4.2 by commit `5be419d14a4d7b7f0945f14740d8a5e771f070f1`:

> The operator may take one of two explicit, mutually exclusive actions on the exact pending project-mandate intent: `approve` or `deny`. An approval is valid only when the trusted broker authenticates the operator session, binds the action to the exact mandate digest, interaction and challenge, and the Host Authority independently verifies the pending interaction and all applicable trust conditions. An authenticated user denial (`USER_DENIAL`) may be recorded only when the operator explicitly selects `deny` through that same authenticated broker boundary and the action matches the exact pending mandate digest, interaction and challenge. A generic failed, rejected or incomplete ceremony is not a user denial.

> Timeout, window closure, pre-decision cancellation, lost focus or session, WTS disconnect, broker exit/restart, Host Authority restart, unavailable or failed operator identity, broker authentication failure, challenge mismatch, unavailable signing-key/provider or trusted-time source, and stale-before-PREPARED are separate typed fail-closed non-approval outcomes (`NON_APPROVAL` or a more specific typed failure). They must not be converted into `USER_DENIAL`, an approval, or a signed denial artifact. A mismatch or replayed response is a security/admission failure, not operator intent.

> The challenge format, expiry/TTL, trusted-time source, receipt representation, durable journal disposition, replay identifier and sequence effects, cancellation anti-replay, PREPARED recovery, terminalization and evidence retention remain subject to separate owner decisions. The eight-character digest suffix described above is a candidate interaction format only, not an adopted policy.

The existing one-time mandate delegation, no-per-operation-prompt rule, and scope-widening re-consent rule remain unchanged.

## 4. Terminology correction to apply consistently

| Term | Meaning | Must not be conflated with |
|---|---|---|
| `APPROVE` | Explicit authenticated operator approval of the exact pending mandate | Mere session authentication or an OS token observation |
| `USER_DENIAL` | Explicit authenticated operator `deny` for the exact pending intent, interaction and challenge | Timeout, close, cancel, disconnect, unavailable identity/provider, challenge mismatch |
| `NON_APPROVAL` | A typed fail-closed outcome where no valid approval was established | A claim that the operator chose `deny` |
| `AUTHORIZATION_REJECTED` | Verifier/access-control result when a required authority or receipt is absent, invalid, expired or untrusted | A consent-denial event or proof of human intent |

ADR-0009 §4.4 has been aligned in the same commit: missing/invalid/unusable consent receipts produce `AUTHORIZATION_REJECTED` at the verifier boundary, which is not evidence that the operator explicitly chose `deny`.

## 5. Decisions deliberately left open

### DEN-01a — signed denial representation

Still open: whether an explicit denial uses the same v0.2 consent JWS with `decision: deny`, a distinct denial-only JWS, or a Host Authority-signed event binding broker evidence. No form is selected here.

### DEN-01b — disposition after the partial classification ruling

Only the classification rule in §2 is partially accepted. Still open: per-outcome journal behavior, replay/sequence consumption, cancellation terminality and anti-replay, challenge-mismatch retry/escalation, independent terminal-event authority, PREPARED recovery, audit privacy/retention, and exact acknowledgement ordering.

### DEN-01c — approval and transaction lifecycle

Still open: approval receipt/transaction form, PREPARED event semantics, lost-ACK recovery, idempotency/replay namespace, sequence reservation/commit, abort/terminal event authority, receipt verification and evidence retention.

### KEY-01a–e — signing-key history

Still open: routine key retirement versus suspected compromise, trusted compromise cutoff, out-of-band re-pin, historical signature verification, exact recovery of prepared operations, key disablement and broker/key lifecycle coordination. ADR-0009's `canSign` versus `canVerifyHistorical` distinction remains useful but does not choose a lifecycle policy.

### OI-01–OI-07 — operator and broker ownership

- OI-01: first operator identity and independent setup/recovery authority.
- OI-02: enrollment lifecycle and effects on pending interactions and already active mandates.
- OI-03: broker package family, publisher/signer, updater, version floor and anti-downgrade policy.
- OI-04: setup-writer authority, installed service identity and exact DACL.
- OI-05: supported console/RDP/lock/disconnect session policy.
- OI-06: enrollment-registry durability and anti-rollback ownership.
- OI-07: consent lifecycle dependencies, including DEN-01a/c, KEY-01a–e, broker package trust, trusted time and anchors.

These remain owner decisions. The recent PA-04 package-trust results improve evidence for executable and process-image verification; they do not choose a Cormia publisher, install model, broker, enrollment authority, DACL or consent policy.

## 6. Recommended controlled sequence

1. Review and explicitly accept/reject the §3 wording as an owner decision. Until then, the current ADR remains Proposed and the proposal is non-normative.
2. Resolve OI-01 (first operator/setup/recovery authority) and OI-03 (broker packaging/signer/update trust) before designing any persistent enrollment writer or trusted UI deployment.
3. Resolve OI-02, OI-04 and OI-05 before creating an enrollment schema or writer: lifecycle effects, setup writer/DACL, and console/RDP policy are direct security inputs.
4. Resolve the specific DEN-01a/c and KEY-01a–e receipt, sequence, recovery, time and key-history policies before any consent receipt provider or PA-04 v0.2 resolver work.
5. Only after owner choices, build a metadata-only semantic validator and fake conformance matrix. It must not write, sign, enroll, create receipts or set production eligibility.
6. Qualify real OS identity/session capture, package trust, protected service identity/DACL and independent persistence/anti-rollback providers separately before any production composition.

## 7. Current adoption boundary

- ADR-0009 and ADR-0010 remain Proposed / non-normative.
- The bounded classification wording has been incorporated into proposed ADR-0009 §4.2 and §4.4; this does not adopt the whole ADR or resolve remaining receipt/transaction policy.
- Active PA-04 v0.1 schemas/resolver remain unchanged.
- PA-04 v0.2 remains NOT ADOPTED.
- `host.operator.identity` and `host.operator.consent` remain unavailable; Host Authority preflight remains BLOCKED.
- `ProductionEligible=false`.
- No broker, service, DACL, key, pin, enrollment record, mandate, consent receipt, journal writer or production provider is activated.

## 8. Owner decision and incorporation — 18 December 2026

The owner approved this bounded wording alignment with the instruction “vai” in response to the explicit approval question. The accepted portion is incorporated in [ADR-0009](../adr/0009-proposed-local-authority-bootstrap-consent-and-revocation-anchor.md) by commit `5be419d14a4d7b7f0945f14740d8a5e771f070f1`.

Accepted scope only:
- `USER_DENIAL` is reserved for an explicit authenticated operator `deny` action bound to the exact pending mandate intent, interaction and challenge.
- failed/incomplete ceremonies are typed `NON_APPROVAL` outcomes, not user-denial events;
- verifier/access-control failures are `AUTHORIZATION_REJECTED`, not evidence of operator intent.

Not accepted or decided by this approval: the whole ADR, PA-04 v0.2, receipt format, DEN-01a/DEN-01c, DEN-01b journal/replay/sequence/terminalization/recovery/retention, KEY-01a–e, OI-01–OI-07, challenge format, TTL/trusted time or provider activation. The semantic labels are not new v0.1 schema/resolver enums.

