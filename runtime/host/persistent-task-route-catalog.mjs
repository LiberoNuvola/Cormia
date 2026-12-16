import { createHash, randomUUID } from "node:crypto";
import { open, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

export const PERSISTENT_TASK_ROUTE_CATALOG_VERSION = "0.1.0";
export const TASK_ROUTE_CATALOG_RECORD_TYPE = "cormia.host.task-route-catalog-event";
export const PERSISTENT_TASK_ROUTE_CATALOG_PRODUCTION_ELIGIBLE = false;

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CATALOGS = new WeakSet();
const EVENT_KEYS = Object.freeze([
  "schemaVersion", "recordType", "eventId", "sequence",
  "installationScopeRef", "taskRef", "signedRouteJws", "tokenDigest",
  "actorRef", "occurredAt", "previousEventDigest", "recordDigest"
]);

export class PersistentTaskRouteCatalogError extends Error {
  constructor(code) {
    super("The host Task Route catalog operation failed.");
    this.name = "PersistentTaskRouteCatalogError";
    this.code = code;
  }
}

function fail(code) {
  throw new PersistentTaskRouteCatalogError(code);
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

function isText(value, maximum = 512) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    (typeof value.isWellFormed !== "function" || value.isWellFormed());
}

function canonicalTime(value) {
  return typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString() === value;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = stableValue(value[key]);
    return result;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function digest(value, domain) {
  return "sha256:" + createHash("sha256")
    .update(domain, "utf8")
    .update(stableStringify(value), "utf8")
    .digest("hex");
}

function tokenDigest(token) {
  return "sha256:" + createHash("sha256")
    .update("CORMIA|TASK-ROUTE-TOKEN|v0.1|", "utf8")
    .update(token, "utf8")
    .digest("hex");
}

function validateCompactJws(value) {
  if (typeof value !== "string" || value.length < 10 || value.length > 131072 ||
      !COMPACT_JWS.test(value)) fail("TASK_ROUTE_CATALOG_JWS_INVALID");
  for (const segment of value.split(".")) {
    const bytes = Buffer.from(segment, "base64url");
    if (bytes.length < 1 || bytes.toString("base64url") !== segment) {
      fail("TASK_ROUTE_CATALOG_JWS_NONCANONICAL");
    }
  }
  return value;
}

function validateEvent(value, expected) {
  if (!exactDataObject(value, EVENT_KEYS) ||
      value.schemaVersion !== PERSISTENT_TASK_ROUTE_CATALOG_VERSION ||
      value.recordType !== TASK_ROUTE_CATALOG_RECORD_TYPE ||
      !isText(value.eventId) ||
      value.sequence !== expected.sequence ||
      value.installationScopeRef !== expected.installationScopeRef ||
      !isText(value.taskRef, 256) ||
      !isText(value.actorRef, 256) ||
      !canonicalTime(value.occurredAt) ||
      value.previousEventDigest !== expected.previousEventDigest ||
      !DIGEST.test(value.tokenDigest) ||
      !DIGEST.test(value.recordDigest)) {
    fail("TASK_ROUTE_CATALOG_EVENT_INVALID");
  }
  validateCompactJws(value.signedRouteJws);
  if (tokenDigest(value.signedRouteJws) !== value.tokenDigest) {
    fail("TASK_ROUTE_CATALOG_TOKEN_DIGEST_MISMATCH");
  }
  const unsigned = Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "recordDigest")
  );
  if (digest(unsigned, "CORMIA|TASK-ROUTE-CATALOG-EVENT|v0.1|") !== value.recordDigest) {
    fail("TASK_ROUTE_CATALOG_EVENT_DIGEST_MISMATCH");
  }
  return Object.freeze({ ...value });
}

function snapshotOf(state) {
  return Object.freeze({
    installationScopeRef: state.installationScopeRef,
    revision: state.revision,
    lastEventDigest: state.lastEventDigest,
    routeCount: state.routes.size,
    routes: Object.freeze([...state.routes.values()]
      .map(event => Object.freeze({
        taskRef: event.taskRef,
        tokenDigest: event.tokenDigest,
        eventId: event.eventId,
        sequence: event.sequence,
        occurredAt: event.occurredAt
      }))
      .sort((a, b) => a.taskRef.localeCompare(b.taskRef)))
  });
}

async function ensureDirectory(filePath) {
  await mkdir(path.dirname(filePath), { recursive: true });
}

async function syncDirectoryBestEffort(directoryPath) {
  let handle;
  try {
    handle = await open(directoryPath, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "EPERM", "EISDIR", "ENOTSUP", "EACCES"].includes(error?.code)) {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function assertSafeFile(filePath) {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) fail("TASK_ROUTE_CATALOG_UNSAFE_PATH");
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function acquireLock(filePath) {
  const lockPath = filePath + ".lock";
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") fail("TASK_ROUTE_CATALOG_LOCKED");
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({
      pid: process.pid,
      acquiredAt: new Date().toISOString()
    }) + "\n", "utf8");
    await handle.sync();
    const stat = await handle.stat();
    return async () => {
      const current = await lstat(lockPath);
      if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
        fail("TASK_ROUTE_CATALOG_LOCK_OWNERSHIP_CHANGED");
      }
      await handle.close();
      await unlink(lockPath);
    };
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
}

/**
 * Candidate host-owned append-only index: taskRef -> one immutable signed route.
 *
 * It stores no task goal, queue state, project descriptor or lifecycle data.
 * It never changes or removes an existing task route. Its local filesystem
 * implementation is deliberately NOT production-eligible: service ACL,
 * native protected storage, authenticated process identity and deployment
 * qualification remain separate gates.
 */
export function createPersistentTaskRouteCatalog({
  catalogPath,
  installationScopeRef,
  actorRef = "actor:cormia-host-authority",
  clock = () => new Date(),
  idFactory = randomUUID
} = {}) {
  if (typeof catalogPath !== "string" || !path.isAbsolute(catalogPath)) {
    throw new TypeError("TASK_ROUTE_CATALOG_ABSOLUTE_HOST_PATH_REQUIRED");
  }
  if (!isText(installationScopeRef, 256) ||
      !isText(actorRef, 256) ||
      typeof clock !== "function" ||
      typeof idFactory !== "function") {
    throw new TypeError("TASK_ROUTE_CATALOG_CONFIGURATION_INVALID");
  }

  const absolutePath = path.resolve(catalogPath);

  function nowIso() {
    const value = clock();
    const time = value instanceof Date ? value.getTime() :
      typeof value === "string" ? Date.parse(value) :
      typeof value === "number" ? value : NaN;
    if (!Number.isFinite(time)) fail("TASK_ROUTE_CATALOG_CLOCK_INVALID");
    return new Date(time).toISOString();
  }

  async function withLock(callback) {
    await ensureDirectory(absolutePath);
    const release = await acquireLock(absolutePath);
    try {
      return await callback();
    } finally {
      await release();
    }
  }

  async function loadUnlocked() {
    const exists = await assertSafeFile(absolutePath);
    if (!exists) {
      return {
        installationScopeRef,
        events: [],
        routes: new Map(),
        eventIds: new Map(),
        revision: 0,
        lastEventDigest: null
      };
    }

    const bytes = await readFile(absolutePath);
    if (bytes.length === 0) fail("TASK_ROUTE_CATALOG_EMPTY_FILE");
    let source;
    try {
      source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      fail("TASK_ROUTE_CATALOG_INVALID_UTF8");
    }
    if (!source.endsWith("\n")) fail("TASK_ROUTE_CATALOG_TORN_TAIL");

    const lines = source.slice(0, -1).split("\n");
    const events = [];
    const routes = new Map();
    const eventIds = new Map();
    let previousEventDigest = null;

    for (let index = 0; index < lines.length; index += 1) {
      let raw;
      try {
        raw = JSON.parse(lines[index]);
      } catch {
        fail("TASK_ROUTE_CATALOG_INVALID_JSON");
      }
      if (JSON.stringify(raw) !== lines[index]) fail("TASK_ROUTE_CATALOG_NONCANONICAL_RECORD");
      const event = validateEvent(raw, {
        sequence: index + 1,
        installationScopeRef,
        previousEventDigest
      });
      if (eventIds.has(event.eventId)) fail("TASK_ROUTE_CATALOG_DUPLICATE_EVENT_ID");
      if (routes.has(event.taskRef)) fail("TASK_ROUTE_CATALOG_TASK_REBOUND");
      eventIds.set(event.eventId, event);
      routes.set(event.taskRef, event);
      events.push(event);
      previousEventDigest = event.recordDigest;
    }

    return {
      installationScopeRef,
      events,
      routes,
      eventIds,
      revision: events.length,
      lastEventDigest: previousEventDigest
    };
  }

  async function appendUnlocked(state, command) {
    const token = validateCompactJws(command.signedRouteJws);
    const tokenHash = tokenDigest(token);
    const proposedIntent = {
      taskRef: command.taskRef,
      tokenDigest: tokenHash
    };

    if (command.eventId !== undefined) {
      const priorEvent = state.eventIds.get(command.eventId);
      if (priorEvent) {
        if (priorEvent.taskRef !== proposedIntent.taskRef ||
            priorEvent.tokenDigest !== proposedIntent.tokenDigest) {
          fail("TASK_ROUTE_CATALOG_IDEMPOTENCY_CONFLICT");
        }
        return Object.freeze({
          appended: false,
          duplicate: true,
          event: priorEvent,
          snapshot: snapshotOf(state)
        });
      }
    }

    const priorRoute = state.routes.get(command.taskRef);
    if (priorRoute) {
      if (priorRoute.tokenDigest === tokenHash) {
        return Object.freeze({
          appended: false,
          duplicate: true,
          event: priorRoute,
          snapshot: snapshotOf(state)
        });
      }
      fail("TASK_ROUTE_CATALOG_TASK_ALREADY_BOUND");
    }

    if (command.expectedRevision !== state.revision) {
      fail("TASK_ROUTE_CATALOG_REVISION_CONFLICT");
    }

    const eventId = command.eventId ?? idFactory();
    if (!isText(eventId, 512)) fail("TASK_ROUTE_CATALOG_EVENT_ID_INVALID");
    if (state.eventIds.has(eventId)) fail("TASK_ROUTE_CATALOG_DUPLICATE_EVENT_ID");
    const unsigned = {
      schemaVersion: PERSISTENT_TASK_ROUTE_CATALOG_VERSION,
      recordType: TASK_ROUTE_CATALOG_RECORD_TYPE,
      eventId,
      sequence: state.revision + 1,
      installationScopeRef,
      taskRef: command.taskRef,
      signedRouteJws: token,
      tokenDigest: tokenHash,
      actorRef,
      occurredAt: nowIso(),
      previousEventDigest: state.lastEventDigest
    };
    const event = Object.freeze({
      ...unsigned,
      recordDigest: digest(unsigned, "CORMIA|TASK-ROUTE-CATALOG-EVENT|v0.1|")
    });

    validateEvent(event, {
      sequence: state.revision + 1,
      installationScopeRef,
      previousEventDigest: state.lastEventDigest
    });

    const existed = await assertSafeFile(absolutePath);
    const handle = await open(absolutePath, "a", 0o600);
    try {
      await handle.writeFile(JSON.stringify(event) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!existed) await syncDirectoryBestEffort(path.dirname(absolutePath));

    const next = {
      ...state,
      events: [...state.events, event],
      routes: new Map(state.routes).set(event.taskRef, event),
      eventIds: new Map(state.eventIds).set(event.eventId, event),
      revision: state.revision + 1,
      lastEventDigest: event.recordDigest
    };
    return Object.freeze({
      appended: true,
      duplicate: false,
      event,
      snapshot: snapshotOf(next),
      createdFile: !existed
    });
  }

  const catalog = Object.freeze({
    version: PERSISTENT_TASK_ROUTE_CATALOG_VERSION,
    catalogPath: absolutePath,
    installationScopeRef,
    testOnly: true,
    productionEligible: false,
    qualification: "candidate-only-local-append-only-store",

    async readSnapshot() {
      return withLock(async () => snapshotOf(await loadUnlocked()));
    },

    async readSignedTaskRouteByTaskRef(taskRef) {
      if (!isText(taskRef, 256)) fail("TASK_ROUTE_CATALOG_LOOKUP_INVALID");
      return withLock(async () => {
        const state = await loadUnlocked();
        return state.routes.get(taskRef)?.signedRouteJws ?? null;
      });
    },

    async storeSignedTaskRoute(command) {
      if (!exactDataObject(command, ["taskRef", "signedRouteJws", "expectedRevision"], ["eventId"]) ||
          !isText(command.taskRef, 256) ||
          !Number.isSafeInteger(command.expectedRevision) ||
          command.expectedRevision < 0 ||
          (command.eventId !== undefined && !isText(command.eventId, 512))) {
        fail("TASK_ROUTE_CATALOG_COMMAND_INVALID");
      }
      return withLock(async () => appendUnlocked(await loadUnlocked(), command));
    }
  });

  CATALOGS.add(catalog);
  return catalog;
}

export function isPersistentTaskRouteCatalog(value) {
  return value !== null && typeof value === "object" && CATALOGS.has(value);
}
