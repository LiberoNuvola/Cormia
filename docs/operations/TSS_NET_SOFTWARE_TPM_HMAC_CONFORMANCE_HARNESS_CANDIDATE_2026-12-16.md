# TSS.Net software TPM HMAC conformance harness — candidate

**Date:** 2026-12-16
**Status:** Candidate implementation written; not compiled or executed
**Related:** ADR-0009; ADR-0013; ADR-0015; Windows TBS/HMAC adapter dependency decision 2026-12-16

## 1. Purpose

This slice moves the TSS.MSR decision from a build-only proposal toward an executable conformance test. The test is deliberately limited to Microsoft's disposable software TPM simulator. It is not a Windows TBS adapter, hardware qualification, or production Host Authority provider.

## 2. Pinned upstream inputs

- Microsoft TSS.MSR: `52cb9f432318e8e95cdfeaf98b824ece89370744`.
- Microsoft TPM 2.0 reference simulator: `ee21db0a941decd3cac67925ea3310873af60ab3`.
- .NET LTS SDK: `10.0.405` (10.0.16 patch released 2026-12-08).
- Software simulator build: Ubuntu 24.04, Autotools, OpenSSL >= 3.0.10.
- TSS.Net target: experimental `net10.0` override over the upstream SDK-style project. This tests source compatibility; it does not modify or fork upstream project files.

## 3. Candidate files

- `.github/workflows/tpm-source-dependency-build-qualification.yml`
- `tests/qualification/tss-net-hmac-simulator/TssHmacSimulatorQualification.csproj`
- `tests/qualification/tss-net-hmac-simulator/Program.cs`

The workflow checks out the two upstream sources at fixed commits, builds the simulator, restores/builds TSS.Net and the harness, starts a fresh simulator instance on its localhost command/platform endpoints, runs the harness, records SHA-256/provenance and uploads evidence.

The first NuGet restore generates candidate lock files; a second restore in locked mode checks consistency within the same CI job. The resulting lock files are artifacts for review, not yet approved/committed dependency locks.

## 4. HMAC evidence the harness requires

The harness sets `NeedsHMAC=true` on the TSS.Net device boundary before constructing `Tpm2`. It observes outgoing TPM command frames for `NV_Read`, `NV_Write` and `NV_Increment` and requires:

- TPM session command tag `TPM_ST_SESSIONS`;
- an authorization handle of HMAC session type (`0x02xxxxxx`);
- no password session handle (`TPM_RS_PW = 0x40000009`);
- the expected 136-byte data write/read roundtrip;
- NV counter transition `1 -> 2`;
- temporary session flush traffic.

The response-integrity negative test intercepts the simulator TCP response to a later `NV_Read`, flips one bit in the trailing response HMAC, and requires TSS.Net to throw the exact validation error `Bad response HMAC`. This is intended to show both HMAC request use and response authentication enforcement, not merely the presence of a session handle.

## 5. Safety and isolation boundaries

- The simulator runs in a newly created temporary working directory and is explicitly manufactured for the run (`-m`).
- The two test NV indexes exist only in this throwaway software TPM instance.
- No Windows `TbsDevice` or TBS context is instantiated.
- No real workstation TPM command is sent; no real NV handle is read, defined, written or incremented.
- No OwnerAuth retrieval API is referenced.
- The harness exposes no production API and creates no Host Authority service, key, pin, DPAPI secret, service SID or consent receipt.
- Hardware enrollment remains a separate operator-approved action.

## 6. Source-level basis

The pinned TSS.Net source contains an explicit `NeedsHMAC` device property. Its command path creates HMAC sessions when the session is default and `NeedsHMAC` is true. Its response validation compares the received response HMAC with the locally calculated value and throws `TpmFailure("Bad response HMAC")` on mismatch.

References:

- [Pinned TSS.Net device/session source](https://github.com/microsoft/TSS.MSR/blob/52cb9f432318e8e95cdfeaf98b824ece89370744/TSS.NET/TSS.Net/Tpm2.cs)
- [Pinned TSS.Net HMAC response validation](https://github.com/microsoft/TSS.MSR/blob/52cb9f432318e8e95cdfeaf98b824ece89370744/TSS.NET/TSS.Net/Tpm2.cs)
- [Microsoft TPM reference simulator](https://github.com/microsoft/ms-tpm-20-ref/tree/ee21db0a941decd3cac67925ea3310873af60ab3)

The upstream Windows NV sample also demonstrates OwnerAuth retrieval and NV provisioning. Those parts are expressly not reused.

## 7. Current qualification state

**Not yet qualified.** The harness and workflow have only been written. The workstation has no .NET SDK, so no local compilation was possible. The workflow has not run because the local work branch has not been published. No CI artifact or simulator runtime result exists yet.

Local `git diff --check` returned no whitespace errors; normal pre-existing LF/CRLF normalization warnings remain. Local YAML parsing did not complete because the attempted Python parser command failed. Treat workflow syntax and C# compilation as unverified until the CI result is available.

A successful run would qualify only TSS.Net HMAC behavior against the reference software simulator. It would not qualify TBS, Windows service identity, DPAPI custody, hardware TPM behavior, NV index enrollment, the four-operation native adapter, or `productionEligible`. All those remain blocked.


## 8. Review corrections — 2026-12-16

A pinned-source API review caught and corrected the `NvReadPublic` call shape before compilation: TSS.Net returns `NvPublic` and supplies the NV Name through an `out byte[]` parameter. Both data and counter setup now use this exact API, then bind the returned name and their own AuthValue to the TpmHandle.

The harness fixes `Tpm2.AutoAuthHashAlg = TpmAlgId.Sha256` rather than inheriting the library's default largest-supported hash selection. This makes the test HMAC hash explicit and aligned with the SHA-256 NV Name algorithm.

The .NET SDK pin was re-checked against Microsoft's current download/release pages: SDK `10.0.405` is the December 8, 2026 SDK shipping the .NET 10.0.16 servicing runtime. The pin remains valid and is the current .NET 10 LTS SDK at this date. The workflow path filters now include this report, and the provenance step records a null SDK version rather than failing before artifact generation if SDK installation itself failed.

The pinned TSS.Net project still references `BouncyCastle.NetCore 1.8.8`. NuGet lists a newer `2.2.1` package (last updated 2023-09-02); no automatic upgrade was made because the source compatibility and CMAC usage need a separate equivalence/security review. The dependency remains an adoption blocker, not an accepted production dependency.

**Verification status is unchanged:** these edits are statically checked against the pinned source API but the C# harness is not compiled; the workflow is not executed. The local YAML parser attempt did not complete. `git diff --check` passes with the existing line-ending warnings only.

## 9. First CI execution and root-cause correction — 2026-12-16

The first published run is GitHub Actions run [#49719756770](https://github.com/LiberoNuvola/Cormia/actions/runs/49719756770). The Microsoft simulator source build, pinned TSS.Net restore/build, harness compilation and simulator startup all passed. The conformance process then stopped at the first `NV_DefineSpace` call with `TPM_RC_VALUE` on `publicInfo`; no NV roundtrip, counter or response-HMAC negative test was reached.

Root cause: the pinned TSS.Net `TpmHandle.NV(uint slotIndex)` factory accepts a 24-bit NV index offset and adds the `TPM_HT_NV_INDEX` handle type. The harness had incorrectly supplied complete `0x01xxxxxx` handles, creating an invalid handle value. The candidate now supplies offsets `0x00C0FF01` and `0x00C0FF02` instead. This changes only disposable simulator fixture handles; no production NV index or controller semantics are changed.

Reproducibility fixes in the same patch: a harness-local `global.json` pins SDK `10.0.405` with roll-forward disabled, and every restore/build/run step asserts that exact SDK. Provenance now queries the SDK from the harness directory and hashes the actual TSS.Net build output location. The initial artifact had reported an SDK version inconsistent with the setup step and a null TSS assembly hash because the path was wrong; those evidence defects are corrected in the candidate workflow.

The first run qualifies source compilation and simulator startup only. HMAC NV behavior remains unqualified pending a successful rerun. No Windows TBS context or hardware TPM was accessed; `productionEligible=false`.

## 10. CI runner package-source failure and bootstrap correction — 2026-12-16

The second run, [#49720665047](https://github.com/LiberoNuvola/Cormia/actions/runs/49720665047), stopped in the Ubuntu prerequisite-install step before simulator compilation. The runner's optional preconfigured packages.microsoft.com APT source returned HTTP 403; apt-get update then failed with an unsigned-repository error. This was an environment/package-source failure, not an OpenSSL compatibility result and not an HMAC/NV test result.

The workflow now temporarily moves only that optional Microsoft APT source file out of sources.list.d for the duration of this ephemeral job. Ubuntu repositories remain signed and verified; the build prerequisites are sourced from Ubuntu. .NET remains installed separately through actions/setup-dotnet and the exact project-local SDK pin. The OpenSSL version parser now accepts a normal semantic version suffix while retaining the minimum 3.0.10 check.

The provenance step now treats an absent/unresolvable .NET SDK as null rather than failing the artifact-generation step when an earlier prerequisite prevents SDK setup. The corrected second run did not reach simulator build or HMAC conformance. A further CI run is required. No TBS or hardware TPM access; productionEligible=false.
## 11. Successful software TPM HMAC conformance — 2026-12-16

GitHub Actions [run #4](https://github.com/LiberoNuvola/Cormia/actions/runs/49721602860) passed every workflow step, including simulator source build, pinned SDK setup, TSS.Net/harness restore and compilation, disposable simulator startup, HMAC/NV conformance, simulator shutdown, provenance generation and artifact upload.

The conformance JSON reports:

- `NeedsHMAC` explicitly enabled.
- HMAC-session command counts: `NV_Write=2`, `NV_Read=4`, `NV_Increment=2`.
- Password sessions used for NV operations: `0`.
- `FlushContext` count: `9`.
- Data roundtrip: exact 136-byte payload.
- Authorization values: 32 bytes each for data and counter indexes.
- NV counter transition: `1 -> 2`.
- A deliberately corrupted `NV_Read` response HMAC was rejected: `tamperedResponseCount=1`, `tamperedResponseHmacRejected=true`.

The passing harness iteration uses `AuthValue.FromRandom(32)`, explicitly re-associates and checks the handle AuthValue, and refreshes the NV public Name after `NV_Write` and `NV_Increment`. The preceding `TPM_RC_AUTH_FAIL` was eliminated by this combined fixture correction; the individual contribution of each change was not isolated and is not claimed.

Provenance: OpenSSL `3.0.13`; .NET SDK `10.0.405`; TSS.Net assembly SHA-256 `5fe95253170475da8d33ad361b5b28eb9d2d5761f13bfb92a74204eec64ac622`. Artifact [tpm-source-hmac-qualification](https://github.com/LiberoNuvola/Cormia/actions/runs/49721602860/artifacts/16964552699), ZIP SHA-256 `85b02a363a4b5d36fb0a1341a8f576c86ff5c90803ddf6e294d007d1a7ee9ef4`.

**Qualification boundary:** this demonstrates TSS.Net HMAC NV operations and response-HMAC rejection against the pinned disposable Microsoft software TPM simulator only. It does not qualify Windows TBS, a service SID, DPAPI custody, hardware TPM behavior, NV enrollment or the future Host Authority adapter. No hardware TPM was accessed; `productionEligible=false`. BouncyCastle provenance/lifecycle and the native Windows adapter remain separate gates.

## 12. Official Bouncy Castle 2.7.0 and complete supply-chain qualification — 2026-12-16

### Compatibility run #6

GitHub Actions [run #6](https://github.com/LiberoNuvola/Cormia/actions/runs/49722322745) passed the pinned Microsoft simulator build, .NET SDK `10.0.405`, restore and compilation of the ephemeral TSS.Net project using official `BouncyCastle.Cryptography 2.7.0`, four AES-CMAC known-answer vectors, and the complete HMAC/NV simulator harness.

The replacement occurs only in the temporary `microsoft/TSS.MSR` checkout at commit `52cb9f432318e8e95cdfeaf98b824ece89370744`; the source checkout is not committed or modified upstream. The script required exactly one original reference (`BouncyCastle.NetCore 1.8.8`) and recorded SHA-256 before/after: original project `0267013682204906b092ebfe0f2a340f5ebc9d5117dc51ef164921db25c00869`, patched project `fce58b4141b9b95aa2ccab89d98f50de284afb5a046223fb97ca511a7c88915f`.

### Run #7 — initial signature and audit result

[Run #7](https://github.com/LiberoNuvola/Cormia/actions/runs/49722707292) passed author/repository signature verification and the transitive vulnerability query. A later provenance review noticed the signature command had run from repository root and selected the runner's default .NET SDK `11.0.100`, while the build and audit used pinned `10.0.405`. This did not invalidate the successful package signature result, but the SDK mismatch was corrected and the complete gate was rerun.

### Run #8 — final reproducible gate

[Run #8](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580) passed every step with **all .NET commands executed under SDK `10.0.405`**. The signature command now runs from the harness directory containing the exact `global.json`; the audit report is pinned to JSON schema version 1 and validated to describe exactly the harness project and the `--vulnerable --include-transitive` query.

Package signature evidence from `dotnet nuget verify --all`: author signer `CN=Legion of the Bouncy Castle Inc.`; SHA-256 certificate fingerprint `1B0E99F35B3A9199583538D36D5325607BB042FD47D29536FFA2ADD07B13AA5D`; issued by Sectigo Public Code Signing CA R36; author signature timestamp `2026-07-30 09:27:47`. NuGet repository countersignature: `CN=NuGet.org Repository by Microsoft`; validation completed successfully. The verification log ends with `Successfully verified package 'BouncyCastle.Cryptography.2.7.0'`.

Package SHA-256: `f091ffccab4d03993e660bace277659a79dee0972f54d7f1f4bd46d680966241`. Signature-log SHA-256: `9e6d1f249641f7f682fde9e10f3cd8ee40323cb4be594d3d9b9f7fd54adbce62`. Vulnerability-audit report SHA-256: `c1cf98720678d481d1453654f96e9a4869cb2780d0376599608e346d05c15d2f`. The schema-v1 report identifies `https://api.nuget.org/v3/index.json`, records `--vulnerable --include-transitive`, and contains only the harness project entry with no vulnerable package records. This means no known vulnerable packages were reported by the NuGet audit source at the time of this run; it is not a guarantee against unpublished or future advisories.

Run #8 conformance evidence: four AES-CMAC known-answer vectors passed; HMAC-session command counts `NV_Write=2`, `NV_Read=4`, `NV_Increment=2`; zero password sessions for NV operations; nine `FlushContext`; exact 136-byte data roundtrip; counter `1 -> 2`; one tampered response HMAC rejected. SDK `10.0.405`; TSS.Net assembly SHA-256 `d5d5300dfaf8b4de4e308dad3fd55f0a53c67bbaedee2b7ecd005f005ffd9ebc`.

Artifact: [run #8 tpm-source-hmac-qualification](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580/artifacts/16964562083), ZIP SHA-256 `4345cdafdde7a009d5c1e3f101d10d65d0863af69875c58fc5ec58adad8a9148`. It contains the raw signature verification log, vulnerability audit report, source-patch record, lock file, HMAC/CMAC result and full provenance.

### Decision and remaining qualifications

**Closed:** source compatibility for the tested AES-CMAC and HMAC/NV paths; four NIST AES-CMAC vectors; NuGet author signature and repository countersignature verification; current NuGet transitive vulnerability query with no findings.

**Not adopted:** `BouncyCastle.Cryptography 2.7.0` has not been added to the Cormia production/runtime dependency graph. This was an ephemeral source-compatibility and supply-chain qualification only. Adoption still requires explicit dependency ownership/version policy, source/license review, repository lock-file change and a separate review of upstream TSS.Net maintenance.

Compile warnings remain in pinned TSS.Net for obsolete .NET cryptographic APIs (`SHA1Managed`, `SHA256Managed`, `RNGCryptoServiceProvider`; SYSLIB0021/SYSLIB0023). They are not test failures but must be assessed before production adapter work; no upstream code was patched to silence them.

**Qualification boundary:** disposable Microsoft software TPM only. No Windows TBS context, TPM hardware, index provisioning, DPAPI, service SID or Host Authority activation. `productionEligible=false`.

## 13. Go TPMDirect / Windows transport qualification — run #18 — 2026-12-16

GitHub Actions [run #18](https://github.com/LiberoNuvola/Cormia/actions/runs/49728125408) passed the full combined gate, including the final provenance reader and artifact upload. It repeats the TSS.Net/BC2.7.0 tests and the Go HMAC NV harness after the run #16 shallow-checkout and run #17 JSON-terminator fixes.

Go evidence:
- Toolchain `go1.27.5`; `google/go-tpm` pseudo-version `v0.0.0-20261030171821-c395998989d7`, source commit `c395998989d76dcb7ed4af1d09be587ed130fe22`.
- `golang.org/x/sys v0.44.0`; `go mod tidy -diff`, `go mod verify`, and the exact-version assertion passed.
- Windows cross-build passed for `github.com/google/go-tpm/tpm2/transport/windowstpm` and `github.com/google/go-tpm/tpmutil/tbs`. This is compile-only evidence: no TBS context was opened and no Windows TPM command was submitted.
- TPM 1.2 advisory source evidence: commit `d7806cce857a1a020190c03348e5361725d8f141` is an ancestor of the pinned source; the current source hash is `b472b6fd5e769693d9c17c11857c9b7767caaa3b189efa5c0cd7af70b2e8c91c`; the separate usage/migration keystream markers are present. The qualification harness itself uses TPM 2.0 TPMDirect only.
- HMAC NV evidence: three writes (including one deliberately incorrect AuthValue rejected), four reads, two increments; every NV operation used an HMAC authorization session; zero password sessions; exact 136-byte roundtrip; counter `1 -> 2`; one tampered response HMAC rejected. NV attributes were AuthRead/AuthWrite-only with OwnerRead/OwnerWrite disabled.

Go vulnerability audit (`govulncheck v1.11.0`) scanned the harness, pinned go-tpm module and `x/sys v0.44.0` against the Go `1.27.5` standard library. It reported **zero vulnerabilities in symbols and zero vulnerabilities in imported packages**; it reports one module-only advisory, `GO-2021-0095`, against the go-tpm pseudo-version because the module's release tag remains below `v0.3.0`. The source-level fix commit is proven to be an ancestor of the pinned source and the expected separated keystream code is present. Retain the module advisory as a documented residual/versioning condition; do not suppress it or claim the scanner no longer lists it.

Combined C# TSS.Net/BC evidence in the same run: exact .NET SDK `10.0.405`; official `BouncyCastle.Cryptography 2.7.0` author signature and NuGet repository countersignature verified; four AES-CMAC NIST known-answer vectors passed; HMAC NV counts 2 writes, 4 reads and 2 increments; zero password sessions; exact 136-byte roundtrip; counter `1 -> 2`; tampered response HMAC rejected.

Final artifact: [run #18 tpm-source-hmac-qualification](https://github.com/LiberoNuvola/Cormia/actions/runs/49728125408/artifacts/16967445914), ZIP SHA-256 `7ca8cbc9982325a77fd1f08f2d431bb124b87cb2246a407a407de169ca939122`. Provenance SHA-256 values: Go HMAC evidence `27c704be86b5fdcb6ddf4f9b342f28e6a89d98612649296b71d9f4c2a6564592`; Go audit `b775ccedcf8dca89ab00ddcb303a18354a99b0a0dfb498d34df836ae6b4b3642`; TPM 1.2 fix evidence `05cec74439244ea24e500aae0d93ee34f3fb1daeecf4e258a3b449c154c22011`; Go module file `a46a64cce4e9316d797e6c0b63a14f164c6e2f4cd509cb6fe74ce0103b39cb09`; Go sums `f1030caec9933e01e51aedfcf88738790d86216fcdad6c2cc9df890a40e9915d`.

**Gate status:** software simulator HMAC/CMAC conformance closed for both candidate implementations; NuGet BC2.7.0 signature/audit closed for the tested temporary substitution; Go TPM2 per-index HMAC, Go module lock, fixed `x/sys`, Windows package cross-build, and source-fix verification closed for the tested versions. This does not qualify execution against Windows TBS or a physical TPM, and it does not select or adopt either library in the Cormia runtime.

## 14. ADR-0009 persistent journal ↔ TPM NV dual-index controller integration — 2026-12-16

Candidate source/test files were published on the isolated branch in commit `08a677a6d9b2b913d962d4c9c29b5fea9970a3d0`; the canonical JSON schema and dedicated workflow were added in `8ff25e8010218acf3ea3e320907780989eaea336`.

The new integration test `persistent revocation reconciler uses the dual-index controller as its separate monotonic anchor` composes the existing `createPersistentLocalRevocationStore` and `createPersistentLocalRevocationReconciler` with the already-existing dual-index controller used as the independent `monotonicAnchorProvider`. It persists one canonical journal event and the matching signed-checkpoint fixture, reconciles the verified journal head, and confirms that the anchor controller writes one 136-byte record, increments the counter exactly once, and reads back the same event digest. The same journal/checkpoint remains the single durable revocation source; no duplicate journal or new Task Store was added.

Dedicated GitHub Actions run [#2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206) passed with Node `v22.24.0`: **66 tests passed, 0 failed, 0 skipped**. It includes the schema projection test for `schemas/windows-tpm-nv-anchor-record-v0.1.schema.json` and the new reconciler/controller integration test. The first run [#1](https://github.com/LiberoNuvola/Cormia/actions/runs/49729894212) had 65/66 because that existing canonical schema file was omitted from the selected commit; the file was copied from the worktree without reauthoring and added to the workflow trigger filter.

Workflow: `.github/workflows/revocation-anchor-fake-port-tests.yml`; mode states fake NV command port only, with no TBS or hardware TPM. Workflow uses `actions/checkout@v7`, `actions/setup-node@v7`, exact Node `22.24.0` and read-only contents permission.

Host Authority boundary: `host.revocation.anti-rollback-anchor` is already one of the 43 required roles in `HOST_AUTHORITY_REQUIRED_PROVIDER_ROLES_V01`. The reconciler/controller pair is an internal provider implementation seam only; no TPM operations were added to `host-authority-ipc-contract-v0.1.mjs`, whose public operation set remains authority status, task session open/close, operation authorize and workspace write. The protected `host-authority-provider-composition.mjs` remains intentionally absent under the existing provider-graph contract until all 43 independent roles are genuinely available and verified. Do not construct a fake production graph.

Qualification boundary: the store, reconciler, controller and test TPM port remain `testOnly` / `productionEligible=false`. This run proves software integration with the fake port only; it does not qualify Windows TBS runtime, real TPM hardware, index provisioning, DPAPI, Windows service identity/SID or service ACL.
