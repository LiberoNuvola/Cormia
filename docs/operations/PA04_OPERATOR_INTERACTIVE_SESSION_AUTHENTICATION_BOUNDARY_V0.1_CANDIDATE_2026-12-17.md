# PA-04 — Windows interactive operator-session authentication boundary

**Date:** 2026-12-17  
**Status:** source-grounded candidate; not an ADR; not adopted  
**Scope:** authenticate the Windows account/logon session and broker process that presents a project-mandate consent interaction to Host Authority. This document does not define or adopt the consent receipt, TTL, sequence/replay, denial journal or recovery semantics.

## 1. Decision boundary

Three separate facts must be proven and must not be collapsed:

1. **OS account/logon-session identity:** Windows authenticates the user SID and logon session represented by the Named Pipe client token.
2. **Approved broker process identity:** Host Authority establishes that the connecting process is the installed, approved local consent broker running in that logon session.
3. **Explicit mandate decision:** the trusted broker UI records one explicit user action over the exact Host Authority-supplied mandate intent and challenge.

The first two do not prove the third. A valid SID or an active WTS session is not consent. A correctly authenticated broker process does not prove a human read the entire mandate. The broker UI and package remain part of the trusted computing base and must be independently protected and reviewed.

This is a transport/identity boundary only. It must not change active PA-04 v0.1 schemas/resolvers, adopt PA-04 v0.2, decide a receipt profile, or decide journal/sequence/recovery policy.

## 2. Existing source and owner constraints

- The Windows process-principal provider resolves the calling process token. When Host Authority runs as a service, that is the service process identity, not the interactive operator.
- The existing Runtime Named Pipe authenticates the Runtime service. Do not widen it or reuse it as the user-consent channel.
- PA-04 already has a separate candidate private Host Authority control channel for Runtime peer-exit; it proves Runtime process-incarnation facts only. Do not reinterpret that Runtime peer envelope as operator identity.
- The Project Mandate Store is a separate read-only reader. This contract does not add a mandate writer or broaden its DACL.
- The active consent/mandate v0.1 digest relationship has an issuance circularity. PA-04 v0.2's two-digest approach remains NOT ADOPTED; active v0.1 behavior must remain unchanged.
- Owner ruling DEN-01b is partial: only an explicit deny action authenticated through the broker/operator boundary and bound to the exact mandate intent, interaction and challenge may be classified as user denial. Timeout, UI close, pre-decision cancellation, lost session, broker failure, identity failure, challenge mismatch, signing-key failure and trusted-time failure are distinct typed fail-closed outcomes; none may be fabricated as denial.

## 3. Host-to-broker topology

Use a distinct local-only operator broker endpoint owned by the existing Host Authority service. Do not create a second Windows service, generic broker daemon, second Supervisor, or alternate Runtime pipe.

Proposed message flow:

1. A trusted Host Authority coordinator creates a pending interaction from host-resolved project/mandate inputs. The project, repository, workspace, mandate digest, issuer, challenge, interaction ID and one-time request nonce are fixed by Host Authority, not by model or broker request JSON.
2. The Host Authority service exposes a fixed local Named Pipe endpoint with an explicit, reviewed DACL and remote-client rejection. The endpoint is not discoverable/configurable through task or model input.
3. The installed interactive broker connects from the operator's Windows logon session.
4. The native Host Authority server authenticates the actual pipe client token and process instance before accepting an interaction response.
5. The broker displays the Host Authority-supplied mandate intent and challenge in its trusted local UI. The UI records an explicit approve/deny action and challenge confirmation; the broker cannot change the intent or choose a project.
6. Host Authority revalidates the same operator session and broker process immediately before accepting the decision. A disconnected/ended session, process exit, expired pending interaction or failed revalidation produces a typed non-approval, not a denial.
7. Only a separate, version-specific consent verifier and the approved PA-04 transaction/recovery path may turn the broker action into a verified receipt. This document does not implement that step.

The broker response is never authority merely because the broker signs or echoes it. Host Authority binds it to the native authenticated peer context captured for that pipe connection.

## 4. Native Windows peer capture — required sequence

The native server must derive every identity attribute from OS handles and APIs. It must not accept SID, user name, session ID, PID, creation time, logon LUID, process path, broker ID, executable hash or operator principal from request JSON.

For each one-request pipe connection:

1. Obtain the client PID from the server pipe handle with GetNamedPipeClientProcessId; obtain the client Session ID from the same handle with GetNamedPipeClientSessionId.
2. Read exactly one bounded request frame. Immediately call ImpersonateNamedPipeClient on that server pipe handle. **If impersonation fails, abort the request.** Never continue under the Host Authority service token as a fallback. Always call RevertToSelf in a guaranteed cleanup path.
3. Open the impersonation thread token with query-only access. Capture:
   - TokenUser SID;
   - TokenSessionId;
   - TokenStatistics.AuthenticationId (the logon-session LUID);
   - TokenType and TokenImpersonationLevel;
   - relevant restricted-token / AppContainer facts needed by the chosen broker packaging policy.
4. Compare the token TokenSessionId with the Session ID retrieved from the actual pipe handle. A mismatch fails closed. Do not infer identity from WTSUserName, domain strings or caller-supplied names.
5. Open and retain the client process handle using the PID obtained from the pipe handle. Cross-check the process ID from that handle, obtain the process creation FILETIME with GetProcessTimes, and read the process primary token's user SID. It must match the pipe-impersonated TokenUser SID. Retaining the handle permits the Host Authority monitor to detect process exit without trusting PID reuse.
6. Query the corresponding local WTS session with WTSQuerySessionInformation and require a successful, policy-allowed connection state. The initial candidate allows only WTSActive; WTSDisconnected, WTSConnected, WTSConnectQuery, listener, reset, down and unknown states cannot submit a consent decision. The policy must separately define console and RDP support; do not assume the numeric Session ID alone proves an interactive user.
7. Re-read the pipe client PID, verify the retained process handle remains live and repeat the token/session bindings before accepting the response.
8. Resolve the SID against a **host-owned operator enrollment registry**. The registry must return an active operator principal reference and permitted consent scope. No automatic first-use enrollment, Administrators-group inference, username match or SID self-registration is allowed.
9. Verify the broker executable identity from the retained process: canonical protected installation path, no reparse substitution, file identity, expected signer/package identity and approved version/hash. The broker install directory and binary must not be writable by the ordinary operator, Runtime or model. The exact package/signer enrollment mechanism remains a separate security decision.
10. Construct an internal, immutable peer context and bind it to this process handle, logon LUID, WTS Session ID, operator SID, enrolled principal, installation scope and pending interaction. Do not serialize it into an ordinary model/Runtime request.

The precise API error paths, access masks, impersonation level, token integrity/restriction policy, process-handle rights and WTS buffer cleanup must be frozen in the native implementation and covered by Windows tests. Any missing field or failed OS call is a typed authentication failure.

## 5. Stable operator principal versus ephemeral operator session

Keep two identifiers:

- **Operator principal:** stable host-enrolled reference for the Windows user SID, bound to the Cormia installation. It is not a display name and is never supplied by the broker.
- **Operator session:** ephemeral reference for this authenticated logon/process instance. Its derivation should be domain-separated over the installation scope, user SID, logon AuthenticationId, WTS Session ID, pipe client PID, process creation FILETIME and a Host Authority session nonce.

A PID alone is not an identity. A SID alone does not distinguish simultaneous logon sessions or a restarted broker. The AuthenticationId LUID is scoped to the local machine and logon session; it is not a globally unique user identifier. Session and process facts must be compared as a tuple and tied to retained handles.

Do not store raw access tokens, passwords, Kerberos tickets, refresh tokens or private secrets in the broker envelope, route catalog, evidence files, task store or Notion. The broker receives only a bounded, short-lived, interaction-specific request. Any nonce/replay persistence and sequence-consumption rules are intentionally left to the PA-04 owner decision.

## 6. Trusted peer context and bridge boundary

The native component should produce a typed host-side value, not a JSON-shaped identity assertion. The private C#/Node bridge must:

- accept the peer context only from the native pipe capture path;
- authenticate and frame the internal bridge independently of Runtime IPC;
- use exact protocol/version and exact field validation;
- brand the trusted peer in process-local private state (for example, a module-private WeakMap), so a copied JSON object cannot recreate authority;
- pass only an opaque peer reference and narrow consent operations to the orchestrator;
- never expose a general impersonation, token, process handle, pipe handle or arbitrary OS-query method to the model;
- keep the process handle alive until the interaction is terminal and all cleanup/ACK obligations are resolved;
- invalidate the pending interaction synchronously on process exit, logoff, session disconnect or broker replacement, before asynchronous cleanup;
- re-check that the pending interaction, logon LUID, session and broker process remain active after every await and immediately before accepting/anchoring any decision.

The Host Authority service, not the broker or Runtime, owns session invalidation. The notification must not be callable through user-controlled JSON.

## 7. UI and consent binding

The broker may display and collect an action; it may not construct or modify the authority being approved.

Host Authority supplies the immutable view model:
- project and repository identity;
- exact workspace/subpath;
- complete mandate digest and allowed operation families;
- branch/network/resource/retry/expiry/protected-action limits;
- the one-time interaction reference and challenge.

The user action must bind to that exact pending object. A response for another task, project, manifest, mandate digest, challenge, interaction or operator session is rejected. Approve and deny are explicit, mutually exclusive UI actions. A challenge mismatch is not a denial. A close, timeout, lost focus/session, disconnected WTS session, broker exit or Host Authority restart cannot create an approval or a user-denial artifact.

The precise challenge display/confirmation UX remains subject to the PA-04 owner decision; the eight-character digest suffix described in the proposed ADR is a candidate, not an adopted policy. No TTL value, clock source, denial journal, replay sequence or expiry terminalization rule is selected here.

## 8. Separate identity and consent evidence

The eventual verifier must receive two independent inputs:

1. a native-authenticated operator-session proof from the Host Authority pipe boundary; and
2. a broker action bound to the exact pending consent intent/interaction/challenge.

A signed consent receipt may attest that Host Authority recorded the authenticated broker action. It cannot prove a physical human's presence or protect against a compromised broker/UI binary. The broker binary, installation ACL, updater/signing policy, UI process and host session monitor are part of the trust base.

The process identity provider, Runtime Service SID, Project Binding receipt, mandate JWS, route receipt and host signing key are not substitutes for this operator-session proof.

## 9. Required conformance matrix

### Native identity / token tests

- Impersonation failure: request is rejected and no protected operation executes under the service token.
- Wrong/missing impersonation token, anonymous/identification-only token, malformed SID, disabled/un-enrolled SID and restricted/AppContainer cases.
- Pipe PID vs process handle PID mismatch; process token SID vs impersonation SID mismatch; pipe Session ID vs TokenSessionId mismatch.
- Token AuthenticationId or process creation FILETIME changes; process exit; PID reuse; process replacement using the same SID.
- WTS active vs disconnected/locked, connected, connecting, listener, resetting and unavailable states.
- Local console and supported RDP sessions; concurrent sessions of the same SID; service/session-0 client and non-interactive process.
- Wrong executable path, writable install directory, reparse/junction swap, invalid signer/hash/version and broker downgrade.

### Interaction binding tests

- Host-generated pending interaction and nonce only; no task/model-supplied SID, principal, project or digest.
- Correct approve and explicit deny bound to exact challenge and interaction.
- Wrong/missing challenge, duplicate response, changed mandate/project/manifest, expired pending interaction, wrong operator or wrong logon session.
- Broker close, process termination, logoff, session disconnect and Host Authority restart during display and before accept.
- Lost ACK/reconnect and replay must follow a separately adopted PA-04 transaction policy; tests must not invent sequence consumption.

### Integration tests

- The Runtime pipe and Runtime peer-epoch protocol remain byte-for-byte unchanged.
- Host Authority uses its own enrolled operator registry and trusted service identity; Runtime, model and ordinary workspace processes cannot open the writer or inspect native handles/tokens.
- A real Windows named-pipe test exercises impersonation, token tuple, process handle, session query and broker binary verification under the actual Host Authority service identity.
- The actual broker displays the exact host-supplied intent and returns an action; no fake callback or test object may stand in for OS token capture.

## 10. Explicit non-goals and open decisions

Not decided or implemented by this contract:
- PA-04 v0.2 adoption, claim projection, digest/domain tags or version-specific resolver;
- consent TTL, trusted UTC source, uncertainty/freshness/holdover;
- durable interaction/replay namespace, sequence reservation or failure-event disposition;
- PREPARED transaction recovery, abort envelope and anchor commit rules;
- denial receipt form and key-history/compromise rules still open outside the partial DEN-01b classification;
- operator enrollment ceremony, removal/disablement and recovery account;
- broker package/updater technology, signer pin, exact DACL and service launch model;
- production CNG signing, consent receipt provider, protected store, anti-rollback anchor or Host Authority composition.

No operator principal may be considered authenticated until host enrollment and native token/session verification are implemented. No provider becomes production-eligible by implementing this transport contract alone.

## 11. Current status / safe next implementation

- Host Authority role host.operator.consent remains unavailable.
- The existing process-principal provider remains an OS process observation, not an interactive operator broker.
- The Runtime service pipe remains unchanged.
- PA-04 v0.2 remains NOT ADOPTED; active v0.1 schema/resolver and ADRs remain unchanged.
- No service, broker process, operator SID enrollment, ACL, user consent, receipt, key, pin, mandate, route, task session, Resource Lease or TPM/TBS state is created or activated.

The next safe code slice, after owner review of this transport boundary, is a standalone native **read-only peer-capture conformance helper** and test harness. It must only capture and validate the actual pipe peer context; it must not display a consent UI, issue a receipt, advance replay state, write a mandate or alter Runtime IPC.

## 12. Microsoft API references

- [Impersonating a Named Pipe Client](https://learn.microsoft.com/en-us/windows/win32/ipc/impersonating-a-named-pipe-client) — the server thread impersonates the client token; a failed impersonation must never fall back to the server's privileged token.
- [GetNamedPipeClientProcessId](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeclientprocessid) — retrieves the client PID from the actual pipe handle.
- [GetNamedPipeClientSessionId](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeclientsessionid) — retrieves the client Session ID from the actual pipe handle.
- [TOKEN_INFORMATION_CLASS](https://learn.microsoft.com/en-us/windows/desktop/api/winnt/ne-winnt-token_information_class) and [TOKEN_STATISTICS](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-token_statistics) — token session information and the AuthenticationId logon-session LUID.
- [WTSQuerySessionInformation](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/nf-wtsapi32-wtsquerysessioninformationw) and [WTS_CONNECTSTATE_CLASS](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ne-wtsapi32-wts_connectstate_class) — query a session's connection state; WTSActive means signed in and actively connected, while WTSDisconnected includes a disconnected/lock-screen case.


## 13. Peer-capture prototype — first Windows conformance attempt (17 December 2026)

A non-production helper is being developed under `tests/qualification/pa04-operator-peer-capture/`. It captures the actual Named Pipe client PID/session, impersonated TokenUser/TokenSessionId/AuthenticationId, process primary-token identity, process creation FILETIME, process image path and WTS connection state; it retains a process handle to observe exit. It performs no broker enrollment, no UI, no consent decision and no receipt issuance.

The first Windows Actions run [#1](https://github.com/LiberoNuvola/Cormia/actions/runs/49974518806) compiled successfully with zero warnings/errors and passed six synthetic fail-closed policy assertions. The live pipe test then failed at `OpenProcess` with Win32 error 1346 (`ERROR_BAD_IMPERSONATION_LEVEL`). The cause was the order: the helper attempted to open a new process handle while impersonating a client that supplied only `SecurityIdentification`.

The production security boundary was **not** relaxed by requesting a stronger impersonation level. The candidate now opens a query-only/synchronize process handle first, using only the kernel-derived PID from the server pipe handle and the Host Authority service token; it then impersonates the client solely to capture the thread token, calls `RevertToSelf` successfully, and only then queries the already-open process's primary token. If the service cannot open the process handle, the operation remains fail-closed. No SID, PID, session, logon LUID or process identity is accepted from request data.

The workflow now enters the project directory so its `global.json` is honored and explicitly asserts .NET SDK **10.0.405**; the earlier run resolved SDK 11.0.100 because `dotnet --version` was invoked from repository root even though 10.0.405 had been installed.

The correction was followed by the third Windows run below; the helper remains a test-only conformance harness with `ProductionEligible=false` and is not connected to the Host Authority service or Runtime pipe.


### Second Windows run — native WTS cleanup binding

The second Windows Actions run [#2](https://github.com/LiberoNuvola/Cormia/actions/runs/49975132395) verified SDK 10.0.405, built with zero warnings/errors and passed the six synthetic policy assertions. The live Named Pipe path advanced past process-handle acquisition, client impersonation and process/token comparisons, then failed at cleanup with `EntryPointNotFoundException` for `WtsFreeMemory`.

The issue is a case-sensitive Win32 export binding: the exported API name is `WTSFreeMemory`. The P/Invoke now sets `EntryPoint = "WTSFreeMemory"` explicitly. This changes only the native symbol binding; it does not change policy, token rights, impersonation level, WTS acceptance criteria or authority state. A further Windows run is required.

### Third Windows run — live OS peer capture passed (17 December 2026)

The corrected candidate was exercised in [GitHub Actions run #3](https://github.com/LiberoNuvola/Cormia/actions/runs/49975268368), which completed **SUCCESS** on `windows-latest`.

- Pinned SDK check: .NET **10.0.405**.
- Build: **0 warnings / 0 errors**.
- Synthetic policy checks: **6 assertions PASS**, including un-enrolled SID, inactive WTS session, token/session mismatch and invalid token type/impersonation-level rejection.
- Live cross-process Named Pipe capture: **PASS**. The server read the PID and Session ID from the actual pipe handle; captured the impersonation token's SID, TokenSessionId and AuthenticationId; compared the process primary token after `RevertToSelf`; captured process creation FILETIME and image path; observed WTS state `WTSActive`; retained the process handle and observed client exit after ACK.
- The process handle is opened before client impersonation using only the pipe-handle-derived PID and read-only query/synchronize access. This avoids opening a process object while operating under a client token that may offer only `SecurityIdentification`. The client impersonation level was not raised.

The first run's `ERROR_BAD_IMPERSONATION_LEVEL` and second run's `WtsFreeMemory` entry-point casing error remain recorded as diagnostic failures; they were corrected by changing call ordering and specifying the exact `WTSFreeMemory` P/Invoke entry point, respectively. Neither correction weakened the identity boundary.

**Qualification limit:** this is a real Windows OS token/pipe/process/session observation on an ephemeral GitHub-hosted runner, not an operator enrollment or a production service test. The captured runner SID is not a host-enrolled Cormia operator identity. WTSActive does not prove that a human saw or approved the mandate. The harness does not verify a broker package signer/hash, real Host Authority Service SID/DACL, host-owned SID enrollment, user-session UI, consent receipt, replay/TTL/recovery, CNG signing, protected storage or production composition. `ProductionEligible=false` remains unchanged; no broker, service, DACL, user consent, receipt, key, pin, mandate or task session was created.
