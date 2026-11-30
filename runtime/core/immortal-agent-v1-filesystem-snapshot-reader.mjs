/**
 * Host-only, read-only filesystem reader for IMMORTAL Agent Task Store v1.
 *
 * The Agent remains the only writer. This reader pins one configured root,
 * derives only data/tasks.json and the exact task-attempt sidecar path, and
 * returns a paired snapshot only after two identical read passes.
 *
 * A trusted host verifier is mandatory. On Windows, inject the isolated
 * Cormia native verifier from windows-agent-v1-path-security-verifier.mjs.
 */
import { open, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  inspectAttemptEvidenceV1,
  inspectTaskStoreV1
} from "../reference-worker/immortal-agent-task-store-v1-adapter.mjs";

const TASK_ID_PATTERN = /^TASK-[0-9]{14}-[0-9a-f]{8}$/;
const MAX_TASK_STORE_BYTES = 4 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 8 * 1024 * 1024;
const DEFAULT_STABILITY_ATTEMPTS = 3;

export class ImmortalAgentV1FilesystemSnapshotReaderError extends Error {
  constructor(code) {
    super(code);
    this.name = "ImmortalAgentV1FilesystemSnapshotReaderError";
    this.code = code;
  }
}

function normalizeHostPathForComparison(value) {
  let normalized = path.normalize(value);
  if (process.platform === "win32") {
    // Node/libuv realpath may return the Win32 extended-length prefix while
    // the native verifier exposes the equivalent DOS drive path. Compare
    // these two local-drive spellings consistently; do not rewrite UNC paths.
    const isExtendedLocalDrivePath =
      normalized.length >= 7 &&
      normalized.charCodeAt(0) === 92 &&
      normalized.charCodeAt(1) === 92 &&
      normalized[2] === "?" &&
      normalized.charCodeAt(3) === 92 &&
      /^[a-z]:/i.test(normalized.slice(4)) &&
      normalized.charCodeAt(6) === 92;
    if (isExtendedLocalDrivePath) normalized = normalized.slice(4);
  }
  return normalized;
}

function samePath(left, right) {
  const a = normalizeHostPathForComparison(left);
  const b = normalizeHostPathForComparison(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function isWithin(parent, target) {
  const normalizedParent = normalizeHostPathForComparison(parent);
  const normalizedTarget = normalizeHostPathForComparison(target);
  const relative = path.relative(normalizedParent, normalizedTarget);
  return relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative);
}

function sameIdentity(left, right) {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.birthtimeMs === right.birthtimeMs &&
    left.isFile() === right.isFile() &&
    left.isDirectory() === right.isDirectory();
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sameVersion(left, right) {
  return sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function parseJson(buffer, code) {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError(code);
  }
}

async function requirePathApproval(verifier, filePath, kind, phase, handle) {
  let result;
  try {
    result = await verifier(Object.freeze({
      path: filePath,
      kind,
      phase,
      ...(handle ? { handle } : {})
    }));
  } catch {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("PATH_SECURITY_VERIFICATION_FAILED");
  }
  if (!result || result.safe !== true ||
      Object.keys(result).some(key => key !== "safe")) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("PATH_SECURITY_NOT_CONFIRMED");
  }
}

async function assertSafeDirectory(
  directoryPath,
  rootRealPath,
  verifier,
  rootIdentity,
  nativeRootPinned = false
) {
  await requirePathApproval(verifier, directoryPath, "directory", "before");
  let stat;
  let resolved;
  try {
    stat = await lstat(directoryPath);
    // The native Win32 verifier resolves and checks every path component via
    // no-follow handles against its pinned root. Avoid comparing its DOS
    // handle path with Node realpath's potentially different Win32 spelling.
    resolved = nativeRootPinned ? directoryPath : await realpath(directoryPath);
  } catch {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("DIRECTORY_UNAVAILABLE");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (!nativeRootPinned && (
        !samePath(resolved, directoryPath) ||
        (directoryPath !== rootRealPath && !isWithin(rootRealPath, resolved))
      ))) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("UNSAFE_DIRECTORY");
  }
  if (directoryPath === rootRealPath && rootIdentity &&
      !sameIdentity(stat, rootIdentity)) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("PINNED_ROOT_CHANGED");
  }
  await requirePathApproval(verifier, directoryPath, "directory", "after");
  return stat;
}

async function readBoundedRegularFile({
  filePath,
  rootRealPath,
  maxBytes,
  verifier
}) {
  await requirePathApproval(verifier, filePath, "file", "before");

  // A Windows native verifier may own the Win32 file handle and perform the
  // bounded read itself. This keeps path/ACL/file identity checks and ReadFile
  // on the same native handle; Node/libuv descriptors are never cast to HANDLE.
  if (typeof verifier.readFile === "function") {
    let bytes;
    try {
      bytes = await verifier.readFile(filePath, maxBytes);
    } catch (error) {
      if (error?.code === "EVIDENCE_FILE_TOO_LARGE") {
        throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_TOO_LARGE");
      }
      if (error?.code === "PATH_SECURITY_NOT_CONFIRMED" ||
          error?.code === "UNSAFE_EVIDENCE_FILE") {
        throw new ImmortalAgentV1FilesystemSnapshotReaderError(
          error.code === "UNSAFE_EVIDENCE_FILE"
            ? "UNSAFE_EVIDENCE_FILE"
            : "PATH_SECURITY_NOT_CONFIRMED"
        );
      }
      if (error?.code === "EVIDENCE_FILE_CHANGED") {
        throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_CHANGED");
      }
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_READ_FAILED");
    }
    if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes) {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError(
        bytes?.length > maxBytes ? "EVIDENCE_FILE_TOO_LARGE" : "EVIDENCE_FILE_READ_FAILED"
      );
    }
    await requirePathApproval(verifier, filePath, "file", "after");
    return Buffer.from(bytes);
  }

  let beforePathStat;
  let resolvedBefore;
  try {
    beforePathStat = await lstat(filePath);
    resolvedBefore = await realpath(filePath);
  } catch {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_UNAVAILABLE");
  }
  if (!beforePathStat.isFile() || beforePathStat.isSymbolicLink() ||
      beforePathStat.nlink !== 1 ||
      !samePath(resolvedBefore, filePath) ||
      !isWithin(rootRealPath, resolvedBefore)) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("UNSAFE_EVIDENCE_FILE");
  }
  if (beforePathStat.size > maxBytes) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_TOO_LARGE");
  }

  let handle;
  try {
    handle = await open(filePath, "r");
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.nlink !== 1 ||
        !sameIdentity(beforePathStat, openedStat) ||
        openedStat.size > maxBytes) {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_CHANGED");
    }
    await requirePathApproval(verifier, filePath, "file", "open", handle);

    // Read at most maxBytes + 1 bytes, even if the file grows after fstat.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const length = Math.min(64 * 1024, buffer.length - offset);
      const { bytesRead } = await handle.read(buffer, offset, length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_TOO_LARGE");
    }

    const afterHandleStat = await handle.stat();
    let afterPathStat;
    let resolvedAfter;
    try {
      afterPathStat = await lstat(filePath);
      resolvedAfter = await realpath(filePath);
    } catch {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_CHANGED");
    }
    if (!sameVersion(openedStat, afterHandleStat) ||
        !sameVersion(beforePathStat, afterPathStat) ||
        !samePath(resolvedAfter, filePath)) {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_CHANGED");
    }
    await requirePathApproval(verifier, filePath, "file", "after-read", handle);
    return Buffer.from(buffer.subarray(0, offset));
  } catch (error) {
    if (error instanceof ImmortalAgentV1FilesystemSnapshotReaderError) throw error;
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("EVIDENCE_FILE_READ_FAILED");
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // A close error cannot turn a rejected read into accepted evidence.
      }
    }
  }
}

function validateTaskBinding(taskStore, taskId, attempt) {
  const inspected = inspectTaskStoreV1(taskStore);
  if (!inspected.valid) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("TASK_STORE_INVALID");
  }
  const task = taskStore.tasks.find(item => item.id === taskId);
  if (!task) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("TASK_NOT_FOUND");
  }
  if (task.status === "running") {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("ATTEMPT_IS_RUNNING");
  }
  if (task.attempts !== attempt) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("TASK_ATTEMPT_NOT_CURRENT");
  }
  const expectedEvidencePath = "data/evidence/" + taskId +
    "-attempt-" + attempt + ".json";
  if (task.evidencePath !== expectedEvidencePath) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("TASK_EVIDENCE_PATH_MISMATCH");
  }
}

function validateSidecar(sidecar, taskId, attempt) {
  const inspected = inspectAttemptEvidenceV1(sidecar, { taskId, attempt });
  if (!inspected.valid) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("ATTEMPT_SIDECAR_INVALID");
  }
}

function validateRequest(value) {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== 2) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("SNAPSHOT_REQUEST_INVALID");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" ||
        (key !== "taskId" && key !== "attempt") ||
        !descriptors[key]?.enumerable ||
        !Object.hasOwn(descriptors[key], "value")) {
      throw new ImmortalAgentV1FilesystemSnapshotReaderError("SNAPSHOT_REQUEST_INVALID");
    }
  }
  const taskId = descriptors.taskId?.value;
  const attempt = descriptors.attempt?.value;
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId) ||
      !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 1_000_000) {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("SNAPSHOT_REQUEST_INVALID");
  }
  return Object.freeze({ taskId, attempt });
}

/**
 * Create an immutable reader pinned to one configured Agent root.
 *
 * verifyPathSecurity is a trusted OS-specific host port. It must return exactly
 * { safe: true } for every approved directory/file phase. On Windows, inspect
 * the FILE_ATTRIBUTE_REPARSE_POINT bit through native handle metadata when a
 * file handle is supplied; also validate the pinned-root ACL policy.
 */
export async function createImmortalAgentV1FilesystemSnapshotReader({
  agentRoot,
  verifyPathSecurity,
  stabilityAttempts = DEFAULT_STABILITY_ATTEMPTS
} = {}) {
  if (typeof agentRoot !== "string" || agentRoot.length === 0 ||
      !path.isAbsolute(agentRoot)) {
    throw new TypeError("agentRoot must be an absolute host-configured path.");
  }
  if (typeof verifyPathSecurity !== "function") {
    throw new TypeError("A trusted OS path/reparse-point security verifier is required.");
  }
  if (!Number.isSafeInteger(stabilityAttempts) ||
      stabilityAttempts < 1 || stabilityAttempts > 5) {
    throw new TypeError("stabilityAttempts must be an integer from 1 through 5.");
  }

  const configuredRoot = path.resolve(agentRoot);
  await requirePathApproval(verifyPathSecurity, configuredRoot, "directory", "configure");

  // The native Windows port exposes the canonical DOS path obtained from the
  // pinned Win32 directory handle. It is authoritative for path spelling,
  // reparse-point rejection and containment; Node's realpath may use a
  // different extended-length/8.3 spelling for the same directory.
  const nativePinnedRootPath =
    process.platform === "win32" &&
    typeof verifyPathSecurity.pinnedRootPath === "string" &&
    path.isAbsolute(verifyPathSecurity.pinnedRootPath)
      ? path.resolve(verifyPathSecurity.pinnedRootPath)
      : null;

  let rootStat;
  let rootRealPath;
  try {
    rootStat = await lstat(nativePinnedRootPath ?? configuredRoot);
    rootRealPath = nativePinnedRootPath ?? await realpath(configuredRoot);
  } catch {
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("AGENT_ROOT_UNAVAILABLE");
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() ||
      (!nativePinnedRootPath && !samePath(rootRealPath, configuredRoot))) {
    if (process.platform === "win32" && !nativePinnedRootPath) {
      console.error("Cormia reader root canonicality diagnostic", JSON.stringify({
        configuredRoot,
        rootRealPath,
        normalizedConfiguredRoot: normalizeHostPathForComparison(configuredRoot),
        normalizedRootRealPath: normalizeHostPathForComparison(rootRealPath),
        isDirectory: rootStat.isDirectory(),
        isSymbolicLink: rootStat.isSymbolicLink()
      }));
    }
    throw new ImmortalAgentV1FilesystemSnapshotReaderError("AGENT_ROOT_NOT_CANONICAL");
  }
  await requirePathApproval(verifyPathSecurity, rootRealPath, "directory", "pinned");

  const rootIdentity = rootStat;
  const dataPath = path.join(rootRealPath, "data");
  const evidenceDirectory = path.join(dataPath, "evidence");
  const taskStorePath = path.join(dataPath, "tasks.json");

  async function readTaskAttemptSnapshot(input) {
    const request = validateRequest(input);
    await assertSafeDirectory(
      rootRealPath, rootRealPath, verifyPathSecurity, rootIdentity,
      Boolean(nativePinnedRootPath)
    );
    await assertSafeDirectory(
      dataPath, rootRealPath, verifyPathSecurity, undefined,
      Boolean(nativePinnedRootPath)
    );
    await assertSafeDirectory(
      evidenceDirectory, rootRealPath, verifyPathSecurity, undefined,
      Boolean(nativePinnedRootPath)
    );

    const sidecarPath = path.join(
      evidenceDirectory,
      request.taskId + "-attempt-" + request.attempt + ".json"
    );

    for (let pass = 0; pass < stabilityAttempts; pass++) {
      const taskBytesA = await readBoundedRegularFile({
        filePath: taskStorePath,
        rootRealPath,
        maxBytes: MAX_TASK_STORE_BYTES,
        verifier: verifyPathSecurity
      });
      const taskStoreA = parseJson(taskBytesA, "TASK_STORE_JSON_INVALID");
      validateTaskBinding(taskStoreA, request.taskId, request.attempt);

      const sidecarBytesA = await readBoundedRegularFile({
        filePath: sidecarPath,
        rootRealPath,
        maxBytes: MAX_SIDECAR_BYTES,
        verifier: verifyPathSecurity
      });
      const attemptEvidenceA = parseJson(sidecarBytesA, "ATTEMPT_SIDECAR_JSON_INVALID");
      validateSidecar(attemptEvidenceA, request.taskId, request.attempt);

      // Re-read both exact files. A pair is returned only when both byte
      // sequences are identical across the complete two-read window.
      const taskBytesB = await readBoundedRegularFile({
        filePath: taskStorePath,
        rootRealPath,
        maxBytes: MAX_TASK_STORE_BYTES,
        verifier: verifyPathSecurity
      });
      const sidecarBytesB = await readBoundedRegularFile({
        filePath: sidecarPath,
        rootRealPath,
        maxBytes: MAX_SIDECAR_BYTES,
        verifier: verifyPathSecurity
      });

      if (taskBytesA.equals(taskBytesB) && sidecarBytesA.equals(sidecarBytesB)) {
        return Object.freeze({
          taskStore: taskStoreA,
          attemptEvidence: attemptEvidenceA
        });
      }
    }

    throw new ImmortalAgentV1FilesystemSnapshotReaderError("SNAPSHOT_CHANGED_DURING_READ");
  }

  return Object.freeze({
    contractVersion: "cormia.immortal-agent-v1-filesystem-snapshot-reader/0.1",
    readTaskAttemptSnapshot
  });
}
