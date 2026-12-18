# PA-04 OI-01 — First operator bootstrap and recovery decision packet

**Date:** 2026-12-18  
**Status:** OWNER DECISION REQUIRED — OPEN / candidate analysis only  
**Branch:** `work/reconcile-exp-generalization-20261212`  
**Scope:** first operator enrollment, recovery after Windows-account loss, recovery after credential compromise  
**Non-goal:** implementing an enrollment writer, Host Authority service, broker, DACL, signing key, pin, consent receipt, mandate or production provider.

## 1. Decision to make

Choose the independent authority that permits:
1. the first operator to be enrolled for a fresh Cormia installation;
2. a replacement operator identity to be enrolled after the original Windows account is lost;
3. recovery after the original operator credential or local administrator account is compromised.

These are related but different events. A Windows logon proves which OS principal is currently connected; it does not, by itself, prove that the principal owns the Cormia installation or may enroll another operator.

## 2. Current verified boundary

- The bounded DEN-01b ruling is now reflected in proposed ADR-0009 wording: only an explicit, authenticated, exact-intent-bound `deny` is `USER_DENIAL`; ceremony failures are `NON_APPROVAL`; verifier rejection is `AUTHORIZATION_REJECTED`.
- ADR-0009 remains Proposed/non-normative. This wording change does not adopt ADR-0009/0010 as a whole.
- PA-04 v0.2 remains **NOT ADOPTED**; the active v0.1 schema/resolver and Runtime remain unchanged.
- Windows peer-capture and broker image/pipe qualification have passed their stated test scopes. They do not enroll a human operator or prove a production broker/Host Authority composition.
- `host.operator.identity` and `host.operator.consent` remain unavailable. Host Authority preflight remains BLOCKED and `productionEligible=false`.
- No persistent enrollment registry writer, broker, service, DACL, setup package, key, pin, consent receipt or mandate has been activated.

## 3. Non-negotiable constraints

1. Windows Administrators membership alone must never imply Cormia ownership, operator enrollment or consent.
2. The model, Runtime, task payload, workspace and project repository cannot choose or create the first operator.
3. The OS-authenticated SID/session, the Cormia-enrolled principal and the human's explicit consent are separate proofs.
4. Setup authority and recovery authority must be independently identifiable and auditable; a recovery path must not silently trust the account it is meant to recover from.
5. Loss of an account must not silently reactivate the old principal. Recovery must preserve the old identity/history and enroll a new principal reference.
6. Restoring files or a backup must not roll back enrollment/revocation history or recreate a revoked operator.
7. No decision in this packet authorizes a production writer or service.

## 4. Options

### Option A — One-time local setup ceremony under a separately trusted setup package

A dedicated, separately signed setup package performs one initial enrollment ceremony. The operator verifies the package identity and host-key fingerprint through an out-of-band channel; the ceremony captures the actual interactive Windows identity and binds it to this installation.

**Strengths:** local-first; no standing cloud dependency; clear separation from the model and project workspaces; simple day-to-day operation after bootstrap.

**Unresolved risks:** the package/publisher trust root and pin-distribution path must be established independently; a local-only setup event may not be sufficient after total account loss or compromise of local administrative control; a separate recovery authority is still required. A first-use prompt or possession of an administrator token is not an adequate substitute.

### Option B — External recovery credential authorizes bootstrap and recovery

A separately held credential (for example, a hardware-backed security key or offline recovery secret) authorizes first enrollment and later recovery. The interactive Windows identity is still captured separately and becomes the enrolled operator principal only after the external authorization is verified.

**Strengths:** recovery can survive loss of the original Windows account and local profile; the authority is not derived solely from the machine's current administrator membership.

**Unresolved risks:** credential format/provider, custody, backup, loss, revocation, replacement and anti-replay policy must be selected; the first trust decision for the verifier/package still needs an independently trusted distribution path; one credential held beside the PC would weaken the intended separation.

### Option C — Combined setup ceremony plus independent recovery credential

A separately trusted setup package conducts first enrollment, while an external credential is required to authorize bootstrap and recovery. The package proves which code is performing setup; the credential proves the independent authorization event; the OS token proves which Windows principal is being enrolled.

**Strengths:** separates package integrity, local OS identity and owner/recovery authority; supports recovery after Windows-account loss; avoids treating a local administrator as the owner.

**Unresolved risks:** more operational complexity; credential custody and replacement still need explicit policy; the signed package/update chain and host-key pinning remain independent prerequisites; it does not by itself protect a running machine after an attacker obtains full OS control.

**Assessment:** strongest candidate for detailed design review because it separates the three proofs. This is an analysis recommendation only, not an owner decision or an adopted policy.

### Option D — Windows administrator account alone

**Disposition:** reject as an owner/enrollment authority. Administrator membership is a machine privilege, not a Cormia ownership proof or explicit human consent. It may be used for ordinary OS installation administration, but must not silently authorize first enrollment or recovery.

## 5. Comparison

| Criterion | A — setup ceremony | B — external credential | C — combined | D — admin alone |
|---|---|---|---|---|
| Proves setup package identity | Yes, if independently pinned and verified | No; needs a separate package trust path | Yes, if independently pinned and verified | No |
| Identifies current Windows principal | Yes, via authenticated OS token | Yes, separately via OS token | Yes, separately via OS token | OS account only |
| Survives loss of original Windows account | Not without a separate recovery authority | Yes, if credential remains available | Yes, if credential remains available | No independent recovery proof |
| Resists administrator membership being mistaken for ownership | Yes, by policy | Yes, by policy | Yes, by policy | No |
| Handles loss of recovery credential | Not defined | Requires a second recovery procedure | Requires a second recovery procedure | No |
| Operational complexity | Medium | Medium/high | High | Low, but unacceptable trust model |

## 6. Recovery invariants to carry into OI-02

These are proposed invariants for review, not adopted lifecycle semantics:

- Lost Windows account: authenticate the new OS principal, then require the independent recovery authority; create a new enrollment reference and revoke/retire the old one.
- Compromised operator credential: require the independent recovery path; revoke the compromised principal and its pending sessions. Do not infer the disposition of already accepted project mandates here; that is OI-02.
- Lost external recovery credential: do not fall back to Windows Administrators alone. A second independently provisioned recovery factor or a separately approved physical re-provisioning process must be decided.
- Restored backup: verify monotonic enrollment/revocation continuity before accepting any restored operator state.
- Every recovery event must be attributable, replay-resistant and recorded without rewriting historical identity decisions.

## 7. Owner decisions required

1. Select A, B or C as the bootstrap/recovery model; D is not an acceptable owner-authority model.
2. Decide whether one or multiple independent recovery credentials are required.
3. Decide whether recovery requires a second person/quorum or whether one credential held by the owner is sufficient.
4. Decide the custody rule: separate physical location, offline backup, or other explicitly approved arrangement.
5. Decide whether the same authority may perform both initial bootstrap and later recovery.
6. Decide how to verify the setup package publisher and host-key fingerprint out of band.
7. Decide what evidence is required before an old operator is revoked and a new one enrolled.

No selection is inferred from this packet. Until these decisions are recorded, OI-01 remains OPEN and no enrollment implementation may begin.

## 8. Next technical gate after owner decision

After OI-01 is decided, reconcile it with OI-02 lifecycle semantics and OI-03 broker package/update trust. Only then may a separate implementation proposal be prepared for the enrollment registry and setup/recovery writer. The active v0.1 schemas/resolver and current Runtime remain unchanged until their own review and explicit adoption.
