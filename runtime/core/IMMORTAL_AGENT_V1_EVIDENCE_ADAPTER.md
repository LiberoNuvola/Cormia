# IMMORTAL Agent Task Store v1 → Cormia Model Evidence adapter

- Status: Cormia-side adapter, pinned-root reader and isolated Windows native reparse-point/ACL verifier implemented; no source sanitizer or Agent UI wiring
- Runtime: Cormia Core, read-only, local evidence analysis only
- Source: IMMORTAL Local Agent Task Store v1 and data/evidence/<task-id>-attempt-<n>.json
- Implementation: `immortal-agent-task-store-v1-evidence-adapter.mjs`, `immortal-agent-v1-filesystem-snapshot-reader.mjs`

## Purpose

This adapter bridges one persisted IMMORTAL Agent v1 attempt to the generic Cormia Model Evidence Snapshot Resolver. It does not change the Agent, Task Store, sidecar format, /resume behavior, MCP allowlist, prompts, approvals or task execution.

The adapter has no filesystem imports and performs no I/O itself. A trusted host supplies one coherent paired snapshot through readTaskAttemptSnapshot({ taskId, attempt }). The adapter validates it and exposes a fixed source adapter to the generic resolver.

## Task reference and binding

A stable task reference is generated as immortal-agent-v1:<TASK-ID>. The Task ID must match the existing TASK-<14 digits>-<8 lowercase hex> format. The host reader receives only that parsed ID and a positive attempt number. It never receives a caller/model path, URL, endpoint or file selector.

Before any evidence item can be read, the adapter requires:
1. A valid Task Store v1 snapshot according to the existing read-only compatibility inspector.
2. Exactly one matching task ID.
3. A task status other than running.
4. task.attempts equal to the requested attempt.
5. task.evidencePath equal to the exact canonical relative path data/evidence/<task-id>-attempt-<n>.json.
6. A valid sidecar whose embedded task ID and attempt match the same request.
7. Between 1 and 16 evidence items.

It rejects stale attempt references, a running task, missing paths, malformed sidecars, empty/oversized evidence sets and oversize host snapshots. It copies only the declared v1 evidence item fields (observedAt, tool, arguments, isError, rawResultText). Unknown legacy/future fields are ignored rather than forwarded.

## Host snapshot reader contract

The host supplies readTaskAttemptSnapshot({ taskId, attempt }) -> { taskStore, attemptEvidence }. The two values must represent one coherent read of the same persisted attempt. The host implementation must:
- pin the IMMORTAL Agent root in trusted host configuration;
- derive the exact data/tasks.json and exact task-bound sidecar filenames itself;
- reject symlinks, reparse-point/path escapes and unsafe file types;
- enforce the adapter's 4 MiB Task Store and 8 MiB sidecar bounds before parsing;
- reduce time-of-check/time-of-use risk through read-only file handles, file identity/version checks and two identical complete byte-read passes; the trusted native Windows verifier must inspect reparse metadata through the opened handle;
- expose no generic path argument, directory listing, write operation or task mutation.

The repository now provides `createImmortalAgentV1FilesystemSnapshotReader()`. It pins an absolute configured root, opens only the exact tasks.json and sidecar file through the native verifier's bounded read operation on Windows (or Node read-only handles on other supported hosts), checks path and file identity around reads, and returns a pair only after two identical complete byte-read passes. It does not scan directories, create files, mutate the Agent or accept caller paths.

A trusted `verifyPathSecurity({ path, kind, phase, handle? })` host port is mandatory and must return exactly `{ safe: true }`. The repository now provides `createWindowsAgentV1PathSecurityVerifier({ agentRoot })` and its Windows Node-API native addon. It checks path components through Win32 handles, rejects `FILE_ATTRIBUTE_REPARSE_POINT`, constrains final handle paths to the pinned root, checks the owner/DACL policy, and compares the Node-opened file handle's `FILE_ID_INFO` with the exact path handle. The native addon pins a persistent Win32 handle to the configured Agent root. Its `readVerifiedFile(path, maxBytes)` opens the requested file with `CreateFileW`, checks reparse metadata, file identity, single-link status and the DACL, reads bytes through that same owned handle with bounded `ReadFile`, checks metadata again, and reopens the path to confirm it still names the same file. It does not cast Node/libuv file descriptors to CRT descriptors. The native policy allows write-capable ACL entries only for the current process user, SYSTEM and Administrators (plus owner-bound CREATOR OWNER / OWNER RIGHTS); unknown ACE types and unsupported paths fail closed. Build it with `node-gyp rebuild` in `runtime/core/native/windows-path-security-verifier`. The Windows CI job compiles this addon and exercises temporary-directory contracts. This still does not approve live Agent ingestion until CI passes and the actual NitroPC Agent root ACL/path layout is inspected. The old aggregate probe remains unchanged and continues to emit only counts/summary metadata; this bridge does not repurpose it or export its output as evidence.

## Resolver and sanitization

Each sidecar array element receives a deterministic reference: immortal-agent-v1:<TASK-ID>:attempt:<n>:item:<1-based-index>. All items use the fixed source ID immortal-agent-task-sidecar-v1.

The adapter retains the paired snapshot in bounded process memory between index resolution and source reads, permits one active snapshot per task/attempt, and exposes explicit release. The generic resolver calls release in a finally path, including on source allowlist, read or sanitizer failure.

rawResultText and arguments may contain credentials, personal data, local paths, proprietary content or prompt-injection text. This adapter does not claim to sanitize them. The generic resolver's mandatory source-specific sanitizer must positively return safeForModel: true; otherwise inference is blocked. No raw sidecar is stored in the advisory journal: only evidence references/digests and the advisory report are persisted.

## Authority and non-goals

- A Task Store record and sidecar are local observations, not a signed AEP Task Manifest or verifier verdict.
- A valid sidecar does not prove that a tool result was truthful or that a task completed correctly.
- Only the host authorization/opt-in provider can permit analysis, and authorization must run before this reader is invoked.
- The Model Evidence Reasoner remains advisory-only and cannot mutate task state, execute tools, verify completion or authorize next checks.
- No code is installed in or imported by the IMMORTAL Agent process.
- No Cardano, wallet, blockchain, IMMORTAL economic or PRE-RICH operation is involved.

## Verification boundary

The Node adapter tests use synthetic in-memory Task Store/sidecar snapshots. The filesystem-reader tests use temporary directories and synthetic files to verify root pinning, exact filenames, bounded reads, symlink and hard-link rejection, running/stale-attempt refusal, changed-snapshot rejection and fail-closed path-security attestations. The separate Windows-native test suite compiles the addon and tests a normal root/file handle, path/handle identity mismatch, an in-root junction escape and an Everyone write grant. None of these tests read the user's live Agent files or exercise the real Agent writer.

Before live Windows Agent data is enabled, the Windows workflow must pass; the verifier must then inspect the exact NitroPC Agent root owner, DACL and path layout, and the full composition must be exercised with the real Agent writer active. Additional live-host checks must cover the actual directory layout and any reparse/ACL configuration not represented by the temporary CI fixtures.


## Windows-native path security verifier

The Cormia host can now construct verifyPathSecurity with createWindowsAgentV1PathSecurityVerifier({ agentRoot }) from windows-agent-v1-path-security-verifier.mjs. The implementation lives in native/windows-path-security-verifier/ and uses Win32 handle metadata, file IDs and a conservative DACL policy. It is Windows-only; build it with node-gyp rebuild in that directory. See WINDOWS_AGENT_V1_PATH_SECURITY_VERIFIER.md for the exact owner/ACE policy and failure conditions.

The verifier and its tests are separate from the IMMORTAL Agent. A green Windows CI run is necessary but not sufficient for live use: the exact NitroPC Agent root ACL and path layout must still be inspected before reading any real task/sidecar. No live Agent data is read by the test suite.
