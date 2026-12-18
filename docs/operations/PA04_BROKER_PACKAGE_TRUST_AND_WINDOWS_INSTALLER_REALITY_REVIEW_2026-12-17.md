# PA-04 — Broker package trust and Windows installer reality review

**Date:** 2026-12-17  
**Status:** source-grounded technical review; candidate only; no package or signer selected  
**Branch:** `work/reconcile-exp-generalization-20261212`  
**Scope:** distinguish the existing Cormia Windows development manager from a future trusted operator-consent broker and record the minimum Windows package-verification boundary.  
**Effect:** no installer, updater, package, certificate, broker, service, DACL, key, pin, enrollment, schema or runtime authority is changed or activated.

## 1. Executive conclusion

Cormia already contains a Windows PowerShell development-checkout manager. It is not a distributable production desktop application, Host Authority service or operator-consent broker.

Its existing installer/updater are deliberately narrow: they create/reuse a Git checkout and linked worktree, use a configured development branch and fast-forward-only Git update, and expose maintenance actions through a small GUI. The package README explicitly says installation is on hold pending a reviewed read-only inventory of the existing Windows host. It also says no Windows service is installed or started and that the package is not an autonomous production daemon.

This is the right boundary for the current tool. **Do not convert the existing Cormia Manager into a trusted broker by adding an approval button.** A separate broker artifact and its host-owned trust policy are required.

The present codebase has not selected MSIX, MSI/EXE, an updater, a desktop framework, a publisher identity or a signing certificate for such a broker. The next safe step is to define the broker's artifact and trust contract independently of the current source-checkout manager. No installer or local host state should be changed in this review.

## 2. Repository evidence — what the current Windows package actually does

Inspected on `work/reconcile-exp-generalization-20261212`:

| Artifact | Observed behavior | Security interpretation |
| --- | --- | --- |
| `tools/local-windows/Install-Cormia.ps1` | Requires `-HostInventoryReviewed`; otherwise throws `INSTALLATION ON HOLD`. Configures repository `LiberoNuvola/Cormia` and development branch `work/exp-generalization-crosswalk`; creates/reuses checkout/worktree; fast-forward merges; writes `%LOCALAPPDATA%\\Cormia\\config.json`; may create a desktop shortcut | Developer workspace/bootstrap script only. It is not a broker installer or privileged setup writer |
| `tools/local-windows/Update-Cormia.ps1` | Checks repository identity, expected branch, configured worktree root and clean Git state; fetches the configured Git remote and performs `git merge --ff-only`; compares resulting local and remote HEAD | Safe source-checkout maintenance. It does not verify a package publisher, Authenticode signature, approved broker version or signed release manifest |
| `tools/local-windows/Cormia-Manager.ps1` | WinForms UI for update, diagnostics, tests, opening worktree/inventory and GitHub/Notion | Development control surface, not a consent broker |
| `tools/local-windows/README.md` | Calls the package provisional; installation is on hold pending host inventory; says current Supervisor is in-process, not a Windows service; says the package is not an unattended autonomous production daemon | Explicit non-production statement; preserve it |

Source links:
- [Install-Cormia.ps1](../../tools/local-windows/Install-Cormia.ps1)
- [Update-Cormia.ps1](../../tools/local-windows/Update-Cormia.ps1)
- [Cormia-Manager.ps1](../../tools/local-windows/Cormia-Manager.ps1)
- [Windows package README](../../tools/local-windows/README.md)

The installer deliberately does not require Administrator privileges. Its purpose is to manage a source checkout under the user's local application-data area; it does not install a service, create a protected service identity, set a Host Authority DACL, provision a key or register an operator.

**Operational hold preserved:** the README and Notion Control Center still require an actual read-only inventory and reuse-plan review before running this installer on the target PC. The historical inventory is not a current live scan. This review does not run the installer, set `-HostInventoryReviewed`, fetch into the user's PC, create a worktree or alter the existing environment.

## 3. Four trust identities that must not be conflated

A production consent broker will need separate evidence for:

1. **Distribution/package publisher:** which package was released and which publisher/signing key authenticated it.
2. **Installed broker artifact:** whether the exact process connected to Host Authority is the approved package/image and approved version, with no path or file substitution between verification and use.
3. **Host Authority signing identity:** the Host Authority key/provider and its independently pinned public fingerprint, as proposed by ADR-0009 §3.1.
4. **Interactive operator identity:** the Windows token SID/session captured from the actual pipe peer, mapped through the installation-scoped Operator Enrollment Registry to an active opaque operator principal.

The first two identify trusted software; the third identifies the host authority; the fourth identifies the enrolled operator. None is a substitute for another. A valid Authenticode chain alone does not mean the signer is the publisher Cormia has authorized. A trusted broker executable does not prove which operator is using it. An enrolled Windows SID does not establish a consent action.

## 4. Windows package signing and verification — source-grounded requirements

### 4.1 MSIX path

Microsoft documents that a deployable MSIX package must be signed with a valid code-signing certificate and that the signing certificate must also be trusted on the target device. A signed package is not automatically an approved Cormia broker.

For non-Store packages, Windows can enforce package-content integrity at runtime when the package declares `uap10:PackageIntegrity` with content enforcement and runs on a supported Windows build. The package signature/timestamp and this integrity feature are useful, but they do not choose Cormia's approved publisher, package identity, version range or rollback policy.

Self-signed certificates are documented for development/local testing; they require an explicit trust step on each target machine. They are not a production publisher decision. Timestamping is recommended so package-signature validation can use the time of signing after certificate expiry.

### 4.2 Unpackaged Win32 path

For an unpackaged executable, Windows Authenticode verification can validate that the file satisfies a selected trust-provider action. `WinVerifyTrust` is action-specific; for the Authenticode file-verification path, the action must be selected deliberately and only a return value of exactly zero is success.

SignTool's default verification policy is the Windows driver policy. Microsoft documents using `signtool verify /pa /v` for the Default Authentication Verification Policy. A successful OS signature check is a necessary input, not a Cormia product authorization decision.

The Host Authority verifier must separately check the approved publisher/key identity, product role, package/file identity and version/update policy. It must not trust the process path, signer name, thumbprint, package ID or version if those values are supplied by broker IPC/JSON.

### 4.3 Sign every executable component

Microsoft's SignTool guidance says to sign every supported executable artifact, not only the primary executable or installer. The documented scope includes DLLs, installers, scripts, modules, plug-ins, helper tools, update components and uninstallers. Signing keys should remain in a protected certificate store, hardware security module or managed signing service; timestamping is needed where signatures must remain verifiable after certificate expiry.

For Cormia this means a future trust policy must cover the entire executable chain, including the broker UI, native helper, service-side bridge where applicable, updater, maintenance helpers and any script that can change executable code. A signed outer installer does not make an unsigned or mutable updater trustworthy.

## 5. Packaging choices — candidate comparison only

| Candidate | Advantages | Unresolved Cormia-specific qualification |
| --- | --- | --- |
| MSIX packaged desktop broker | Required package signature; explicit package identity; Windows can enforce package-content integrity when configured | Select UI/runtime stack; test the actual packaged process against the Host Authority named pipe, token/session capture, package identity APIs, update flow, capabilities and service interaction; pin publisher and allowed package/version policy |
| Signed unpackaged Win32 broker under a protected installation root | Direct fit for a native C#/C++/Win32 broker and existing Named Pipe/token APIs; can be verified with Authenticode trust-provider policy | Select installer technology; verify protected install root and DACL; bind process handle to verified image/file identity; sign every helper/updater/script; define signer rotation, version floors and rollback rejection |
| Existing PowerShell Cormia Manager | Already exists as a development checkout maintenance GUI | **Not eligible as broker.** No production package signer, broker package identity, protected install location, consent transaction boundary or Host Authority UI trust has been qualified |

No option is selected in this document. The actual broker process/runtime and distribution target must be chosen first. MSIX should not be selected just because it has package-integrity facilities; unpackaged Win32 should not be selected merely because the peer-capture harness is C#. Both require end-to-end conformance against the real installed Host Authority service.

## 6. Minimum broker package trust contract (proposed)

Before a process may present consent, Host Authority must be able to establish all of the following from trusted host state and OS-derived process facts:

- exact authorized package/product identity or signer identity, not merely “has a valid signature”;
- approved artifact role (the consent broker, not any binary signed by the same publisher);
- exact broker process incarnation derived from the pipe handle, retained process handle and process creation facts;
- verified image/package identity bound to the same process, with no reparse/path/file substitution or verify-then-open race;
- approved version/release policy, including an explicit anti-downgrade rule;
- signer/certificate validity, revocation and rollover policy, including timestamp semantics;
- authenticated update provenance and a signed release manifest or equivalent artifact-set commitment covering all code-bearing components;
- fail-closed behavior for missing, unknown, revoked, expired, ambiguous or unavailable package evidence.

A publisher allowlist must not implicitly trust every application signed by that publisher. A file hash by itself is not a lifecycle policy; the allowed artifact/version and signer-rotation procedure must be explicit. A version floor/high-water must not be borrowed from the Operator Enrollment Registry, PA-04 consent sequence, Task Route Catalog or mandate-revocation journal.

The Host Authority should validate the executable/package through a protected verifier path that is independent of broker-supplied JSON. A valid OS signature is not proof of interactive human presence, and package integrity is not a consent receipt.

## 7. First-operator bootstrap — keep the ceremony layers separate

The initial setup path must not collapse these separate actions into one broad “Run as administrator” step:

1. **Trust the installation/bootstrap package:** establish that the setup component itself is the authorized Cormia component using a separately approved publisher/package trust path.
2. **Bootstrap Host Authority:** create the non-exportable host signing key through the approved provider, display issuer/key/provider/algorithm and the full public fingerprint, and leave the descriptor pending until the owner pins the fingerprint through the separate trust operation specified by ADR-0009 §3.1.
3. **Enroll the operator:** capture the exact interactive Windows token SID from the real setup channel; explicitly confirm that this SID is enrolled for this installation; write a separate installation-scoped enrollment record through a narrowly scoped setup authority; read it back and independently verify it.
4. **Delegate the project mandate:** only after the broker package, Host Authority key and operator identity are independently trusted may the operator review and approve the complete project mandate using the one-time consent ceremony in ADR-0009/0010.

A Windows administrator group membership, UAC elevation, package installation, first app launch or possession of the host signing key must not automatically enroll a user or constitute mandate consent.

Recovery from loss or compromise of the first operator must use an independently approved recovery authority; it must not rely solely on the same Windows SID, the compromised broker package or a local journal that can be restored together with the host. The owner has not yet selected that independent recovery mechanism. No recovery secret, second factor, hardware token or second operator is provisioned by this document.

## 8. Required conformance before the broker package is trusted

### Package/signature
- unsigned package rejected;
- malformed signature or modified-after-signing binary rejected;
- valid signature from an unapproved publisher rejected;
- approved publisher but wrong package/product identity rejected;
- approved signer but wrong artifact role or unapproved version rejected;
- signer revoked, expired without acceptable timestamp, unknown or ambiguous -> typed block;
- signer rollover with the exact approved overlap succeeds; retired/revoked signer behavior matches owner policy;
- all executable components and the update chain are signed/committed; an unsigned updater or helper cannot replace trusted code.

### Process/file binding
- pipe PID does not match retained process handle -> reject;
- verified image/package identity must belong to the same process instance that opened the consent pipe;
- image path reparse, hard-link, file replacement, parent-directory substitution or verify/open race -> reject;
- process exit/restart/PID reuse invalidates the ephemeral broker session;
- broker-supplied path, hash, publisher, package ID or version are ignored as identity evidence.

### Update/rollback
- tampered release manifest or payload rejected;
- unknown remote/ref or unapproved release channel rejected;
- older but correctly signed package rejected when below the authorized version floor;
- replayed update metadata cannot re-authorize a withdrawn release;
- update failure never leaves an unverified broker executable active;
- signing-key compromise and recovery require a trust transition outside the compromised signing key.

### Consent separation
- a signed/trusted package does not create operator enrollment;
- an enrolled operator connecting does not create consent;
- only a broker action bound to the exact host-created mandate intent, interaction and challenge may enter the consent verifier;
- only explicit authenticated `deny` has the DEN-01b user-denial classification; package/session/key/time failures remain typed nonapproval outcomes.

## 9. Ordered next steps

1. Preserve the existing development manager and the current host-inventory installation hold. Do not promote it to a broker.
2. Decide the intended broker UI/runtime and package form together; then select an explicit publisher/key policy and update channel.
3. Define the independent publisher/bootstrap trust anchor and the Host Authority host-key pin ceremony without conflating them with operator enrollment.
4. Finalize the operator setup/recovery principal and session policy from OI-01/OI-02/OI-04/OI-05.
5. Implement a read-only package/process verifier contract and synthetic Windows tests before writing an installer or service.
6. Only after owner decisions and package tests, implement a narrowly scoped enrollment writer and actual Host Authority broker endpoint under the measured service identities/DACL.
7. Qualify package, updater, native peer capture, consent transaction, persistence/recovery and the production Host Authority composition as one integrated boundary.

No local install, broker, service, key, pin, enrollment, consent receipt, mandate, DACL or provider graph is created or activated by this review.

## 10. Microsoft references

- [Sign an MSIX package](https://learn.microsoft.com/en-us/windows/msix/package/signing-package-overview) — mandatory package signing/trust; timestamping; conditional package-integrity enforcement.
- [Sign your MSIX package — end-to-end guide](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide) — self-signed development/test certificates versus production distribution paths.
- [WinVerifyTrust function](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust) — action-specific trust-provider verification and return-value semantics.
- [Use SignTool to verify a file signature](https://learn.microsoft.com/en-us/windows/win32/seccrypto/using-signtool-to-verify-a-file-signature) — default driver policy versus `/pa` Default Authentication Verification Policy.
- [Use SignTool to sign a file](https://learn.microsoft.com/en-us/windows/win32/seccrypto/using-signtool-to-sign-a-file) — signing all executable artifacts, protected signing keys, time-stamping and release verification.

The technical references establish Windows capabilities and requirements. They do not select a Cormia publisher, broker framework, installer, signing service, certificate or production trust policy.


## 11. Windows PE Authenticode verifier — first native fixture PASS (17 December 2026)

The isolated harness under `tests/qualification/pa04-broker-package-verification/` completed [GitHub Actions run #49983849199](https://github.com/LiberoNuvola/Cormia/actions/runs/49983849199) with **SUCCESS** on `windows-latest`.

- Pinned .NET SDK: **10.0.405**.
- Native harness build: **0 warnings / 0 errors**.
- Qualification script build: **0 warnings / 0 errors**.
- **6 assertions PASS:** OS-trusted signed PE accepted when signer SHA-256 pin, product name and minimum version match; mismatched signer pin rejected; unsigned PE rejected; modified-after-signing PE rejected; a higher configured version floor rejects the same artifact; wrong product identity rejected.
- The fixture uses the Windows SDK's OS-signed `signtool.exe` as the positive PE artifact, builds an unsigned Cormia fixture and creates a byte-modified copy for the tamper case. The expected signer fingerprint, product name and version are read from the Windows SDK fixture by the test script.

This result qualifies a **file-path Authenticode + in-memory signer/product/version comparison** on a hosted Windows runner. It is not a real Cormia broker package, installed artifact, Host Authority service or process-to-pipe identity proof. The test parameters are fixture-derived, not loaded from an independently protected Cormia publisher policy. The negative signer case changes the expected pin for the same signed file; it does not yet include a second, separately OS-trusted but Cormia-unapproved publisher artifact.

### Explicit limitations discovered in the inspected implementation

1. `WinVerifyTrust` is called with a path-based `WINTRUST_FILE_INFO`; `hFile` is currently null. The harness opens the image for reading with `FileShare.Read` and extracts the signer certificate from that open stream, but the WinTrust operation is not yet bound to that same file handle. Reparse rejection before open and share-mode locking do not, by themselves, close every parent-path substitution or verify/open race.
2. The helper is not passed the retained process handle from the Named Pipe peer-capture harness. It does not prove that the image it checked belongs to the exact process which opened the consent pipe.
3. The current WinTrust data sets `RevocationChecksNone` and cache-only URL retrieval. This harness does **not** qualify certificate revocation checking, online freshness, timestamp/expiry policy or signer rollover.
4. Signer certificate extraction reads the first supported PKCS#7 signer certificate in the PE certificate table. Multi-signature/dual-signature selection and proof that the extracted signer is exactly the signer selected by the trust provider require dedicated cases.
5. The version-floor negative is a policy-comparator test (the configured floor is raised above the fixture version), not an old signed Cormia release or a durable host high-water test. The product/version values and signer pin are fixture-derived, not independently persisted Host Authority policy.
6. No updater, signed release manifest, dependency/helper closure, install-root ACL, DACL, package-integrity policy, real broker UI, consent endpoint or production signer is covered.

**Interpretation:** this is a useful first native conformance slice, not broker trust qualification. Keep `ProductionEligible=false`; do not bind this helper to the Host Authority consent decision until process/image identity, stable-handle verification, revocation/time/rotation and the approved release policy are independently qualified.

## 12. MSIX, sparse identity and unpackaged Win32 — refined Windows comparison

Microsoft exposes package identity for the exact process through a process handle: `GetPackageFamilyName(hProcess, ...)` and `GetPackageFullName(hProcess, ...)` accept a handle with `PROCESS_QUERY_INFORMATION` or `PROCESS_QUERY_LIMITED_INFORMATION`. The Package Family Name is derived from package name + publisher ID; Package Full Name additionally identifies version, architecture and resource ID. These APIs fit the existing peer-capture design because it already retains a process handle with query-limited-information access. They do not themselves prove the package signature/publisher is approved by Cormia; Host Authority still needs its host-owned package policy and Windows package-trust result.

A **full MSIX** desktop package is the strongest package-managed candidate in this comparison: it has a signed package identity and can request runtime content-integrity enforcement through `uap10:PackageIntegrity` with its `uap10:Content` child on supported Windows versions. Host Authority can compare the process-derived package identity/version against an explicit allowlist. It must still verify the approved signing publisher/certificate policy and prevent downgrade through the update policy.

A **sparse package / package identity with external location** can give an existing Win32 application a package identity without putting its executable payload inside the MSIX package. This is potentially useful for a native broker but is not equivalent to full-package integrity: the external executable, helper DLLs and updater remain outside the package payload and still require Authenticode verification, protected installation-root enforcement and process/file binding. Package identity alone is not a code-integrity proof.

An **unpackaged Win32** broker can continue from the current native verifier, but before production use the Host Authority must derive the image from the retained pipe-derived process handle, open the exact image without following reparse substitution, capture and compare stable file identity, and call WinTrust using the same open-file handle where supported. It must then compare the verified signer/key, artifact role, product identity and version with independent host-owned policy. The updater, helpers, DLLs and scripts capable of changing executable code must also be signed and bound into an authenticated release set.

### Install/trust constraint relevant to a per-user Windows application

Microsoft's current MSIX troubleshooting guidance says the **App Installer** path checks the Local Computer `Trusted People` store for self-signed package certificates (not the Current User store); importing there requires administrator rights. A CA-trusted production certificate avoids that manual machine-store import. Separately, Microsoft's sparse/external-location guide documents a development flow that imports a self-signed certificate into `CurrentUser\\TrustedPeople` for `Add-AppxPackage`, while a machine-wide install uses `LocalMachine\\TrustedPeople` and elevation. These are distinct install flows and must not be conflated.

The App Installer update model expects package identity and publisher to remain consistent across releases. Its `ForceUpdateFromAnyVersion` setting explicitly permits downgrades; it must not be enabled for an authority-bearing broker unless a separately reviewed recovery procedure requires it.

### Candidate disposition (not an owner decision)

- **Preferred package capability to evaluate first:** full MSIX, if a production-trusted publisher/signing path and update distribution model are viable. Its process package identity and optional package-integrity enforcement reduce the amount of custom executable-chain enforcement Cormia must own.
- **Fallback candidate:** unpackaged Win32, if the real broker and Host Authority can guarantee a protected installation root and process-handle-to-open-image-handle verification with independent signer/version policy.
- **Sparse identity:** optional identity bridge only; not a substitute for protecting the external executable and update chain.
- **Current Cormia Manager:** remains a development checkout manager, not a broker; installation remains on hold pending the target-host inventory review.

No package format, installer, updater, publisher, certificate, signing service or production trust policy is selected here. The next code gate is to bind the verified image/package evidence to the exact retained Named Pipe process handle, not to create an installer.

### Additional Microsoft references

- [GetPackageFamilyName](https://learn.microsoft.com/en-us/windows/win32/api/appmodel/nf-appmodel-getpackagefamilyname) and [GetPackageFullName](https://learn.microsoft.com/en-us/windows/win32/api/appmodel/nf-appmodel-getpackagefullname) — retrieve package identity for a specified process handle.
- [Package identity overview](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/package-identity-overview) — Package Family Name and Package Full Name fields.
- [uap10:PackageIntegrity](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-uap10-packageintegrity) — runtime package-content integrity enforcement.
- [MSIX troubleshooting guide](https://learn.microsoft.com/en-us/windows/msix/msix-troubleshooting-guide) — App Installer certificate trust-store requirements and install behavior.
- [Package identity with external location](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps) — sparse identity and per-user versus machine certificate trust.


## 13. Live pipe process-image verification — fixture iteration (17 December 2026)

The first process-image integration attempt used the runner's Windows PowerShell executable as a signed pipe client. [Run #49984915269](https://github.com/LiberoNuvola/Cormia/actions/runs/49984915269) compiled successfully and passed the six existing file-level assertions, but the live process-image check stopped at WinTrust with `0x800B0100` (`TRUST_E_NOSIGNATURE`). PowerShell's `Get-AuthenticodeSignature` had reported the file as valid. Microsoft documents that the cmdlet can prefer a Windows catalog signature when a file is catalog-signed; that is distinct from an embedded PE `WIN_CERTIFICATE` table. The result is consistent with that distinction, but the failed run alone does not establish exactly which signature source was selected.

The fixture was replaced, not the trust policy. The harness now builds the C# `BrokerFixture.Approved.exe` as a Named Pipe client, creates a short-lived Code Signing test certificate, imports its public certificate into only the runner's `CurrentUser\\Root` and `CurrentUser\\TrustedPublisher` stores, signs that executable, and removes the certificate from `My`, `Root` and `TrustedPublisher` in a `finally` cleanup. No certificate, private key or trust-store change is made on the user's PC or in a production environment.

The live test starts that exact signed PE fixture, reads its PID from the server pipe handle, opens and retains the process handle with query-limited-information/synchronize rights, obtains the image path from that handle, opens the image read-only, and supplies that *same still-open file handle* in `WINTRUST_FILE_INFO.hFile`. It also reads the PE signer certificate from that same file stream, checks signer/product/version policy, sends the ACK and verifies exit through the retained process handle. The file-level unsigned/tampered cases remain separate.

[Run #49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) is the corresponding Windows CI attempt. **At the time this note was written it remained `in_progress`; no PASS or FAIL is claimed.** Its result must be read from Actions before this boundary can be considered qualified.

Limitations remain even if the fixture passes: the signer and trust root are ephemeral test-only values; the executable is not a Cormia broker; certificate revocation checks remain disabled in this fixture; there is no real Host Authority service, process-image-to-installed-package policy, DACL, updater/release manifest, service/package identity, enrollment, UI or consent receipt. The process path is derived from the pipe-derived retained process handle, but this test does not independently inspect the kernel image section's backing file object or qualify every possible path substitution before process creation.

`ProductionEligible=false` remains mandatory. This is a conformance harness only.


## 14. Live Named Pipe peer → process image → same-file-handle WinTrust — SUCCESS (17 December 2026)

The revised runner-only fixture completed [GitHub Actions run #49986755996](https://github.com/LiberoNuvola/Cormia/actions/runs/49986755996) with **SUCCESS** on the exact code commit `7f14a782c6ef5173e247ab3d7deb6bd0c8ff4ebd`.

Evidence from the job log:

- .NET SDK **10.0.405**.
- Native verification harness build: **0 warnings / 0 errors**.
- Unsigned PE fixture build: **0 warnings / 0 errors**.
- **Six file-level assertions PASS:** trusted PE with signer SHA-256 pin/product/version accepted; mismatched signer pin rejected; unsigned PE rejected; modified-after-signing PE rejected; higher version floor enforced; wrong product identity rejected.
- **Four live process/pipe assertions PASS:** PID obtained from the server's actual Named Pipe handle matched the launched client process; image path obtained from the retained process handle matched the intended executable path; WinVerifyTrust was called with the same still-open file handle used to read the embedded PE signer; the retained process handle observed the client exit after ACK.
- The step has a three-minute timeout and the pipe frame read is time-bounded.

The final fixture uses the runner's existing PowerShell 7 executable (`$PSHOME\\pwsh.exe`) as a signed process client and a temporary script to exchange a bounded frame/ACK. It no longer creates a certificate, calls `New-SelfSignedCertificate`, imports a certificate or modifies any certificate store. The preceding attempt [#49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) was cancelled; no pass/fail is attributed to it. The earlier Windows PowerShell fixture attempt [#49984915269](https://github.com/LiberoNuvola/Cormia/actions/runs/49984915269) passed the six file tests but returned `0x800B0100` for the process image, which is why the fixture was replaced.

### What this SUCCESS proves

It proves a Windows test path connecting:
1. the kernel-reported client PID on a real Named Pipe handle;
2. a retained process handle opened from that PID;
3. the image path queried from that process handle;
4. a read-only file handle opened for that path;
5. WinVerifyTrust verification and PE signer extraction against that same open file handle;
6. process liveness and exit observation through the retained handle.

This is materially stronger than the earlier file-only check. It demonstrates that the candidate can perform handle-bound WinTrust verification for the path resolved from the actual pipe peer, without certificate-store mutation.

### Remaining limitations — do not overstate the result

- The process fixture is Microsoft's signed PowerShell 7 runner executable, **not a Cormia broker**. The signer pin, product metadata and version floor are derived from that hosted fixture. No independent host-owned Cormia publisher policy exists yet.
- The implementation resolves an image **path** from the pipe-derived retained process handle, then opens that path and binds WinTrust to the resulting file handle. It does not yet prove that the opened file object is exactly the kernel image-section backing object already mapped into the running process, nor eliminate every parent-directory, hard-link or replacement race before the open. Keep this distinction explicit.
- The run does not qualify revocation checking, online freshness, trusted UTC, timestamp/expiry semantics, signer rotation, compromise/recovery, multi-signature selection, signed update manifests, anti-downgrade high-water persistence, package identity/MSIX integrity, installer/updater closure, installed service identity/DACL or a production Host Authority.
- WinTrust remains configured in this qualification helper with revocation checks disabled and cache-only URL retrieval. This is a fixture scope choice, not an acceptable production trust policy.
- No operator enrollment, consent UI, DEN-01b receipt, mandate, service, key, pin, DACL or provider graph is created or activated.

**Status:** peer-to-process-path-to-same-open-file-handle WinTrust fixture = qualified on hosted Windows CI. Broker package trust provider and operator roles remain **not production-eligible**; `ProductionEligible=false` remains mandatory.

### Next qualification gate

Before using this boundary in Host Authority, add adversarial cases for PID/handle mismatch, process exit/restart/PID reuse, image path replacement, reparse points in parent directories, hard-link aliasing, file identity before/after open, and a mismatch between the running process image and the verified backing image. Then define the protected host-owned signer/product/package/version policy and only afterward qualify revocation, timestamp, rotation and update continuity.


## 15. Parent-directory reparse and pipe mismatch negatives — SUCCESS (17 December 2026)

[GitHub Actions run #49987388155](https://github.com/LiberoNuvola/Cormia/actions/runs/49987388155) completed **SUCCESS** on code commit `41d9e8631cc21c28cfe8716a39573dbd66cc4b30`. Both .NET builds again completed with **0 warnings / 0 errors**.

In addition to the prior six file assertions and the live Named Pipe/process-image binding, the run passed:
- a directory symbolic-link/reparse-point parent test: a signed executable reachable through a reparse parent was rejected with `BROKER_PATH_ANCESTOR_REPARSE_REJECTED`;
- a wrong expected PID test: the verifier rejected the expected PID that did not match the PID returned by the real pipe handle;
- a wrong expected image path test: the verifier rejected a path that did not match the image path queried from the retained process handle.

The implementation now walks each parent path component before opening the leaf and rejects any parent with `FILE_ATTRIBUTE_REPARSE_POINT`. The CI fixture successfully created the directory symbolic link using the Windows `CreateSymbolicLinkW` unprivileged-create flag.

### Precise limit of this reparse result

This is a **pre-open path-component check**, not a race-free directory-handle traversal. It does not pin each parent directory with retained handles or use a handle-relative `NtCreateFile` open, so a concurrent parent-directory substitution between the attribute walk and the final file open is not yet excluded. The leaf is opened read-only and the same open handle is passed to WinTrust; this prevents replacement of that opened file during the check under its share mode, but does not settle every race before the open.

Hard-link aliases, path replacement races, and proof that the opened file object is exactly the kernel image-section backing object remain open. No DACL/ACL qualification is implied.

**Evidence summary:** six file assertions PASS; parent reparse negative PASS; PID mismatch negative PASS; process image path mismatch negative PASS; live peer-to-open-file-handle WinTrust and process-exit checks PASS.

No certificate-store changes are made by this fixture. It still uses the hosted runner's signed PowerShell 7 process, not a Cormia broker, and derives its signer/product/version fixture metadata from that host. WinTrust revocation remains disabled in this qualification helper. `ProductionEligible=false` remains mandatory.

### Next adversarial gate

Qualify a race-resistant open rooted in trusted directory handles, verify leaf and parent file identities using OS file IDs, test hard-link and rename/replacement races, and compare the actual mapped process image to the opened file object. Only after that, define the independently protected Cormia publisher/package/version policy and qualify revocation/time/rotation/update lifecycle.


## 16. Root-relative file opening now wired into the broker verifier — hosted Windows SUCCESS (17 December 2026)

The native qualification harness completed [GitHub Actions run #49989029676](https://github.com/LiberoNuvola/Cormia/actions/runs/49989029676) with **SUCCESS** on code commit `cacc7f98b25b6c824bd60cc7eb76e513183d36ec`.

The tested verifier no longer relies on the earlier component-by-component `File.GetAttributes(path)` walk followed by a normal path open. `OpenStableImage` now calls the candidate `WindowsHandleRootedFileOpen.OpenRead` helper, which:
1. opens the local drive root as a directory handle;
2. opens each next path component relative to the retained parent directory handle via `NtCreateFile` / `OBJECT_ATTRIBUTES.RootDirectory`;
3. uses `FILE_OPEN_REPARSE_POINT` and checks `FILE_ATTRIBUTE_REPARSE_POINT` on each resulting handle;
4. opens the leaf as a non-directory file relative to the final retained parent handle;
5. obtains `FILE_ID_INFO` (volume serial plus 128-bit file ID) from the exact leaf handle;
6. transfers that still-open handle to the verifier, which passes it to WinVerifyTrust and extracts the embedded PE signer certificate from the same file stream.

### Evidence from run #49989029676

- .NET SDK **10.0.405**.
- Native harness build: **0 warnings / 0 errors**.
- Unsigned fixture build: **0 warnings / 0 errors**.
- Six file-level assertions PASS: valid signer/product/version fixture accepted; mismatched signer pin rejected; unsigned and modified PE rejected; higher version floor enforced; wrong product metadata rejected.
- Root-relative opener's `FILE_ID_INFO` matched an ordinary open of the same fixture (volume serial and both halves of the 128-bit file ID).
- WinVerifyTrust accepted the file handle returned by the root-relative opener.
- A signed executable reached through a parent directory symlink/reparse point was rejected by the integrated verifier.
- Deliberately mismatched pipe PID and process image path were rejected.
- Live pipe PID → retained process handle → image path → root-relative file handle → WinVerifyTrust binding passed; the retained process handle observed exit after ACK.

The implementation is candidate/test-only and supports **local drive-rooted paths** in this qualification profile. UNC/device/GUID-volume namespaces are not handled by this harness and must not silently fall back to path-based opening.

### Important remaining gaps

1. **Mapped image-section identity:** the test still does not obtain a kernel file handle to the exact file object backing the executable image section already mapped into the running process. It starts with the PID and image path returned from the retained process handle, then performs a new root-relative open of that path. The file ID proves which object the new open reached; it does not yet prove that this is the exact mapped image-section backing object.
2. **Version metadata source:** WinTrust and embedded signer extraction use the retained file handle, but `FileVersionInfo.GetVersionInfo(fullPath)` still reads `ProductName` / `FileVersion` using the path. A path substitution after the handle-rooted open could make those metadata fields describe a different file. This is not yet a production-safe metadata binding.
3. **Hard links and file-ID policy:** the test compares the rooted-open handle with an ordinary handle for the same fixture. It does not yet compare against a file ID recorded in an independently protected installation manifest, nor qualify hard-link alias/replacement policy.
4. **Trust lifecycle:** the WinTrust fixture still sets revocation checks to none and cache-only URL retrieval. Revocation freshness, timestamps/expiry, signer rollover/compromise/recovery, signed release manifests and anti-downgrade persistence are not qualified.
5. **Deployment:** the executable is the hosted runner's signed PowerShell 7 process, not a Cormia broker; package identity/MSIX integrity, installer/updater, actual Host Authority service identity/DACL, enrollment, UI and consent remain unimplemented/unqualified.

The duplicate-method compile error in the first rooted-open attempt was fixed before this successful run; that earlier run did not execute the tests.

**Status:** handle-rooted open is now exercised by the verifier path and has hosted Windows conformance evidence. It is still a qualification candidate, not a production broker trust provider: `ProductionEligible=false`.

### Next gates

- Read ProductName/FileVersion metadata from the same open image stream (or derive it from a protected signed release manifest) rather than reopening the path.
- Establish exact mapped-image/file identity using an independently justified Windows primitive; do not infer it from matching paths.
- Add adversarial hard-link, rename/replacement and reparse races; bind to a protected install-root policy and measured ACL.
- Only after these pass, qualify the actual package publisher, revocation/time/rotation/update lifecycle and real Host Authority service composition.


## 17. Handle-bound PE version metadata — Windows SUCCESS (17 December 2026)

The verifier no longer obtains `ProductName` / `FileVersion` through `FileVersionInfo.GetVersionInfo(path)`. A new qualification-only `PeVersionResourceReader` reads the PE `RT_VERSION` resource directly from the already-open `FileStream` that is also used for signer extraction and whose safe file handle is passed to WinVerifyTrust.

The reader parses the PE header, section table, resource data directory, resource type/name/language hierarchy, version resource data entry and `VS_VERSION_INFO` / `StringFileInfo` string blocks. It reads `ProductName` and `FileVersion` from the byte stream; the fixed-file-info version is the fallback only when the string `FileVersion` is absent. Bounds are enforced for the PE sections, resource directory, resource data size, entries, version-block count/depth and block/value offsets. The entire declared resource directory size must map to raw file data in one PE section.

### Conformance evidence

[GitHub Actions run #49990562949](https://github.com/LiberoNuvola/Cormia/actions/runs/49990562949) completed **SUCCESS** on code commit `2ec45ed683f974d8b0e6e25bfe8723d11521d129`.

- .NET SDK **10.0.405**.
- Native harness and fixture builds: **0 warnings / 0 errors**.
- Log explicitly reports: `ProductName and FileVersion read from the same open PE image stream: PASS`.
- Six file-level assertions PASS.
- Root-relative `NtCreateFile` traversal and `FILE_ID_INFO` equality PASS.
- WinVerifyTrust on the same root-relative handle PASS.
- Parent reparse, mismatched pipe PID and mismatched process-image path negatives PASS.
- Live pipe PID → retained process handle → image path → root-relative open file handle → WinVerifyTrust → ACK/process exit PASS.

The initial parser attempt failed because it modelled the language resource level as another subdirectory. That was corrected: language entries point directly to `IMAGE_RESOURCE_DATA_ENTRY` records. A subsequent bounds tightening verified that the full declared resource directory range maps into raw section data; the run above includes that correction.

### Scope and remaining limitations

This now binds **signature, signer certificate, ProductName and FileVersion** to one retained PE file stream. It still does not prove that the file object opened from the process-reported path is the exact backing object of the kernel image section already mapped into the running process. This distinction remains critical: the peer process is already running before Host Authority opens the path-derived image file.

The parser's current candidate profile chooses numeric resource type `RT_VERSION (16)`, resource name ID `1` when present (otherwise the first resource name subdirectory), and language `0409` when present (otherwise the first available language leaf). Broader multi-name/multi-language edge cases need dedicated vectors before production adoption. It is not a generic PE parser and must fail closed on missing/malformed version resources.

The fixture remains the hosted runner's signed PowerShell 7 process, not a Cormia broker. Signer/product/version policy remains runner-derived. Revocation checks are still disabled and cache-only URL retrieval is used; revocation freshness, trusted UTC, timestamp/expiry, signer rotation/compromise/recovery, signed release manifests and anti-downgrade persistence are not qualified. Package identity/MSIX integrity, installer/updater closure, Host Authority service identity/DACL, operator enrollment, consent UI and consent receipts remain unqualified.

**Status:** same-open-stream PE metadata is now demonstrated on hosted Windows. The package-trust provider remains candidate-only; `ProductionEligible=false`.

### Next gates

1. Establish the exact backing image identity for the already-running process. Do not equate QueryFullProcessImageName plus a new file open with the kernel image-section file object.
2. Add PE-resource vectors for multiple named resource IDs, language fallbacks, malformed nested offsets, truncated blocks, missing `ProductName` and fixed-file-info-only fallback.
3. Qualify revocation/time/timestamp/rotation and the signed update/release-manifest chain.
4. Only then bind an independently protected Cormia package policy and the actual installed broker/Host Authority composition.


## 18. Kernel process-image file-object binding — ProcessImageFileMapping SUCCESS (17 December 2026)

The next gate is now exercised by the native qualification harness. [Windows Actions run #49992536070](https://github.com/LiberoNuvola/Cormia/actions/runs/49992536070) completed **SUCCESS** on code commit 59cd365a1051ea12e8f5a3796f29df86da37d76b.

### What was added

The test calls NtQueryInformationProcess with ProcessInformationClass = 44 (ProcessImageFileMapping) and supplies the open file handle returned by the existing root-relative NtCreateFile traversal. The process handle is opened with PROCESS_QUERY_INFORMATION | SYNCHRONIZE; the leaf file handle includes FILE_EXECUTE | SYNCHRONIZE in addition to the required read access. The native call is resolved dynamically from ntdll.dll; missing export, unsupported class or any unexpected NTSTATUS is a typed fail-closed error. There is no path-only fallback.

PHNT/System Informer describes class 44 as a comparison between the supplied file handle and the file used to create the process, using the file's SectionObjectPointer as the equality criterion. A success status therefore supplies a stronger native identity relation than path equality or file-content equality.

### Evidence from run #49992536070

- .NET SDK **10.0.405**.
- Native harness and unsigned fixture builds: **0 warnings / 0 errors**.
- Six previous file-level signer/product/version assertions PASS.
- Root-relative directory-handle traversal, reparse rejection, FILE_ID_INFO and same-handle WinVerifyTrust PASS.
- Real Named Pipe PID → retained process handle → process image path → root-relative open file handle → WinTrust chain PASS.
- **ProcessImageFileMapping positive:** the file handle used by the verifier returned STATUS_SUCCESS for the process connected to the Named Pipe; the job log reports identical SectionObjectPointer.
- **ProcessImageFileMapping negative:** a byte-for-byte copy at a distinct file object was rejected with STATUS_UNSUCCESSFUL; identical bytes/signature/version do not pass as the process's image source.
- Wrong expected pipe PID and wrong image path rejected.
- The process remained alive through ACK and its retained process handle observed exit.

This is the first hosted Windows result that directly checks the verifier's file object against the file object used to create the already-running process. It closes the prior path-derived-open versus mapped-image-source gap for this specific Windows runner build and test fixture.

### Contract limitation — this is not yet a production API commitment

Microsoft's public NtQueryInformationProcess documentation explicitly warns that the function and internal information structures may change or become unavailable, and recommends public alternatives when available. ProcessImageFileMapping class 44 itself is not listed as a supported public Win32 information class; its semantics are documented by the PHNT/System Informer community header/reference, not by a Microsoft Win32 compatibility contract.

Therefore:
- this result is **qualified on the hosted Windows Server 2025 runner only**;
- it does not yet prove availability/identical behavior on the target Windows 11 host (known OS build 22631);
- it must remain dynamically resolved and fail closed if absent or if the status differs from the expected success/mismatch statuses;
- no NtQueryInformationProcess fallback, guessed file ID comparison or path-only acceptance is allowed;
- its future production use requires an explicit compatibility policy, host-build qualification, regression matrix and decision whether a documented package-integrity/launch boundary (e.g. full MSIX) is preferred over an undocumented native class.

Sources:
- [Microsoft — NtQueryInformationProcess](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntqueryinformationprocess): internal API warning and dynamic-linking guidance.
- [PHNT/System Informer — PROCESSINFOCLASS](https://ntdoc.m417z.com/processinfoclass): class 44 input handle, required process/file access and SectionObjectPointer matching description.

### Remaining production gates

The fixture is still the hosted runner's signed PowerShell 7 process, not a Cormia broker. Signer pin/product/version values remain runner-derived. WinTrust revocation checks remain disabled/cache-only; timestamp/expiry, trusted UTC, signer rotation/compromise/recovery, signed release manifest, anti-downgrade persistence, package identity/MSIX integrity, installer/updater closure, Host Authority service identity/DACL, actual operator enrollment, consent UI and consent receipts remain unqualified.

**Status:** exact process-image file-object relation is now demonstrated in this hosted candidate. The package-trust provider remains candidate-only; ProductionEligible=false. Operator identity/consent roles remain unavailable; Host Authority preflight remains BLOCKED; PA-04 v0.2 remains NOT ADOPTED and active v0.1 unchanged.

### Next gates

1. Run the same dynamic class-44 conformance on the actual target Windows 11 build 22631 (and any other supported host builds); absence or changed status must block the unpackaged Win32 route.
2. Add adversarial tests for process/file handle reuse, file rename/replacement after process creation, hard-link aliases, delete-on-close/rename while image-mapped, and process exit/restart races.
3. Qualify multi-language/named PE version resources and malformed/truncated resource vectors.
4. Decide whether class 44 is acceptable as a controlled Windows-specific dependency or whether the broker should use a fully packaged/process-launch architecture with a documented package identity/integrity policy.
5. Only after owner decisions, qualify the protected Cormia publisher policy, signer revocation/time/rotation/update chain and actual Host Authority service/DACL composition.


## 19. Hard-link alias versus byte-identical copy — Windows SUCCESS (17 December 2026)

The native qualification harness now checks both alias classes against the live Named Pipe process. [GitHub Actions run #49993351887](https://github.com/LiberoNuvola/Cormia/actions/runs/49993351887) completed SUCCESS on code commit ae3342ee374bbbcd1442df28070cb152eea22ea2.

The new positive case creates a hard link to the process image in a temporary directory on the same volume. The root-relative handle opener reports the same FILE_ID_INFO (volume serial plus 128-bit file ID), and ProcessImageFileMapping accepts the handle because it refers to the same underlying file object / SectionObjectPointer as the image that created the running process.

The distinct-copy negative remains in place: a byte-for-byte copy with its own file object is rejected by ProcessImageFileMapping even though the bytes and signer match.

### Evidence

- .NET SDK 10.0.405.
- Native verifier build: 0 warnings / 0 errors.
- Unsigned fixture build: 0 warnings / 0 errors.
- Hard-link alias: same FILE_ID_INFO as original image — PASS.
- Hard-link alias: accepted by ProcessImageFileMapping SectionObjectPointer comparison — PASS.
- Original image handle: exact SectionObjectPointer positive — PASS.
- Byte-identical copy with distinct file object: rejected — PASS.
- Existing six file assertions, root-relative open, PE metadata, reparse negative, pipe PID/path mismatch negatives and live ACK/process-exit assertions remain PASS.

### Security interpretation

This result distinguishes file-object identity from byte/content equality:
- A hard link is another directory entry for the same underlying file object; the kernel mapping comparison accepts it.
- A copied file has a new file object, so it is rejected even if its contents and Authenticode signature are identical.

Do not turn this into a general “hard links are safe” rule. The test only proves alias identity for the same file object on the hosted runner's filesystem. It does not authorize arbitrary aliases outside a future protected broker installation root, qualify directory ACLs, or define which install paths are trusted. A production package policy must still bind the broker to a host-owned install root/package identity and signer/version policy; the Host Authority must not accept client-supplied path strings as the trust anchor.

### Compatibility / scope limit

ProcessImageFileMapping remains NT information class 44, not a public Win32 compatibility contract. Microsoft warns that NtQueryInformationProcess may change or disappear. The call stays dynamically resolved and fail-closed. Run #49993351887 is hosted Windows Server 2025 evidence only; target Windows 11 build 22631 still needs a local compatibility qualification.

The fixture remains the signed PowerShell 7 runner executable, not a Cormia broker. Revocation checks remain disabled/cache-only; timestamp/expiry, trusted UTC, signer rotation/compromise/recovery, signed release/update manifest, anti-downgrade persistence, package identity/MSIX integrity, installer/updater, actual Host Authority service/DACL, operator enrollment and consent remain unqualified.

**Status:** exact process-image file-object identity, hard-link alias semantics and distinct-copy rejection are demonstrated on hosted Windows. Package-trust provider remains candidate-only; ProductionEligible=false; Host Authority operator roles remain unavailable; preflight remains BLOCKED; PA-04 v0.2 NOT ADOPTED and active v0.1 unchanged.


## 20. Target-host compatibility probe — GUI package prepared; Windows 11 22631 execution pending (17 December 2026)

A minimal local Windows Forms probe is now included under tests/qualification/pa04-process-image-host-probe/. It is designed to answer the compatibility question on the actual Cormia host without installing a service, driver, broker, certificate, key or SDK.

### Hosted CI evidence

[Run #49995647157](https://github.com/LiberoNuvola/Cormia/actions/runs/49995647157) and the final packaged run [#49996008440](https://github.com/LiberoNuvola/Cormia/actions/runs/49996008440) both completed **SUCCESS** on Windows Server 2022 and Windows Server 2025.

The probe ran under Windows PowerShell and reported:
- Server 2022 runner, OS build 20348: NtQueryInformationProcess export available; class 44 positive result 0x00000000; byte-identical copy has a distinct FILE_ID_INFO and returns 0xC0000001; RESULT PASS.
- Server 2025 runner, OS build 26100: the same positive and negative results; RESULT PASS.

This supplements the primary signed-process/pipe integration [run #49993351887](https://github.com/LiberoNuvola/Cormia/actions/runs/49993351887), which separately proved hard-link alias acceptance for the same file object and rejection of a byte-identical copy with a distinct file object.

### Local GUI utility

The latest workflow uploaded artifact Cormia-PA04-Windows-Host-Probe-windows-2025 (artifact ID 17089467464, expires 24 December 2026). It contains only:
- README.md;
- Run-PA04ProcessImageMappingHostProbe.cmd;
- Test-PA04ProcessImageMappingHost.ps1.

The launcher opens the Windows Forms probe without showing a terminal window. It uses Windows PowerShell already present in Windows 10/11 and Add-Type to compile the small native interop helper; it does not require the .NET 10 SDK. The script opens the current PowerShell process image, checks class 44 positive, creates a byte-identical copy in a per-user temporary directory on the same volume, expects that copy to be rejected, then deletes the temporary directory. It does not create a hard link to a protected Windows system executable; that alias case remains separately proven in hosted CI.

The exact local package provided to the operator has SHA-256:

`4909eb8bb7137ace9371e29f0fa2d06739b79eba78195068aed7235d92c36a8c`

### Critical status distinction

**Windows 11 build 22631 has not yet been executed.** The two CI runners are Server 2022/2025, not the user's desktop OS. The local GUI probe is prepared and delivered, but no result may be inferred until it is run on the target PC and its report is reviewed.

A PASS on build 22631 would demonstrate only that this OS build exposes class 44 and returns the expected positive/negative semantics for the current PowerShell image. It would not authorize a Cormia broker or qualify a production provider. A BLOCKED result means the unpackaged Win32 option cannot rely on class 44 on that host without a reviewed alternative (for example a package-identity/integrity design).

Production gates still open: real Cormia package/publisher/version policy, WinTrust revocation/time/timestamp/rotation, authenticated release/update chain and anti-downgrade continuity, protected installation root and measured DACL, actual Host Authority service identity, enrollment, consent UI/receipt and end-to-end composition. ProductionEligible=false; Host Authority operator roles unavailable; preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 unchanged.


## 21. Signed C# pipe-client fixture — CI provisioning and trust-store blocker (17 December 2026)

The PE client fixture change is recorded in [commit c482316](https://github.com/LiberoNuvola/Cormia/commit/c482316d4f836b94ade30c259fb16a7fca9c148d). Its goal is an end-to-end live Named Pipe test in which the verifier reads the PID from the server pipe handle, retains the process handle, opens the process image and passes the same file handle to WinVerifyTrust, checking signer SHA-256, product/version and process-image file-object identity, then retains handles through ACK and process exit.

The first run [#49985480683](https://github.com/LiberoNuvola/Cormia/actions/runs/49985480683) was cancelled before certificate provisioning produced output. Diagnostic commit [e23408c](https://github.com/LiberoNuvola/Cormia/commit/e23408cc4f36a40af2628c36fe56915b90341006) isolated certificate creation in a child process with a 30-second timeout. The follow-up established that `New-SelfSignedCertificate` succeeds in approximately 1.4–2.2 seconds and the certificate is visible in `Cert:\CurrentUser\My`; this was not the underlying blocker.

The next diagnostic [run #50125700820](https://github.com/LiberoNuvola/Cormia/actions/runs/50125700820) exposed `Import-Certificate` failing on the hosted non-interactive runner with `UI is not allowed in this operation` while importing into `CurrentUser\Root`. It never reached fixture compilation or SignTool.

A subsequent candidate [commit 2eb9f4f](https://github.com/LiberoNuvola/Cormia/commit/2eb9f4f4dd001e2ef33e9943247aa31fd3cbe475) replaced that cmdlet with .NET `X509Store` using `StoreLocation.CurrentUser`. Run [#50125949643](https://github.com/LiberoNuvola/Cormia/actions/runs/50125949643) completed FAIL: after certificate creation, DER load and the `CurrentUser\My` check, `X509Store.Open(CurrentUser\Root, ReadWrite)` remained blocked until the runtime step's three-minute timeout. Root and TrustedPublisher imports did not complete; SignTool, WinVerifyTrust and the live Named Pipe/client assertions were not reached.

This failure is evidence about the hosted runner's non-interactive user-store access path, not evidence that Authenticode or ProcessImageFileMapping failed. The CryptoAPI alternative was investigated but deliberately not committed because its interop and store-scope semantics have not been independently validated. Do not silently drop the Root trust anchor or weaken WinTrust merely to make the fixture proceed.

### Next bounded investigation

1. Build a minimal isolated CryptoAPI probe for `CertOpenStore` / `CertAddEncodedCertificateToStore` with `CERT_SYSTEM_STORE_CURRENT_USER`, `CERT_STORE_OPEN_EXISTING_FLAG`, no UI, explicit timeouts and postcondition read-back by exact thumbprint.
2. Prove cleanup removes only the generated certificate from the same three CurrentUser stores; no LocalMachine store access.
3. Keep the signer pin, embedded signature verification, exact product/version, tampered negative, process-handle/image binding, class-44 check, ACK and process-exit assertion unchanged.
4. Only after the trust-store probe passes, rerun the full signed C# client integration.

Status remains candidate-only: `ProductionEligible=false`; operator identity and consent unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. Revocation, trusted time, timestamp, signer rotation/compromise/recovery, signed release/update chain, actual installed broker identity, DACL, enrollment and consent remain open.


## 22. C# PE client — peer-trust store succeeds, standard Authenticode remains blocked (17 December 2026)

The hosted runner's inability to import a self-signed leaf into `CurrentUser\Root` was isolated from the other certificate stores. The investigation did not write to `LocalMachine` and did not modify the WinTrust policy.

### Exact evidence

- [Run #50137652783](https://github.com/LiberoNuvola/Cormia/actions/runs/50137652783): CryptoAPI could open the physical CurrentUser Registry store, but `CertAddEncodedCertificateToStore` into `CurrentUser\Root` stalled. Cleanup/read-back confirmed the temporary thumbprint was absent.
- [Run #50138044757](https://github.com/LiberoNuvola/Cormia/actions/runs/50138044757): the physical CurrentUser store opened; the Add call again stalled. This separated provider/store opening from the blocked write.
- [Run #50138443703](https://github.com/LiberoNuvola/Cormia/actions/runs/50138443703): `certutil -user -f -addstore Root` stopped after `Signature matches Public Key`; cleanup by exact thumbprint succeeded. The root store remained unchanged.
- [Run #50138834078](https://github.com/LiberoNuvola/Cormia/actions/runs/50138834078): importing the disposable signer into `CurrentUser\TrustedPeople` and `CurrentUser\TrustedPublisher` succeeded, and both stores returned the exact thumbprint. The C# fixture compiled with zero warnings/errors and SignTool successfully applied an embedded signature. `Get-AuthenticodeSignature` reported `UnknownError`: "A certificate chain processed, but terminated in a root certificate which is not trusted by the trust provider." This demonstrates that per-user peer/publisher stores are not a replacement for a trusted root under the standard Authenticode policy.
- [Run #50139191090](https://github.com/LiberoNuvola/Cormia/actions/runs/50139191090): after making the Authenticode status diagnostic non-short-circuiting, the native same-handle verifier returned the precise result `0x800B0109` (`CERT_E_UNTRUSTEDROOT`). The temporary TrustedPeople/TrustedPublisher entries were removed and read back as absent.
- [Run #50139461384](https://github.com/LiberoNuvola/Cormia/actions/runs/50139461384): the C# verifier harness was corrected to launch the PE fixture using its actual `--pipe-client <pipeName>` contract rather than obsolete PowerShell `-File` arguments. The runner again reached the native verifier, which rejected the signed fixture with `0x800B0109`. The process/pipe stage did not run because the fail-closed file trust gate correctly stops first.

### What is and is not qualified

The CI evidence now establishes that:
- ephemeral certificate creation and `CurrentUser\My` provisioning work;
- `TrustedPeople` and `TrustedPublisher` add/read-back/delete work for the exact ephemeral thumbprint;
- the C# PE client builds cleanly and receives an embedded SignTool signature;
- standard `WinVerifyTrust` does **not** trust that leaf when the chain terminates at an untrusted root, even with peer/publisher store entries;
- the native verifier rejects the image before the Named Pipe client is launched.

It does **not** establish the C# client process-to-image binding, ACK/exit lease or a trusted C# broker process. The previous PowerShell 7 process fixture evidence remains a separate result and must not be conflated with this C# executable. No alternate trust flags, custom trust provider, root-store bypass, registry write or LocalMachine import was used.

### Next admissible route

The hosted non-interactive runner cannot provide the self-signed leaf's Root trust anchor through the tested user-store APIs. The next valid route is an explicitly controlled Windows qualification environment that can perform the trust-anchor ceremony and cleanup under an interactive per-user profile, or a separately approved test certificate chain already anchored in that environment. Do not silently relax the standard Authenticode action, accept `TrustedPeople` as equivalent to Root, or claim the integrated C# process gate is green.

**Status unchanged:** package-trust provider candidate-only; `ProductionEligible=false`; operator identity and consent unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. Revocation, trusted time, timestamp, signer rotation/compromise/recovery, signed release/update chain, protected installation root, actual installed broker identity, DACL, enrollment and consent remain open.


## 23. Temporary certificate cleanup read-back — all three CurrentUser stores (17 December 2026)

[Run #50140171432](https://github.com/LiberoNuvola/Cormia/actions/runs/50140171432), code commit [476798d](https://github.com/LiberoNuvola/Cormia/commit/476798d5e90b398faa0b7dd4135fc64733fff0a2), adds an explicit post-removal check for the certificate in `Cert:\CurrentUser\My`, in addition to the existing certutil thumbprint deletion/read-back for `TrustedPeople` and `TrustedPublisher`.

Observed cleanup output:
- `CERTIFICATE_STORE_REMOVE=PASS;STORE=TrustedPeople` after read-back `CRYPT_E_NOT_FOUND`;
- `CERTIFICATE_STORE_REMOVE=PASS;STORE=TrustedPublisher` after read-back `CRYPT_E_NOT_FOUND`;
- `CERTIFICATE_STORE_REMOVE=PASS;STORE=My` after `Test-Path` confirmed the thumbprint entry was absent.

The workflow remains **FAIL by design of the unchanged trust gate**: native WinVerifyTrust returns `0x800B0109 CERT_E_UNTRUSTEDROOT` before the C# Named Pipe process is launched. The additional cleanup assertion does not change or relax Authenticode verification. It closes the outstanding fixture-hygiene read-back for all three per-user stores.

Status remains candidate-only; `ProductionEligible=false`; operator identity/consent unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active v0.1 schema/resolver unchanged.


## 24. C# PE peer/image transport-only qualification — hosted Windows matrix PASS (18 December 2026)

A separate transport-only workflow now qualifies the **native C# Named Pipe client** without modifying the integrated Authenticode test or provisioning a test certificate. The dedicated workflow is [PA-04 C# Peer Image Transport-Only Qualification](https://github.com/LiberoNuvola/Cormia/actions/workflows/pa04-csharp-peer-image.yml); its successful [run #50219460699](https://github.com/LiberoNuvola/Cormia/actions/runs/50219460699) completed on both hosted matrix images:

- Windows Server 2022, build 20348;
- Windows Server 2025, build 26100.

The .NET SDK was pinned to 10.0.405. The unsigned C# pipe-client fixture and the standalone C# qualification harness both built with zero warnings and zero errors on both runners.

### Observed assertions — both matrix jobs PASS

1. The native C# executable connected to the Named Pipe and sent the expected request frame.
2. The PID obtained from the server's actual pipe handle matched the launched C# process; the deliberately mismatched expected PID was not accepted.
3. An OS process handle was retained for the pipe-derived PID, and the image path queried through that handle matched the C# client executable.
4. ProcessImageFileMapping information class 44 accepted the open file object for the exact C# process image.
5. A hard-link alias to that same file object was accepted.
6. A byte-identical copy backed by a distinct file object was rejected.
7. The ACK was delivered and the retained process handle observed the exact C# client's exit.

The fixture uses the same explicit read/attributes/execute/synchronize access mask as the existing rooted verifier. Its hard-link and copy fixtures live beside the built executable so that the hard-link is created on the same volume. The NT class is still dynamically resolved and fail-closed.

### Strict qualification boundary

The job prints **NOT RUN: Authenticode, WinVerifyTrust, publisher pin, package identity and version policy** and **RESULT: CSHARP_PEER_IMAGE_TRANSPORT_ONLY_PASS**. The client PE is intentionally unsigned. This result proves only the C# transport/process/image-file-object path on hosted Server 2022/2025. It is **not** a signed-broker test, Authenticode trust result, package authorization, installed broker identity, Host Authority service/DACL qualification, operator enrollment or consent.

The integrated signed-C# workflow remains a separate fail-closed gate: [run #50140396591](https://github.com/LiberoNuvola/Cormia/actions/runs/50140396591) stops before the C# process is launched because standard same-handle WinVerifyTrust returns **0x800B0109 CERT_E_UNTRUSTEDROOT**. The per-user Root trust-anchor import problem on the hosted non-interactive runner remains unresolved. No WinTrust flag/policy was weakened and no LocalMachine store was touched.

Target Windows 11 build 22631 compatibility remains pending; hosted Server results do not replace the target-host GUI probe. Signer revocation/time/timestamp/rotation/recovery, signed release/update provenance, package identity and anti-downgrade policy, install root/DACL, actual Host Authority service, enrollment and consent remain open.

**Status unchanged:** ProductionEligible=false; host.operator.identity and host.operator.consent unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. No broker, service, DACL, key, pin, enrollment, mandate or consent receipt was activated.


## 25. Target Windows 11 build 22631 — local ProcessImageFileMapping compatibility PASS (18 December 2026)

The target-PC GUI/source-only host probe was downloaded from the original hosted qualification artifact produced by [workflow run #49996008440](https://github.com/LiberoNuvola/Cormia/actions/runs/49996008440). Before execution, the ZIP SHA-256 was verified against the artifact digest:

`4909eb8bb7137ace9371e29f0fa2d06739b79eba78195068aed7235d92c36a8c`.

The probe ran directly on the connected target PC, **DESKTOP-SK3NLLD**, and reported:

- OS: Microsoft Windows 11 Home;
- version: 10.0.22631.0; build: **22631**;
- process architecture: 64-bit;
- `NtQueryInformationProcess` export: available;
- information class 44: `ProcessImageFileMapping`;
- positive check for the current `powershell.exe` process and its own open executable handle: **`0x00000000`**;
- byte-identical copied executable: distinct `FILE_ID_INFO`, rejected by class 44 with **`0xC0000001` (`STATUS_UNSUCCESSFUL`)**;
- final probe result: **PASS**.

The remote execution used the probe's non-interactive mode, not the GUI, but exercised the same compiled native C# probe logic. The temporary artifact ZIP, extracted probe folder and per-user scratch directory were checked after completion: all absent; zero `Cormia-PA04-HostProbe-*` directories remained.

This closes the previously pending target Windows 11 build 22631 OS-compatibility check for class 44. It demonstrates only that the NT export and positive/negative file-object mapping behavior work on this host. It does **not** close Authenticode trust, signer/publisher identity, the integrated signed C# client, broker package verification, service identity, DACL, enrollment or consent.

The separate hosted C# transport-only matrix remains [run #50219460699](https://github.com/LiberoNuvola/Cormia/actions/runs/50219460699), PASS on Server 2022 and 2025. The integrated trust workflow remains independently blocked at `0x800B0109 CERT_E_UNTRUSTEDROOT`; do not combine the OS-compatibility PASS with an Authenticode PASS.

**Status unchanged:** `ProductionEligible=false`; `host.operator.identity` and `host.operator.consent` unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. No service, DACL, certificate, key, pin, enrollment, mandate or consent receipt was activated.


## 26. Local probe launcher documentation corrected and package republished (18 December 2026)

Inspection of the source-only host probe ZIP exposed a documentation-only filename mismatch: README instructed the user to double-click `Run-PA04-ProcessImageMappingHostProbe.cmd`, while the actual packaged launcher is `Run-PA04ProcessImageMappingHostProbe.cmd`. The repository README was corrected in [commit 0a570d8](https://github.com/LiberoNuvola/Cormia/commit/0a570d8a503435e635df3fc2f706cfdefe0e45d6); launcher and probe source were unchanged.

The correction triggered [host-probe workflow run #50221172223](https://github.com/LiberoNuvola/Cormia/actions/runs/50221172223), which completed SUCCESS on Windows Server 2022 and 2025: native class-44 positive/negative check, package creation and artifact upload all passed on both jobs.

The newly published artifacts were verified:
- Windows Server 2025 artifact ID `17193625237`;
- Windows Server 2022 artifact ID `17193247062`;
- both contain exactly `README.md`, `Run-PA04ProcessImageMappingHostProbe.cmd` and `Test-PA04ProcessImageMappingHost.ps1`;
- both share SHA-256 `2d72995008dd93fcbd963f1607b8ed03daa534237f9cba44829a3a36029bbe94`;
- seven-day retention, expiration 25 December 2026.

This correction fixes the double-click instruction for future manual runs. The target Windows 11 build 22631 compatibility result is already PASS in section 25; no local re-run was necessary. No runtime, trust policy, service, DACL or persistent host state changed. ProductionEligible=false; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged.


## 27. Local CurrentUser Root trust-anchor attempt — bounded timeout and exact cleanup PASS (18 December 2026)

A local opt-in route was added to the existing qualification script in [commit d08f333](https://github.com/LiberoNuvola/Cormia/commit/d08f333aece067e021826e3e008019d40c811d93): `-InstallEphemeralCurrentUserRootTrust`. The switch is **off by default** and is not passed by the hosted workflow. When explicitly selected, it attempts to add only that run's self-signed Code Signing fixture to `CurrentUser\Root` using a 15-second bounded operation; the cleanup list then includes Root and requires an absence read-back. The existing hosted workflow contract remains unchanged.

### Target-host attempt

The test was run on **DESKTOP-SK3NLLD**, Windows 11 Home build 22631, using temporary PowerShell 7.7.1 and .NET SDK 10.0.405. Both toolchain packages were placed in a temporary directory; PowerShell archive SHA-256 matched the GitHub release digest, and the .NET installer reported SDK 10.0.405. The native verification harness built with **0 warnings and 0 errors**.

A single ephemeral certificate was created in CurrentUser\My; exact-thumbprint add/read-back succeeded in CurrentUser\TrustedPeople and CurrentUser\TrustedPublisher. The subsequent `certutil -user -f -addstore Root` operation did not exit within 15 seconds. Its child process was terminated by the bounded runner. The qualification therefore stopped before fixture signing, WinVerifyTrust and the C# Named Pipe client. This local result is classified as **ROOT_STORE_IMPORT_TIMEOUT**, not as a WinVerifyTrust result.

Certificate thumbprint: `5F11DA8A90D0BD343F594D84BF78AC80A6AD13EA`.

### Cleanup evidence

The mandatory cleanup completed:
- CurrentUser\Root: delete by exact thumbprint; read-back **ABSENT / CRYPT_E_NOT_FOUND**; cleanup PASS.
- CurrentUser\TrustedPeople: delete by exact thumbprint; read-back **ABSENT / CRYPT_E_NOT_FOUND**; cleanup PASS.
- CurrentUser\TrustedPublisher: delete by exact thumbprint; read-back **ABSENT / CRYPT_E_NOT_FOUND**; cleanup PASS.
- CurrentUser\My: removal PASS.
- Qualification scratch directory: removal PASS.

No LocalMachine store was accessed. The attempted root certificate is not left trusted by this test.

### Hosted replay and strict boundary

The push-triggered default workflow [run #50222443537](https://github.com/LiberoNuvola/Cormia/actions/runs/50222443537) confirms that the new switch is not active in CI: it emits `AUTHENTICODE_ROOT_TRUST_OPT_IN: disabled`, then fails closed at standard same-handle WinVerifyTrust with `0x800B0109 CERT_E_UNTRUSTEDROOT`. Cleanup read-back passes for TrustedPeople, TrustedPublisher and My. The native harness build and pinned SDK check pass.

The next valid route is an explicitly interactive, per-user CurrentUser\Root trust ceremony with visible user confirmation and exact post-test deletion/read-back, or a separately approved test signer chain already anchored in that user store. The headless `certutil -addstore` operation is not sufficient on this host. Do not retry with LocalMachine, direct registry edits, relaxed WinTrust flags, custom trust actions or peer-store substitution.

**Status unchanged:** `ProductionEligible=false`; operator identity and consent unavailable; Host Authority preflight BLOCKED; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. No broker, service, DACL, key, pin, enrollment, mandate or consent receipt was activated.

## 18 dicembre 2026 — PA-04: tentativo interattivo Root, destinazione CA errata e cleanup per thumbprint

La prima cerimonia sul PC DESKTOP-SK3NLLD ha creato il signer effimero `F1F82406899A4E37745E8B11FE21966E7FC12CAB` con chiave privata in `CurrentUser\My`; l'import GUI è comparso in `CurrentUser\CA`, non in `CurrentUser\Root`. Il gate non è stato eseguito. Il helper ha poi raggiunto il timeout e ha rimosso la copia da `My` e i file temporanei. La copia errata in `CA` è stata eliminata con `certutil -user -delstore CA <thumbprint>`; il read-back `certutil -user -store CA <thumbprint>` ha restituito `NTE_NOT_FOUND`. `Root` è rimasto assente. Nessun `LocalMachine` store è stato consultato o modificato.

La scoperta ha evidenziato una lacuna di cleanup per lo store CA. Nel branch di lavoro `work/reconcile-exp-generalization-20261212`, il qualification script ora include `CA` nella rimozione esatta per thumbprint e nel read-back: commit `a6bd4868ecb60a1ca304448abf5760ec0534a286`. Il helper interattivo ora include `CurrentUser\CA` nel cleanup in caso di timeout: commit `1e5775b0a2b043c9588716174557d246cb208761`. Il parser PowerShell 5.1 sul PC target ha restituito `POWERSHELL_PARSE=PASS` per il helper aggiornato.

Secondo tentativo in corso: certificato effimero nuovo `7102FC4C783C6290E8DA69219A8D837FC8EC394D`, file pubblico SHA-256 `EF8F8043D43F2805EA3DC152FA9B1247ECBA55B10D5F04EF0BEC48D092ED47F6`; chiave privata in `CurrentUser\My`, finestra del certificato aperta e helper in attesa dell'esatto DER in `CurrentUser\Root`. Non eseguire il test integrato finché il read-back Root non passa. Nessuna prova Authenticode/WinVerifyTrust o Named Pipe è stata eseguita in questo tentativo.

La CI hosted resta invariata e fail-closed; i nuovi switch restano esplicitamente fuori dal workflow. `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` e `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati. Nessun servizio, DACL, key, pin, enrollment, mandate o consent receipt attivato.

## 18 dicembre 2026 — PA-04: importazione arrivata dopo il timeout helper e nuovo tentativo esteso

Il terzo tentativo aveva creato il signer effimero `C68010D0883CA89D686F23F1ED130A617C6CAF5B` e atteso per 300 secondi. Quando è arrivata la conferma dell'utente, il helper era già terminato con timeout e aveva rimosso la chiave privata da `CurrentUser\\My` e il file CER. È stato comunque rilevato in `CurrentUser\\Root` il certificato esatto con subject `CN=Cormia PA-04 Ephemeral Broker Fixture`, thumbprint corrispondente e SHA-256 DER `A5EEBC2D6B5D48E48412C163F8A520F4C9A9F4AD6475DB65A5C89EBB1B045DF7`. Questo conferma che l'import GUI era riuscito, ma la chiave privata non era più disponibile: il test di firma non poteva essere eseguito.

L'ancora pubblica residua è stata rimossa con `certutil -user -f -delstore Root <thumbprint>`; read-back `NTE_NOT_FOUND`. Verifica finale del thumbprint in `CurrentUser\\Root`, `CA`, `TrustedPeople`, `TrustedPublisher`, `My`: zero match. Nessuna modifica a `LocalMachine`.

Nuovo helper avviato con timeout di 600 secondi, per evitare una nuova race tra conferma GUI e cleanup automatico. Certificato corrente `F6CB56EFD26387882E5F7F4AD91519D53AA4CA91`, SHA-256 DER `B03221A0F773A1F9B1E937674B92B0F347A8A86C9F2355CD8997900C105FD1F6`; attesa interattiva in corso. Non avviare il test finché helper e read-back `CurrentUser\\Root` non attestano PASS.

La correzione del test reparse-point è presente nel commit `4dff9566757fe35045063838003eabb408054e74`; lo script PowerShell aggiornato ha superato il parse test e il verifier C# si è compilato con zero warning/errori. La run precedente aveva ottenuto Authenticode `Valid`, pin signer e controlli negativi PASS, ma si era fermata sul gate reparse (`0xC0000034`) prima del Named Pipe. La rimozione Root era andata in timeout a 15 secondi; una cancellazione successiva e bounded ha avuto successo e read-back `NTE_NOT_FOUND`. Lo script di cleanup è stato portato a 60 secondi per Root nel commit `ac8cad3bd68267daf2a561ae5cdfa0bd119c62b9`.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` e `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: reparse fixture corretto con junction NTFS

Il test integrato sul PC ha dimostrato: Authenticode `Valid`; signer pin, prodotto/versione e controlli negativi (unsigned, tampered, signer mismatch, version floor, product mismatch) PASS; rooted open con stesso FILE_ID_INFO e WinVerifyTrust sul medesimo handle PASS. Il test si è fermato prima del Named Pipe perché il fixture symlink non era valido sul target: `CreateSymbolicLinkW` ritornava un risultato incoerente con l'assenza del path, e `File.GetAttributes(alias)` sollevava `FileNotFoundException`. Probe separata sul PC ha confermato che `Directory.Exists(alias)` e il target file erano false, dunque non si poteva classificare come rifiuto del verifier.

La probe separata ha verificato una junction NTFS creata con `cmd.exe /c mklink /J`: exit 0, `Directory.Exists(alias)=true`, file target raggiungibile, attributi `Directory, ReparsePoint`. Il qualification fixture è stato modificato per usare questa junction e verificare esplicitamente attributo ReparsePoint e raggiungibilità del target; l'assertion accetta soltanto `BROKER_ROOTED_PATH_REPARSE_REJECTED`, non errori generici. Commit: `2f73b30912d562a339d2dd32dfb75deb0c8f29ba`. Build locale .NET 10.0.405: zero warning/errori.

Cleanup certificato del run precedente: `Root`, `CA`, `TrustedPeople`, `TrustedPublisher`, `My` tutti read-back ABSENT; directory temporanea della qualification rimossa. Nuovo certificato effimero creato per il rerun: `FC5579396ADB8AFFDF776B63A413FF9D0F252E33`, SHA-256 DER `DB7005BD2841E6E5FB841910EBC90EDAB221247838C39FF091F003882CC54940`; helper in attesa dell'installazione interattiva in CurrentUser Root con timeout 600 secondi. Nessun test integrato ancora eseguito con il nuovo fixture.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` e `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: corretta invocazione cmd.exe per il fixture junction

La prima implementazione del fixture junction usava `ProcessStartInfo.ArgumentList` con virgolette incorporate nel testo `/c`. Poiché `cmd.exe` non interpreta backslash-escaped quote come il runtime C, `mklink /J` falliva con sintassi non valida. La correzione rimuove le virgolette interne, richiede percorsi temporanei senza whitespace per questa fixture isolata e lascia a `ArgumentList` l'escaping del singolo argomento. Una probe eseguita con lo stesso runtime PowerShell 7.7.1/.NET e lo stesso `ArgumentList` ha verificato exit 0, junction esistente, target leggibile e attributi `Directory, ReparsePoint`: `JUNCTION_LAUNCHER_PROBE=PASS`.

Il verifier è aggiornato nel commit `b7d9a7af41dba4ff5dd33c1125068178b8fb255f` e ricompilato sul PC con .NET SDK 10.0.405, zero warning ed errori. Il signer del run precedente `FC5579396ADB8AFFDF776B63A413FF9D0F252E33` è stato rimosso per thumbprint da Root, CA, TrustedPeople, TrustedPublisher e My, con read-back ABSENT; directory temporanea di qualifica rimossa. Serve un nuovo signer effimero per rilanciare il test integrato; nessun rerun firmato è ancora avvenuto con l'ultima correzione.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: helper interattivo scaduto, ancora pubblica residua

Il tentativo successivo ha creato il certificato effimero `A5FB480518A4C7ABF1918514CA5C2AD069D87730`, DER SHA-256 `67FB96F48DC18C9D30C55F95F93E365696C52FB50B28DC5641E50893A332B3A1`. Il helper è scaduto dopo 600 secondi: la conferma GUI è arrivata dopo il timeout. Il read-back mostra che l'import in `CurrentUser\\Root` è riuscito con subject corretto, thumbprint esatto e DER hash corrispondente; tuttavia il helper aveva già eliminato `CurrentUser\\My` (chiave privata) e il file CER. Non è stato quindi possibile eseguire il test firmato.

La cancellazione automatica della sola ancora Root è rimasta bloccata sia via `certutil -user -f -delstore Root` sia tramite le API X509Store/PowerShell provider. I processi di cleanup avviati da questa sessione sono stati interrotti senza toccare altri processi; il read-back finale conferma una voce residua in `CurrentUser\\Root`. Stato attuale: `ROOT_STORE_CLEANUP_BLOCKED`; non dichiarare cleanup completo. È richiesto un intervento GUI mirato con `certmgr.msc` sullo store Current User, rimuovendo soltanto il certificato con thumbprint sopra; non toccare altri certificati né `LocalMachine`.

Per impedire una nuova race, il helper è stato aggiornato nel commit `96b681c04edb5208e32e02cc6a1d3429ef3f8416`: timeout massimo/default 3600 secondi e validità del signer effimero quattro ore. Il nuovo fixture junction è già corretto e compilato (commit `b7d9a7af41dba4ff5dd33c1125068178b8fb255f`); la probe della junction con il medesimo `ArgumentList` è PASS. Nessun ulteriore import o test integrato è stato avviato. L'ultima prova firmata aveva Authenticode, signer pin, product/version, controlli negativi, rooted open e WinVerifyTrust PASS; il gate reparse era fallito a causa del quoting del launcher, poi corretto e verificato separatamente. Named Pipe non ancora eseguito.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` e `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: rimozione GUI verificata e nuovo helper esteso

L'utente ha eliminato dalla GUI `certmgr.msc` il certificato `Cormia PA-04 Ephemeral Broker Fixture` identificato dal thumbprint `A5FB480518A4C7ABF1918514CA5C2AD069D87730`. Read-back PowerShell sui cinque store `CurrentUser\\Root`, `CA`, `TrustedPeople`, `TrustedPublisher`, `My`: zero match. La rimozione è quindi effettivamente verificata; nessun altro certificato è stato modificato.

Il helper è stato aggiornato nel commit `ca4736f17ec14e3cce7898faa28849232f668c76`: il cleanup per thumbprint copre tutti i cinque store utente e la sintassi del path `CurrentUser\\CA` è normalizzata. La cerimonia usa `-TimeoutSeconds 3600`; parser Windows PowerShell 5.1 sul PC: `UPDATED_HELPER_PARSE=PASS`.

Nuovo signer effimero già creato e finestra Windows aperta: thumbprint `F3C940774EDEC7967811011D318CA74F98C7D791`, DER SHA-256 `00FE34102BCDC084E69B2DC024056367E6A3C22680E494D8A9B1945DBCA47DD1`, scadenza `2026-12-18T10:19:28+01:00`. La chiave privata rimane in `CurrentUser\\My`; helper attende l'import esatto in `CurrentUser\\Root`. Non eseguire il test integrato prima del read-back Root e private key PASS.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: root cause del timeout Named Pipe e isolamento obj per progetto

Il run con signer `F3C940774EDEC7967811011D318CA74F98C7D791` ha superato Authenticode `Valid`, signer pin, product/version, controlli negativi, rooted open, FILE_ID_INFO, WinVerifyTrust sul medesimo handle e il test reparse con junction NTFS: fixture validata e rifiuto `BROKER_ROOTED_PATH_REPARSE_REJECTED` in entrambe le verifiche. Si è poi fermato all'ingresso del Named Pipe con `TimeoutException` prima dell'output hard-link.

La root cause è stata individuata nella collisione degli intermedi: `BrokerPackageTrust.csproj` e `BrokerFixture.Approved.csproj`, collocati nella stessa directory, condividevano `obj`/stato NuGet e l'apphost risultante del fixture era byte-identico al verifier. Il client apphost cercava quindi `Cormia.BrokerPackageTrust.Qualification.dll`, inesistente nella directory del fixture; il child terminava con `0x80008096` e il server aspettava una connessione che non sarebbe arrivata. La correzione aggiunge `Directory.Build.props` con `BaseIntermediateOutputPath=obj/$(MSBuildProjectName)/`, commit `66708217ce29dbee6abb6cfd061f3fdc6149ba0b`. Build clean: directory `obj/BrokerPackageTrust` e `obj/BrokerFixture.Approved` distinte, 0 warning/errori; apphost fixture hash distinto da verifier; `FileVersionInfo.ProductName=Cormia Broker Trust Fixture`, versione `1.2.0.0`. Probe separata del Named Pipe ha completato connect, request byte `0x5A`, ACK `0xA5`, client exit 0: `PIPE_ROUNDTRIP=PASS`.

Il signer F3C9 è stato rimosso e read-back assente da Root, CA, TrustedPeople, TrustedPublisher e My. Nuovo signer interattivo per rerun: `1818F3663BCD69732C2069D722998A76C9FFF662`, DER SHA-256 `126F53E4124BA6B8B77B12E37BCC801B0C48712151A54BE299E0D98537D3C179`, scadenza `2026-12-18T10:24:12+01:00`; helper con timeout di 3600 secondi in attesa dell'import esatto in CurrentUser Root.

Invarianti non cambiate: `ProductionEligible=false`; Host Authority preflight BLOCKED; operator identity/consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati.

## 18 dicembre 2026 — PA-04: qualifica integrata locale PASS e cleanup completo

Il rerun integrato sul PC Windows 11 target è terminato con exit code 0 usando il signer temporaneo 1818F3663BCD69732C2069D722998A76C9FFF662 (DER SHA-256 126F53E4124BA6B8B77B12E37BCC801B0C48712151A54BE299E0D98537D3C179). Read-back prima della prova: DER identico tra CER, CurrentUser Root e CurrentUser My; chiave privata presente in My. SignTool ha firmato il fixture; Get-AuthenticodeSignature = Valid; prodotto Cormia Broker Trust Fixture, versione 1.2.0.0.

Controlli nativi tutti PASS:
- firma valida, signer SHA-256 pin, ProductName/FileVersion letti dallo stesso PE stream;
- rifiuto di signer pin errato, binario unsigned, alterazione post-firma, version floor non soddisfatto e product identity errata;
- NtCreateFile relativo a directory handle, FILE_ID_INFO identico all'apertura ordinaria e WinVerifyTrust sul medesimo handle;
- fixture junction NTFS verificato come Directory, ReparsePoint, target raggiungibile; entrambi i percorsi verifier e rooted-open rifiutano con BROKER_ROOTED_PATH_REPARSE_REJECTED;
- Named Pipe reale: PID ricavato dal pipe e confrontato, processo mantenuto tramite handle, path immagine e firma dello stesso file handle verificati; PID e image path errati rifiutati;
- hard link accettato come stesso FILE_ID/SectionObjectPointer; copia byte-identica con file object diverso rifiutata; child riceve ACK e termina; retained process handle osserva l'exit.
Risultato finale: PA04_SIGNED_PACKAGE_AND_NAMED_PIPE_TEST_EXIT=0.

Root cause e correzione del precedente timeout Named Pipe: i due progetti C# nella stessa cartella condividevano obj e quindi l'apphost del fixture era quello del verifier. Directory.Build.props ora isola obj/$(MSBuildProjectName)/ (commit 66708217ce29dbee6abb6cfd061f3fdc6149ba0b); rebuild pulito ha prodotto apphost distinti. La probe Named Pipe isolata aveva già superato request 0x5A, ACK 0xA5 ed exit 0.

Cleanup verificato due volte: il test ha riportato CERTUTIL_STORE_READBACK=ABSENT per Root, CA, TrustedPeople e TrustedPublisher e CERTIFICATE_STORE_REMOVE=PASS per My. Read-back indipendente finale: zero match del thumbprint in tutti e cinque gli store CurrentUser. Rimosse la cartella di qualifica, CER e cartella helper, script helper, script probe junction e bundle temporaneo completo contenente SDK .NET 10.0.405 e PowerShell 7.7.1 portatili: PA04_TEMPORARY_ARTIFACT_CLEANUP=PASS; nessun certificato o toolchain di prova lasciato dagli script.

Limiti e stato: è una qualifica nativa locale su Windows, con certificato Code Signing effimero autorizzato manualmente dall'utente in CurrentUser Root. Non è un PASS della CI hosted (workflow invariato e senza import interattivo), né dimostra revocation, time/rotation, policy di aggiornamento produzione o wiring del broker/Host Authority. Il log stesso riporta ProductionEligible=false.
Invarianti non cambiate: ProductionEligible=false; Host Authority preflight BLOCKED; host.operator.identity e host.operator.consent unavailable; PA-04 v0.2 NOT ADOPTED; schema/resolver v0.1 invariati; nessun servizio, DACL, enrollment, mandate o consent receipt attivato.

## 18 dicembre 2026 — CI hosted: stato di attestazione

Verifica GitHub Actions sul commit documentale finale 303b05f3beaa825c0564d28a450f0faae9d63554: nessuna run associata all'evento push o pull_request; combined commit status senza check. Pertanto la qualifica nativa locale Windows è PASS, ma la CI hosted non ha una nuova attestazione per questo commit. Non dichiarare CI hosted verde; il workflow non è stato modificato né aggirato.

## 18 dicembre 2026 — PA-04: hosted native verifier + process-image binding PASS (run #78)

GitHub Actions [run #50233104365](https://github.com/LiberoNuvola/Cormia/actions/runs/50233104365) completed SUCCESS on commit `b9e1a9d99a4ae4c8d1c67211a169f16f1a192788` (branch `work/reconcile-exp-generalization-20261212`). The pinned .NET SDK 10.0.405 and native C# verifier build passed with zero warnings/errors.

The hosted workflow no longer attempts to import a self-signed leaf into CurrentUser Root. Its dedicated `Test-CormiaBrokerPackageTrust-Hosted.ps1` verifies that the runner's existing `pwsh.exe` has standard `Get-AuthenticodeSignature` Status `Valid`, derives the runner-signing certificate fingerprint plus PE ProductName/FileVersion, and uses that already OS-trusted executable strictly as the live process fixture. The workflow logs `CERTIFICATE_STORE_MUTATION=NONE`; it does not add/remove test certificates or alter WinTrust policy.

The C# native verifier completed all file and process-image assertions:
- approved OS-signed image, exact signer pin and ProductName/FileVersion from the same open PE stream PASS;
- signer-pin mismatch, unsigned artifact, modified-after-signing artifact, version below floor and wrong product identity rejected PASS;
- root-relative NtCreateFile, FILE_ID_INFO and WinVerifyTrust on the same handle PASS;
- real directory junction verified as ReparsePoint and fail-closed rejection by both verifier paths PASS;
- live Named Pipe peer PID, retained process handle, process image path and same open file handle to WinVerifyTrust PASS;
- ProcessImageFileMapping SectionObjectPointer comparison: same-file hard link accepted and byte-identical different file object rejected PASS;
- deliberately mismatched PID and image path rejected; client ACK and process exit observed PASS.

Observed runner fixture: PowerShell 7.6.11.500, ProductName `PowerShell`, signer thumbprint `AB172913A2960A224809EE8A0C371CD47A079B72`, signer DER SHA-256 `D33927E4DDA9B91DEF9F8ED282549A49217ED8CACF54577A690963CBC5EFF3ED`; Authenticode `Valid`. `PA04_HOSTED_NATIVE_VERIFIER_EXIT=0`; `HOSTED_QUALIFICATION_BOUNDARY=OS_TRUSTED_RUNNER_PROCESS_FIXTURE;NOT_SIGNED_CSHARP_CLIENT;NOT_CORMIA_BROKER`; temporary scratch cleanup PASS.

### Strict evidence boundary

This is hosted CI evidence for the C# native verifier and live process/image/Named Pipe path using a Microsoft/OS-trusted PowerShell runner executable as the peer. It does **not** prove a signed C# process client on the hosted runner, a Cormia broker/publisher, Cormia package authorization, installed broker identity, Host Authority service/DACL, operator enrollment or consent. The local Windows 11 integrated run remains the separate evidence that the C# pipe-client PE itself can be signed with a disposable, interactively trusted CurrentUser root and pass the same integrated native checks; its signer and stores were fully cleaned afterward.

The earlier hosted attempt [run #50231869928](https://github.com/LiberoNuvola/Cormia/actions/runs/50231869928) built successfully but the default self-signed test leaf was not rooted in CurrentUser Root; standard WinVerifyTrust correctly failed with `0x800B0109 CERT_E_UNTRUSTEDROOT`. That path remains fail-closed. The new hosted path avoids the unavailable root import by using an already trusted runner image; it does not accept TrustedPeople as Root or change trust policy.

Status unchanged: `ProductionEligible=false`; Host Authority preflight BLOCKED; `host.operator.identity` and `host.operator.consent` unavailable; PA-04 v0.2 NOT ADOPTED; active schema/resolver v0.1 unchanged. No Cormia broker, service, DACL, key, pin, enrollment, mandate or consent receipt activated.
