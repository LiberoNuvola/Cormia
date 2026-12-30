/**
 * Read-only, task-worktree-scoped workspace adapters for the Cormia Project Runtime.
 *
 * These adapters are safe only when registered in a host-owned Project Runtime
 * operationAdapters registry, behind the existing Capability Broker and trusted
 * Task Authority. The read-policy provider must return an already-verified,
 * immutable projection of the task manifest. It is never supplied by a model.
 *
 * This module exposes only workspace.list and workspace.read. It does not write,
 * replace, test, run commands, resolve arbitrary roots, or access the source repo.
 */

import { constants } from "node:fs";
import {
  lstat,
  open,
  opendir,
  realpath
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import path from "node:path";

const MANIFEST_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_PATH_LENGTH = 512;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_DIRECTORY_ENTRIES = 256;
const MAX_ALLOWED_PATHS = 2_048;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/iu;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const TASK_WORKTREE_READ_ONLY_OPERATIONS = Object.freeze([
  "workspace.list",
  "workspace.read"
]);

export class TaskWorktreeReadOnlyError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "TaskWorktreeReadOnlyError";
    this.code = code;
  }
}

function isPlainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, required, optional = []) {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
  })) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function isText(value, maxLength = MAX_PATH_LENGTH) {
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value && value.length <= maxLength &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function normalizeRelativePath(value, { allowRoot = false } = {}) {
  if (!isText(value) || value.includes("\0") || value.includes("\\")) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PATH_INVALID");
  }
  if (allowRoot && value === ".") return ".";
  if (value.startsWith("/") || value.startsWith("//") || /^[A-Za-z]:/.test(value)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_ABSOLUTE_PATH_DENIED");
  }
  const segments = value.split("/");
  if (segments.length === 0 || segments.some(segment =>
    segment.length === 0 || segment === "." || segment === ".." ||
    /[<>:"|?*\x00-\x1f]/.test(segment) ||
    segment.endsWith(".") || segment.endsWith(" ") ||
    WINDOWS_RESERVED_NAME.test(segment)
  )) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PATH_NON_CANONICAL");
  }
  return segments.join("/");
}

function comparableAbsolutePath(value) {
  let normalized = path.normalize(value);
  if (process.platform === "win32") {
    if (normalized.startsWith("\\\\?\\UNC\\")) {
      normalized = "\\\\" + normalized.slice(8);
    } else if (normalized.startsWith("\\\\?\\")) {
      normalized = normalized.slice(4);
    }
    return normalized.toLowerCase();
  }
  return normalized;
}

function isWithinOrEqual(rootPath, candidatePath) {
  const root = comparableAbsolutePath(rootPath);
  const candidate = comparableAbsolutePath(candidatePath);
  const relative = path.relative(root, candidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function samePath(left, right) {
  return comparableAbsolutePath(left) === comparableAbsolutePath(right);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function normalizePolicyPaths(values, { directories = false } = {}) {
  if (!Array.isArray(values) || values.length > MAX_ALLOWED_PATHS) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_INVALID");
  }
  const normalized = values.map(value => normalizeRelativePath(value, {
    allowRoot: directories
  }));
  if (new Set(normalized).size !== normalized.length) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_DUPLICATE_PATH");
  }
  return Object.freeze(normalized);
}

function resolveVerifiedReadPolicy(readPolicyProvider, taskRef, expectedManifestDigest) {
  let policy;
  try {
    policy = readPolicyProvider.resolveVerifiedReadPolicy({ taskRef });
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_UNAVAILABLE");
  }
  let policyThen;
  try {
    policyThen = policy?.then;
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_INVALID");
  }
  if (typeof policyThen === "function") {
    // The adapter deliberately rejects asynchronous providers, but it must
    // consume a rejected thenable so it cannot escape as an unhandled rejection.
    void Promise.resolve(policy).catch(() => {});
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_MUST_BE_SYNCHRONOUS");
  }
  if (!exactDataObject(policy, [
    "taskRef", "manifestDigest", "readableFiles", "listableDirectories"
  ]) ||
      policy.taskRef !== taskRef ||
      typeof policy.manifestDigest !== "string" ||
      !MANIFEST_DIGEST_PATTERN.test(policy.manifestDigest)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_INVALID");
  }
  if (expectedManifestDigest !== undefined && policy.manifestDigest !== expectedManifestDigest) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_POLICY_CHANGED");
  }
  return Object.freeze({
    taskRef: policy.taskRef,
    manifestDigest: policy.manifestDigest,
    readableFiles: normalizePolicyPaths(policy.readableFiles),
    listableDirectories: normalizePolicyPaths(policy.listableDirectories, { directories: true })
  });
}

function validatePlanInput(operation, input, context, readPolicyProvider) {
  if (!isText(context?.taskRef, 256) || context?.phase !== "PLAN" ||
      context?.operation !== operation || !isText(context?.relativePath)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PLAN_INPUT_INVALID");
  }
  const requiredKeys = ["path"];
  if (!exactDataObject(input, requiredKeys)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PLAN_INPUT_INVALID");
  }
  const relativePath = normalizeRelativePath(input.path, {
    allowRoot: operation === "workspace.list"
  });
  const authorizedPath = normalizeRelativePath(context.relativePath, {
    allowRoot: operation === "workspace.list"
  });
  if (relativePath !== authorizedPath) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_AUTHORIZED_PATH_MISMATCH");
  }

  const policy = resolveVerifiedReadPolicy(readPolicyProvider, context.taskRef);
  const allowed = operation === "workspace.read"
    ? policy.readableFiles.includes(relativePath)
    : operation === "workspace.list"
      ? policy.listableDirectories.includes(relativePath)
      : false;
  if (!allowed) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_NOT_ALLOWLISTED");
  }
  return Object.freeze({ path: relativePath });
}

async function resolveTaskRoot(worktreeManager, taskRef) {
  let workspace;
  try {
    workspace = await worktreeManager.resolveTaskWorkspace({ taskRef });
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKTREE_NOT_AVAILABLE");
  }
  const expectedProjectRootRelativePath = worktreeManager.projectRootRelativePath;
  if (!workspace || workspace.projectRef !== worktreeManager.projectRef ||
      workspace.taskRef !== taskRef || workspace.state !== "ready" ||
      typeof workspace.rootPath !== "string" || !path.isAbsolute(workspace.rootPath) ||
      typeof workspace.projectRootPath !== "string" || !path.isAbsolute(workspace.projectRootPath) ||
      typeof expectedProjectRootRelativePath !== "string" ||
      workspace.projectRootRelativePath !== expectedProjectRootRelativePath) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_RUNTIME_BINDING_MISMATCH");
  }

  let worktreeStat;
  let worktreeCanonical;
  let projectStat;
  let projectCanonical;
  try {
    worktreeStat = await lstat(workspace.rootPath);
    worktreeCanonical = await realpath(workspace.rootPath);
    projectStat = await lstat(workspace.projectRootPath);
    projectCanonical = await realpath(workspace.projectRootPath);
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_ROOT_UNAVAILABLE");
  }
  if (worktreeStat.isSymbolicLink() || !worktreeStat.isDirectory() ||
      !samePath(worktreeCanonical, workspace.rootPath)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_ROOT_NOT_REAL_DIRECTORY");
  }
  if (projectStat.isSymbolicLink() || !projectStat.isDirectory() ||
      !samePath(projectCanonical, workspace.projectRootPath) ||
      !isWithinOrEqual(worktreeCanonical, projectCanonical)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PROJECT_ROOT_NOT_REAL_OR_WITHIN_WORKTREE");
  }
  const expectedProjectRootPath = expectedProjectRootRelativePath === "."
    ? worktreeCanonical
    : path.resolve(worktreeCanonical, ...expectedProjectRootRelativePath.split("/"));
  if (!samePath(projectCanonical, expectedProjectRootPath)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PROJECT_ROOT_CHANGED");
  }
  return Object.freeze({
    workspace,
    worktreeRootPath: worktreeCanonical,
    rootPath: projectCanonical
  });
}

async function resolveSafeDirectory(rootPath, relativePath) {
  let current = rootPath;
  const segments = relativePath === "." ? [] : relativePath.split("/");
  for (const segment of segments) {
    const next = path.join(current, segment);
    let stat;
    let canonical;
    try {
      stat = await lstat(next);
      canonical = await realpath(next);
    } catch {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_DIRECTORY_UNAVAILABLE");
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_SYMLINK_OR_DIRECTORY_TYPE_DENIED");
    }
    if (!isWithinOrEqual(rootPath, canonical)) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PATH_ESCAPE");
    }
    current = canonical;
  }
  return current;
}

async function resolveSafeFile(rootPath, relativePath) {
  const segments = relativePath.split("/");
  const fileName = segments.pop();
  const parentPath = await resolveSafeDirectory(rootPath, segments.join("/") || ".");
  const targetPath = path.join(parentPath, fileName);
  let stat;
  let canonical;
  try {
    stat = await lstat(targetPath);
    canonical = await realpath(targetPath);
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_UNAVAILABLE");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_TARGET_NOT_REGULAR_FILE");
  }
  if (!isWithinOrEqual(rootPath, canonical) || samePath(rootPath, canonical)) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PATH_ESCAPE");
  }
  return Object.freeze({ targetPath, stat, canonical });
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function readAllowlistedFile(rootPath, relativePath, maxFileBytes) {
  const resolved = await resolveSafeFile(rootPath, relativePath);
  if (resolved.stat.size > maxFileBytes) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_TOO_LARGE");
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(resolved.targetPath, flags);
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFileIdentity(openedStat, resolved.stat)) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_CHANGED_DURING_OPEN");
    }
    if (openedStat.size > maxFileBytes) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_TOO_LARGE");
    }

    const buffer = Buffer.alloc(maxFileBytes + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const result = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead);
      if (result.bytesRead === 0) break;
      totalRead += result.bytesRead;
    }
    if (totalRead > maxFileBytes) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_TOO_LARGE");
    }

    let finalStat;
    let finalCanonical;
    try {
      finalStat = await lstat(resolved.targetPath);
      finalCanonical = await realpath(resolved.targetPath);
    } catch {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_CHANGED_DURING_READ");
    }
    if (finalStat.isSymbolicLink() || !sameFileIdentity(finalStat, openedStat) ||
        !samePath(finalCanonical, resolved.canonical) ||
        !isWithinOrEqual(rootPath, finalCanonical)) {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_CHANGED_DURING_READ");
    }

    const bytes = buffer.subarray(0, totalRead);
    let content;
    try {
      content = UTF8_DECODER.decode(bytes);
    } catch {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_FILE_NOT_UTF8");
    }
    return Object.freeze({
      relativePath,
      content,
      byteLength: totalRead,
      sha256: sha256(bytes)
    });
  } catch (error) {
    if (error instanceof TaskWorktreeReadOnlyError) throw error;
    if (error?.code === "ELOOP") {
      throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_SYMLINK_DENIED");
    }
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_FAILED");
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function listAllowlistedDirectory(rootPath, relativePath, policy, maxDirectoryEntries) {
  const directoryPath = await resolveSafeDirectory(rootPath, relativePath);
  let directory;
  try {
    directory = await opendir(directoryPath);
  } catch {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_DIRECTORY_UNAVAILABLE");
  }

  const entries = [];
  let inspectedCount = 0;
  try {
    for await (const entry of directory) {
      inspectedCount += 1;
      if (inspectedCount > maxDirectoryEntries) {
        throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_DIRECTORY_TOO_LARGE");
      }
      if (entry.isSymbolicLink()) {
        throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_SYMLINK_DENIED");
      }
      const childPath = relativePath === "."
        ? entry.name
        : relativePath + "/" + entry.name;
      let normalizedChild;
      try {
        normalizedChild = normalizeRelativePath(childPath);
      } catch {
        continue;
      }

      const absoluteChild = path.join(directoryPath, entry.name);
      let stat;
      let canonical;
      try {
        stat = await lstat(absoluteChild);
        canonical = await realpath(absoluteChild);
      } catch {
        throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_DIRECTORY_ENTRY_CHANGED");
      }
      if (stat.isSymbolicLink()) {
        throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_SYMLINK_DENIED");
      }
      if (!isWithinOrEqual(rootPath, canonical) || samePath(rootPath, canonical)) {
        throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PATH_ESCAPE");
      }

      if (stat.isDirectory() && policy.listableDirectories.includes(normalizedChild)) {
        entries.push(Object.freeze({ name: entry.name, relativePath: normalizedChild, kind: "directory" }));
      } else if (stat.isFile() && policy.readableFiles.includes(normalizedChild)) {
        entries.push(Object.freeze({ name: entry.name, relativePath: normalizedChild, kind: "file" }));
      }
    }
  } catch (error) {
    if (error instanceof TaskWorktreeReadOnlyError) throw error;
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_DIRECTORY_READ_FAILED");
  } finally {
    await directory.close().catch(() => {});
  }

  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return Object.freeze(entries);
}

function validateExecuteContext(context, operation) {
  if (!exactDataObject(context, [
    "taskRef", "manifestDigest", "planRef", "planDigest", "stepRef",
    "operation", "input", "authorization", "resourceLease", "assertResourceActive"
  ], ["attempt"]) ||
      (Object.hasOwn(context, "attempt") &&
        (!Number.isSafeInteger(context.attempt) || context.attempt < 1 || context.attempt > 20)) ||
      !isText(context.taskRef, 256) ||
      typeof context.manifestDigest !== "string" ||
      !MANIFEST_DIGEST_PATTERN.test(context.manifestDigest) ||
      context.operation !== operation ||
      !exactDataObject(context.input, ["path"]) ||
      !exactDataObject(context.authorization, ["allowed", "reason", "operation"]) ||
      typeof context.assertResourceActive !== "function" ||
      context.authorization.allowed !== true ||
      context.authorization.operation !== operation) {
    throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_EXECUTE_CONTEXT_INVALID");
  }
  return normalizeRelativePath(context.input.path, { allowRoot: operation === "workspace.list" });
}

export function createTaskWorktreeReadOnlyOperationAdapters({
  worktreeManager,
  readPolicyProvider,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxDirectoryEntries = DEFAULT_MAX_DIRECTORY_ENTRIES
} = {}) {
  if (!worktreeManager ||
      !isText(worktreeManager.projectRef, 512) ||
      typeof worktreeManager.projectRootRelativePath !== "string" ||
      typeof worktreeManager.resolveTaskWorkspace !== "function" ||
      typeof worktreeManager.withTaskPathLock !== "function") {
    throw new TypeError("A host-owned project-scoped TaskWorktreeManager with path locks is required.");
  }
  if (!readPolicyProvider || typeof readPolicyProvider.resolveVerifiedReadPolicy !== "function") {
    throw new TypeError("A host-owned resolveVerifiedReadPolicy port is required.");
  }
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > 1024 * 1024 ||
      !Number.isSafeInteger(maxDirectoryEntries) || maxDirectoryEntries < 1 || maxDirectoryEntries > 2_048) {
    throw new TypeError("Read-only workspace limits are outside the supported bounds.");
  }

  function makeAdapter(operation) {
    return Object.freeze({
      validateInput(input, context) {
        return validatePlanInput(operation, input, context, readPolicyProvider);
      },

      async execute(context) {
        const relativePath = validateExecuteContext(context, operation);
        const policy = resolveVerifiedReadPolicy(
          readPolicyProvider,
          context.taskRef,
          context.manifestDigest
        );
        const allowed = operation === "workspace.read"
          ? policy.readableFiles.includes(relativePath)
          : policy.listableDirectories.includes(relativePath);
        if (!allowed) {
          throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_NOT_ALLOWLISTED");
        }

        context.assertResourceActive();
        let result;
        await worktreeManager.withTaskPathLock({
          taskRef: context.taskRef,
          relativePath,
          run: async lockedWorkspace => {
            if (!lockedWorkspace || lockedWorkspace.projectRef !== worktreeManager.projectRef ||
                lockedWorkspace.taskRef !== context.taskRef || lockedWorkspace.state !== "ready" ||
                lockedWorkspace.projectRootRelativePath !== worktreeManager.projectRootRelativePath) {
              throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_RUNTIME_BINDING_MISMATCH");
            }
            const roots = await resolveTaskRoot(worktreeManager, context.taskRef);
            if (!samePath(roots.worktreeRootPath, lockedWorkspace.rootPath) ||
                !samePath(roots.rootPath, lockedWorkspace.projectRootPath)) {
              throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_PROJECT_ROOT_CHANGED");
            }
            const currentPolicy = resolveVerifiedReadPolicy(
              readPolicyProvider,
              context.taskRef,
              context.manifestDigest
            );
            const stillAllowed = operation === "workspace.read"
              ? currentPolicy.readableFiles.includes(relativePath)
              : currentPolicy.listableDirectories.includes(relativePath);
            if (!stillAllowed) {
              throw new TaskWorktreeReadOnlyError("TASK_WORKSPACE_READ_NOT_ALLOWLISTED");
            }
            if (operation === "workspace.read") {
              result = await readAllowlistedFile(roots.rootPath, relativePath, maxFileBytes);
            } else {
              result = await listAllowlistedDirectory(
                roots.rootPath,
                relativePath,
                currentPolicy,
                maxDirectoryEntries
              );
            }
          }
        });
        context.assertResourceActive();

        return operation === "workspace.read"
          ? Object.freeze({
              operation,
              taskRef: context.taskRef,
              manifestDigest: context.manifestDigest,
              ...result
            })
          : Object.freeze({
              operation,
              taskRef: context.taskRef,
              manifestDigest: context.manifestDigest,
              relativePath,
              entries: result
            });
      }
    });
  }

  return Object.freeze({
    "workspace.list": makeAdapter("workspace.list"),
    "workspace.read": makeAdapter("workspace.read")
  });
}
