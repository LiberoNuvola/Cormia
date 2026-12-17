# PA-04 — Host-owned Operator Enrollment Registry boundary

**Date:** 2026-12-17  
**Status:** source-grounded candidate; not an ADR; not adopted  
**Purpose:** define the trusted mapping from a Windows-authenticated local account SID to a Cormia installation-scoped operator principal. This is not a broker implementation, consent receipt, mandate writer or production provider.

## 1. Why the registry is a distinct authority

The Windows peer-capture candidate now verifies that a Named Pipe connection is associated with an OS token, process instance and local session. That proves only who Windows authenticated for the pipe connection. It does not answer whether that SID has been explicitly enrolled as an operator for this Cormia installation or which actions that operator may approve.

The registry must answer a narrow, host-owned question:

> For this exact Cormia installation and this OS-authenticated SID, is there an explicitly enrolled operator principal, and is that principal currently active for the requested consent operation?

The following values must remain separate:

| Value | Meaning | Authority |
| --- | --- | --- |
| Windows user SID | OS-authenticated account identity for the current token | Windows token captured from the actual pipe connection |
| Logon AuthenticationId + WTS Session ID | Ephemeral local logon/session context | Windows token and WTS APIs |
| Process PID + creation FILETIME + retained handle | Exact broker process incarnation | Kernel pipe/process handles |
| Operator Principal Ref | Installation-scoped Cormia enrollment identity | Host-owned Operator Enrollment Registry |
| Broker Package Identity | Approved local executable/package that may present the trusted UI | Separate host-owned package/signer trust policy |
| Consent action/receipt | Explicit approve/deny bound to mandate intent, interaction and challenge | PA-04 broker boundary and separately approved receipt verifier |

No one row substitutes for another. In particular:
- a valid SID is not operator enrollment;
- an Administrators group membership is not operator enrollment or consent;
- a Runtime Service SID is not an operator;
- an approved broker executable does not prove which operator is using it;
- an enrolled operator has not consented merely by connecting;
- a consent receipt cannot retroactively establish that the SID or broker was trusted.

## 2. Scope and non-goals

This registry is installation-scoped and local-only. It does not create user accounts, authenticate Windows credentials, display the consent UI, sign a mandate, verify a Project Binding, authorize a Task Route, or replace IMMORTAL normative policy.

It must not:
- accept a SID, username, principal reference, project, mandate or permission scope from Runtime/model/task JSON;
- enroll the first SID that connects;
- infer operator status from Administrators, local group membership, username, email, domain string, profile path, or possession of a Cormia task;
- expose a generic read/write file or registry API to Runtime or model;
- reuse Task Route Catalog records, Mandate Store records, descriptor/pin records, PA-04 consent sequence, mandate-revocation continuity, or Execution & Budget Ledger continuity;
- change active PA-04 v0.1 schemas/resolvers or adopt PA-04 v0.2.

## 3. Logical API boundary

The production Host Authority composition should expose a narrow reader to the operator-session verifier:

`resolveEnrolledOperator({ installationScopeRef, authenticatedUserSid })`

The API accepts only values already captured or independently pinned by Host Authority. It returns one of:
- `active` plus an opaque `operatorPrincipalRef` and the registry generation/record digest;
- `disabled` or `revoked`;
- `not-enrolled`;
- `unavailable` / `corrupt` / `ambiguous` as distinct non-authorizing outcomes.

The output must never contain a bearer token, Windows access token, credential, private key, arbitrary filesystem path, or caller-selected storage location.

The reader must be a branded Host Authority port constructed only inside protected host composition. A plain JavaScript object with `productionEligible: true` or fields copied from IPC is not an authenticated registry. The current source tree does not yet contain a production-qualified registry or protected composition.

## 4. Record model — conceptual, not a frozen schema

A future immutable enrollment record is expected to bind at least:
- schema and record type/version;
- the exact Cormia `installationScopeRef`;
- an opaque, random `operatorPrincipalRef` scoped only to this installation;
- the exact Windows user SID captured by the enrollment ceremony;
- explicit lifecycle state (`active`, `disabled`, `revoked`);
- enrollment generation and event sequence;
- the identity/provenance of the setup authority that created or changed the record;
- a domain-separated digest and predecessor reference for audit/reconciliation;
- any separately approved operator scope/role restrictions.

The principal reference must not be derived directly from a raw SID hash in a way that permits cross-installation correlation. The SID is private host identity data and must not be copied to task manifests, route receipts, Runtime/model prompts, Git evidence or ordinary logs. The exact canonical serialization, record schema, cryptographic signature profile and audit-retention policy are not selected here.

Timestamps may be recorded for audit, but must not be treated as trusted expiry or ordering by themselves. Trusted UTC is not yet qualified. Sequence/CAS semantics and rollback detection require separate decisions and protected continuity.

## 5. Storage and access separation

The registry must use a dedicated installation-scoped protected namespace. It must not share an interchangeable record namespace or writer with:
- Project Mandate Store;
- Host Key Descriptor Store;
- Bootstrap Pin Trust Store;
- PA-04 consent/replay/transaction journal;
- mandate revocation journal/anchor;
- Task Route Catalog;
- Execution & Budget Ledger.

Minimum intended access boundary (exact DACL still requires owner/security review):
- Host Authority service: read-only lookup;
- Runtime service: no direct access;
- operator broker/UI process: no direct storage access;
- model/worker/task process: no access;
- ordinary user/workspace processes: no access;
- one separately authenticated setup/enrollment writer: narrowly scoped create/disable/revoke operations only;
- SYSTEM/recovery principal: only as explicitly reviewed by the final security design.

The setup writer must not be the same generic interface used for normal broker responses. The service's read-only role must not acquire implicit enrollment/disablement authority. The exact setup principal, executable/package, elevation model, DACL owner and recovery ceremony remain open.

Before implementation, the Windows storage boundary must prove:
- fixed root chosen from trusted installation configuration;
- handle-bound owner/DACL inspection;
- no reparse-point, hard-link, parent substitution or TOCTOU escape;
- create-exclusive immutable records and cross-process serialization;
- durable commit/read-back and explicit crash outcome;
- no list-all API exposed to Runtime/model;
- backup/restore and rollback/fork detection using a dedicated continuity design, not an unrelated PA-04 or route sequence.

A generic JSON file, registry value, ACL on a path without handle verification, or same-process mutex is not sufficient production evidence.

## 6. Enrollment ceremony

No automatic bootstrap is allowed. A future enrollment flow should require:
1. an explicit local setup action from the approved setup path, not a task, Runtime or model request;
2. OS token capture for the actual interactive user performing that setup action;
3. a separate installation identity and host authority trust check;
4. an explicit display of the target local account SID and installation fingerprint/reference to the operator;
5. a deliberate confirmation that this account is being enrolled as an operator for this Cormia installation;
6. an exact create-exclusive record and durable read-back;
7. a separate independent verifier that confirms the new enrollment before the broker can use it.

A successful process token capture during an ordinary consent request must never create an enrollment record. A service start, repo clone, first app launch, group membership or existing Windows profile must not silently enroll an operator.

Whether the first enrollment must use an out-of-band fingerprint ceremony, an elevated signed installer, an existing local setup identity or another owner-approved recovery method is unresolved. The registry cannot assume the Host Authority signing key is trusted while its CNG custody/bootstrap pin is still unqualified.

## 7. Lifecycle and revocation semantics

The registry needs explicit state transitions:
- `active -> disabled`: temporarily blocks new consent interactions, preserving historical records;
- `active -> revoked`: permanently removes authority for new interactions, with no silent reactivation;
- `disabled -> active`: requires a fresh, explicit setup authority action and a new generation/event; it must not rewrite history;
- `revoked -> active`: disallowed; re-enrollment creates a new principal reference with a distinct audit history and owner-approved ceremony.

The active-session effect of disable/revoke must be separately defined. At minimum, Host Authority must re-resolve the registry state before accepting an action; a pending interaction cannot rely solely on a lookup performed when the UI first opened. Whether already accepted/anchored mandates continue, suspend, or require renewal is governed by separate mandate/revocation policy and owner decisions, not by this registry.

Registry sequence continuity must not reuse:
- PA-04 consent interaction/receipt sequence;
- mandate-revocation sequence or anchor;
- task-route journal revision;
- trusted-UTC high-water;
- Execution & Budget Ledger sequence.

The physical anti-rollback provider, anchor profile and restore policy are not selected by this contract.

## 8. Broker package trust is a separate registry

The operator SID registry must not implicitly approve whichever executable connects under that SID.

A separate host-owned broker package trust policy must identify the approved executable/package, publisher or code-signing key, version/update policy and protected installation root. Host Authority should validate the process image through the retained process handle and a protected file/package verification path that rejects reparse substitution. The broker path/hash reported in JSON is never trusted.

No desktop framework, installer format, updater or publisher identity has been selected for Cormia Desktop. Therefore no broker package signer or hash is pinned here. This remains a separate gate; the live peer-capture CI test launches a .NET test child process and does not qualify a real Cormia broker binary.

## 9. Required conformance matrix

### Lookup and binding
- exact enrolled SID + exact installation scope -> one active principal;
- same SID on another installation -> not enrolled there;
- different SID, malformed SID, missing SID, empty SID -> non-authorizing result;
- duplicate active entries or conflicting history -> corrupt/ambiguous, not first-match;
- model/Runtime-supplied principalRef or SID -> rejected and ignored.

### Lifecycle
- active -> disabled blocks new pending consent;
- active -> revoked blocks new consent and cannot be silently reactivated;
- disabled -> active requires new explicit setup authority event and generation;
- revoked SID re-enrollment creates a new principalRef and preserves old history;
- stale/rollback/forked registry head -> quarantine/fail closed.

### Storage/security
- reparse/junction and parent-directory substitution; hard-link and file-type checks;
- exact owner/DACL, SYSTEM and Host Authority permissions, Runtime/broker/user denied access;
- cross-process concurrent enrollment and disable/revoke;
- partial write, lost ACK, read-back mismatch, power loss, restore and backup replay;
- malformed/non-canonical record, duplicate event ID, sequence gap and predecessor mismatch.

### Session integration
- native peer capture returns a SID matching one active registry record for the same installation;
- WTS session/process exit or logoff invalidates the ephemeral session, not the stable enrollment;
- broker package trust failure blocks even for an enrolled operator;
- enrollment success alone does not create consent or a receipt;
- explicit deny classification remains constrained by DEN-01b and the separate receipt/transaction policy.

## 10. Current state and next implementation boundary

- Windows OS peer-capture test harness: [CI run #3 SUCCESS](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368). It proves pipe/token/process/session facts on an ephemeral Windows runner only.
- Host-owned Operator Enrollment Registry: **not implemented / not qualified**.
- Broker package trust: **not selected / not implemented**.
- Host Authority service identity/DACL and protected storage: **not qualified**.
- Consent receipt verifier, replay/transaction/TTL and PA-04 v0.2 adoption: remain separate open gates.

The next implementation may be a metadata-only semantic validator plus test fixtures only after the owner has reviewed the enrollment-state and setup-authority model. It must not include a persistent writer, infer the current logged-in SID as enrolled, create a default operator, or mark `host.operator.identity` / `host.operator.consent` production-eligible.

No schema, ADR, resolver, Runtime pipe, service, DACL, enrollment record, broker, consent receipt, mandate, key, pin, task session or Resource Lease is created or activated by this contract.
