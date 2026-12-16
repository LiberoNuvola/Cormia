import { createHash, randomUUID } from "node:crypto";
import {
  open,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink
} from "node:fs/promises";
import path from "node:path";

import { canonicalizeLocalClaims } from "../reference-worker/local-runtime-capability-grants.mjs";
import {
  computeLocalRevocationEventDigest,
  verifyAndReconcileLocalRevocationJournal
} from "../reference-worker/local-revocation-anchor-model.mjs";

export const PERSISTENT_LOCAL_REVOCATION_STORE_VERSION = "0.1.0";
export const PERSISTENT_LOCAL_REVOCATION_STORE_PRODUCTION_ELIGIBLE = false;

const MAX_JOURNAL_EVENTS = 100_000;
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
const MAX_TOKEN_BYTES = 131_072;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORES = new WeakSet();
const STORE_CONFIGS = new WeakMap();
const LEASES = new WeakMap();

const EVENT_KEYS = Object.freeze([
  "schemaVersion",
  "sequence",
  "previousEventDigest",
  "revocationToken"
]);
const CHECKPOINT_KEYS = Object.freeze([
  "schemaVersion",
  "issuerId",
  "anchorProviderId",
  "sequence",
  "headEventDigest",
  "issuedAt",
  "checkpointId"
]);

export class PersistentLocalRevocationStoreError extends Error {
  constructor(code) {
    super("The local revocation persistence operation failed.");
    this.name = "PersistentLocalRevocationStoreError";
    this.code = code;
  }
}

function fail(code) {
  throw new PersistentLocalRevocationStoreError(code);
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, required, optional = []) {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !descriptors[key]?.enumerable ||
      !Object.hasOwn(descriptors[key], "value"))) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function canonicalUtc(value) {
  return typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString() === value;
}

function isBoundedText(value, maximum = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function validateCompactJws(token, label) {
  if (typeof token !== "string" ||
      token.length < 100 ||
      Buffer.byteLength(token, "utf8") > MAX_TOKEN_BYTES ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    fail("REVOCATION_STORE_" + label + "_JWS_INVALID");
  }
  for (const segment of token.split(".")) {
    const bytes = Buffer.from(segment, "base64url");
    if (bytes.length < 1 || bytes.toString("base64url") !== segment) {
      fail("REVOCATION_STORE_" + label + "_JWS_NONCANONICAL");
    }
  }
  return token;
}

function validateEvent(event, expectedSequence, expectedPreviousDigest) {
  if (!exactDataObject(event, EVENT_KEYS) ||
      event.schemaVersion !== "0.1.0" ||
      event.sequence !== expectedSequence ||
      !(event.previousEventDigest === null ||
        (typeof event.previousEventDigest === "string" &&
          DIGEST_PATTERN.test(event.previousEventDigest))) ||
      event.previousEventDigest !== expectedPreviousDigest) {
    fail("REVOCATION_STORE_EVENT_SEQUENCE_OR_LINK_INVALID");
  }
  validateCompactJws(event.revocationToken, "REVOCATION");
  let eventDigest;
  try {
    eventDigest = computeLocalRevocationEventDigest(event);
  } catch {
    fail("REVOCATION_STORE_EVENT_INVALID");
  }
  return Object.freeze({
    event: Object.freeze({ ...event }),
    eventDigest
  });
}

function validateHead(value) {
  if (!exactDataObject(value, ["sequence", "headEventDigest"]) ||
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 0 ||
      (value.sequence === 0
        ? value.headEventDigest !== null
        : typeof value.headEventDigest !== "string" ||
          !DIGEST_PATTERN.test(value.headEventDigest))) {
    fail("REVOCATION_STORE_EXPECTED_HEAD_INVALID");
  }
  return value;
}

function anchorShape(value) {
  if (!isPlainRecord(value)) return false;
  const hasPending = Object.hasOwn(value, "pendingAnchor");
  const expectedKeys = hasPending
    ? ["providerId", "sequence", "headEventDigest", "pendingAnchor"]
    : ["providerId", "sequence", "headEventDigest"];
  if (!exactDataObject(value, expectedKeys) ||
      !isBoundedText(value.providerId, 256) ||
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 0 ||
      !(value.sequence === 0
        ? value.headEventDigest === null
        : typeof value.headEventDigest === "string" &&
          DIGEST_PATTERN.test(value.headEventDigest))) {
    return false;
  }
  if (!hasPending) return true;
  return exactDataObject(value.pendingAnchor, ["sequence", "headEventDigest"]) &&
    Number.isSafeInteger(value.pendingAnchor.sequence) &&
    value.pendingAnchor.sequence === value.sequence + 1 &&
    typeof value.pendingAnchor.headEventDigest === "string" &&
    DIGEST_PATTERN.test(value.pendingAnchor.headEventDigest);
}

function anchorsEqual(left, right) {
  return anchorShape(left) && anchorShape(right) &&
    !Object.hasOwn(left, "pendingAnchor") &&
    !Object.hasOwn(right, "pendingAnchor") &&
    left.providerId === right.providerId &&
    left.sequence === right.sequence &&
    left.headEventDigest === right.headEventDigest;
}

async function ensureSafeParentDirectory(filePath) {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });

  const root = path.parse(directory).root;
  const relative = path.relative(root, directory);
  let current = root;
  const segments = relative.split(path.sep).filter(Boolean);
  for (const segment of segments) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      fail("REVOCATION_STORE_PARENT_DIRECTORY_UNAVAILABLE");
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail("REVOCATION_STORE_UNSAFE_PARENT_DIRECTORY");
    }
  }
  return directory;
}

async function assertRegularFile(filePath) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      fail("REVOCATION_STORE_UNSAFE_FILE_PATH");
    }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function syncDirectoryBestEffort(directory) {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
    return true;
  } catch (error) {
    if (["EINVAL", "EPERM", "EISDIR", "ENOTSUP", "EACCES", "EBADF"].includes(error?.code)) {
      return false;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function snapshotOf(events, eventDigests) {
  const last = events.at(-1);
  return Object.freeze({
    eventCount: events.length,
    sequence: events.length,
    headEventDigest: last ? eventDigests.at(-1) : null,
    events: Object.freeze(events.map(event => Object.freeze({ ...event })))
  });
}

function validateCheckpointVerification(verified, {
  issuerId,
  anchorProviderId,
  expectedSequence,
  expectedHeadEventDigest
}) {
  if (!isPlainRecord(verified) ||
      verified.valid !== true ||
      verified.issuerId !== issuerId ||
      !exactDataObject(verified.claims, CHECKPOINT_KEYS)) {
    fail("REVOCATION_STORE_CHECKPOINT_SIGNATURE_OR_CLAIMS_INVALID");
  }
  const claims = verified.claims;
  if (claims.schemaVersion !== "0.1.0" ||
      claims.issuerId !== issuerId ||
      claims.anchorProviderId !== anchorProviderId ||
      claims.sequence !== expectedSequence ||
      claims.headEventDigest !== expectedHeadEventDigest ||
      !canonicalUtc(claims.issuedAt) ||
      !UUID_PATTERN.test(claims.checkpointId)) {
    fail("REVOCATION_STORE_CHECKPOINT_BINDING_INVALID");
  }
  return Object.freeze({ ...claims });
}

/**
 * Candidate host-owned persistence for the ADR-0009 signed revocation journal
 * and checkpoint. It does NOT implement a monotonic anchor, operator consent,
 * TPM commands, key custody, or a production service ACL.
 *
 * The journal format and event digest are delegated to the existing ADR-0009
 * model. Cryptographic event verification is performed by that model during
 * reconciliation, not by this storage adapter.
 */
export function createPersistentLocalRevocationStore({
  journalPath,
  checkpointPath,
  issuerId,
  anchorProviderId,
  verifyCheckpointToken,
  clock = () => new Date(),
  idFactory = randomUUID
} = {}) {
  if (typeof journalPath !== "string" ||
      !path.isAbsolute(journalPath) ||
      typeof checkpointPath !== "string" ||
      !path.isAbsolute(checkpointPath)) {
    throw new TypeError("REVOCATION_STORE_ABSOLUTE_HOST_PATHS_REQUIRED");
  }
  const absoluteJournalPath = path.resolve(journalPath);
  const absoluteCheckpointPath = path.resolve(checkpointPath);
  if (absoluteJournalPath === absoluteCheckpointPath ||
      path.dirname(absoluteJournalPath) !== path.dirname(absoluteCheckpointPath)) {
    throw new TypeError("REVOCATION_STORE_DISTINCT_FILES_IN_ONE_DIRECTORY_REQUIRED");
  }
  if (!isBoundedText(issuerId, 256) ||
      !isBoundedText(anchorProviderId, 256) ||
      typeof verifyCheckpointToken !== "function" ||
      typeof clock !== "function" ||
      typeof idFactory !== "function") {
    throw new TypeError("REVOCATION_STORE_CONFIGURATION_INVALID");
  }

  const storeId = randomUUID();
  const lockPath = absoluteJournalPath + ".lock";

  function nowIso() {
    const value = clock();
    const milliseconds = value instanceof Date ? value.getTime() :
      typeof value === "string" ? Date.parse(value) :
      typeof value === "number" ? value : NaN;
    if (!Number.isFinite(milliseconds)) fail("REVOCATION_STORE_CLOCK_INVALID");
    return new Date(milliseconds).toISOString();
  }

  async function ensureDirectories() {
    const journalDirectory = await ensureSafeParentDirectory(absoluteJournalPath);
    const checkpointDirectory = await ensureSafeParentDirectory(absoluteCheckpointPath);
    if (journalDirectory !== checkpointDirectory) {
      fail("REVOCATION_STORE_DIRECTORY_BINDING_MISMATCH");
    }
    return journalDirectory;
  }

  async function requireLease(lease) {
    const internal = lease && typeof lease === "object" ? LEASES.get(lease) : null;
    if (!internal ||
        internal.storeId !== storeId ||
        internal.released !== false) {
      fail("REVOCATION_STORE_SINGLE_WRITER_LEASE_REQUIRED");
    }
    let current;
    try {
      current = await lstat(internal.lockPath);
    } catch {
      fail("REVOCATION_STORE_LEASE_LOST");
    }
    if (current.isSymbolicLink() ||
        current.dev !== internal.stat.dev ||
        current.ino !== internal.stat.ino) {
      fail("REVOCATION_STORE_LEASE_OWNERSHIP_CHANGED");
    }
    return internal;
  }

  async function loadJournalUnlocked() {
    const exists = await assertRegularFile(absoluteJournalPath);
    if (!exists) return {
      events: [],
      eventDigests: [],
      byteLength: 0,
      snapshot: snapshotOf([], [])
    };

    let bytes;
    try {
      bytes = await readFile(absoluteJournalPath);
    } catch {
      fail("REVOCATION_STORE_JOURNAL_READ_FAILED");
    }
    if (bytes.length < 1 || bytes.length > MAX_JOURNAL_BYTES) {
      fail("REVOCATION_STORE_JOURNAL_SIZE_INVALID");
    }

    let source;
    try {
      source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      fail("REVOCATION_STORE_JOURNAL_UTF8_INVALID");
    }
    if (!source.endsWith("\n")) fail("REVOCATION_STORE_JOURNAL_TORN_TAIL");

    const lines = source.slice(0, -1).split("\n");
    if (lines.length < 1 || lines.length > MAX_JOURNAL_EVENTS) {
      fail("REVOCATION_STORE_JOURNAL_EVENT_COUNT_INVALID");
    }

    const events = [];
    const eventDigests = [];
    let previousDigest = null;
    for (let index = 0; index < lines.length; index += 1) {
      let raw;
      try {
        raw = JSON.parse(lines[index]);
      } catch {
        fail("REVOCATION_STORE_JOURNAL_JSON_INVALID");
      }
      let canonical;
      try {
        canonical = canonicalizeLocalClaims(raw);
      } catch {
        fail("REVOCATION_STORE_JOURNAL_EVENT_CANONICALIZATION_FAILED");
      }
      if (canonical !== lines[index]) {
        fail("REVOCATION_STORE_JOURNAL_NONCANONICAL_EVENT");
      }
      const checked = validateEvent(raw, index + 1, previousDigest);
      events.push(checked.event);
      eventDigests.push(checked.eventDigest);
      previousDigest = checked.eventDigest;
    }
    return {
      events,
      eventDigests,
      byteLength: bytes.length,
      snapshot: snapshotOf(events, eventDigests)
    };
  }

  async function readCheckpointUnlocked() {
    const exists = await assertRegularFile(absoluteCheckpointPath);
    if (!exists) return null;
    let bytes;
    try {
      bytes = await readFile(absoluteCheckpointPath);
    } catch {
      fail("REVOCATION_STORE_CHECKPOINT_READ_FAILED");
    }
    if (bytes.length < 1 || bytes.length > MAX_TOKEN_BYTES + 1) {
      fail("REVOCATION_STORE_CHECKPOINT_SIZE_INVALID");
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      fail("REVOCATION_STORE_CHECKPOINT_UTF8_INVALID");
    }
    if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) {
      fail("REVOCATION_STORE_CHECKPOINT_SERIALIZATION_INVALID");
    }
    return validateCompactJws(text.slice(0, -1), "CHECKPOINT");
  }

  async function atomicReplaceCheckpoint(token) {
    const directory = await ensureDirectories();
    const temporaryId = idFactory();
    if (!UUID_PATTERN.test(temporaryId)) fail("REVOCATION_STORE_TEMPORARY_ID_INVALID");
    const temporaryPath = absoluteCheckpointPath + "." + temporaryId + ".tmp";

    let handle;
    let renamed = false;
    try {
      handle = await open(temporaryPath, "wx", 0o600);
      await handle.writeFile(token + "\n", "utf8");
      await handle.sync();
      await handle.close();
      handle = null;

      await assertRegularFile(absoluteCheckpointPath);
      await rename(temporaryPath, absoluteCheckpointPath);
      renamed = true;

      let readBack;
      try {
        readBack = await readCheckpointUnlocked();
      } catch {
        fail("REVOCATION_STORE_CHECKPOINT_READBACK_FAILED");
      }
      if (readBack !== token) fail("REVOCATION_STORE_CHECKPOINT_READBACK_MISMATCH");
      const directoryFlushed = await syncDirectoryBestEffort(directory);
      return Object.freeze({
        fileFlushed: true,
        atomicReplace: true,
        directoryFlushed
      });
    } catch (error) {
      if (error instanceof PersistentLocalRevocationStoreError) throw error;
      fail("REVOCATION_STORE_CHECKPOINT_REPLACE_FAILED");
    } finally {
      await handle?.close().catch(() => {});
      if (!renamed) await unlink(temporaryPath).catch(() => {});
    }
  }

  async function acquireSingleWriterLease() {
    const directory = await ensureDirectories();
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") fail("REVOCATION_STORE_SINGLE_WRITER_LOCKED");
      fail("REVOCATION_STORE_SINGLE_WRITER_LOCK_FAILED");
    }

    const leaseId = idFactory();
    if (!UUID_PATTERN.test(leaseId)) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      fail("REVOCATION_STORE_LEASE_ID_INVALID");
    }
    const acquiredAt = nowIso();
    try {
      await handle.writeFile(JSON.stringify({
        schemaVersion: "0.1.0",
        leaseId,
        acquiredAt
      }) + "\n", "utf8");
      await handle.sync();
      const stat = await handle.stat();
      const lease = Object.freeze({ leaseId, acquiredAt });
      LEASES.set(lease, {
        storeId,
        lockPath,
        handle,
        stat,
        released: false
      });
      return lease;
    } catch {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      fail("REVOCATION_STORE_LEASE_INITIALIZATION_FAILED");
    }
  }

  async function releaseSingleWriterLease(lease) {
    const internal = LEASES.get(lease);
    if (!internal ||
        internal.storeId !== storeId ||
        internal.released !== false) {
      fail("REVOCATION_STORE_LEASE_INVALID_OR_RELEASED");
    }
    const current = await lstat(internal.lockPath);
    if (current.isSymbolicLink() ||
        current.dev !== internal.stat.dev ||
        current.ino !== internal.stat.ino) {
      fail("REVOCATION_STORE_LEASE_OWNERSHIP_CHANGED");
    }
    await internal.handle.close();
    await unlink(internal.lockPath);
    internal.released = true;
    return Object.freeze({ released: true });
  }

  async function withReadLease(lease, callback) {
    if (lease !== undefined) {
      await requireLease(lease);
      return callback();
    }
    const ownedLease = await acquireSingleWriterLease();
    try {
      return await callback();
    } finally {
      await releaseSingleWriterLease(ownedLease);
    }
  }

  const store = Object.freeze({
    version: PERSISTENT_LOCAL_REVOCATION_STORE_VERSION,
    issuerId,
    anchorProviderId,
    journalPath: absoluteJournalPath,
    checkpointPath: absoluteCheckpointPath,
    testOnly: true,
    productionEligible: false,
    qualification: "candidate-only-local-journal-and-checkpoint-store",

    acquireSingleWriterLease,

    releaseSingleWriterLease,

    async readJournalSnapshot({ lease } = {}) {
      return withReadLease(lease, async () => (await loadJournalUnlocked()).snapshot);
    },

    async appendEventAndFlush({ expectedPreviousHead, event, lease } = {}) {
      if (!exactDataObject(arguments[0], [
            "expectedPreviousHead", "event", "lease"
          ]) || !event || typeof event !== "object") {
        fail("REVOCATION_STORE_APPEND_COMMAND_INVALID");
      }
      await requireLease(lease);
      const expected = validateHead(expectedPreviousHead);
      const loaded = await loadJournalUnlocked();
      const actualHead = loaded.snapshot;
      if (expected.sequence !== actualHead.sequence ||
          expected.headEventDigest !== actualHead.headEventDigest) {
        fail("REVOCATION_STORE_JOURNAL_HEAD_CONFLICT");
      }
      if (loaded.events.length >= MAX_JOURNAL_EVENTS) {
        fail("REVOCATION_STORE_JOURNAL_EVENT_LIMIT");
      }
      const checked = validateEvent(event, loaded.events.length + 1, actualHead.headEventDigest);
      const line = canonicalizeLocalClaims(checked.event) + "\n";
      if (loaded.byteLength + Buffer.byteLength(line, "utf8") > MAX_JOURNAL_BYTES) {
        fail("REVOCATION_STORE_JOURNAL_SIZE_LIMIT");
      }

      const existed = await assertRegularFile(absoluteJournalPath);
      let handle;
      try {
        handle = await open(absoluteJournalPath, "a", 0o600);
        await handle.writeFile(line, "utf8");
        await handle.sync();
      } catch {
        fail("REVOCATION_STORE_JOURNAL_APPEND_OR_FLUSH_FAILED");
      } finally {
        await handle?.close().catch(() => {});
      }

      const verified = await loadJournalUnlocked();
      if (verified.snapshot.sequence !== checked.event.sequence ||
          verified.snapshot.headEventDigest !== checked.eventDigest) {
        fail("REVOCATION_STORE_JOURNAL_APPEND_READBACK_MISMATCH");
      }
      const directoryFlushed = existed ? true : await syncDirectoryBestEffort(path.dirname(absoluteJournalPath));
      return Object.freeze({
        appended: true,
        eventDigest: checked.eventDigest,
        head: Object.freeze({
          sequence: verified.snapshot.sequence,
          headEventDigest: verified.snapshot.headEventDigest
        }),
        durability: Object.freeze({
          fileFlushed: true,
          directoryFlushed
        })
      });
    },

    async readSignedCheckpoint({ lease } = {}) {
      return withReadLease(lease, readCheckpointUnlocked);
    },

    async writeCheckpointAndFlush({
      expectedSequence,
      expectedHeadEventDigest,
      checkpointToken,
      lease
    } = {}) {
      if (!exactDataObject(arguments[0], [
            "expectedSequence", "expectedHeadEventDigest", "checkpointToken", "lease"
          ]) ||
          !Number.isSafeInteger(expectedSequence) || expectedSequence < 0 ||
          !(expectedSequence === 0
            ? expectedHeadEventDigest === null
            : typeof expectedHeadEventDigest === "string" &&
              DIGEST_PATTERN.test(expectedHeadEventDigest))) {
        fail("REVOCATION_STORE_CHECKPOINT_EXPECTED_HEAD_INVALID");
      }
      await requireLease(lease);
      validateCompactJws(checkpointToken, "CHECKPOINT");

      const loaded = await loadJournalUnlocked();
      if (loaded.snapshot.sequence !== expectedSequence ||
          loaded.snapshot.headEventDigest !== expectedHeadEventDigest) {
        fail("REVOCATION_STORE_CHECKPOINT_JOURNAL_HEAD_MISMATCH");
      }

      let verified;
      try {
        verified = await verifyCheckpointToken(checkpointToken);
      } catch {
        fail("REVOCATION_STORE_CHECKPOINT_VERIFIER_UNAVAILABLE");
      }
      validateCheckpointVerification(verified, {
        issuerId,
        anchorProviderId,
        expectedSequence,
        expectedHeadEventDigest
      });

      const durability = await atomicReplaceCheckpoint(checkpointToken);
      return Object.freeze({
        committed: true,
        checkpointTokenDigest: "sha256:" + createHash("sha256")
          .update(checkpointToken, "utf8").digest("hex"),
        sequence: expectedSequence,
        headEventDigest: expectedHeadEventDigest,
        durability
      });
    }
  });

  STORES.add(store);
  STORE_CONFIGS.set(store, Object.freeze({
    issuerId,
    anchorProviderId,
    verifyCheckpointToken
  }));
  return store;
}

export function isPersistentLocalRevocationStore(value) {
  return value !== null && typeof value === "object" && STORES.has(value);
}

/**
 * Thin adapter from the persistent store and a separately provided monotonic
 * anchor into the existing ADR-0009 reconciliation state machine. The anchor
 * provider must be out-of-band from the journal/checkpoint files.
 */
export function createPersistentLocalRevocationReconciler({
  store,
  monotonicAnchorProvider,
  expectedIssuerId,
  verifyRevocationToken,
  verifyCheckpointToken,
  allowTestOnlyDependencies = false
} = {}) {
  if (!isPersistentLocalRevocationStore(store)) {
    throw new TypeError("REVOCATION_RECONCILER_PERSISTENT_STORE_REQUIRED");
  }
  if (!monotonicAnchorProvider ||
      typeof monotonicAnchorProvider.readAnchor !== "function" ||
      typeof monotonicAnchorProvider.advanceAnchor !== "function") {
    throw new TypeError("REVOCATION_RECONCILER_MONOTONIC_ANCHOR_REQUIRED");
  }
  const storeConfig = STORE_CONFIGS.get(store);
  if (typeof verifyRevocationToken !== "function" ||
      typeof verifyCheckpointToken !== "function" ||
      !isBoundedText(expectedIssuerId, 256) ||
      typeof allowTestOnlyDependencies !== "boolean" ||
      storeConfig?.issuerId !== expectedIssuerId ||
      storeConfig?.anchorProviderId !== monotonicAnchorProvider.providerId ||
      storeConfig?.verifyCheckpointToken !== verifyCheckpointToken) {
    throw new TypeError("REVOCATION_RECONCILER_CONFIGURATION_INVALID");
  }
  const trustedAnchor = monotonicAnchorProvider.productionEligible === true &&
    monotonicAnchorProvider.testOnly !== true;
  const permittedTestAnchor = allowTestOnlyDependencies === true &&
    monotonicAnchorProvider.testOnly === true;
  if (!trustedAnchor && !permittedTestAnchor) {
    throw new TypeError("REVOCATION_RECONCILER_ANCHOR_NOT_ELIGIBLE");
  }
  if (store.testOnly === true && !allowTestOnlyDependencies) {
    throw new TypeError("REVOCATION_RECONCILER_STORE_NOT_ELIGIBLE");
  }

  return Object.freeze({
    version: PERSISTENT_LOCAL_REVOCATION_STORE_VERSION,
    testOnly: store.testOnly === true || permittedTestAnchor,
    productionEligible: false,

    async reconcile() {
      const lease = await store.acquireSingleWriterLease();
      try {
        const snapshot = await store.readJournalSnapshot({ lease });
        const checkpointToken = await store.readSignedCheckpoint({ lease });
        const result = await verifyAndReconcileLocalRevocationJournal({
          events: snapshot.events,
          checkpointToken,
          expectedIssuerId,
          verifyRevocationToken,
          verifyCheckpointToken,
          readAnchor: async () => {
            const anchor = await monotonicAnchorProvider.readAnchor();
            if (!anchorShape(anchor)) fail("REVOCATION_RECONCILER_ANCHOR_SHAPE_INVALID");
            return anchor;
          },
          advanceAnchor: async (expected, next, context) => {
            const committed = await monotonicAnchorProvider.advanceAnchor(expected, next, context);
            if (committed !== true) return false;
            const readBack = await monotonicAnchorProvider.readAnchor();
            return anchorsEqual(readBack, next);
          }
        });
        return Object.freeze({
          ...result,
          storageProductionEligible: false,
          anchorProviderId: monotonicAnchorProvider.providerId ?? null
        });
      } finally {
        await store.releaseSingleWriterLease(lease);
      }
    }
  });
}