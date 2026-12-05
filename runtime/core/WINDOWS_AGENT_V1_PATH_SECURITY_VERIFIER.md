# Windows Agent v1 native path-security verifier

- Status: native Windows component and 8 adversarial Win32 tests passed on GitHub Actions; an additional native-reader composition test and the isolated NitroPC preflight script have been added and await their first CI run; live Agent use remains blocked
- Scope: read-only path, reparse-point, file-identity and ACL verification
- Integration target: createImmortalAgentV1FilesystemSnapshotReader()
- Native source: runtime/core/native/windows-path-security-verifier/

## Purpose

The filesystem snapshot reader's verifyPathSecurity port is now backed by a Windows Node-API native addon. It is not part of the IMMORTAL Agent and is not loaded by the Agent process. The host creates a verifier with one absolute configured Agent root; task IDs, model output and sidecar contents cannot change that root.

The native addon opens path components with CreateFileW using FILE_FLAG_OPEN_REPARSE_POINT and read-only metadata/security access. It checks FILE_ATTRIBUTE_REPARSE_POINT through GetFileInformationByHandleEx(FileAttributeTagInfo), rejects reparse points, verifies the expected file/directory type and checks that final handle paths remain under the configured root.

For file reads, the Windows host adapter uses its private bounded readFile capability. The native addon opens the exact target with a no-follow Win32 handle, checks FILE_ATTRIBUTE_TAG_INFO, final path, FILE_ID_INFO, link count and DACL, reads through that same verified handle with ReadFile, then rechecks identity, size and timestamps and reopens the path to ensure it still names the same file. It does not reinterpret Node's FileHandle.fd or cast a CRT descriptor to HANDLE. The bytes returned are from the verified native handle; a separate path-only approval is not the authority for the read.

## ACL policy

The verifier checks the owner and DACL for the pinned Agent root and every directory/file beneath it that the reader asks it to inspect.

- Allowed object owners: the current process user, NT AUTHORITY\SYSTEM, or BUILTIN\Administrators.
- Write-capable allow ACEs are accepted only for those trusted principals, plus CREATOR OWNER and OWNER RIGHTS ACEs (which apply to the already-validated owner).
- Write-capable grants to Everyone, Authenticated Users, ordinary Users groups or other untrusted SIDs are rejected.
- A missing/null DACL, untrusted owner, unreadable security descriptor, malformed ACL, or ACE type whose semantics are not explicitly supported is rejected.
- Deny ACEs do not create write access and are tolerated when structurally valid.
- The write mask includes generic write/all, file data/append/EA/attribute writes, delete, WRITE_DAC, WRITE_OWNER and directory child deletion/addition rights.

This deliberately conservative policy may reject legitimate enterprise ACL configurations. That is preferable to silently accepting a policy the verifier does not understand. ACL policy changes require code review and Windows tests; callers cannot supply their own SID allowlist.

## Supported paths and operation

Only absolute local drive paths are accepted. UNC/network paths, device paths, paths outside the configured root, failed Win32 metadata/security calls, unsupported ACE types and handle/file-ID mismatches fail closed.

The addon performs no file writes, directory creation, permission changes, ACL repair, task mutation or Agent installation. It does not scan directories. The native build is produced from source on Windows using node-gyp rebuild in runtime/core/native/windows-path-security-verifier.

Host composition:

```js
const verifyPathSecurity = createWindowsAgentV1PathSecurityVerifier({
  agentRoot: pinnedAgentRoot
});
const reader = await createImmortalAgentV1FilesystemSnapshotReader({
  agentRoot: pinnedAgentRoot,
  verifyPathSecurity
});
```

On Windows the verifier exposes an internal bounded `readFile(path, maxBytes)` capability. The filesystem reader detects this host capability and routes file reads through it; Linux and other hosts without that capability retain the existing Node file-handle implementation and its injected path verifier.

## Verification boundary and remaining limits

The Windows workflow compiles the native addon and runs tests against temporary directories. Its initial run compiled successfully and passed ordinary root/file reading, junction escape rejection, an Everyone write-grant rejection and outside-root rejection. The hard-link rejection test exposed an error-code classification mismatch; the path remained fail-closed. A narrow no-follow diagnostic classification fix has since been hardened to recheck the pinned root, final path and DACL. Additional tests now cover root ACL changes after pinning, file ACL changes, file reparse points and UNC-root rejection. These revised native changes and tests are awaiting a fresh Windows execution; they are not yet validated by CI. These are host CI tests, not a test of the user's real Agent directory or its active writer.

The filesystem reader still uses repeated complete byte reads rather than a cross-file transactional lock. The native reader narrows path/reparse/ACL and pathname substitution risks by checking and reading through the same native file handle; it does not prove a transactionally consistent snapshot if an authorized Agent writer updates tasks.json and its sidecar during the read. The reader's repeated-byte equality check remains the consistency guard.

Do not enable live Agent evidence ingestion until the Windows workflow is green and the exact NitroPC Agent root ACL, owner and path layout have been inspected with this verifier. No real Agent task or sidecar is read by these tests. The Agent, its Task Store, /resume, prompts, MCP allowlist, approvals, execution semantics and Dagu workflows remain untouched.


## Isolated NitroPC preflight

Run from the Cormia repository root in PowerShell:

```powershell
.\scripts\Invoke-CormiaWindowsAgentV1Preflight.ps1
```

The script requires Windows, Node.js/npm and a working Visual Studio C++ Build Tools installation. It uses an installed `node-gyp` when present, otherwise obtains an ephemeral copy through `npm exec`. It builds the Node-API addon and runs the native verifier tests plus the filesystem snapshot reader tests. The native suite uses only fresh temporary directories; the new integration test composes the native verifier with the reader over synthetic Task Store and sidecar files.

The script intentionally has no parameter for an Agent root. It must not be changed to inspect the real Agent directory as part of this preflight. A successful result prints `CORMIA_WINDOWS_AGENT_V1_PREFLIGHT=PASS`. That result certifies only the local native build and isolated fixtures, not the real Agent directory's ACL, owner, layout or active-writer behavior.
