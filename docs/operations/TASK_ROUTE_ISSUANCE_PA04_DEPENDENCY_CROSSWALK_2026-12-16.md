# Task Route Issuance — PA-04 and Host Authority dependency crosswalk

**Date:** 2026-12-16  
**Status:** source-grounded reconciliation; candidate only  
**Branch:** `work/reconcile-exp-generalization-20261212`

## 1. Purpose and scope

The Persistent Task Route Catalog and Authenticated Task Route Issuer candidate are now published and pass the dedicated Windows CI suite (72/72). The issuer is not independently authoritative: it requires host-owned ports for task admission, active project registration, Project Binding, mandate, operator identity, operator consent, mandate revocation, installation scope and signing identity.

This crosswalk reconciles those dependencies with the existing Cormia source contracts and the PA-04 decisions/evidence recorded in the 13–15 December architecture baseline. Its purpose is to prevent parallel implementations and to make the remaining route-issuance blockers explicit.

This is not an ADR, does not adopt PA-04 v0.2, and does not change the active v0.1 schemas or resolver.

## 2. Route issuer's exact trust dependency seam

The candidate `runtime/host/authenticated-task-route-issuer.mjs` accepts separate ports for:

- verified task admission / manifest binding;
- project catalog and active project resolution;
- independent Project Binding receipt verification;
- signed Project Mandate verification;
- authenticated operator principal;
- independently verified operator consent;
- mandate-specific revocation status;
- installation scope;
- signing identity/key;
- persistent route catalog.

The issuer's trust-port gate rejects missing ports and rejects non-production ports unless the explicit test-only seam is enabled. It rechecks admission and the relevant authorities before signing/persisting; it does not implement operator consent or anti-rollback revocation itself. The issuer is hard-coded `productionEligible=false` and must remain candidate-only until a separately reviewed production composition exists.

A route receipt is routing metadata. It is not a mandate, a consent receipt, a Project Registration, an IMMORTAL normative decision, or permission to execute a task without the existing Registry/Supervisor/Host Authority checks.

## 3. Five direct route-issuance blockers

| Host Authority role | Existing related work | What is still missing | Do not conflate with |
| --- | --- | --- | --- |
| `host.operator.consent` | PA-04 operator broker, private bridge and peer-incarnation candidates; process-principal provider; Runtime Named Pipe authentication | A distinct interactive operator-session identity source, host-enrolled operator SID/accountability, user-session consent channel, durable replay/anti-rollback, and an independently verified consent decision | Current process principal (service/process identity); Runtime pipe (authenticates Runtime service); project mandate; Route Catalog writer |
| `project.consent.receipt-verifier` | Active mandate/receipt v0.1 and PA-04 v0.2 candidate schemas; two-phase signing/migration fixtures; fake transaction/recovery models | A frozen, adopted receipt profile and independent version-specific verifier bound to operator identity, consent intent, exact mandate claims, validity and replay state | Project Binding receipt verifier; task route JWS verifier; fake Map-based transaction model |
| `project.mandate.revocation` | Local revocation-chain/checkpoint model and TPM NV record/controller candidates; route issuer already consumes a `mandateRevocationAuthority` port | A mandate-specific durable revocation source, authenticated status, key/mandate sequence and independently qualified anti-rollback/restore behavior | Generic revocation-chain algorithm alone; PA-04 consent sequence; Task Route Catalog journal; TPM NV codec/classifier |
| `project.registration-verifier` | Project Catalog and lifecycle components; signed Project Binding receipt verifier | Independent verification that the host registration is active, steward/accountability evidence is valid, and the registration is bound to the exact repository/workspace/installation scope | Project Catalog data store (record existence is not independent verification); Project Binding alone; model-supplied project selectors |
| `project.host-policy` | Mandate claim validator, host-policy input shape in the trusted project resolver, separate Mission/Resource policies and execution profiles | A host-owned, project-bound policy provider with versioned operations, workspace/path/network restrictions, protected actions and approved resource ceilings; policy provenance and independent evidence | Mandate alone; Mission limits; ResourceManager operation mapping; model-proposed plan or a default policy object |

### Important PA-04 status

The active consent/mandate v0.1 relationship has a circular digest issue for real issuance. PA-04 v0.2 introduces separate `consentIntentDigest` and `operatorConsentDigest` commitments and has passed candidate schema/migration/fake-transaction tests. However, the domain tags/projection and the v0.2 resolver remain provisional; v0.2 is **NOT ADOPTED**. The active v0.1 schemas and resolver must not be changed or bypassed during this route work.

The cross-store PA-04 model (including PREPARED state, exact receipt/mandate byte retention, read-back and anchor-only activation) is fake-only: its stores are in-memory Maps, locking is same-process, and the model does not exercise the actual native Mandate Store or a real monotonic anchor. It is not evidence of production consent or mandate persistence.

The existing Windows process-principal provider authenticates the calling process token. It is not an interactive operator identity source for a Host Authority service. The Runtime pipe authenticates the Runtime service; it must not be widened to double as the operator consent channel. The separate operator broker/user-session channel and host-owned SID enrollment remain open.

The transport/identity candidate is now recorded in [PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md](PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md). It distinguishes OS token/logon-session proof, approved broker-process proof and the explicit user action. The Runtime pipe remains unchanged. This design does not create an operator enrollment provider or receipt verifier and does not adopt PA-04 v0.2.

## 4. Five downstream execution/evidence blockers

These roles are not the first gate for issuing a route, but they remain required for the broader autonomous Runtime.

| Host Authority role | Existing related work | Remaining qualification |
| --- | --- | --- |
| `immortal.gov29.canonical-replay` | External GOV-29 source/contract investigation and focused temporary harness assertions | Official upstream suite/provenance alignment and a Cormia-owned, independently verifiable replay provider; temporary harness results are not a production provider |
| `immortal.operation-decision-evidence` | JEV / DoD evidence gate; prior-art candidates for Orynq, in-toto/DSSE, SLSA build provenance and SCITT | A producer/verifier composition binding decisions and evidence to real runs, sources, candidate digests and policy outcomes; telemetry/DoD alone is not cryptographic attestation |
| `task.result-verifier` | Project Task Store, Supervisor, task manifest and evidence-sidecar contracts | Independent verification of task output against task manifest, mandate, run receipts and declared evidence; task completion cannot be self-certified by the worker/model |
| `task.evidence-writer` | Agent-owned Task Store/Evidence Sidecars and separate advisory evidence-store candidates | A host-owned, append-only, provenance-bound writer and commit/read-back contract. The existing Cormia sidecar adapter is read-only and does not supply this authority |
| `resource.independent-lease-provider` | IMMORTAL ResourceManager, fixed operation/resource mapping, worker-local callback-scoped Local Resource Provider, Docker test-runner isolation | An independently host-owned lease provider with durable identity, expiry, concurrency, acquire/release evidence and process/resource fencing; a worker-local callback is not an independent Host Authority lease |

## 5. Ordered next gates

### Gate A — freeze the consent decision boundary, without adopting it

Reconcile PA-04 owner decisions for:
- whether and when v0.2 may be adopted;
- exact consent intent/receipt claim projection and domain separation;
- operator identity enrollment and user-session proof;
- nonce/replay namespace and anti-rollback authority;
- trusted UTC/TTL, expiry recovery and terminalization;
- denial receipt form and key-history/compromise semantics.

Until the owner decision is recorded, keep v0.2 NOT ADOPTED and active v0.1 unchanged. Do not implement an issuer that guesses these normative choices.

### Gate B — separate operator identity from Runtime identity

Use the candidate transport boundary as the review baseline, then qualify a local user-session broker/channel. The operator SID must come from a host-owned enrollment/identity source and the actual authenticated interactive token; it must not be supplied by task/IPC/model JSON. Keep the existing Runtime pipe and Service SID trust unchanged. Peer process PID/creation-time/epoch evidence is useful for Runtime peer binding but is not, by itself, operator identity or operator consent. The native capture must abort if ImpersonateNamedPipeClient fails; no fallback to the privileged Host Authority token is permitted.

### Gate C — independent consent receipt and mandate revocation authorities

Build or adapt version-specific providers only after Gate A. They must verify signed claims and binding, durable replay/sequence, expiry/trusted-time evidence, mandate status and key status. Consent continuity and mandate-revocation continuity are separate logical domains; neither reuses the Task Route journal or a generic revocation anchor without an explicit profile and review.

### Gate D — project registration and host policy

Resolve active registration and steward/accountability from a host-owned catalog with independent receipts, then load a separately versioned host policy bound to that registration and installation scope. Keep Project Binding as its own signed relation; the three contracts are complementary, not interchangeable.

### Gate E — route issuer production review

Only after A–D and native storage/service/key qualification can a new production issuer/composition be reviewed. The current candidate remains `productionEligible=false`. The current Route Catalog must not be activated as a production store or used to paper over missing consent, registration, policy or revocation authority.

## 6. Reuse / no-duplicate rules

- Reuse the async ES256 JWS profile and existing signed Project Binding verifier; do not build a second JWS engine or resolver.
- Reuse the existing mandate claim verifier and native read-only Mandate Store design; do not widen that reader into a route/mandate writer.
- Reuse PA-04 candidate analysis and peer-exit models only for the specific claims they prove; do not treat peer Runtime authentication as human operator consent.
- Keep task route persistence, mandate persistence, PA-04 consent/replay, mandate revocation, trusted UTC and Execution & Budget Ledger continuity as distinct namespaces/domains.
- Do not create another Project Catalog, Project Runtime Registry, Supervisor, Task Store, route registry, ResourceManager or Windows service.

## 7. Current evidence and status

- Task Route Catalog + authenticated issuer + verifier + inventory source map: published in commit `78404152f4bc93ff020722696e1e84e54c69fe88`.
- Host Authority route/inventory Windows CI: [run #3 SUCCESS, 72/72](https://github.com/LiberoNuvola/Cormia/actions/runs/49886615144).
- Broader Core/EXP contracts: [run #807 SUCCESS](https://github.com/LiberoNuvola/Cormia/actions/runs/49886615282); this is not a real autonomous task.
- Storage/write boundary candidate: [Task Route Catalog Windows-native storage contract](TASK_ROUTE_CATALOG_WINDOWS_NATIVE_STORAGE_AND_WRITER_BOUNDARY_V0.1_CANDIDATE_2026-12-16.md).
- Current Host Authority source-map live observation (from a dirty local snapshot, not a clean remote checkout): 10 unmapped roles, 304 blockers, preflight BLOCKED.
- No production provider graph, Host Authority service, user consent broker, operator SID enrollment, CNG route key, ProgramData route namespace, mandate, consent receipt, project route, task session, Resource Lease or TPM/TBS operation has been activated.

**No adoption claim:** tests validate candidate contracts and failure behavior only. Every role above remains unavailable or unqualified for production until its independent provider, host identity and evidence requirements are met.


### PA-04 operator-session peer capture — Windows candidate evidence (17 December 2026)

The transport boundary document is now exercised by the isolated read-only candidate under `tests/qualification/pa04-operator-peer-capture/`. [Windows CI run #3](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368) completed SUCCESS: .NET 10.0.405, zero-warning/zero-error build, six synthetic negative-policy assertions PASS, plus live cross-process Named Pipe OS capture (PID, Session ID, TokenUser SID, AuthenticationId, process creation FILETIME, process primary token match, WTSActive and process-handle exit).

This proves a Windows OS peer-capture path only. It does **not** implement the host-owned operator enrollment registry, verify a signed/installed broker binary, present trusted consent UI, issue/verify a consent receipt, or qualify the actual Host Authority service SID/DACL. The test runner's SID is ephemeral and not a Cormia-enrolled human operator. The role `host.operator.consent` remains unavailable and the Host Authority preflight remains BLOCKED; PA-04 v0.2 is still NOT ADOPTED and active v0.1 unchanged.


## 17 dicembre 2026 — operator peer capture e enrollment registry boundary

Il peer-capture harness è stato eseguito con successo su Windows: [PA-04 Operator Peer Capture run #3](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368). La prova osserva PID/sessione dalla Named Pipe, token SID/AuthenticationId, process primary token, creation FILETIME, WTSActive e uscita del processo. È evidenza del trasporto OS, non di enrollment o consenso.

Il contratto [PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md](PA04_OPERATOR_INTERACTIVE_SESSION_AUTHENTICATION_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md) definisce la separazione fra OS session, broker process e decisione esplicita.

Il nuovo contratto [PA04_OPERATOR_ENROLLMENT_REGISTRY_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md](PA04_OPERATOR_ENROLLMENT_REGISTRY_BOUNDARY_V0.1_CANDIDATE_2026-12-17.md) definisce il mapping host-owned da SID autenticato a operator principal installation-scoped, con stato active/disabled/revoked e reader Host Authority separato da un setup writer. Nessun auto-enrollment, inferenza da Administrators o writer accessibile a Runtime/broker/model.

Resta non implementato/non qualificato: enrollment ceremony e host-owned SID registry; broker package signer/trust e UI reale; DACL/storage protetti; Service SID e servizio Host Authority installato; receipt verifier, replay, TTL/UTC e recovery. `host.operator.identity` e `host.operator.consent` restano unavailable. Il runner GitHub ha SID/sessione effimeri: non è un Cormia operator enrolled. PA-04 v0.2 resta NOT ADOPTED; v0.1 attivo invariato; nessuna promozione production.


## 8. Operator identity decision reconciliation — 17 December 2026

The existing ADRs already define the target consent model; the enrollment/peer-capture documents are gap-filling candidates, not a new authority design:

- ADR-0009 §3.1 proposes explicit out-of-band host-key fingerprint pinning; §4.2–4.4 define one-time project-mandate consent and the two-phase `consentIntentDigest`; §4.5 explicitly leaves OS-authenticated operator identity and trusted broker flow uncertified.
- ADR-0010 defines one project-scoped delegation and automatically attenuated child authority, without repeated approval for routine work.
- The 15 December DEN-01b partial owner ruling classifies only an explicit authenticated `deny` bound to the exact intent/interaction/challenge as a user denial. Timeout, close, cancel, session loss, identity/authentication failure, challenge mismatch, key-provider failure and trusted-time failure are typed nonapproval outcomes. ADR-0009 §4.2 still contains broader denial wording; the conflict is recorded for controlled ADR review, not silently edited here.
- The 17 December peer-capture CI run #3 is OS token/session/process evidence on a hosted Windows runner; it does not qualify a Cormia-enrolled operator or broker package.

The detailed source reconciliation and unresolved owner choices are in [PA04_OPERATOR_IDENTITY_ADR0009_ADR0010_ENROLLMENT_DECISION_RECONCILIATION_2026-12-17.md](PA04_OPERATOR_IDENTITY_ADR0009_ADR0010_ENROLLMENT_DECISION_RECONCILIATION_2026-12-17.md).

**Next gate:** owner review of first-operator bootstrap/recovery, broker package signer/update trust, setup-writer authority and accepted session types. Until then, no enrollment schema/writer, broker, DACL or production Host Authority role is activated. PA-04 v0.2 remains NOT ADOPTED, active v0.1 unchanged, and the route issuer remains `productionEligible=false`.


## 9. Broker packaging and current Windows manager — 17 December 2026

The existing `tools/local-windows` package is a development checkout manager only. `Install-Cormia.ps1` requires `-HostInventoryReviewed` and remains on hold pending review of the target host's actual read-only inventory; `Update-Cormia.ps1` is a clean-tree, fixed-repository/branch, fast-forward-only Git updater. Neither is a trusted consent broker or signed application/update chain. No Windows service or Host Authority package is installed by this manager.

The [PA-04 Broker Package Trust and Windows Installer Reality Review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md) records Windows MSIX/Authenticode verification requirements, exact publisher/package allowlisting, artifact/version policy, updater signing, process/file binding and the distinct first-operator/bootstrap steps. It deliberately selects no package format, signer or update channel.

**Next safe gate:** define the actual broker artifact/runtime and independent package trust path; preserve the current development manager and host-inventory installation hold. Operator enrollment and consent remain separate Host Authority roles, and no writer/service/DACL/provider is activated.


## 10. Broker artifact verifier — first Windows file-level evidence (17 December 2026)

The isolated candidate `tests/qualification/pa04-broker-package-verification/` passed [Windows Actions run #49983849199](https://github.com/LiberoNuvola/Cormia/actions/runs/49983849199): .NET 10.0.405, zero-warning/zero-error builds and six native assertions for Windows OS signature, certificate SHA-256 pin comparison, unsigned/tampered rejection, minimum-version floor and product-name binding.

**Scope limit:** the verified artifact is the Windows SDK `signtool.exe` fixture, not a Cormia broker. Expected signer/product/version come from the same fixture rather than a protected Cormia policy. The test calls WinTrust by path with no file handle, disables revocation checks and is not connected to the Named Pipe process handle. It does not qualify package identity, updater/release manifest, DACL, trusted time, signer rotation or actual broker execution.

The detailed source-grounded review is [PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md). The current package/signing decision remains OPEN. The next gate is binding image/package identity and stable-file verification to the retained process handle from the operator pipe boundary; do not create an installer or promote the provider yet.


## 12. Operator broker process/image binding — qualification status (17 December 2026)

The initial live integration attempt [#49984915269](https://github.com/LiberoNuvola/Cormia/actions/runs/49984915269) passed build and six file tests but failed when using Windows PowerShell as a pipe-client image (`WinVerifyTrust 0x800B0100`). The fixture was changed to a C# PE client signed with a disposable Code Signing certificate installed only in the hosted runner's CurrentUser stores and removed in cleanup.

The new test reads the client PID from the Named Pipe handle, retains a query/synchronize process handle, resolves the process image path, opens the image and passes that same file handle to WinTrust. It holds the image and process handles through ACK and observed client exit. Follow-up [run #49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) was `in_progress` at the time of this note; no final outcome is claimed.

This remains a hosted fixture. No real broker, installation publisher, updater, revocation/timestamp/rotation policy, Host Authority service/DACL, operator enrollment or consent receipt is qualified. Do not promote the package-trust provider or change `host.operator.identity` / `host.operator.consent` availability from this evidence alone.


## 13. Operator broker peer-to-image WinTrust — hosted Windows SUCCESS (17 December 2026)

The integrated test [#49986755996](https://github.com/LiberoNuvola/Cormia/actions/runs/49986755996) is **SUCCESS** on code commit `7f14a782c6ef5173e247ab3d7deb6bd0c8ff4ebd`: .NET SDK 10.0.405; both builds zero warnings/errors; six file assertions PASS; four live pipe/process assertions PASS. The server reads the client PID from the real Named Pipe handle, retains the process handle, resolves its executable path, opens the file and passes the same still-open file handle to WinVerifyTrust, then observes process exit after ACK.

The test is now free of certificate-store mutation and uses the runner's signed PowerShell 7 executable as a process fixture. The predecessor run `49985480683` was cancelled; the PowerShell 5 image attempt `49984915269` failed with WinTrust `0x800B0100`.

**Do not overstate:** the fixture proves pipe PID → retained process handle → process image path → opened file handle → WinTrust on the same file handle. It does not yet prove the opened file object is the same kernel image-section backing object already mapped into the process or exclude every parent directory/hard-link/replacement race. It is not a Cormia broker and uses runner-derived signer metadata. Revocation, trusted time, timestamp/rotation, update policy, package identity, installed service/DACL, enrollment and consent remain unqualified. The package-trust provider remains candidate-only; `ProductionEligible=false`.


## 14. Parent reparse / pipe PID / image path negatives — hosted Windows SUCCESS (17 December 2026)

[Run #49987388155](https://github.com/LiberoNuvola/Cormia/actions/runs/49987388155) completed **SUCCESS** on `41d9e8631cc21c28cfe8716a39573dbd66cc4b30`: two builds with 0 warning/0 error; 6 file assertions PASS; parent-directory reparse rejection PASS; deliberately mismatched expected PID rejected; deliberately mismatched image path rejected; previous live process/WinTrust binding PASS.

The candidate now checks parent path components for reparse points before opening the file. This is **not yet race-resistant**: parent directory handles are not retained, and the final open is still path-based. Hard-link/rename substitution and exact mapped-image-section backing-object identity remain unproven.

The next gate is handle-rooted opening from protected directory handles plus file-ID/mapped-image correlation and adversarial hard-link/replacement tests. This remains a hosted runner fixture, not a real Cormia broker. Package-trust provider stays candidate-only; `ProductionEligible=false`; operator roles unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED.


## 15. Handle-rooted verifier open — integrated Windows SUCCESS (17 December 2026)

[Run #49989029676](https://github.com/LiberoNuvola/Cormia/actions/runs/49989029676) is **SUCCESS** on code commit `cacc7f98b25b6c824bd60cc7eb76e513183d36ec). The actual `OpenStableImage` path now uses `WindowsHandleRootedFileOpen.OpenRead`: local drive root and every parent component are opened by retained handles; each component is checked for reparse; the leaf is opened relative to its parent with `NtCreateFile`; `FILE_ID_INFO` is read from the leaf handle; WinVerifyTrust receives the same open file handle.

The run passed: zero-warning/zero-error builds; six file-level assertions; FILE_ID_INFO equality for ordinary/root-relative opens; handle-bound WinTrust; integrated parent reparse rejection; mismatched PID and process path rejection; live pipe/process-image/exit check.

**Remaining limits:** the verifier still starts from the process-reported path and does not prove that the opened file object is the exact backing object of the already-mapped kernel image section. ProductName/FileVersion are still read via path-based `FileVersionInfo`, not the open file stream. The fixture is runner-signed PowerShell 7, not a Cormia broker; UNC/device paths, hard-link policy, revocation/time/rotation, update chain, package identity, installed Host Authority service/DACL, enrollment and consent remain unqualified.

Do not promote package trust or operator roles. `ProductionEligible=false`; `host.operator.identity` / `host.operator.consent` unavailable; preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 16. PE ProductName/FileVersion now handle-bound — hosted Windows SUCCESS (17 December 2026)

[Run #49990562949](https://github.com/LiberoNuvola/Cormia/actions/runs/49990562949) is **SUCCESS** on `2ec45ed683f974d8b0e6e25bfe8723d11521d129`. The PE `RT_VERSION` parser reads `ProductName` and `FileVersion` from the same open image stream used to extract the signer and passed to WinVerifyTrust; no second `FileVersionInfo(path)` lookup is used by the verifier. The job explicitly reports this assertion PASS. All previous file, root-relative FILE_ID_INFO, reparse, PID/path mismatch and live pipe/image/exit tests remain PASS; both builds zero warning/error.

**Remaining:** the file handle is obtained from the process-reported path after process start; it is not yet proven identical to the already-mapped kernel image-section backing object. The PE parser has a deliberately narrow resource-selection profile, and multi-language/resource variants need test vectors. Signer revocation/time/rotation/update, package identity, real broker/install, Host Authority service/DACL, operator enrollment and consent remain unqualified. Do not promote the package-trust provider; `ProductionEligible=false`.


## 17. Exact process-image file-object comparison — Windows CI SUCCESS (17 December 2026)

The isolated package-verification harness passed [run #49992536070](https://github.com/LiberoNuvola/Cormia/actions/runs/49992536070) on code commit 59cd365a1051ea12e8f5a3796f29df86da37d76b. In addition to the prior file/WinTrust/PE/rooted-open/reparse/PID/path tests, it now dynamically calls NtQueryInformationProcess(ProcessImageFileMapping=44) with the root-relative open file handle.

- The handle used for signature/metadata verification returned success when compared to the file used to create the live Named Pipe client process.
- A byte-identical copy with a distinct file object returned a mismatch and was rejected.
- The process handle was retained through ACK and exit.
- Both builds reported zero warning/error.

PHNT/System Informer describes this class as comparing the provided file handle to the process's image-source file using SectionObjectPointer. **This is an undocumented NT information class, not a public Win32 compatibility contract.** Microsoft warns that NtQueryInformationProcess may change or disappear. The call is dynamically resolved and fail-closed; there is no fallback to path or file contents.

The test is qualified only on hosted Windows Server 2025. The target Windows 11 build 22631 still needs a local compatibility run. The broker remains a signed PowerShell runner fixture, not a Cormia broker. No revocation/time/rotation/update, package publisher, service/DACL, enrollment or consent provider is promoted. ProductionEligible=false; operator roles unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED.

See the [broker trust review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md) for precise caveats and next gates.


## 18. Hard-link alias and distinct-copy semantics — Windows SUCCESS (17 December 2026)

[Run #49993351887](https://github.com/LiberoNuvola/Cormia/actions/runs/49993351887) completed SUCCESS on ae3342ee374bbbcd1442df28070cb152eea22ea2.

The candidate now proves both cases:
- A hard-link alias to the live pipe-client image has identical FILE_ID_INFO and is accepted by ProcessImageFileMapping because it is the same underlying file object.
- A byte-identical copy with a distinct file object is rejected by the same kernel comparison.

This distinguishes file identity from content equality. It does not authorize arbitrary hard links or paths: a future production broker still requires a host-owned protected install root, measured DACL/ACL, package/signer/version policy and authenticated update chain. The test uses a hosted PowerShell fixture, not a Cormia broker.

The underlying NT class 44 is not a public Win32 compatibility contract; it is dynamically resolved and fails closed. The run is hosted Windows Server 2025 only; target Windows 11 build 22631 remains untested. Operator roles unavailable, Host Authority preflight BLOCKED, package trust not production eligible, PA-04 v0.2 NOT ADOPTED, v0.1 unchanged.

See the [broker package trust review](PA04_BROKER_PACKAGE_TRUST_AND_WINDOWS_INSTALLER_REALITY_REVIEW_2026-12-17.md) for precise limits.


## 19. Windows host compatibility probe — Server CI PASS, target desktop pending (17 December 2026)

The GUI host probe has been added at tests/qualification/pa04-process-image-host-probe/. Final workflow [#49996008440](https://github.com/LiberoNuvola/Cormia/actions/runs/49996008440) is SUCCESS on both matrix runners:
- Windows Server 2022 build 20348: NtQueryInformationProcess export present; ProcessImageFileMapping positive 0x00000000; byte-identical copy with distinct FILE_ID_INFO rejected with 0xC0000001.
- Windows Server 2025 build 26100: same expected positive/negative results.

The workflow publishes a source-only GUI ZIP (artifact Cormia-PA04-Windows-Host-Probe-windows-2025, ID 17089467464; seven-day retention). It uses Windows PowerShell and no .NET 10 SDK. Double-clicking its CMD launcher opens a small Windows Forms UI; it makes only temporary per-user copy fixtures and no persistent system changes.

**Target Windows 11 build 22631 still has no result.** The probe is ready for local execution, but the CI evidence must not be presented as a local host check. Only after the local report is returned can the compatibility dependency be evaluated for the user's target. The test does not qualify broker publisher, revocation/time/update policy, install root/DACL, service identity, enrollment or consent.

Separate exact-image and hard-link/copy evidence: #49992536070 and #49993351887. All provider gates remain closed; ProductionEligible=false, operator roles unavailable, Host Authority preflight BLOCKED, PA-04 v0.2 NOT ADOPTED.


## 20. Signed C# pipe-client fixture — CI provisioning/trust-store blocker (17 December 2026)

The signed C# client integration is still a qualification candidate. The original code change is [c482316](https://github.com/LiberoNuvola/Cormia/commit/c482316d4f836b94ade30c259fb16a7fca9c148d), intended to prove actual pipe-handle PID → retained process handle → image path → same open file handle to WinVerifyTrust → exact signer/product/version and class-44 image-file-object match → ACK → process exit.

[Run #49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) was cancelled before it produced certificate output. The bounded provisioning diagnostic [e23408c](https://github.com/LiberoNuvola/Cormia/commit/e23408cc4f36a40af2628c36fe56915b90341006) proved certificate creation completes in about 1.4 seconds and the cert is present in CurrentUser\My.

The next diagnostic [run #50125700820](https://github.com/LiberoNuvola/Cormia/actions/runs/50125700820) exposed `Import-Certificate` failing with `UI is not allowed in this operation` on CurrentUser\Root. Replacing the import path with .NET X509Store in [commit 2eb9f4f](https://github.com/LiberoNuvola/Cormia/commit/2eb9f4f4dd001e2ef33e9943247aa31fd3cbe475) moved the failure: [run #50125949643](https://github.com/LiberoNuvola/Cormia/actions/runs/50125949643) timed out after three minutes at `X509Store.Open(CurrentUser\Root, ReadWrite)`. The job still built the native verifier harness successfully with zero warnings/errors; no C# client fixture build, SignTool signing, WinVerifyTrust or live pipe process/image test ran in this attempt.

This is a hosted-runner user certificate-store provisioning failure, not a result against WinTrust or NtQueryInformationProcess class 44. No change to revocation, time, signer pin or trust policy is justified from this evidence. A bounded CryptoAPI CurrentUser-only probe is the next candidate, but it must be separately reviewed and read back by exact thumbprint before use. Do not write to LocalMachine or silently remove root-chain trust requirements.

No provider promotion: ProductionEligible=false; Host Authority preflight BLOCKED; host.operator.identity and host.operator.consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged. Target Windows 11 build 22631 local class-44 compatibility probe, signer revocation/time/rotation, updater/release provenance, installed broker identity, DACL, enrollment and consent remain open.


## 21. C# PE client / Authenticode peer-trust experiment — hosted runner boundary (17 December 2026)

A focused series separated certificate-store provisioning from the native process verifier:

- [#50137652783](https://github.com/LiberoNuvola/Cormia/actions/runs/50137652783) and [#50138044757](https://github.com/LiberoNuvola/Cormia/actions/runs/50138044757): CryptoAPI can open CurrentUser Root, but encoded-certificate addition stalls.
- [#50138443703](https://github.com/LiberoNuvola/Cormia/actions/runs/50138443703): `certutil -user -f -addstore Root` also stalls; exact certificate deletion and absence read-back succeed.
- [#50138834078](https://github.com/LiberoNuvola/Cormia/actions/runs/50138834078): certutil successfully adds and reads back the ephemeral leaf in CurrentUser\TrustedPeople and CurrentUser\TrustedPublisher; the C# PE fixture builds and SignTool embeds its signature. The OS Authenticode summary is `UnknownError` because its chain terminates at an untrusted root.
- [#50139191090](https://github.com/LiberoNuvola/Cormia/actions/runs/50139191090): native same-handle WinVerifyTrust returns `0x800B0109` (`CERT_E_UNTRUSTEDROOT`). Peer trust in TrustedPeople plus TrustedPublisher does not satisfy the standard Authenticode action.
- [#50139461384](https://github.com/LiberoNuvola/Cormia/actions/runs/50139461384): the stale PowerShell launch contract in the native harness was corrected; the signed C# client is now described by its real `--pipe-client <pipeName>` arguments. The run still stops at the expected fail-closed WinVerifyTrust root-chain block, before Named Pipe process execution.

The run sequence proves an isolated C# PE build/sign step and the per-user store add/read-back/cleanup mechanics. It does **not** prove a trusted C# client process, process-to-image binding, ACK or exit. The earlier PowerShell 7 signed-process integration is a separate fixture. Do not reclassify this as an end-to-end C# broker pass.

The hosted non-interactive environment cannot add the self-signed test leaf to CurrentUser Root through the tested Import-Certificate, X509Store, CryptoAPI or certutil routes. TrustedPeople is not equivalent to Root for standard Authenticode. No custom WinTrust flag, LocalMachine import, direct registry mutation or trust-policy weakening is permitted to force a pass.

Next gate: select a dedicated Windows qualification environment where an explicit interactive CurrentUser root trust operation and exact-thumbprint cleanup can be performed, or approve a pre-provisioned test signer chain rooted in that environment. Maintain the native WinTrust fail-closed path.

**No adoption:** `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` / `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged.


## 22. Ephemeral signer cleanup explicitly verified — CurrentUser My, TrustedPeople and TrustedPublisher (17 December 2026)

[Run #50140171432](https://github.com/LiberoNuvola/Cormia/actions/runs/50140171432) on [commit 476798d](https://github.com/LiberoNuvola/Cormia/commit/476798d5e90b398faa0b7dd4135fc64733fff0a2) now emits an explicit removal PASS for `CurrentUser\My`, complementing the existing thumbprint delete/read-back for `TrustedPeople` and `TrustedPublisher`. All three stores report the ephemeral certificate absent after cleanup.

This run still fails at standard WinVerifyTrust with `0x800B0109 CERT_E_UNTRUSTEDROOT`; the C# client process/pipe stage is not reached. The change closes only the test-certificate cleanup evidence, not the broker trust gate or process-to-image gate. No LocalMachine store or persistent host state is touched.

No adoption: ProductionEligible=false; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged.


## 23. C# Named Pipe peer/image — transport-only qualification closed on hosted Windows (18 December 2026)

Dedicated [workflow run #50219460699](https://github.com/LiberoNuvola/Cormia/actions/runs/50219460699) passed on Windows Server 2022 (build 20348) and Windows Server 2025 (build 26100). Both unsigned C# client and standalone harness compiled with zero warnings/errors. Both jobs passed: live Named Pipe connection; pipe-handle-derived PID; mismatch rejection; retained process handle; image path from the retained process; ProcessImageFileMapping information class 44 exact-image acceptance; same-file hard-link alias acceptance; byte-identical/different-file-object rejection; ACK and retained-handle exit observation.

This closes only the **C# transport/process-image/file-object identity** fixture. It explicitly does not run Authenticode, WinVerifyTrust, publisher pin, package identity or version policy. The client is unsigned; the emitted result is **CSHARP_PEER_IMAGE_TRANSPORT_ONLY_PASS**, not a trusted broker or package-trust PASS. The workflow is intentionally separate from .github/workflows/pa04-broker-package-verification.yml.

The integrated signed-C# gate remains blocked independently: run [#50140396591](https://github.com/LiberoNuvola/Cormia/actions/runs/50140396591) still fails closed at standard same-handle WinVerifyTrust with **0x800B0109 CERT_E_UNTRUSTEDROOT** before the C# pipe client starts. No Root trust bypass, custom trust action, LocalMachine import or policy weakening was used. The next valid integrated route remains a Windows qualification environment that permits explicit per-user trust-anchor ceremony and exact cleanup, or an already approved test signer chain rooted in that environment.

Target Windows 11 build 22631 local class-44 compatibility remains pending. No production/provider promotion: ProductionEligible=false; Host Authority preflight BLOCKED; host.operator.identity / host.operator.consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged. No service, DACL, key, pin, enrollment, mandate or consent receipt was activated.


## 24. Post-documentation integrated trust replay — same fail-closed root result (18 December 2026)

The documentation update itself triggered a fresh run of the unchanged signed package workflow: [run #50219616995](https://github.com/LiberoNuvola/Cormia/actions/runs/50219616995). Checkout, pinned .NET SDK 10.0.405, verifier build and C# PE fixture build all passed. SignTool embedded signing passed. The OS summary remained UnknownError because the ephemeral signer chain terminates at an untrusted root; native same-handle WinVerifyTrust then returned exactly 0x800B0109 (CERT_E_UNTRUSTEDROOT). Cleanup read-back passed for CurrentUser TrustedPeople, TrustedPublisher and My. The C# child/pipe stage was not reached, as required by the fail-closed trust gate.

This is a confirming replay of the already classified hosted-runner trust blocker, not a new code defect or a change to the transport-only result. The separate [run #50219460699](https://github.com/LiberoNuvola/Cormia/actions/runs/50219460699) remains SUCCESS for C# transport/process-image qualification on Server 2022 and 2025 only.

No trust policy, Root-store behavior, production eligibility or authority state changed. ProductionEligible=false; Host Authority preflight BLOCKED; host.operator.identity and host.operator.consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged.


## 25. Target Windows 11 build 22631 class-44 host compatibility — local PASS (18 December 2026)

The local host probe from the original artifact of [run #49996008440](https://github.com/LiberoNuvola/Cormia/actions/runs/49996008440) was executed on the connected target PC **DESKTOP-SK3NLLD**. The artifact digest was verified before execution: SHA-256 `4909eb8bb7137ace9371e29f0fa2d06739b79eba78195068aed7235d92c36a8c`.

Observed local result: Windows 11 Home version 10.0.22631.0, build 22631, 64-bit process; NtQueryInformationProcess export available; ProcessImageFileMapping information class 44 returned `0x00000000` for the current PowerShell executable's own file handle and `0xC0000001 STATUS_UNSUCCESSFUL` for a byte-identical copy with distinct FILE_ID_INFO. Final result: **PASS**.

The test ran using the source probe's `-NonInteractive` mode, which invokes the same native C# qualification logic without opening the GUI. Post-run checks confirmed the ZIP, extracted probe folder and all `Cormia-PA04-HostProbe-*` per-user scratch directories were absent.

This closes the Windows 11 22631 **OS compatibility dependency only**. Together with [run #50219460699](https://github.com/LiberoNuvola/Cormia/actions/runs/50219460699), C# process/pipe transport and class-44 mapping are now observed on hosted Server 2022/2025 and the actual target Windows 11 host. This does not imply Authenticode or package-trust success: [run #50219616995](https://github.com/LiberoNuvola/Cormia/actions/runs/50219616995) still fails closed at `0x800B0109 CERT_E_UNTRUSTEDROOT` before the signed C# process starts.

No production/provider promotion: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` / `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged. No service, DACL, certificate, key, pin, enrollment, mandate or consent receipt was activated.


## 26. Host probe launcher name fixed; refreshed artifact published (18 December 2026)

The target-PC probe README named a launcher with an extra hyphen that did not match the actual packaged file. The README was corrected in [commit 0a570d8](https://github.com/LiberoNuvola/Cormia/commit/0a570d8a503435e635df3fc2f706cfdefe0e45d6). No executable script or probe semantics changed.

The corrected source automatically reran [workflow #50221172223](https://github.com/LiberoNuvola/Cormia/actions/runs/50221172223), SUCCESS on Server 2022 and Server 2025 for the native positive/negative class-44 checks and for package/upload. The refreshed artifacts are IDs 17193247062 (Server 2022) and 17193625237 (Server 2025); both ZIPs contain the correct README, launcher and PowerShell probe and share SHA-256 2d72995008dd93fcbd963f1607b8ed03daa534237f9cba44829a3a36029bbe94, expiring 25 December 2026.

This is a documentation/package usability correction. The actual target Windows 11 build 22631 probe already passed in section 25. It does not change the separate signed-C# trust blocker or any adoption/authority state.


## 27. Target Windows 11 CurrentUser Root import — bounded operation timed out; cleanup PASS (18 December 2026)

The opt-in switch `-InstallEphemeralCurrentUserRootTrust` was added to `Test-CormiaBrokerPackageTrust.ps1` in [commit d08f333](https://github.com/LiberoNuvola/Cormia/commit/d08f333aece067e021826e3e008019d40c811d93). It defaults OFF, leaving hosted CI behavior unchanged. The native C# harness built on the local PC with .NET SDK 10.0.405, zero warnings/errors. A temporary PowerShell 7.7.1 package was hash-verified; neither PowerShell nor the SDK was installed globally.

On Windows 11 Home build 22631, an ephemeral signer was created in CurrentUser\My and added/read back successfully in CurrentUser\TrustedPeople and CurrentUser\TrustedPublisher. The bounded `certutil -user -f -addstore Root` call did not exit within 15 seconds; the process was terminated. No SignTool, WinVerifyTrust or C# pipe-client assertion was reached. Classification: **ROOT_STORE_IMPORT_TIMEOUT**.

The exact thumbprint `5F11DA8A90D0BD343F594D84BF78AC80A6AD13EA` was removed/read back absent from CurrentUser\Root, TrustedPeople and TrustedPublisher; removal from CurrentUser\My also passed. The test scratch directory was deleted. No LocalMachine store or persistent host configuration was changed.

The default hosted workflow [run #50222443537](https://github.com/LiberoNuvola/Cormia/actions/runs/50222443537) confirms the opt-in flag remains disabled: trust verification still returns `0x800B0109 CERT_E_UNTRUSTEDROOT`, while cleanup read-back passes. The next route requires an interactive CurrentUser trust ceremony or a separately approved signer chain already anchored for that user. No bypass or machine-wide trust change is admissible.

No adoption: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged.

## 18 dicembre 2026 — PA-04 trust-store ceremony e cleanup CA

La prima installazione interattiva del certificato temporaneo sul PC target è finita in `CurrentUser\CA` invece che `CurrentUser\Root`; il controllo esatto del thumbprint ha impedito di procedere. Helper scaduto, rimozione di `My` e file `.cer` verificata; la copia in `CA` è stata rimossa con `certutil -user -delstore CA`, con read-back `NTE_NOT_FOUND`. Nessun accesso a `LocalMachine` e nessun trust bypass.

Correzioni qualification-only sul branch `work/reconcile-exp-generalization-20261212`: il test rimuove ora il thumbprint esatto anche da `CurrentUser\CA` e ne verifica l'assenza (commit `a6bd4868ecb60a1ca304448abf5760ec0534a286`); il helper interattivo elimina la stessa copia CA se scade (commit `1e5775b0a2b043c9588716174557d246cb208761`). Il parser PowerShell 5.1 del helper aggiornato passa. Secondo tentativo avviato con certificato distinto `7102FC4C783C6290E8DA69219A8D837FC8EC394D`, chiave privata in `CurrentUser\My`, UI aperta; in attesa del matching DER in `CurrentUser\Root`. Il gate integrato resta non eseguito in assenza del read-back Root positivo.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` e `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: race di timeout risolta con finestra interattiva più lunga

Il terzo tentativo di importazione GUI è riuscito dopo il timeout di 300 secondi del helper. Il certificato pubblico esatto `C68010D0883CA89D686F23F1ED130A617C6CAF5B` (SHA-256 DER `A5EEBC2D6B5D48E48412C163F8A520F4C9A9F4AD6475DB65A5C89EBB1B045DF7`) è stato read-back in `CurrentUser\\Root`, ma il helper aveva già eliminato la chiave privata da `CurrentUser\\My`: la firma non era più eseguibile. L'ancora residua è stata rimossa con `certutil` e verificata assente; zero match del thumbprint in Root, CA, TrustedPeople, TrustedPublisher e My. Nessun LocalMachine.

È stato avviato un quarto tentativo con timeout di 600 secondi e certificato nuovo `F6CB56EFD26387882E5F7F4AD91519D53AA4CA91` (DER SHA-256 `B03221A0F773A1F9B1E937674B92B0F347A8A86C9F2355CD8997900C105FD1F6`). Il verifier aggiornato ha parser PowerShell PASS e build C# PASS, zero warning/errori. La correzione del test reparse-point riconosce soltanto la specifica condizione `alias`/`0xC0000034` dopo avere confermato il reparse attribute e la risoluzione del target; altri errori restano fail.

L'ultima esecuzione integrata è stata parziale: Authenticode `Valid`, signer pin, product/version e controlli negativi PASS; reparse test fallito prima del Named Pipe con `0xC0000034`. La rimozione Root da parte dello script è andata in timeout a 15s, ma il retry con timeout esteso ha rimosso l'ancora e letto `NTE_NOT_FOUND`. Il successivo script porta il Root cleanup a 60s.

Stato invariato: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: symlink fixture non valido; sostituito con junction verificata

Il run firmato sul PC ha superato Authenticode `Valid`, signer pin, product/version, controlli negativi, rooted open, FILE_ID_INFO e WinVerifyTrust same-handle. Il reparse gate è fallito prima del Named Pipe perché `CreateSymbolicLinkW` non aveva prodotto un alias risolvibile: `File.GetAttributes(alias)` restituiva `FileNotFoundException`, e una probe ha confermato assenza di directory e file target attraverso l'alias. Non classificare questo risultato come PASS del verifier.

La creazione di una junction NTFS tramite `mklink /J` è stata verificata sul PC: attributo `Directory, ReparsePoint`, directory alias esistente e file nel target raggiungibile. Il fixture usa ora la junction e accetta solo `BROKER_ROOTED_PATH_REPARSE_REJECTED`, non un generico errore di apertura. Commit `2f73b30912d562a339d2dd32dfb75deb0c8f29ba`; build C# PASS, 0 warning/errori.

Il certificato del run è stato rimosso da Root, CA, TrustedPeople, TrustedPublisher e My con read-back assente. Nuovo certificato effimero per il rerun: `FC5579396ADB8AFFDF776B63A413FF9D0F252E33` (SHA-256 DER `DB7005BD2841E6E5FB841910EBC90EDAB221247838C39FF091F003882CC54940`), helper con timeout 600s in attesa dell'import GUI in CurrentUser Root.

Invarianti invariati: `ProductionEligible=false`; Host Authority preflight BLOCKED; identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: mklink junction launcher corretto e compilato

Il test run precedente ha fallito la creazione della junction per un quoting errato dell'argomento `/c` di `cmd.exe`. Correzione sul branch di lavoro: niente virgolette incorporate nel comando passato tramite `ProcessStartInfo.ArgumentList`; la fixture richiede percorsi senza spazi per il suo comando `mklink /J`. Probe con il runtime .NET/PowerShell 7.7.1: exit 0, directory alias esistente, target raggiungibile, attributi `Directory, ReparsePoint`, `JUNCTION_LAUNCHER_PROBE=PASS`. Commit `b7d9a7af41dba4ff5dd33c1125068178b8fb255f`; build C# PASS con zero warning/errori.

Il certificato del run precedente è stato rimosso e verificato assente in tutti gli store utente gestiti. Il prossimo rerun richiede nuovo signer effimero. Nessuna promozione o variazione degli invarianti PA-04.

## 18 dicembre 2026 — PA-04: residuo Root da import tardiva; helper esteso a un'ora

Il signer `A5FB480518A4C7ABF1918514CA5C2AD069D87730` (DER SHA-256 `67FB96F48DC18C9D30C55F95F93E365696C52FB50B28DC5641E50893A332B3A1`) è stato importato effettivamente in `CurrentUser\\Root` dopo il timeout di 600s del helper. La chiave privata in `CurrentUser\\My` era già stata eliminata; il test firmato non è stato eseguito. La rimozione dell'ancora è ora bloccata sia da certutil sia dal provider/API X509Store: il read-back continua a vedere una voce Root. Classificazione `ROOT_STORE_CLEANUP_BLOCKED`, non pulizia completata. Occorre eliminare dalla GUI `certmgr.msc` soltanto il certificato con quel thumbprint nel Current User/Trusted Root store; niente LocalMachine.

Helper aggiornato nel commit `96b681c04edb5208e32e02cc6a1d3429ef3f8416`: attesa max/default 3600s e certificato valido quattro ore, per evitare una nuova importazione successiva alla cleanup. La junction fixture è stata corretta e validata con probe separata e build PASS; commit `b7d9a7af41dba4ff5dd33c1125068178b8fb255f`. Non è stato avviato un altro certificato o test finché la voce Root residua non sarà rimossa.

Invarianti: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: cleanup GUI Root verificato e nuova cerimonia

L'utente ha rimosso da `certmgr.msc` l'ancora pubblica residua `A5FB480518A4C7ABF1918514CA5C2AD069D87730`. Verifica sul PC: zero match nei cinque store CurrentUser (Root, CA, TrustedPeople, TrustedPublisher, My); `ROOT_STORE_CLEANUP_BLOCKED` chiuso per questo thumbprint.

Helper aggiornato nel commit `ca4736f17ec14e3cce7898faa28849232f668c76` per rimuovere il thumbprint esatto da tutti e cinque gli store in caso di timeout, con timeout di attesa invocato a 3600 secondi. PowerShell 5.1 parse PASS. Nuovo signer pronto e UI aperta: `F3C940774EDEC7967811011D318CA74F98C7D791`, DER SHA-256 `00FE34102BCDC084E69B2DC024056367E6A3C22680E494D8A9B1945DBCA47DD1`, scadenza 10:19:28 +01:00 del 18 dicembre 2026. Chiave privata in CurrentUser\\My; attendere Root read-back prima del test firmato.

Invarianti invariati: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: correzione collisione apphost e Named Pipe isolato PASS

Nel run con signer F3C9 sono PASS Authenticode, signer pin, metadata product/version, controlli negativi, handle-rooted open, FILE_ID_INFO, WinVerifyTrust sul medesimo handle e reparse rejection con junction. Timeout nel test Named Pipe. La root cause era la condivisione di `obj` tra i due progetti C# co-locati: l'apphost fixture era identico a quello del verifier e cercava `Cormia.BrokerPackageTrust.Qualification.dll`, non presente nella cartella client.

Aggiunto `Directory.Build.props` con `BaseIntermediateOutputPath=obj/$(MSBuildProjectName)/`, commit `66708217ce29dbee6abb6cfd061f3fdc6149ba0b`. Rebuild clean: `obj/BrokerPackageTrust` e `obj/BrokerFixture.Approved` separati; fixture PE ProductName `Cormia Broker Trust Fixture`, FileVersion `1.2.0.0`, apphost differente dal verifier; 0 warning/errori. Probe pipe indipendente: connessione, byte request `0x5A`, ACK `0xA5`, exit code 0, `PIPE_ROUNDTRIP=PASS`.

Signer F3C9 rimosso e verificato assente in tutti gli store utente gestiti. Nuovo signer pronto per prova integrata `1818F3663BCD69732C2069D722998A76C9FFF662` (DER SHA-256 `126F53E4124BA6B8B77B12E37BCC801B0C48712151A54BE299E0D98537D3C179`), helper con attesa di 3600s aperta. Non ancora eseguito il rerun integrato con Directory.Build.props.

Invarianti invariati: ProductionEligible=false; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: qualifica integrata locale PASS; gate di adozione invariati

La qualifica nativa locale Windows del package trust + Named Pipe process-image binding è terminata con exit code 0. Signer temporaneo 1818F3663BCD69732C2069D722998A76C9FFF662, DER SHA-256 126F53E4124BA6B8B77B12E37BCC801B0C48712151A54BE299E0D98537D3C179; chiave privata presente solo per la durata della prova in CurrentUser My, certificato pubblico verificato in CurrentUser Root. SignTool firma fixture Cormia Broker Trust Fixture v1.2.0.0; Authenticode Valid.

PASS: pin signer/prodotto/versione; rifiuto signer errato, unsigned, tampered, versione sotto floor, product errato; root-relative NtCreateFile + FILE_ID_INFO + WinVerifyTrust stesso handle; junction ReparsePoint rifiutata con codice specifico; Named Pipe PID/path verification; process handle retained; WinVerifyTrust sullo stesso image handle; hardlink/SectionObjectPointer accettato come stesso file; byte-copy con file object distinto rifiutata; mismatch PID e path rifiutati; ACK e uscita processo osservati.

Correzione della causa del timeout pipe: progetti co-locati condividevano obj, generando apphost client errato. Aggiunto Directory.Build.props con obj/$(MSBuildProjectName)/, commit 66708217ce29dbee6abb6cfd061f3fdc6149ba0b. Build clean: zero warning/errori, apphost fixture distinto; probe pipe isolata PASS. Il test integrato definitivo è PA04_SIGNED_PACKAGE_AND_NAMED_PIPE_TEST_EXIT=0.

Cleanup: thumbprint read-back assente da CurrentUser Root, CA, TrustedPeople, TrustedPublisher e My. Bundle temporaneo toolchain (SDK .NET 10.0.405, PowerShell 7.7.1), CER, helper scripts e scratch directory rimossi: PA04_TEMPORARY_ARTIFACT_CLEANUP=PASS.

Confine essenziale: il risultato è una qualifica nativa locale su fixture e non equivale a CI hosted verde o ad adozione PA-04 v0.2. Nessun test di revocation/time/rotation, produzione update policy o wiring broker/Host Authority. Invarianti: ProductionEligible=false; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati; nessun servizio, DACL, enrollment, mandate o consent receipt attivato.

## 18 dicembre 2026 — CI hosted: stato di attestazione

Verifica GitHub Actions sul commit documentale finale 303b05f3beaa825c0564d28a450f0faae9d63554: nessuna run associata all'evento push o pull_request; combined commit status senza check. Pertanto la qualifica nativa locale Windows è PASS, ma la CI hosted non ha una nuova attestazione per questo commit. Non dichiarare CI hosted verde; il workflow non è stato modificato né aggirato.

## 18 dicembre 2026 — PA-04: run hosted #78 SUCCESS con fixture PowerShell OS-trusted

GitHub Actions [#50233104365](https://github.com/LiberoNuvola/Cormia/actions/runs/50233104365), commit `b9e1a9d99a4ae4c8d1c67211a169f16f1a192788`, completed SUCCESS. SDK .NET 10.0.405 e build del verifier nativo C# PASS, zero warning/errori.

La modalità hosted dedicata usa `pwsh.exe` del runner come processo fixture solo dopo `Get-AuthenticodeSignature Status=Valid`; fingerprint signer e ProductName/FileVersion sono derivati da quel PE. Nessuna mutazione certificate store (`CERTIFICATE_STORE_MUTATION=NONE`), nessun root bypass e nessuna modifica WinTrust. Il verifier C# nativo ha superato: firma e pin; product/version; negative unsigned/tampered/wrong signer/wrong product/version floor; root-relative NtCreateFile + FILE_ID_INFO + WinVerifyTrust stesso handle; junction reparse rejection; PID da pipe, retained process handle, image path, hardlink stesso SectionObjectPointer, byte-copy distinta rifiutata, mismatch PID/path, ACK e process exit. `PA04_HOSTED_NATIVE_VERIFIER_EXIT=0`; temp cleanup PASS.

Boundary: è una prova hosted del verifier C# e del process-image/Named Pipe path usando il PowerShell OS-trusted del runner. Non è un client C# firmato dal runner, non è un Cormia broker, non seleziona un publisher Cormia e non qualifica Host Authority service/DACL, enrollment o consent. La qualifica integrata locale Windows 11 del client C# firmato è un'evidenza distinta e resta PASS.

La precedente run hosted [#50231869928](https://github.com/LiberoNuvola/Cormia/actions/runs/50231869928) ha compilato correttamente ma il signer self-signed senza Root trust è stato rifiutato dal normale WinVerifyTrust con `0x800B0109 CERT_E_UNTRUSTEDROOT`. Il workflow ora evita l'import Root non disponibile sul runner usando l'immagine OS-trusted; non accetta TrustedPeople come sostituto della Root.

Invarianti: `ProductionEligible=false`; Host Authority preflight BLOCKED; identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati; nessun servizio, DACL, key, pin, enrollment, mandate o consent receipt attivato.

## 18 dicembre 2026 — Gate A: provenienza DEN-01 / KEY-01 riconciliata

Il Core Architecture Baseline Notion documenta un packet owner del 15 dicembre per DEN-01a–c e KEY-01a–e, ma i due file repo citati e gli artefatti fake-only DEN-01b puntati non sono stati trovati nelle refs GitHub verificate (`work/reconcile-exp-generalization-20261212`, `work/exp-generalization-crosswalk`, `main`). La nota `PA04_DENIAL_AND_KEY_HISTORY_SOURCE_RECONCILIATION_2026-12-18.md` registra esattamente il gap, il contenuto attestato da Notion e la distinzione tra ruling proprietario parziale e alternative research-only; non è una ricostruzione verbatim del packet mancante.

Il solo ruling owner confermato è DEN-01b partial: denial solo con azione esplicita, autenticata e legata a intent/interaction/challenge esatti. Gli altri fallimenti restano typed nonapproval. DEN-01a, DEN-01c, KEY-01a–e e dettagli di journal/replay/sequence/recovery/retention restano OPEN. Nessuna modifica ad ADR, schema, resolver, runtime o policy.

## 18 dicembre 2026 — Gate A: ADR-0009 §4.2 alignment proposal

Proposta non-normativa creata: `docs/operations/PA04_DEN01B_ADR0009_ALIGNMENT_PROPOSAL_2026-12-18.md` (commit `e6affb328c65fd63a4cad4927806383b18781f9e`). Obiettivo circoscritto: allineare la semantica di `USER_DENIAL` alla parziale decisione DEN-01b, distinguendola da `NON_APPROVAL` e da `AUTHORIZATION_REJECTED`. Non modifica l'ADR e non decide journal/replay/sequence/terminalization, TTL, PREPARED recovery o key-history.

Next dependency: owner review della proposta e delle OI-01…OI-07. Fino a decisione esplicita, ADR-0009/0010 restano Proposed; nessun semantic validator, writer persistente o receipt provider va costruito assumendo che la proposta sia adottata. Active v0.1 invariato; PA-04 v0.2 NOT ADOPTED; Host Authority preflight BLOCKED; ProductionEligible=false.

## 18 dicembre 2026 — Gate A: classificazione DEN-01b approvata e incorporata in ADR-0009

Il proprietario ha approvato il solo allineamento terminologico/classificatorio. ADR-0009 §4.2/§4.4 aggiornati da commit `5be419d14a4d7b7f0945f14740d8a5e771f070f1`; decision record `PA04_DEN01B_ADR0009_ALIGNMENT_PROPOSAL_2026-12-18.md`, commit `d1fb6d3ba0a59e497680c4fe1584ef8e56850aff`.

Classificazione ora allineata: `USER_DENIAL` soltanto per azione esplicita/authenticated `deny` legata al pending intent/interaction/challenge esatto; `NON_APPROVAL` per timeout, close, cancel pre-decisione, lost session, identity/broker/key/time/challenge failure e altri esiti fail-closed; `AUTHORIZATION_REJECTED` per il risultato access-control del verifier. Le label non diventano enum o campi nei contratti attivi v0.1.

Non è adozione dell'intero ADR o PA-04 v0.2. Restano aperti DEN-01a/c, journal/replay/sequence/terminalization/recovery/retention, KEY-01a–e, OI-01–OI-07, challenge/TTL/trusted-time, package/signer/update trust, setup writer/DACL, session policy e anti-rollback. Schema/resolver v0.1 e runtime invariati; Host Authority preflight BLOCKED; `ProductionEligible=false`.
