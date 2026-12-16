# Windows TBS HMAC NV Adapter Boundary — Candidate

**Date:** 2026-12-16  
**Status:** DESIGN CANDIDATE — not implemented, not connected, not production eligible  
**Scope:** CormiaHostAuthority native boundary for the existing revocation journal and monotonic counter

## 1. Decision summary

Define a minimal Windows TPM access boundary behind the future `CormiaHostAuthority` process. The boundary exposes only the four operations already required by the revocation-anchor controller: read NV public metadata, read data, write data and increment a counter. It does not expose a generic TPM command API, raw TSS.NET objects, TPM handles, hierarchy authorization values or provisioning operations.

The service process alone owns the `TbsDevice`, `Tpm2` instance, TBS context and transient authorization/session state. The Node runtime, Supervisor, project agents and model receive only bounded results and opaque authorization references; they never receive `Tpm2`, `Tpm2Device`, `TbsDevice`, `TpmHandle`, `AuthValue` or raw authorization bytes.

This note authorizes design and offline test construction only. It does not authorize creation of a TBS context, a TPM command, hardware probing, NV index definition/deletion, service installation, SID creation, DPAPI provisioning, or a consent ceremony.

## 2. Exact upstream API facts

Source is pinned to Microsoft TSS.MSR commit `52cb9f432318e8e95cdfeaf98b824ece89370744`.

| Source | Observed behavior | Boundary implication |
|---|---|---|
| `TSS.NET/TSS.Net/TbsDevice.cs` SHA `a38d82d6b06419e200e8e986bee672758b37f44b` | Constructor defaults `NeedsHMAC=false`. | Adapter must explicitly set `NeedsHMAC=true` before issuing any command. |
| `TbsDevice.Connect()` | Calls `Tbsi_Context_Create` with TBS context version 2 and TPM 2.0 inclusion. | This is the point at which a real TBS context would be opened; prohibited in current phase. |
| `TbsDevice.DispatchCommand()` | Routes command bytes through `Tbsip_Submit_Command`. | Do not expose this device or a raw command surface outside the native service. |
| `TbsDevice.Close()` / `Dispose(bool)` | Calls `Tbsip_Context_Close` for the stored context. | The service owns one context lifecycle and closes it exactly once. |
| `TbsDevice.GetLockoutAuth/OwnerAuth/EndorsementAuth()` | Delegate to `GetTpmAuth()` and `Tbsi_Get_OwnerAuth`. | These methods are prohibited in the Cormia adapter. |
| `Tpm2.RetrieveHierarchyAuthValues()` | Calls the device hierarchy-auth getters. | Must not be called; Owner/Lockout/Endorsement auth are outside the profile. |
| `Tpm2Device.NeedsHMAC` | Controls implicit HMAC-session creation by TSS.NET. | Set explicitly and assert it before the first NV operation. |

`TbsDevice.PowerCycle()` throws `NotImplementedException`/`Exception`; physical-presence methods are not supported. The adapter must not attempt either capability.

Microsoft documents `Tbsi_Context_Create` as creating a context handle and `Tbsip_Submit_Command` as submitting a TPM command through TBS; `Tbsip_Context_Close` releases the context resources. TBS can still return success at the submission layer while the TPM command itself fails, so the implementation must validate the TPM response separately and preserve error classification. See [Microsoft TBS API](https://learn.microsoft.com/en-us/windows/win32/api/tbs/), [Tbsi_Context_Create](https://learn.microsoft.com/en-us/windows/win32/api/tbs/nf-tbs-tbsi_context_create) and [Tbsip_Submit_Command](https://learn.microsoft.com/en-us/windows/win32/api/tbs/nf-tbs-tbsip_submit_command).

## 3. Four-operation adapter contract

The native contract is limited to these four methods (names illustrative; preserve the existing four-method port shape):

1. `readNvPublic(indexAlias)` — return canonical public-area fields and Name for an allowlisted NV index.
2. `read(indexAlias, authorizationRef, offset, length)` — read a bounded byte range from an allowlisted index.
3. `write(indexAlias, authorizationRef, offset, payload)` — write a bounded byte range to the data index only.
4. `increment(counterAlias, authorizationRef)` — increment the configured monotonic counter only.

Rules:
- The caller supplies an allowlisted logical alias, never a raw TPM handle or arbitrary NV index number.
- The alias-to-index mapping is part of the authority-controlled, signed installation/profile binding. Simulator fixture offsets `0x00C0FF01` and `0x00C0FF02` are test-only and must not become production constants.
- `readNvPublic` returns sufficient evidence for the existing higher-level controller to compare Name, name algorithm, NV attributes, data size and profile binding. Do not create a second policy/solvency/revocation authority inside the transport adapter.
- Enforce the profile's exact size and offset bounds before dispatch; reject overflow, negative values, unknown aliases and payloads that exceed the configured journal capacity.
- `write` is restricted to the configured data index. `increment` is restricted to the configured counter index. A read may be permitted for either index only where the controller requires it.
- Authorization travels as an opaque `authorizationRef`; resolve it only inside the protected Host Authority boundary. Never send raw auth bytes over the Named Pipe or back to Node.
- Create/refresh the TSS handle Name from `NV_ReadPublic` and associate the authorized `AuthValue` only inside the service. Invalidate transient handle/auth state after the operation and on revocation.
- Use explicit SHA-256 for the TSS automatic HMAC authorization hash, matching the qualified harness, and keep `NeedsHMAC=true` explicit.
- No automatic retry after an ambiguous `NV_Write` or `NV_Increment`; return a classified ambiguous outcome to the existing reconciliation logic.

Forbidden surface:
- `NV_DefineSpace`, `NV_UndefineSpace`, `NV_ChangeAuth`, owner/endorsement/lockout hierarchy commands.
- `Tbsi_Get_OwnerAuth`, `GetOwnerAuth`, `GetLockoutAuth`, `GetEndorsementAuth`, `RetrieveHierarchyAuthValues`.
- Raw TPM command submission, caller-selected handles, arbitrary command codes, physical presence and power cycle.
- Export of TSS.NET instances, handle values, auth values, secrets or native context handles.

## 4. Service and secret boundary

`CormiaHostAuthority` is the only intended process to own the native TBS context and TPM command session. The existing Named Pipe boundary remains the only caller interface; it must authenticate the real Windows peer, enforce a reviewed DACL and restrict methods to this four-operation contract. Agent/model code cannot open TBS, resolve authorization references or invoke an adapter factory.

The authorization-reference resolver is internal to Host Authority. It returns an in-memory authorization value only to the private adapter implementation. No value is logged, serialized, returned to callers, or written into task/evidence records. DPAPI or another protected local store remains a separate custody decision and is not included in this design approval.

Do not install the service or assign a service SID until its composition root, pipe DACL, identity tests, revocation behavior and operator consent contract are frozen. The service must fail closed if peer identity, installation scope, authority state, index profile or authorization reference cannot be verified.

## 5. Lifecycle and concurrency

- A single Host Authority process owns one TBS context; no per-agent context creation.
- On future approved startup: construct TbsDevice with Resource Manager enabled; explicitly set `NeedsHMAC=true`; open the TBS context; construct the private `Tpm2` command object; then accept only validated operations.
- Set `AutoAuthHashAlg=Sha256` before the first TPM command.
- Serialize operations through one authority-owned command lane unless a later TBS concurrency review demonstrates safe multiplexing.
- Require per-command HMAC session creation and cleanup; retain the software-simulator evidence for `FlushContext` behavior as a prerequisite, but verify native behavior separately.
- On shutdown or fault: stop admission, do not start a second context, close the TBS device once, and record a non-secret lifecycle outcome.
- A process crash or transport timeout after a potentially mutating command must be treated as ambiguous; reconcile using public state and monotonic counter, never by blind resubmission.

## 6. Required offline tests before any native context

1. Port contract tests with a fake `ITpmNvCommandSession`: only the four permitted operations can be invoked; no raw TPM/TSS object or secret escapes.
2. Alias and bounds tests: unknown alias, wrong index role, offset overflow, wrong size and payload > profile maximum all fail before dispatch.
3. Authorization tests: absent, revoked, wrong-scope or expired `authorizationRef` fails closed; raw auth bytes never appear in pipe records, logs or evidence.
4. HMAC configuration test: factory sets `NeedsHMAC=true` and SHA-256 before command admission; password sessions cannot be used for NV auth.
5. Context lifecycle abstraction tests: one open, one close, close on partial initialization failure, no command before successful open, no double close.
6. Response classification tests: TBS error versus TPM response error remains distinguishable; timeout after mutation becomes ambiguous, not retried.
7. Regression test using the already-qualified disposable software TPM harness: four CMAC vectors, 2 writes, 4 reads, 2 increments, no password sessions and tampered-response HMAC rejection.

## 7. Gates that remain open

| Gate | State | Evidence still required |
|---|---|---|
| TSS.Net HMAC + CMAC against software TPM | CLOSED | Run #8 and artifact. |
| BouncyCastle.Cryptography 2.7.0 signature and NuGet audit | CLOSED for candidate | Run #8 signature/audit output; no package adoption. |
| TSS.MSR maintenance and source policy | OPEN | Current main head is still commit `52cb9f...` from 2025-07-19; decide fork/monitor/alternative and keep license notices. |
| TSS.Net obsolete crypto warnings | OPEN | Review SYSLIB0021/0023 and upgrade/fork policy; no blind suppression. |
| Offline adapter/service port | NOT IMPLEMENTED | Complete fake transport, bounds, alias, secret and lifecycle tests. |
| Windows TBS context and command | NOT STARTED / NOT AUTHORIZED | Requires an explicit operator approval and separate Windows qualification plan. |
| Dedicated service SID, pipe DACL and identity | OPEN | Verify service identity and authenticated peer boundary; no service installation now. |
| DPAPI/secret custody and auth reference resolver | OPEN | Separate custody/consent/security decision. |
| Hardware NV profile/enrollment/provisioning | NOT AUTHORIZED | Separate approval and operator-controlled ceremony. |

## 8. Qualification boundary

This is an architectural candidate only. No `TbsDevice.Connect()`, `Tbsi_Context_Create`, `Tbsip_Submit_Command`, `Tbsip_Context_Close`, physical TPM access, NV provisioning, key creation, DPAPI access, service installation or service SID operation was performed. `productionEligible=false`.

## References

- Microsoft TSS.MSR pinned source: `52cb9f432318e8e95cdfeaf98b824ece89370744` (TSS.NET source files and root MIT `LICENSE`).
- TSS.MSR current `main` head on 2026-12-16: same commit `52cb9f432318e8e95cdfeaf98b824ece89370744`, dated 2025-07-19; repository not archived and includes `SECURITY.md`.
- Software TPM HMAC/CMAC qualification: [run #8](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580), [evidence artifact](https://github.com/LiberoNuvola/Cormia/actions/runs/49723030580/artifacts/16964562083).
- Dependency decision and supply-chain evidence: `WINDOWS_TBS_HMAC_ADAPTER_DEPENDENCY_DECISION_2026-12-16.md`.

## 9. Candidate comparison update — software TPM and Windows compile evidence

Consolidated [run #18](https://github.com/LiberoNuvola/Cormia/actions/runs/49728125408) passes the TSS.Net and google/go-tpm software-simulator harnesses. The Go candidate additionally cross-builds both Windows packages: `tpm2/transport/windowstpm` and `tpmutil/tbs`, with pinned `x/sys v0.44.0` and Go `1.27.5`. This is compile-only, not a TBS runtime qualification.

Go evidence: per-index HMAC with AuthRead/AuthWrite only, OwnerRead/OwnerWrite disabled, wrong AuthValue rejected, zero password sessions, 136-byte exact roundtrip, NV counter `1 -> 2`, corrupted response HMAC rejected. Govulncheck finds zero reachable symbol/package findings; one module-level `GO-2021-0095` remains listed although its fix commit is an ancestor of the pinned pseudo-version and the separate TPM 1.2 keystream fix is present in source. `x/sys v0.44.0` eliminates the earlier Windows advisory finding.

TSS.Net evidence remains: software NV/HMAC and response-tamper tests plus four AES-CMAC vectors, with BC 2.7.0 signature/audit verified. TSS.MSR's current main still matches the 2025-07-19 pin and emits non-fatal obsolete .NET crypto API warnings; Go is newer but its TPMDirect API is explicitly prototype. Therefore no runtime dependency is selected or adopted.

### Updated implementation path

Continue backend-neutral offline port contract tests inside the existing CormiaHostAuthority boundary. The first implementation exercise should use a fake command-session port and test alias allow-listing, size/offset limits, secret non-escape, HMAC configuration and lifecycle. Do not open Windows TBS, install a service, create a service SID, invoke DPAPI, provision an NV index or touch the physical TPM during this stage.

Run #18 evidence artifact: [tpm-source-hmac-qualification](https://github.com/LiberoNuvola/Cormia/actions/runs/49728125408/artifacts/16967445914), SHA-256 `7ca8cbc9982325a77fd1f08f2d431bb124b87cb2246a407a407de169ca939122`.

## 10. Fake-port end-to-end binding to ADR-0009 reconciler — 2026-12-16

The existing revocation anchor controller is now exercised through the existing persistent revocation reconciler in a single integration test. It uses the same durable journal and checkpoint; the controller remains only the external monotonic anchor. The test verifies one fixed 136-byte record write before exactly one counter increment, plus readback of the same event head. It does not create a second journal, Task Store, Supervisor or IPC operation.

Dedicated fake-port CI workflow `.github/workflows/revocation-anchor-fake-port-tests.yml` passed in [run #2](https://github.com/LiberoNuvola/Cormia/actions/runs/49730087206): Node 22.24.0, 66/66 tests, 0 failures. The canonical `schemas/windows-tpm-nv-anchor-record-v0.1.schema.json` is checked in and included in path triggers. This qualification runs against the injected fake TPM command port only.

The provider preflight already defines `host.revocation.anti-rollback-anchor` among 43 required Host Authority provider roles. The future binding belongs inside the protected provider composition, not the Runtime IPC contract. The production provider composition file remains deliberately absent until every required authority has independent evidence; no fake or test-only production graph is created.

**Remaining:** no native Windows TBS backend is implemented or invoked. No service registration/SID, named-pipe ACL transition, DPAPI custody, TPM provisioning or hardware operation. Controller/store remain test-only; `productionEligible=false`.
