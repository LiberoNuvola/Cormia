# Host Authority IPC v0.1 — recovered candidate source

**Status:** recovered historical candidate; not a production transport or authority service.

The three modules in this directory were previously present as untracked material in the Cormia local checkout in November 2026. Their exact source bodies were recovered from a saved 16 November line-numbered PowerShell source-dump transcript.

| File | Lines | Characters | Historical SHA-256 recorded in source dump |
| --- | ---: | ---: | --- |
| host-authority-ipc-contract-v0.1.mjs | 183 | 8,131 | 47EB9014B85F0F2397F44C79DD4182F02018FA41C48B02A111BC9261B90F4892 |
| host-authority-ipc-dispatcher-v0.1.mjs | 177 | 8,199 | 752C0126E5A966F2E7B0BB8767F1AFEE4DF6727B576710563D9D5F1FD9CC5029 |
| windows/service-sid-candidate-v0.1.mjs | 33 | 1,346 | 5C190C4AD05933F4E2DE9A6A672A4F77EF8CCB1D249BA451504A8F4923B8800F |

The SHA values above are historical values recorded by PowerShell Get-FileHash. The Git reconstruction is line-for-line from the transcript and matches the historic line counts and character/byte lengths. This recovery workspace did not contain the original Windows file byte streams or line endings, so it does not claim a fresh SHA-256 verification against those raw bytes.

## IPC contract

- Four-byte unsigned big-endian frame length followed by canonical UTF-8 JSON.
- Maximum frame payload: 16 KiB.
- Exact request envelope: schemaVersion, requestId, operation, payload.
- Four operations only: authority.status.read, task.session.open, operation.authorize, task.session.close.
- Read-only workspace capabilities only: workspace.list, workspace.read, workspace.diff, workspace.verify.
- No caller-supplied identity, mandate claims, manifest digest, signing key, raw grant claims or signing input.

## Dispatcher limitations

The dispatcher receives an injected authenticatePeer(peerContext) port and trusted host session/authorization providers. It contains an in-memory request-ID cache (4,096 entries) and session map (256 entries). Both are volatile and lost on restart.

The dispatcher is transport-neutral. It does not create a Windows Named Pipe, configure a DACL, authenticate a real OS client token, establish a registered Service SID, provide durable replay protection or recover sessions after restart.

The trusted openTaskSession dependency must reload the full mandate/consent/manifest/route/revocation chain. The trusted authorizeOperation dependency must revalidate current authority for each operation. Those production providers are not supplied by these modules.

## Tests

The recovery suite exercises canonical JSON, exact envelope and operation allowlists, frame bounds, session principal binding, expiry, replay within one dispatcher lifetime, allowlisted status/error output and Service SID candidate derivation. All dependencies are synthetic; the tests do not install services, create pipes or access Windows trust stores.

The modules remain candidates only. Production use requires the complete 43-role Host Authority provider graph, OS-authenticated peer identity, protected service ACL/identity, durable session/replay recovery, and independent mandate/consent/revocation evidence. The 43-role preflight remains BLOCKED.
