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
