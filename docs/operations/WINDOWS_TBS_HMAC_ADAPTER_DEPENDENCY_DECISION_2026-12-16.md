# Windows TBS/HMAC adapter â€” dependency qualification decision

**Date:** 2026-12-16
**Status:** Dependency candidate reviewed; no dependency adopted; native adapter not implemented
**Related:** ADR-0009; ADR-0013; ADR-0015; Windows TPM NV Dual-Index controller candidate 2026-12-16

## 1. Decision

Use Microsoft TSS.MSR / TSS.Net as the leading implementation candidate for the authenticated TPM 2.0 command/session layer. Do not write a second TPM command marshaller or HMAC-session engine before this candidate is fully qualified.

Do not adopt the prebuilt NuGet package `Microsoft.TSS 2.1.1` automatically. The NuGet Gallery records its last update as 2019-06-03. The repository source inspected for this review is pinned at commit `52cb9f432318e8e95cdfeaf98b824ece89370744`, and the local TSS.Net project metadata reports version `20220422`. The two are not assumed to be byte-identical or interchangeable.

No package was installed and no dependency was added to Cormia.

## 2. Source-level HMAC findings

Inspected upstream files at the pinned TSS.MSR commit:

- `TSS.NET/TSS.Net/TbsDevice.cs`
- `TSS.NET/TSS.Net/Tpm2Device.cs`
- `TSS.NET/TSS.Net/Tpm2.cs`
- `TSS.NET/Samples/Hash/Program.cs`
- `TSS.NET/Samples/NV (Windows)/Program.cs`
- `TSS.NET/Samples/Authorization/Program.cs`

Relevant behavior:

- `TbsDevice` connects through Windows TBS and explicitly initializes `NeedsHMAC = false`.
- `Tpm2` uses HMAC authorization sessions when the command requests `SessionBase.Hmac`, or when its default session is used and the underlying device reports `NeedsHMAC == true`.
- The TSS.Net HMAC sample shows `StartAuthSessionEx(TpmSe.Hmac, TpmAlgId.Sha256)`.
- The NV sample demonstrates that `NvRead` / `NvWrite` accept an `AuthValue` authorization object. The service adapter must ensure these operations execute with HMAC sessions, not password sessions.
- `TbsDevice` also exposes Owner, Lockout and Endorsement authorization retrieval via `Tbsi_Get_OwnerAuth`; Cormia must never call these APIs.
- `Tpm2.RetrieveHierarchyAuthValues()` calls the hierarchy-authorization getters and is prohibited. The future adapter must not expose the `Tpm2` or `TbsDevice` objects to callers.

The future adapter must set and verify HMAC mode internally before any authenticated NV command, use only the two per-index authorization values resolved by opaque references, explicitly flush temporary TPM sessions, and expose only the four command operations required by the existing controller. It must not expose provisioning, hierarchy authorization, arbitrary command dispatch or a general-purpose sign/authorization oracle.

## 3. NuGet package comparison

The NuGet Gallery's `Microsoft.TSS 2.1.1` entry states:

- supported package targets include .NET Standard 2.0 and .NET Framework 4.6 or higher;
- no package dependencies are declared;
- the last package update shown is 2019-06-03.

The package is useful as an API/build comparison, but its age makes it an unsuitable default for the native Host Authority dependency without a source-to-package equivalence review and explicit lifecycle/security review.

The pinned TSS.MSR source project reports:

- project version `20220422`;
- target frameworks `net472;net5`;
- package reference `BouncyCastle.NetCore 1.8.8`.

The BouncyCastle version, TSS.Net build target, package provenance, and supported maintenance status require separate review. No upstream source has been copied into Cormia.

## 4. Host and build preflight

Read-only preflight on `DESKTOP-SK3NLLD` found:

- .NET 8 runtimes present;
- no `dotnet` SDK;
- no MSBuild executable on PATH or in the checked Visual Studio 2022 BuildTools/Community locations;
- no NuGet CLI;
- .NET Framework C# compiler present at the Windows Framework v4.0.30319 path;
- no cached `TSS.Net` or `BouncyCastle.NetCore` package;
- no `swtpm`, `tpm2_startup` or `tpm2_getcap` command.

The Framework C# compiler alone does not qualify the current TSS.Net source or prove its package dependency graph can be built. No SDK, package, compiler, simulator or other tool was installed.

## 5. Authority placement

The TBS adapter belongs inside the future `CormiaHostAuthority` process under the dedicated service identity from ADR-0013/ADR-0015.

It must not run inside:
- the ordinary Agent/model process;
- the Node Project Runtime worker;
- an interactive user shell;
- a generic public IPC dispatcher.

The service must resolve opaque auth references to DPAPI-protected values from service-owned storage. It must never return the auth values through IPC or log them. Runtime communicates with the Host Authority through the already defined narrow IPC contract; the TPM itself is not a new model-visible tool.

## 6. Qualification gate before adapter implementation

1. Establish an isolated, reproducible Windows build lane for the pinned TSS.MSR source. Prefer the upstream source revision over the older NuGet binary unless equivalence and maintenance are proven.
2. Resolve and pin every transitive dependency, especially the TSS.Net BouncyCastle dependency; preserve package hashes and license notices.
3. Build the TSS.Net assembly and a tiny test harness without invoking the system TPM.
4. Run the harness only against a disposable software TPM simulator. Verify actual HMAC session use for NV_Read and NV_Write and test NV_Increment, response codes, session cleanup and restart behavior.
5. Inspect the built binary/API surface to prove Owner/Auth retrieval and arbitrary raw-command APIs are unreachable from the Cormia adapter.
6. Only after these checks, implement the thin adapter with exact TBS response parsing and the existing four-method TPM port contract.
7. Keep actual hardware enrollment, index definition, authorization generation and DPAPI secret creation behind a separate explicit operator-approved ceremony.

## 7. Current result and non-actions

This slice is a dependency decision, not a native provider. The existing JS controller remains the only new executable protocol layer and remains `testOnly: true`, `productionEligible: false`.

No TBS context was opened. No TPM command was submitted. No NV index was defined, read or modified. No authorization value, key, pin, DPAPI envelope, service, consent, route, project, task session or Resource Lease was created. No package was installed, no repository dependency was added, and no commit or push was made.


## 8. Software TPM HMAC harness candidate â€” 2026-12-16

A candidate conformance harness has now been written under `tests/qualification/tss-net-hmac-simulator/`, with its workflow in `.github/workflows/tpm-source-dependency-build-qualification.yml`. It pins the reviewed TSS.MSR commit and the Microsoft reference simulator commit, builds both source trees in an Ubuntu 24.04 CI job, and targets .NET SDK 10.0.405 / net10.0 as an explicit compatibility experiment.

The harness asserts HMAC-session handle types for NV_Read, NV_Write and NV_Increment, rejects password-session use, checks a 136-byte NV read/write and counter 1â†’2, and flips one response-HMAC bit expecting the exact TSS.Net error `Bad response HMAC`. Test indexes exist only in a freshly manufactured disposable software simulator. No TBS or hardware TPM access is part of this test.

Full test contract and boundary: `docs/operations/TSS_NET_SOFTWARE_TPM_HMAC_CONFORMANCE_HARNESS_CANDIDATE_2026-12-16.md`. This is written but not compiled or executed. The workflow has not run because the branch remains local/unpublished; no CI evidence or reviewed lockfile exists. Local YAML parsing is unverified. No commit/push, dependency adoption, service, key, pin, DPAPI secret or real TPM operation occurred. The adapter and controller remain non-production-eligible.



## 8. Follow-up review corrections â€” 2026-12-16

The candidate harness now uses the pinned TSS.Net `NvReadPublic(handle, out nvName)` API shape for both NV indexes, binds the returned Name and associated AuthValue to each handle, and explicitly sets `AutoAuthHashAlg = SHA256`. The response-tamper assertion accepts only the exact `Bad response HMAC` validation error after one byte of the session response is corrupted.

Current Microsoft .NET release metadata confirms SDK `10.0.405` is the December 8, 2026 SDK for the .NET 10.0.16 servicing release. The pin is current and remains an LTS choice. The workflow now includes the harness report in both push and pull-request path filters and makes provenance generation tolerate missing SDK installation.

Supply-chain note: the upstream source's `BouncyCastle.NetCore 1.8.8` pin is old; NuGet lists version 2.2.1, last updated 2023-09-02. This does not justify silently substituting another package. Record and hash the exact package used, review source/provenance/license and verify the TSS.Net CMAC code against any proposed replacement before adoption.

No CI result exists yet; the harness is not compiled. No push, TBS context, real TPM command, hardware NV index or production authority activation occurred.

## 9. First CI execution and narrow harness fix — 2026-12-16

GitHub Actions run [#49719756770](https://github.com/LiberoNuvola/Cormia/actions/runs/49719756770) successfully built the pinned Microsoft simulator, restored and compiled the pinned TSS.Net source against `net10.0`, compiled the harness, and started the disposable simulator. Runtime stopped on the initial `NV_DefineSpace`: `TPM_RC_VALUE` was returned for the `publicInfo` parameter, before any NV operation or HMAC rejection check.

The source review of the pinned TSS.Net `TpmHandle.NV(uint slotIndex)` implementation identified the mismatch: the factory accepts a 24-bit offset, not a fully qualified TPM handle. The fixture now uses `0x00C0FF01` and `0x00C0FF02`; TSS.Net adds the NV handle prefix. The workflow also now pins .NET SDK `10.0.405` through a project-local `global.json` with roll-forward disabled and checks the selected version in each .NET step. The provenance DLL path and SDK query location were corrected after the first artifact showed a null TSS assembly digest and a mismatched reported SDK version.

This is a fixture/workflow correction only. The dependency decision remains candidate-only; no TSS.Net dependency has been adopted, no native TBS adapter exists, and no real TPM/TBS operation has taken place. HMAC NV conformance awaits the rerun.

## 10. CI runner APT-source failure and workflow hardening — 2026-12-16

Run [#49720665047](https://github.com/LiberoNuvola/Cormia/actions/runs/49720665047) failed before the software TPM build: the hosted Ubuntu runner returned HTTP 403 for its optional preconfigured packages.microsoft.com APT source, and apt-get update stopped on the repository signature error. This does not indicate a TSS.Net, OpenSSL, simulator or HMAC incompatibility.

The job now excludes only that optional APT source file while installing Ubuntu build prerequisites; package signature verification for the active Ubuntu feeds remains unchanged. .NET installation is handled by the dedicated setup action from the official SDK distribution, with exact SDK 10.0.405 pinned in the harness-local global.json. Provenance collection now returns a null SDK value if SDK resolution is unavailable rather than failing evidence generation.

The run did not reach any build or conformance test. The next run must still prove the corrected NV handles, authenticated NV read/write/increment, HMAC response-tamper rejection and complete provenance artifact. The native adapter remains unimplemented; no package adoption, hardware TBS, TPM or production authority activation.
## 11. Software TPM HMAC conformance result — 2026-12-16

The isolated GitHub Actions [run #4](https://github.com/LiberoNuvola/Cormia/actions/runs/49721602860) passed the full software-simulator harness. The pinned Microsoft TPM reference simulator and pinned TSS.Net source both built; exact .NET SDK `10.0.405` restored and compiled the harness; all NV/HMAC checks passed.

Evidence:
- `NeedsHMAC=true` at the TSS.Net device boundary.
- HMAC-session counts: 2 NV_Write, 4 NV_Read, 2 NV_Increment.
- Zero password sessions for NV operations.
- Nine FlushContext commands observed.
- Exact 136-byte data roundtrip.
- Counter increments `1 -> 2`.
- One corrupted response HMAC was rejected with the expected `Bad response HMAC` validation path.
- OpenSSL `3.0.13`.
- TSS.Net assembly SHA-256: `5fe95253170475da8d33ad361b5b28eb9d2d5761f13bfb92a74204eec64ac622`.

Artifact: [run #4 qualification evidence](https://github.com/LiberoNuvola/Cormia/actions/runs/49721602860/artifacts/16964552699), ZIP SHA-256 `85b02a363a4b5d36fb0a1341a8f576c86ff5c90803ddf6e294d007d1a7ee9ef4`.

This closes the **software TPM HMAC conformance gate** for the pinned TSS.Net source under the tested simulator conditions. It is not a Windows TBS or real TPM qualification, does not approve the BouncyCastle dependency for production, and does not authorize implementation/deployment of the native adapter or provisioning. No hardware TPM context was opened; `productionEligible=false`.

## 12. Dependency qualification closed for candidate — Bouncy Castle 2.7.0

### Technical compatibility

[Run #6](https://github.com/LiberoNuvola/Cormia/actions/runs/49722322745) established that the pinned TSS.Net source at `52cb9f432318e8e95cdfeaf98b824ece89370744` compiles against official `BouncyCastle.Cryptography 2.7.0`; four NIST AES-CMAC known-answer vectors passed, along with HMAC NV operations against the disposable software simulator.

Substitution was made only in the CI job's ephemeral upstream checkout. Exactly one occurrence of `BouncyCastle.NetCore 1.8.8` was replaced. Original TSS.Net project SHA-256 `0267013682204906b092ebfe0f2a340f5ebc9d5117dc51ef164921db25c00869`; patched project SHA-256 `fce58b4141b9b95aa2ccab89d98f50de284afb5a046223fb97ca511a7c88915f`. The pinned upstream clone remained unmodified outside that disposable job.

### Signature and dependency audit

[Run #7](https://github.com/LiberoNuvola/Cormia/actions/runs/49722707292) successfully verified the NuGet author signature and repository countersignature and reported no known vulnerable package in the transitive graph. Review caught that the signature command was using the runner's default SDK 11.0.100; [run #8](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580) moved it under the harness `global.json` and repeated all checks under exact SDK `10.0.405`.

Run #8 confirms:
- NuGet author signer: `CN=Legion of the Bouncy Castle Inc.`.
- Author-signing certificate SHA-256: `1B0E99F35B3A9199583538D36D5325607BB042FD47D29536FFA2ADD07B13AA5D`, issued by Sectigo Public Code Signing CA R36.
- NuGet repository countersignature: `CN=NuGet.org Repository by Microsoft`; `dotnet nuget verify --all` ends successfully.
- Package SHA-256: `f091ffccab4d03993e660bace277659a79dee0972f54d7f1f4bd46d680966241`.
- Vulnerability audit: schema version 1, source `https://api.nuget.org/v3/index.json`, both `--vulnerable` and `--include-transitive`, one expected harness project and no vulnerable-package records.
- SDK used by verification, audit, restore, build and run: `10.0.405`.

The audit reports no known vulnerable package from the configured NuGet source at the time of the run; it cannot guarantee absence of future or unpublished advisories.

### HMAC and NV regression

The same run passed four CMAC vectors and the HMAC/NV suite: HMAC counts 2 `NV_Write`, 4 `NV_Read`, 2 `NV_Increment`; zero password sessions; exact 136-byte roundtrip; counter `1 -> 2`; one deliberately corrupted response HMAC rejected. Full evidence is in artifact [run #8](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580/artifacts/16964562083), ZIP SHA-256 `4345cdafdde7a009d5c1e3f101d10d65d0863af69875c58fc5ec58adad8a9148`.

### Decision

Compatibility, signature-verification and current NuGet vulnerability-query gates are closed for this candidate. This is **not production adoption**. The Cormia runtime package graph remains unchanged until the dependency is explicitly adopted under the repository's version/lock policy and its source/license/maintenance review is accepted.

Pinned TSS.Net also emits non-fatal .NET 10 warnings for obsolete crypto APIs (`SHA1Managed`, `SHA256Managed`, `RNGCryptoServiceProvider`); assess and track them before production integration.

No Windows TBS, hardware TPM, provisioning, DPAPI, service SID or Host Authority activation was performed. `productionEligible=false`.

## 13. TSS.MSR upstream maintenance qualification — 2026-12-16

The pinned source commit `52cb9f432318e8e95cdfeaf98b824ece89370744` is also the current `main` branch head of `microsoft/TSS.MSR` as checked on 2026-12-16. Its commit timestamp is `2025-07-19T22:21:35Z`; the repository is not marked archived and contains Microsoft's MIT `LICENSE` and `SECURITY.md`, but the default branch has no newer commit to pin. This creates a maintenance/freshness risk even though the source remains an official Microsoft repository and the pinned code passed the software simulator tests.

Dependency adoption must therefore include a conscious owner decision about upstream freshness: monitor upstream changes, maintain a narrow reviewed fork/patch set, or select a more actively maintained TPM 2.0 stack. Do not equate a successful package signature, no current NuGet audit findings, or a passing simulator test with ongoing upstream maintenance.

The pinned TSS.Net source also compiles with non-fatal .NET 10 warnings for `SHA1Managed`, `SHA256Managed` and `RNGCryptoServiceProvider` (SYSLIB0021/SYSLIB0023). Record these for source modernization and assess the intended algorithm compatibility before changing them; do not silently suppress the warnings.

Official adapter boundary candidate is documented separately in [WINDOWS_TBS_HMAC_NV_ADAPTER_BOUNDARY_CANDIDATE_2026-12-16.md](WINDOWS_TBS_HMAC_NV_ADAPTER_BOUNDARY_CANDIDATE_2026-12-16.md). No TBS or hardware operation is authorized by that design note.

## 14. Comparative qualification — Go TPMDirect vs Microsoft TSS.Net — 2026-12-16

[Run #18](https://github.com/LiberoNuvola/Cormia/actions/runs/49728125408) is the consolidated passing result. Both candidates now pass per-index HMAC NV operations against the same disposable Microsoft software TPM; TSS.Net also passes the four AES-CMAC known-answer vectors. The Go path adds Windows TBS package cross-build and a current Go security audit.

| Dimension | Microsoft TSS.Net + official BC 2.7.0 | google/go-tpm TPMDirect |
|---|---|---|
| Source pin | `microsoft/TSS.MSR` `52cb9f432318e8e95cdfeaf98b824ece89370744` (2025-07-19) | `google/go-tpm` `c395998989d76dcb7ed4af1d09be587ed130fe22` (2026-10-30) |
| HMAC NV index AuthValue | Passed software TPM test | Passed software TPM test with OwnerRead/OwnerWrite disabled |
| Response HMAC tamper rejection | Passed | Passed |
| AES-CMAC vectors | Four NIST vectors passed using ephemeral BC 2.7.0 substitution | Not part of this Go harness; not needed by TPM2Direct HMAC NV path |
| Windows TPM transport | TSS `TbsDevice` API source reviewed; Windows TBS runtime not invoked | `windowstpm` and `tpmutil/tbs` cross-build for Windows amd64 passed; runtime not invoked |
| Supply-chain/vulnerability | BC 2.7.0 author + repository signature verified; NuGet audit reported no vulnerable packages | Go 1.27.5 and x/sys 0.44.0; zero reachable findings; one module-only GO-2021-0095 remains listed, with source fix ancestry/markers independently verified |
| Maintenance/API status | Microsoft repo MIT and not archived; current main still at 2025-07-19 pin; non-fatal obsolete crypto API warnings under .NET 10 | Newer source commit; Apache 2.0; upstream TPMDirect API is explicitly prototype |

### Decision

Do not adopt either library into the production/runtime package graph yet. Keep the four-operation NV port backend-neutral and continue offline adapter work behind that interface. `google/go-tpm` is now the stronger candidate for the next Windows transport prototype because its TBS packages cross-build, its TPM2 HMAC/NV path is verified, and its pinned source is newer; however the TPMDirect API's prototype status and the need to fit it into the existing C# Host Authority process are unresolved. TSS.Net remains the in-process C# alternative, but its source freshness and obsolete crypto API warnings require an ownership/fork/modernization decision.

The next adapter experiment must remain a fake/offline port contract test first. Do not start `windowstpm`, `TbsDevice.Connect()`, `Tbsi_Context_Create`, `Tbsip_Submit_Command`, service installation, service SID creation, DPAPI, NV provisioning, or physical TPM operations without their separately approved Windows qualification plan.

### Remaining security status

- `GO-2021-0095`: govulncheck still prints the module-level advisory; zero vulnerable symbols/packages are reachable from the test. The fix commit is an ancestor of the pinned pseudo-version and the fixed source markers are present. Keep the advisory disclosed until upstream tags a release including that fix or a separately reviewed fork/version resolves the scanner's module range.
- `GO-2026-7038`: fixed by moving the qualification toolchain to Go `1.27.5`; no longer reported.
- `GO-2026-5024`: `golang.org/x/sys` moved from `v0.8.0` to fixed `v0.44.0`; Windows TBS packages cross-build and govulncheck no longer reports it.
- Cormia production/runtime still does not depend on either TPM library; `productionEligible=false`.

## 15. Local candidate integration gate — 66/66 — 2026-12-16

The selected local candidate files have been published on branch `work/reconcile-exp-generalization-20261212` (anchor/store/codec source and tests in commit `08a677a6d9b2b913d962d4c9c29b5fea9970a3d0`; schema plus dedicated fake-port workflow in `8ff25e8010218acf3ea3e320907780989eaea336`).

Dedicated run [#2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206) passed all **66/66** tests under Node `22.24.0`. It covers persistent ADR-0009 journal/checkpoint behavior, revocation anchor state reconciliation, 136-byte record codec/schema and the integration between the persistent reconciler and the fake dual-index NV controller. The first run failed only because the canonical schema file was not part of the selected commit; no code or test behavior failed. The schema was added unchanged from the local Cormia source.

The integration test demonstrates that the existing persistent journal/checkpoint is the single source and the TPM controller supplies only the independent monotonic anchor. No second journal/store or public TPM IPC method is introduced.

**No implementation adoption:** current store/controller remain test-only. No `BouncyCastle.Cryptography` or TPM library has been adopted into the production package graph. No TBS context, hardware operation, DPAPI, service SID or index provisioning has taken place. `productionEligible=false`.
