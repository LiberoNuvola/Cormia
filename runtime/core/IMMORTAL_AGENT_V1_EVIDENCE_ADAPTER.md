# IMMORTAL Agent Task Store v1 → Cormia Model Evidence adapter

- Status: implemented host-port adapter contract; no production filesystem reader or Agent wiring
- Runtime: Cormia Core, read-only, local evidence analysis only
- Source: IMMORTAL Local Agent Task Store v1 and data/evidence/<task-id>-attempt-<n>.json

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
- avoid a time-of-check/time-of-use gap, for example through stable file-handle reads and revalidation of task/attempt binding;
- expose no generic path argument, directory listing, write operation or task mutation.

The repository does not yet provide this host filesystem reader. The old aggregate probe remains unchanged and continues to emit only counts/summary metadata; this bridge does not repurpose it or export its output as evidence.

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

The Node contract tests use synthetic in-memory Task Store/sidecar snapshots. They verify exact task/attempt/path binding, non-running status, bounded content, fixed evidence references, release behavior and sanitizer ordering through the generic resolver. They are not a Windows filesystem integration test and do not read the user's live Agent files.

A later host implementation must add Windows tests for root pinning, reparse points/symlinks, atomic replacement, concurrent Agent writes, snapshot consistency, ACLs and failure recovery before any live Agent UI wiring is enabled.
