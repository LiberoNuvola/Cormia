# Cormia filesystem effect durability boundary v0.1

**Status:** implementation boundary statement for C-04; not a production-readiness claim.

## What the current implementation establishes

The filesystem Effect Journal is append-only and verifies its complete digest chain when reading. Journal records are written through a file handle and synchronized before the append operation returns. Workspace create/replace operations synchronize the file handle before recording a terminal receipt. The host reconciler can inspect pending intents and classify an observed target as complete, safe to retry, or blocked. It does not repair files, perform retries, or infer that an unobservable target is absent.

These properties are intended to support recovery from a **worker/process interruption while the host operating system and its filesystem remain available**, subject to the durability semantics of the configured local filesystem.

## What is not established

The current implementation does not synchronize every affected parent directory after creating a journal, creating a new workspace file, creating parent directories, or atomically renaming a replacement into place. It therefore does **not** establish that the directory entry and its ordering relative to the journal receipt survive sudden power loss, kernel crash, storage-controller loss, or filesystem corruption.

A successful file-handle sync is not, by itself, proof that the containing directory entry and all rename metadata are durable across those events. No C-04 qualification should describe the present implementation as power-loss durable or as a complete storage transaction.

## Operational boundary

- Use a host-controlled local filesystem with documented fsync/flush semantics.
- Treat process-crash recovery as the currently qualified scope.
- Treat machine/OS crash or power-loss recovery as unqualified; after such an event, require host inspection of the filesystem and both journals before resuming.
- Never translate a missing, unreadable, or digest-inconsistent target into an automatic retry.
- A terminal receipt proves only the recorded filesystem observation; it is not proof of whole-task completion.

## Qualification required to widen this boundary

A future durability upgrade must synchronize the containing directory after file creation and rename, establish equivalent semantics on supported Windows filesystems (or explicitly declare a narrower platform profile), and exercise crash/power-loss ordering with independent observation of both the target and journal. Until that work is complete, the narrower process-interruption contract above remains normative for C-04.