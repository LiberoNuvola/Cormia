# PA-04 — Operator identity, ADR-0009/0010 and enrollment decision reconciliation

**Date:** 2026-12-17  
**Status:** decision-analysis candidate; not an ADR; not adopted  
**Branch:** `work/reconcile-exp-generalization-20261212`  
**Scope:** reconcile the existing mandate-consent design with the Windows peer-capture and operator-enrollment candidates.  
**Effect:** no schema, resolver, ADR, service, DACL, key, pin, enrollment record, broker, mandate, receipt or runtime authority is changed or activated.

## 1. Executive conclusion

The operator-enrollment work is not a new authorization design. It fills one narrow gap already called out by ADR-0009 §4.5: Cormia still lacks a qualified OS-authenticated operator identity and trusted local consent broker.

The architecture already establishes the principal rule:

- one explicit, authenticated, interactive operator delegation approves the complete project mandate;
- the Runtime derives attenuated child task authority automatically;
- routine in-mandate reads, edits, builds and tests do not require per-operation human prompts;
- operator identity, broker-process identity and the consent action are separate proofs;
- host signing-key bootstrap and revocation continuity are separate authorities.

The next safe step is therefore an owner decision on the **first enrollment/bootstrap ceremony** and **broker package trust**, followed by a semantic-only validator. A persistent enrollment writer is premature while the setup authority, package identity, recovery model, storage continuity and exact Windows access boundary remain unresolved.

This document does not create another ADR or replace ADR-0009/0010. It records the reconciliation needed before either proposal can be implemented as a trusted production path.

## 2. Sources reconciled

| Source | Existing rule or evidence | Status / limitation |
| --- | --- | --- |
| [ADR-0009 — local authority bootstrap, operator consent and revocation anchor](../adr/0009-proposed-local-authority-bootstrap-consent-and-revocation-anchor.md) | Explicit first-use host-key pinning; one-time project mandate consent; two-phase `consentIntentDigest`; separate revocation journal and protected monotonic anchor; identity caveat in §4.5 | **Proposed, non-normative.** No production key or persistence provider activated |
| [ADR-0010 — autonomous project delegation and Runtime-managed authority](../adr/0010-autonomous-project-delegation-and-runtime-authority.md) | One project-scoped delegation; autonomous, attenuated child authority; no human confirmation for each routine operation | **Proposed target architecture.** Agent/Runtime integration is not enabled |
| [PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md](PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md) | Native pipe/token/session/process capture; separate broker and action boundaries; fail closed on impersonation failure | Candidate contract and test harness, not a production service |
| [PA04_OPERATOR_ENROLLMENT_REGISTRY_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md](PA04_OPERATOR_ENROLLMENT_REGISTRY_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md) | Installation-scoped SID-to-principal mapping; Host Authority read-only lookup; separate setup writer; no auto-enrollment | Candidate only; conceptual record, no frozen schema or writer |
| [Task Route Issuance / PA-04 dependency crosswalk](TASK_ROUTE_ISSUANCE_PA04_DEPENDENCY_CROSSWALK_2026-12-16.md) | Operator identity and consent are direct Host Authority dependencies; route issuer is not an identity or consent provider | Candidate reconciliation; issuer remains `productionEligible=false` |
| Notion Core Architecture Baseline, 15–17 December PA-04 owner-decision entries | DEN-01b partial owner ruling; candidate and CI history; PA-04 v0.2 NOT ADOPTED | The recorded owner ruling is partial; the rest of the denial/replay lifecycle remains open |

The peer-capture Windows Actions run [#3](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368) passed the .NET 10.0.405 build, six synthetic negative-policy assertions and one live cross-process Named Pipe OS-capture test. It proves OS-observed peer facts on an ephemeral hosted runner; it does not prove an enrolled Cormia operator, a trusted broker, human approval or a production Host Authority service.

## 3. Rules already established — do not reopen as new design choices

### 3.1 Separate identities and evidence

These identities must remain distinct:

1. **Windows account identity:** SID captured from the actual impersonated pipe token.
2. **Operator logon/session:** AuthenticationId, WTS Session ID and process incarnation, bound to retained OS handles.
3. **Operator principal:** opaque, stable, installation-scoped enrollment reference returned by the host-owned enrollment registry.
4. **Broker package identity:** independently trusted executable/package and approved version; not implied by the user's SID.
5. **Consent action:** explicit approve/deny bound to the exact host-created mandate intent, interaction and challenge.

A Windows SID is not by itself a Cormia operator enrollment. An enrolled SID has not consented merely by connecting. An approved broker does not identify the operator using it. A consent receipt cannot retroactively repair an untrusted SID or broker.

### 3.2 No inferred or silent enrollment

The following are not enrollment evidence: first connection, first launch, Windows profile existence, username/email/domain text, Administrators-group membership, Runtime Service SID, task/manifest content, a broker-supplied principal reference or an operator-supplied SID in JSON.

The candidate registry boundary already prohibits these shortcuts. Enrollment must be explicit, installation-scoped, recorded through a separate setup authority, durably read back and independently verified.

### 3.3 One project delegation, not per-operation approval

ADR-0009 and ADR-0010 agree on the target: the operator approves the complete displayed project mandate once; the Runtime creates and enforces attenuated child authority automatically. Routine in-scope edits, builds and tests must not be interrupted with repeated prompts.

A mandate expansion, material policy widening, renewal that extends authority or separately protected external action remains an escalation. This is the necessary basis for Cormia autonomy and must not be weakened into per-file approval.

### 3.4 Host-key bootstrap is not operator enrollment

ADR-0009 §3.1 proposes an explicit first-use ceremony: create the host signing key, display its identity/fingerprint, keep it pending until the fingerprint is pinned through a trust operation outside the workspace/task data, then activate it. Silent trust-on-first-use is rejected.

That host-key pin does not itself enroll a Windows SID. Conversely, enrolling a SID does not establish the host signing key. The key descriptor/pin store and operator enrollment registry remain separate authorities.

### 3.5 Runtime IPC is not the operator-consent channel

The Runtime Named Pipe authenticates the Runtime peer. It must remain unchanged. The operator broker requires its own local boundary and host-side peer capture. A failed `ImpersonateNamedPipeClient` call must abort the request; it must never fall back to the privileged Host Authority service token.

### 3.6 DEN-01b bounded owner ruling

The 15 December 2026 owner ruling was **partially accepted**:

- Only an explicit operator `deny` action authenticated through the broker/operator trust boundary and bound to the exact mandate intent, interaction and challenge may be classified as an authenticated user denial.
- Timeout, UI closure, pre-decision cancellation, lost session, broker unavailability/authentication failure, operator identity unavailable/authentication failure, challenge mismatch, signing-key/provider unavailability, trusted-time unavailability and stale-before-PREPARED are distinct typed fail-closed outcomes. They must not be fabricated as a user-denial artifact.
- The denial journal, sequence consumption, terminalization, cancellation anti-replay and recovery details remain open.

This rule is a bounded partial owner decision, not adoption of PA-04 v0.2.

## 4. Contract conflicts that must be reconciled before adoption

### 4.1 ADR-0009 §4.2 conflicts with the DEN-01b owner ruling

ADR-0009 §4.2 currently says that timeout, a closed window, missing authenticated identity, challenge mismatch or unavailable broker is a denial. The later partial DEN-01b owner ruling distinguishes an authenticated user denial from a failed/non-completed ceremony.

**Required reconciliation:** the eventual adopted consent contract must preserve the DEN-01b classification. A failed ceremony is a typed nonapproval/fail-closed result; only the authenticated explicit `deny` action is a user denial. This note does not edit ADR-0009 or select the unresolved journal/sequence consequences.

### 4.2 Challenge input is not frozen

ADR-0009 §4.2 describes the displayed challenge as derived from the mandate digest; §4.4 separately defines a pre-consent `consentIntentDigest` to avoid a circular hash. The 13 December v0.2 migration candidate derives the challenge from the pre-consent intent digest, but its projection/framing and receipt profile were explicitly left provisional pending cross-review.

Therefore the exact challenge input, suffix length, canonicalization, domain separation and conformance vectors must not be frozen by the enrollment registry or broker implementation. PA-04 v0.2 remains **NOT ADOPTED**; active v0.1 schemas/resolver remain unchanged.

### 4.3 Enrollment is not the consent transaction

The registry answers whether an OS-authenticated SID maps to an active principal for this installation. It does not create the pending consent intent, validate the challenge, decide approve/deny, sign a receipt, consume replay state or write the mandate. Those remain separate PA-04/ADR-0009 authorities.

## 5. Owner decisions still required

The following are genuinely unresolved. The options are presented for review; none is adopted by this document.

### OI-01 — First-operator bootstrap and recovery

**Decision packet (18 Dec 2026):** [PA-04 OI-01 — First operator bootstrap and recovery decision packet](PA04_OI01_FIRST_OPERATOR_BOOTSTRAP_AND_RECOVERY_DECISION_PACKET_2026-12-18.md). Status remains OPEN; analysis only; no option is adopted and no enrollment writer/provider may be implemented yet.

**Decision needed:** what independent event authorizes the first operator enrollment for a Cormia installation, and how can the installation recover if that operator is lost or compromised?

| Option | Benefits | Risks / unresolved work |
| --- | --- | --- |
| A. One-time local setup ceremony under a separately trusted setup package, with the exact OS SID/session captured and the host-key fingerprint pinned out of band | Fits local-first operation; no automatic first-use enrollment; can bind the setup action to the installation and current Windows principal | Requires a real trusted setup package, separate pin-verification path, defined recovery authority and proof that the setup writer is not replaceable by Runtime/model/workspace code |
| B. External recovery credential or hardware-backed second factor authorizes initial enrollment/recovery | Separates recovery from the ordinary Windows account and local data; can support recovery after account loss | Requires selection, custody, revocation, loss and replacement policy; no such credential/provider is currently selected |
| C. A Windows administrator account is sufficient by itself | Operationally simple | Not sufficient as a human-identity or Cormia-owner proof; broad local admin membership must not silently imply operator consent or enrollment |

**Invariant:** Windows Administrators membership alone is not enrollment. The owner must decide the approved initial setup/recovery authority and whether one or multiple operator principals are supported.

### OI-02 — Enrollment lifecycle and already-active work

**Decision needed:** who may add, disable, revoke or re-enroll an operator, and what happens to pending interactions and already accepted project mandates?

The candidate lifecycle is `active → disabled`, `active → revoked`, with revoked identities never silently reactivated; re-enrollment creates a new principal reference and preserves history. The owner still must decide:
- whether a disabled operator may be restored by the same setup authority or only by a recovery authority;
- whether revocation immediately invalidates all pending broker interactions;
- whether already accepted mandates continue, suspend at a safe boundary or require a new delegation;
- whether multiple operators may approve, and whether their authority is identical or scope-specific;
- how an operator's own revocation request is authenticated if the operator session is compromised.

No answer should be inferred from the stable-principal record alone.

### OI-03 — Broker package identity, signer and update trust

**Decision needed:** which distributable package and signer identity are trusted to present the local consent UI, and how updates/rollback are controlled.

Two viable Windows packaging families remain to be evaluated:

| Candidate | What Windows provides | What Cormia must still decide/prove |
| --- | --- | --- |
| Signed MSIX package | Windows requires an MSIX package to be signed and the signing certificate trusted on the device; package integrity enforcement can validate package contents when the relevant package-integrity mechanism is enabled | Exact package identity and publisher pin, package-integrity configuration, install/update channel, allowed version policy, signer rotation/revocation and the relationship between package files and the process actually connected to Host Authority |
| Signed unpackaged Win32 broker under a protected installation root | Authenticode/WinVerifyTrust can validate the executable signature and the Windows Software Publisher Trust Provider can evaluate signer trust and file integrity | Exact publisher/certificate policy, protected directory/DACL, process-image-to-file binding, updater trust, allowed versions, anti-downgrade and signer rotation/revocation |

A self-signed development package may be useful for isolated testing only. It is not a production signer decision. Cormia has not selected MSIX, MSI/EXE, an updater, a desktop framework, a publisher identity or a signing certificate.

**Mandatory separation:** the Host Authority must verify the connected process against the host-approved package policy using OS-derived process facts and protected installation evidence. A path, hash, publisher name or package ID submitted in IPC/JSON is not proof. A valid Authenticode signature alone also does not select which publisher/version Cormia has authorized.

Microsoft references:
- [Sign an MSIX package](https://learn.microsoft.com/en-us/windows/msix/package/signing-package-overview) — signature and on-device trust requirements; package-integrity enforcement.
- [WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust) — invokes a trust provider for the specified object/action; the Software Publisher Trust Provider can check publisher trust and whether signed code was modified.
- [SignTool file-signature verification](https://learn.microsoft.com/en-us/windows/win32/seccrypto/using-signtool-to-verify-a-file-signature) — verification policy matters; `/pa` selects the Default Authentication Verification Policy.

These platform capabilities do not prove that a real Cormia broker is installed, signed, approved or resistant to downgrade.

### OI-04 — Setup-writer authority and Windows access boundary

**Decision needed:** which exact principal/process may create or change enrollment records, what elevation model it uses, and how it is isolated from the read-only Host Authority reader.

The existing candidate correctly requires a separate setup writer. The remaining choices include:
- whether the writer is a one-shot setup executable, an installer-owned component or a narrowly scoped Host Authority setup endpoint;
- which Windows principal owns the storage root and DACL;
- whether `SYSTEM`, a dedicated service SID, an installer identity or a separate recovery principal has each access;
- how writer package integrity, caller authentication and audit are verified;
- whether enrollment changes require one or two distinct local actions.

The final DACL must be based on the actual installed service identities and verified handle-bound ACLs. Do not copy a guessed ACL into code. Runtime, broker/UI, model, worker and workspace processes must not obtain generic storage-write access.

### OI-05 — Interactive-session policy

**Decision needed:** which Windows session types may perform enrollment and consent: local console only, supported RDP sessions, or a more explicit policy.

The peer-capture test observed a valid OS token and WTSActive state on a GitHub-hosted Windows runner. WTSActive is a session-state observation, not proof that a human saw the UI or that the session is physically local. Console/RDP behavior, lock/disconnect, concurrent sessions for the same SID, fast-user switching and session replacement need separate policy and tests.

The owner must explicitly decide whether RDP is supported for operator consent. It must not be inferred from WTSActive alone.

### OI-06 — Registry durability and anti-rollback ownership

**Decision needed:** which protected persistence/continuity authority protects enrollment generation and history across crash, restore, rollback and host recovery.

The enrollment sequence must be its own logical namespace. It must not reuse:
- PA-04 consent interaction/receipt sequence;
- mandate-revocation journal/anchor;
- Host Key Descriptor/Bootstrap Pin generation;
- Task Route Catalog revision;
- trusted-UTC high-water;
- Execution & Budget Ledger continuity.

The existing ADR-0009 journal/anchor design remains a separate proposed authority; its in-memory model is not a production storage provider. A JSON file, hash chain, same-process mutex or directory ACL alone is not sufficient evidence of anti-rollback.

### OI-07 — Consent lifecycle dependencies

**Decision needed:** the unresolved DEN-01a/DEN-01c/KEY-01a–e/BKR/TIME/ANC/CRY matters that must be settled before a consent receipt provider is made production-eligible.

This packet does not repeat the separate denial/key-history decision packet. It imports only the bounded DEN-01b classification rule above. It does not choose denial-event persistence, cancellation anti-replay, key compromise cutoffs, trusted UTC/TTL, PREPARED recovery or independent terminal-event authority.

## 6. Proposed sequencing — recommendation, not an adopted policy

1. **Record the owner choices** for OI-01 through OI-05 first. Do not create an enrollment schema or writer while the bootstrap, package identity, session and DACL semantics remain open.
2. **Reconcile the ADR-0009 §4.2 wording** with the partially accepted DEN-01b classification in a controlled ADR review. Do not silently change the active schema/resolver.
3. **Keep the broker package trust and operator registry separate.** Select the packaging family and signer policy only after the actual Cormia desktop/install/update model is chosen.
4. **Implement a semantic-only enrollment record validator** after lifecycle/authority decisions. It may validate a proposed record in memory and reject malformed, cross-installation, duplicate or invalid-transition inputs. It must not write, sign, enroll, infer a default principal or mark any provider production-eligible.
5. **Qualify persistence and access independently:** actual Windows owner/DACL, fixed root, reparse/hard-link resistance, create-exclusive semantics, read-back, cross-process concurrency, crash/lost-ACK recovery, backup restore and anti-rollback.
6. **Only then compose the Host Authority reader/writer and broker boundary** under the actual installed service identities; integrate the independent consent receipt verifier only after the relevant PA-04 profile is explicitly adopted.
7. **Re-run the route-issuer gate** only when every direct dependency is independently qualified. The current route issuer remains a candidate.

## 7. Acceptance criteria before operator identity can become production-eligible

- The initial enrollment and recovery principals are explicitly selected and independently trusted.
- The exact Windows SID comes only from the actual OS-authenticated pipe/session token; no caller JSON identity fields are accepted.
- The stable operator principal is installation-scoped and distinct from SID, logon session and broker process.
- The broker package signer/identity/version is verified independently of the operator identity; update and anti-downgrade behavior are tested.
- The setup writer is separate, narrowly scoped and inaccessible to Runtime, broker/UI, model, worker and workspace.
- The installed Host Authority service identity and DACL are measured and tested on the real host, not inferred from a hosted CI runner.
- Console/RDP/lock/disconnect and same-SID concurrent-session behavior matches an explicit owner policy.
- Disable/revoke/re-enroll behavior is durable and tested across crash, restore, replay and active-session races.
- Failure outcomes are typed. Only a host-authenticated, explicit `deny` bound to the exact intent/interaction/challenge is classified as user denial.
- Consent replay, trusted-time, signing-key custody/rotation/revocation and mandate revocation are independently qualified; no registry sequence is borrowed for these domains.
- No active v0.1 schema/resolver is bypassed and PA-04 v0.2 is not adopted by implication.

## 8. Current state

| Capability | Current evidence | Production status |
| --- | --- | --- |
| Native Windows peer capture | Hosted Windows live Named Pipe test; run #3 SUCCESS | Test-only; not a real Host Authority service |
| Operator enrollment registry | Contract boundary only | Not implemented / not qualified |
| Broker package trust | Candidate requirements only; no package/signer selected | Not implemented |
| Setup writer and DACL | Access-separation requirement only | Not implemented / not qualified |
| Consent UI and receipt | ADR/candidate definitions; no trusted broker/receipt provider | Not implemented / not qualified |
| Consent schema/resolver | Active v0.1 unchanged; v0.2 migration candidate | v0.2 NOT ADOPTED |
| Route issuer | Candidate with `productionEligible=false` | Not production-eligible |

No production provider graph, service, broker, DACL, enrollment record, operator session, consent receipt, mandate, key, pin, project, route or lease is created or activated by this work.

## 9. Non-regression

- Do not change the Runtime Named Pipe or Runtime peer-epoch protocol.
- Do not turn the process-principal provider into an operator provider.
- Do not auto-enroll the first SID or infer authority from local Administrators.
- Do not merge the operator registry, broker package trust, host-key descriptor/pin, Mandate Store, PA-04 consent/replay, mandate revocation, Task Route Catalog or Execution & Budget Ledger namespaces.
- Do not enable per-operation approvals as a substitute for one-time project delegation.
- Do not change active PA-04 v0.1 schemas/resolver, adopt PA-04 v0.2, or modify ADRs in this candidate.
- Do not create a service, writer, DACL, key, pin, enrollment or receipt until the required owner decisions and host qualification gates are complete.


## 10. Repository packaging reality — 17 December 2026

A focused inspection of `tools/local-windows/Install-Cormia.ps1`, `Update-Cormia.ps1`, `Cormia-Manager.ps1` and `README.md` confirms that the existing Windows package is a **development checkout manager**, not a production broker or Host Authority installation. The installer remains on hold unless `-HostInventoryReviewed` is supplied after the actual read-only host inventory and reuse-plan review. It creates/reuses a source checkout/worktree, configures the development branch and may create a desktop shortcut; the updater checks repository/branch/worktree cleanliness and uses fast-forward-only Git. It does not install a service, verify a broker publisher/package identity, or provide a consent channel.

Do not turn this existing manager into the consent broker. See the separate [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md) for the Microsoft signing/verification boundary, package alternatives, first-operator bootstrap layering and conformance matrix.

The existing installation hold and host-inventory dependency remain in force. No installer was run or changed. No broker format or signer was selected.


## 11. Broker package verification — Windows candidate evidence (17 December 2026)

The branch now contains an isolated native PE verification harness at `tests/qualification/pa04-broker-package-verification/`. [GitHub Actions run #49983849199](https://github.com/LiberoNuvola/Cormia/actions/runs/49983849199) completed **SUCCESS**: .NET 10.0.405; both builds 0 warning/0 error; 6 assertions PASS covering OS-trusted PE, SHA-256 signer pin, unsigned/tampered file rejection, version-floor comparison and product-identity comparison.

This is file-level evidence only. The fixture uses Microsoft's Windows SDK `signtool.exe`, not a Cormia broker. The expected signer/product/version are fixture-derived; no independently protected Cormia signer policy exists. The WinTrust call is path-based (`hFile=null`), revocation checks are disabled in this fixture, and no retained Named Pipe process handle is passed to the verifier. There is no package identity, updater, install-root DACL, revocation, timestamp, signer rotation or production broker qualification.

The detailed limitations and updated MSIX/sparse/unpackaged comparison are in [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md). No package format or signer has been selected. The next test gate is process-handle-to-image/package binding and stable-handle verification, not installer creation.

**State remains:** broker package trust is a candidate verifier only; operator enrollment registry, setup writer, real broker/UI and Host Authority service remain unimplemented/unqualified; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged; no service, DACL, key, pin, enrollment, mandate or consent receipt activated.


## 12. Broker process-image binding — diagnostic fixture iteration (17 December 2026)

The first live process-image attempt used Windows PowerShell as the Named Pipe client. [Run #49984915269](https://github.com/LiberoNuvola/Cormia/actions/runs/49984915269) passed build and six file assertions but returned WinTrust `0x800B0100` for the process image. The test did not relax trust or fall back to path-only success. The fixture was replaced by a C# PE client signed with an ephemeral Code Signing certificate trusted only in the GitHub runner's CurrentUser stores and removed in cleanup.

The new harness binds the kernel PID obtained from the actual Named Pipe handle to a retained process handle, resolves the image path from that process handle, opens the image and passes the same open file handle to WinTrust. The same file stream is used to read the embedded PE signer certificate; the test holds the process and image handles through ACK and process exit.

[Run #49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) is the follow-up Windows run. At the time of this record it is still `in_progress`; no outcome is asserted. Even if it passes, the evidence is limited to a test-signed PE fixture and does not qualify a Cormia broker, signer lifecycle, revocation/time, update chain, process installation integrity, Host Authority service/DACL or consent flow. `ProductionEligible=false` remains unchanged.


## 13. Live broker peer/image verification — first integrated fixture SUCCESS (17 December 2026)

[GitHub Actions run #49986755996](https://github.com/LiberoNuvola/Cormia/actions/runs/49986755996) completed **SUCCESS** on code commit `7f14a782c6ef5173e247ab3d7deb6bd0c8ff4ebd`.

The hosted Windows test passed both zero-warning/zero-error builds, six file-level assertions and four live process/Named Pipe assertions:
- kernel PID from the actual pipe handle matched the launched client;
- retained process handle resolved the expected image path;
- WinVerifyTrust used the same still-open file handle used to extract the PE signer;
- retained process handle observed client exit after ACK.

The final fixture uses the runner's existing signed PowerShell 7 executable and does not create/import/delete certificates or mutate certificate stores. The attempt `49985480683` was cancelled; the preceding Windows PowerShell image test `49984915269` failed with `0x800B0100` after its six file assertions.

**Interpretation limit:** this proves PID → retained process handle → image path → opened file handle → WinTrust on that same file handle. It does not yet prove that the file object opened by path is exactly the file backing the process's already-mapped kernel image section, and it does not eliminate every parent-directory/hard-link/replacement race. The fixture is a Microsoft-signed PowerShell 7 runner process, not a Cormia broker; signer policy is runner-derived. Revocation/time/timestamp/rotation/update-chain, package identity, installed service/DACL, enrollment, UI and consent remain unqualified.

The detailed acceptance boundary and next adversarial cases are in [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md). No production provider is promoted; `ProductionEligible=false`; operator identity/consent roles remain unavailable; PA-04 v0.2 NOT ADOPTED and active v0.1 unchanged.


## 14. Parent reparse and identity-mismatch negatives — Windows SUCCESS (17 December 2026)

[Run #49987388155](https://github.com/LiberoNuvola/Cormia/actions/runs/49987388155) completed **SUCCESS** on code commit `41d9e8631cc21c28cfe8716a39573dbd66cc4b30`. The test passed the six file assertions, then rejected a signed executable reached through a parent directory symlink/reparse point, rejected a deliberately wrong expected PID against the pipe-derived PID, rejected a deliberately wrong image path against the process-handle-derived path, and re-passed the live peer/image/same-file-handle WinTrust binding.

The implementation now enumerates parent path components and fails closed on `FILE_ATTRIBUTE_REPARSE_POINT` before opening the leaf. The test uses a real Windows directory symbolic link in the hosted runner.

**Limit:** this is a pre-open path walk, not a race-resistant directory-handle-relative open. It does not pin parent directories while opening the leaf, exclude concurrent parent substitution, rule out hard-link/rename aliases, or prove the opened file object is exactly the kernel image-section backing object. The test remains a Microsoft-signed PowerShell 7 runner fixture, not a Cormia broker. No revocation, trusted time, timestamp/rotation, update policy, package identity, service/DACL, enrollment or consent provider is qualified.

The next gate is a handle-rooted, race-resistant open and file-ID comparison plus hard-link/replacement tests. No production promotion: `ProductionEligible=false`; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 15. Root-relative file opening wired into process-image verification — Windows SUCCESS (17 December 2026)

[GitHub Actions run #49989029676](https://github.com/LiberoNuvola/Cormia/actions/runs/49989029676) completed **SUCCESS** on code commit `cacc7f98b25b6c824bd60cc7eb76e513183d36ec`. The candidate `OpenStableImage` path now uses a root-relative handle opener: drive-root handle → per-component `NtCreateFile` with `RootDirectory` → per-handle reparse rejection → leaf handle → `FILE_ID_INFO` → same file handle passed to WinVerifyTrust.

The run passed zero-warning/zero-error builds; six file assertions; a FILE_ID_INFO comparison to ordinary open; WinTrust on the root-relative handle; integrated parent reparse rejection; PID and image-path mismatch negatives; and live pipe/process exit binding.

**Two important limits remain:**
- The root-relative open is the actual file object WinTrust examines, but it does not yet prove that this file object is exactly the kernel image-section backing object already mapped into the process.
- WinTrust and PE signer extraction use the retained handle; ProductName/FileVersion are still read through `FileVersionInfo.GetVersionInfo(path)`, so metadata is not yet fully handle-bound.

The helper currently supports local drive-rooted paths only; other path namespaces fail closed. No broker Cormia, independently protected package policy, service/DACL, updater, revocation/time/rotation, operator enrollment or consent provider is qualified. `ProductionEligible=false`; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.

The complete evidence, P/Invoke contract and next gates are in [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md).


## 16. Product/version metadata now read from the same open PE stream — Windows SUCCESS (17 December 2026)

The path-based `FileVersionInfo.GetVersionInfo(fullPath)` call has been removed from the native verifier. `PeVersionResourceReader` parses the PE `RT_VERSION` resource from the retained image stream used for signer extraction and the same handle passed to WinVerifyTrust. The parser bounds section/resource ranges, directory entries, resource byte size and nested version blocks.

[Run #49990562949](https://github.com/LiberoNuvola/Cormia/actions/runs/49990562949) completed **SUCCESS** on code commit `2ec45ed683f974d8b0e6e25bfe8723d11521d129`; .NET 10.0.405 and two builds zero warnings/errors; log explicitly confirms ProductName/FileVersion read from the open PE stream; all file, rooted-handle, reparse, PID/path mismatch and live pipe/process assertions pass.

**Remaining limit:** process image identity is still path-derived. The host opens the path reported for the running process and verifies that file, but has not proved it is the exact kernel image-section backing object already mapped into the process. The parser currently follows a narrow RT_VERSION resource ID/language selection profile; additional resource-layout vectors remain to be tested. The actual broker, publisher policy, revocation/time/rotation/update lifecycle, service/DACL, enrollment and consent remain unqualified. `ProductionEligible=false`; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 17. Process-image file-object identity — native Windows candidate SUCCESS (17 December 2026)

[GitHub Actions run #49992536070](https://github.com/LiberoNuvola/Cormia/actions/runs/49992536070) completed **SUCCESS** on code commit 59cd365a1051ea12e8f5a3796f29df86da37d76b. The harness dynamically resolves NtQueryInformationProcess and calls ProcessImageFileMapping (information class 44) with the root-relative, still-open file handle used by WinTrust and PE metadata parsing.

The positive case returned success for the actual process whose PID was obtained from the Named Pipe handle. A byte-for-byte copy with a distinct file object was rejected. The PHNT/System Informer description says this comparison is based on SectionObjectPointer, so it checks the file used to create the process rather than only path or content equality.

**Important compatibility limit:** Microsoft documents NtQueryInformationProcess as internal and subject to change or removal. Class 44 is not a public Win32 compatibility contract; the class's detailed semantics are described by PHNT, not by Microsoft's supported API table. The code dynamically resolves it and fails closed on absence/unexpected status. This result is only on a hosted Windows Server 2025 runner; the target Windows 11 build 22631 has not been tested.

The detailed evidence, required access, compatibility warning and next adversarial cases are in [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md).

The new test does not qualify a Cormia broker or production signer policy. Revocation/time/rotation/update, installer/package integrity, service/DACL, enrollment, UI and consent remain unqualified. ProductionEligible=false; operator identity/consent remain unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 18. Hard-link aliases versus copied images — Windows candidate SUCCESS (17 December 2026)

[GitHub Actions run #49993351887](https://github.com/LiberoNuvola/Cormia/actions/runs/49993351887) completed SUCCESS on code commit ae3342ee374bbbcd1442df28070cb152eea22ea2.

A hard link to the actual live Named Pipe client image was opened through the root-relative opener. The alias had the same FILE_ID_INFO as the original and ProcessImageFileMapping accepted it as the same SectionObjectPointer. A byte-for-byte copy with a distinct file object was rejected. This confirms that the native comparison is about underlying file-object identity, not merely identical bytes.

This does not mean arbitrary hard links or directories are automatically trusted. The eventual broker policy still needs a host-owned protected install root, measured ACL, pinned publisher/package identity and version/update policy. The client cannot nominate its own trusted path.

The result remains a hosted Windows Server 2025 fixture. ProcessImageFileMapping (NT class 44) is undocumented as a public Win32 contract and must remain dynamically resolved/fail-closed; the target Windows 11 build 22631 still needs qualification. No Cormia broker, signer lifecycle, revocation/time/rotation/update chain, service/DACL, operator enrollment or consent provider is qualified.

The detailed evidence and interpretation are in the [PA-04 Broker Package Trust review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md). ProductionEligible=false; operator identity/consent unavailable; preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 19. Local Windows 11 compatibility probe prepared (17 December 2026)

The native class-44 check has passed on two hosted Windows generations: [run #49996008440 SUCCESS](https://github.com/LiberoNuvola/Cormia/actions/runs/49996008440), Windows Server 2022 build 20348 and Server 2025 build 26100. Both report NtQueryInformationProcess present, ProcessImageFileMapping positive status 0x00000000 for the current executable, and expected rejection status 0xC0000001 for a byte-identical copy with distinct FILE_ID_INFO.

A small GUI probe has been added under tests/qualification/pa04-process-image-host-probe/. Its artifact is published by the successful workflow; it runs in Windows PowerShell, requires no .NET 10 SDK and does not install a service or alter system configuration. It checks the current process image and distinct-copy negative case, using a per-user same-volume temporary folder. The separate hard-link semantics remain covered by run #49993351887.

**The target Windows 11 build 22631 is not yet tested.** The local ZIP is prepared; until the user runs it and returns its report, the unpackaged Win32 class-44 dependency is not qualified for the target host. Even a local PASS will remain compatibility evidence only, not production broker trust.

The broker review contains the package link, checksum and remaining gates. No production role/provider is promoted; operator identity/consent unavailable; preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.

## 18 dicembre 2026 — Evidence update: hosted package verifier PASS, owner decisions still open

GitHub Actions [run #50233104365](https://github.com/LiberoNuvola/Cormia/actions/runs/50233104365) completed SUCCESS for the native C# package-verification harness and live process-image/Named Pipe assertions. The hosted peer was the runner's OS-trusted PowerShell 7 executable (Authenticode Valid), not a Cormia broker or signed C# client. The workflow made no certificate-store writes and retained standard WinVerifyTrust. The separate target Windows 11 local run already passed the integrated signed C# client using a temporary CurrentUser Root trust ceremony, followed by exact-thumbprint cleanup.

This closes the native verifier/hosted test-harness CI gate. It does not choose the Cormia broker packaging family or publisher, create an operator enrollment registry, define the setup/recovery authority, decide console/RDP policy, freeze enrollment lifecycle or authorize consent receipts. OI-01 through OI-07 remain owner decisions; the DEN-01b partial classification remains the only bounded owner ruling. ADR-0009/0010 remain proposed/non-normative; active PA-04 v0.1 and resolver remain unchanged; PA-04 v0.2 NOT ADOPTED; `ProductionEligible=false`.

## 18 dicembre 2026 — Riconciliazione della fonte DEN-01 / KEY-01

Il Core Architecture Baseline di Notion registra un packet proprietario del 15 dicembre per DEN-01a–c e KEY-01a–e e cita due file in `docs/operations/` come repository record. Le due path esatte non risultano presenti nelle refs GitHub verificate (`work/reconcile-exp-generalization-20261212`, `work/exp-generalization-crosswalk`, `main`); non risultano neppure recuperabili in questa verifica i model/evidence path DEN-01b puntati dallo stesso Baseline.

Per evitare di trattare una descrizione Notion come se fosse un file GitHub recuperato, è stata aggiunta la nota [PA04_DENIAL_AND_KEY_HISTORY_SOURCE_RECONCILIATION_2026-12-18.md](./PA04_DENIAL_AND_KEY_HISTORY_SOURCE_RECONCILIATION_2026-12-18.md). È una riconciliazione di provenienza, non una copia verbatim del packet mancante e non ricrea gli hash/evidence assenti.

La sola decisione proprietaria esplicitamente registrata nel Baseline è la parziale accettazione DEN-01b: solo un `deny` esplicito, autenticato dal confine broker/operator e legato all'esatto mandate intent, interaction e challenge è user denial. Timeout, close, cancel pre-decisione, lost session, identity/broker failure, challenge mismatch, key/provider/time failure e stale-before-PREPARED restano typed fail-closed nonapproval. Journal/disposizione, replay/sequence, terminalization/recovery e retention rimangono aperti. DEN-01a, DEN-01c e KEY-01a–e restano Pending.

Nessuna nuova decisione è stata inferita dai modelli fake-only. ADR-0009/0010 restano proposed/non-normative; active v0.1 invariato; PA-04 v0.2 NOT ADOPTED; ProductionEligible=false.

## 18 dicembre 2026 — Proposta di allineamento ADR-0009 §4.2 (non adottata)

Creata una proposta non-normativa per riallineare il testo proposto di ADR-0009 §4.2 al ruling DEN-01b parzialmente accettato: `docs/operations/PA04_DEN01B_ADR0009_ALIGNMENT_PROPOSAL_2026-12-18.md` (commit `e6affb328c65fd63a4cad4927806383b18781f9e`). L'attuale frase §4.2 classifica timeout, window close, identity unavailable, challenge mismatch e broker unavailable come denial; il ruling owner riserva invece `USER_DENIAL` al solo `deny` esplicito, autenticato e legato all'esatto mandate intent, interaction e challenge. La proposta separa `USER_DENIAL`, `NON_APPROVAL` e `AUTHORIZATION_REJECTED` e lascia aperte le semantiche di journal, replay/sequence, terminalization, TTL, PREPARED recovery e key history.

La proposta non modifica ADR-0009/0010, schema/resolver, runtime o provider. Richiede owner review prima di qualsiasi modifica normativa. OI-01…OI-07 e DEN-01a/c, KEY-01a–e restano aperte; PA-04 v0.2 NOT ADOPTED; v0.1 invariato; ProductionEligible=false.

## 18 dicembre 2026 — DEN-01b owner approval e ADR-0009 §4.2/§4.4 allineati

Il proprietario ha approvato la formulazione circoscritta di allineamento DEN-01b. ADR-0009 §4.2 e §4.4 sono stati aggiornati nel commit `5be419d14a4d7b7f0945f14740d8a5e771f070f1`; il riepilogo della decisione e il limite dell'approvazione sono registrati in `PA04_DEN01B_ADR0009_ALIGNMENT_PROPOSAL_2026-12-18.md` (commit `d1fb6d3ba0a59e497680c4fe1584ef8e56850aff`).

La contraddizione testuale segnalata nella §4.1 di questa nota è quindi risolta per la classificazione semantica: `USER_DENIAL` è solo un'azione `deny` esplicita, autenticata e legata a intent/digest/interaction/challenge esatti; fallimenti/incompletezza sono `NON_APPROVAL`; un rifiuto del verifier è `AUTHORIZATION_REJECTED`, senza inferire intenzione umana. La challenge a otto caratteri resta proposta non congelata. Queste label sono semantiche, non nuovi enum/schema fields v0.1.

Confine dell'approvazione: non è adozione dell'intero ADR-0009/0010 o PA-04 v0.2. DEN-01a, DEN-01c, la restante disposition DEN-01b (journal/replay/sequence/terminalization/recovery/retention), KEY-01a–e e OI-01–OI-07 rimangono aperte. Nessun schema/resolver/runtime, broker, service, DACL, enrollment writer, receipt provider o production trust root è stato attivato. `ProductionEligible=false`; Host Authority preflight BLOCKED.
