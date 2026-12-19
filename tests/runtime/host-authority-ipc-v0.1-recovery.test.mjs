import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  canonicalizeIpcJson,
  createHostAuthorityIpcRequest,
  decodeHostAuthorityIpcFrame,
  encodeHostAuthorityIpcFrame,
  HOST_AUTHORITY_IPC_MAX_FRAME_BYTES,
  isCanonicalRelativePath,
  validateHostAuthorityIpcRequest
} from "../../runtime/authority/host-authority-ipc-contract-v0.1.mjs";
import { createHostAuthorityIpcDispatcher } from "../../runtime/authority/host-authority-ipc-dispatcher-v0.1.mjs";
import {
  compareWindowsServiceSid,
  deriveWindowsServiceSidCandidate
} from "../../runtime/authority/windows/service-sid-candidate-v0.1.mjs";

const UUID1 = "00000000-0000-4000-8000-000000000001";
const UUID2 = "00000000-0000-4000-8000-000000000002";
const UUID3 = "00000000-0000-4000-8000-000000000003";
const SESSION = "sess_0123456789abcdef";
const FUTURE = "2099-12-20T10:00:00.000Z";
const NOW = "2099-12-19T10:00:00.000Z";

function request(operation, payload = {}, requestId = UUID1) {
  return createHostAuthorityIpcRequest(operation, payload, requestId);
}

function rawRequest(operation, payload = {}, requestId = UUID1) {
  return { schemaVersion: "0.1.0", requestId, operation, payload };
}

function fixture(overrides = {}) {
  const calls = { authenticate: [], status: [], open: [], close: [], authorize: [] };
  let clock = new Date(NOW);
  const dispatcher = createHostAuthorityIpcDispatcher({
    authenticatePeer: async peerContext => {
      calls.authenticate.push(peerContext);
      if (peerContext && peerContext.fail) throw new Error("secret-bearing detail");
      return {
        principalId: (peerContext && peerContext.principalId) || "runtime:one",
        role: (peerContext && peerContext.role) || "cormia-runtime"
      };
    },
    readPublicStatus: async input => {
      calls.status.push(input);
      return {
        state: "ready", keyStatus: "active", mandateStatus: "active",
        consentStatus: "valid", revocationStatus: "healthy",
        privateKeyRef: "must-not-escape", journal: "must-not-escape"
      };
    },
    openTaskSession: async input => {
      calls.open.push(input);
      return { sessionRef: SESSION, expiresAt: FUTURE };
    },
    closeTaskSession: async input => { calls.close.push(input); },
    authorizeOperation: async input => {
      calls.authorize.push(input);
      return { allowed: true, reasonCode: "authorized", privateDetail: "must-not-escape" };
    },
    now: () => new Date(clock),
    ...overrides
  });
  return {
    dispatcher,
    calls,
    setNow(value) { clock = new Date(value); }
  };
}

test("canonical JSON sorts object keys and preserves array order", () => {
  assert.equal(canonicalizeIpcJson({ z: 1, a: { y: true, x: "ok" }, b: [2, 1] }),
    '{"a":{"x":"ok","y":true},"b":[2,1],"z":1}');
});

test("canonical JSON rejects non-safe integers and non-plain values", () => {
  assert.throws(() => canonicalizeIpcJson({ value: 1.5 }), /safe-integer/);
  assert.throws(() => canonicalizeIpcJson({ value: Number.MAX_SAFE_INTEGER + 1 }), /safe-integer/);
  assert.throws(() => canonicalizeIpcJson({ value: () => true }), /unsupported/);
  assert.throws(() => canonicalizeIpcJson(new Date()), /unsupported/);
});

test("canonical JSON rejects sparse arrays and accessors", () => {
  const sparse = [];
  sparse.length = 1;
  assert.throws(() => canonicalizeIpcJson(sparse), /array-properties/);
  const accessor = {};
  Object.defineProperty(accessor, "secret", { enumerable: true, get() { return "x"; } });
  assert.throws(() => canonicalizeIpcJson(accessor), /object-property/);
});

test("canonical JSON rejects malformed Unicode", () => {
  assert.throws(() => canonicalizeIpcJson(String.fromCharCode(0xd800)), /unicode/);
});

test("relative path validator accepts simple project-relative paths", () => {
  assert.equal(isCanonicalRelativePath("src/main.mjs"), true);
  assert.equal(isCanonicalRelativePath("docs/README.md"), true);
  assert.equal(isCanonicalRelativePath(".", { allowRoot: true }), true);
});

test("relative path validator rejects traversal, absolute, drive and UNC paths", () => {
  const values = ["../secret", "a/../secret", "/etc/passwd", "C:/Windows", "\\\\server\\share", "a//b", "./a"];
  for (const value of values) assert.equal(isCanonicalRelativePath(value), false, value);
  assert.equal(isCanonicalRelativePath("."), false);
});

test("relative path validator rejects Windows aliases and forbidden characters", () => {
  const values = ["CON", "nul.txt", "folder/name.", "folder/name ", "file:stream", "a?b", "a*b"];
  for (const value of values) assert.equal(isCanonicalRelativePath(value), false, value);
});

test("relative path validator enforces the maximum length", () => {
  assert.equal(isCanonicalRelativePath("a".repeat(513)), false);
});

test("IPC encoder writes a four-byte big-endian payload length", () => {
  const value = request("authority.status.read");
  const frame = encodeHostAuthorityIpcFrame(value);
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  assert.deepEqual(decodeHostAuthorityIpcFrame(frame), value);
});

test("IPC decoder rejects truncated and mismatched frames", () => {
  assert.throws(() => decodeHostAuthorityIpcFrame(Buffer.from([0, 0, 0])), /truncated/);
  assert.throws(() => decodeHostAuthorityIpcFrame(Buffer.from([0, 0, 0, 2, 0x7b])), /length-mismatch/);
});

test("IPC decoder rejects an oversized declared length", () => {
  const frame = Buffer.alloc(5);
  frame.writeUInt32BE(HOST_AUTHORITY_IPC_MAX_FRAME_BYTES + 1, 0);
  assert.throws(() => decodeHostAuthorityIpcFrame(frame), /size-out-of-range/);
});

test("IPC encoder rejects a payload above the maximum", () => {
  assert.throws(() => encodeHostAuthorityIpcFrame({ value: "x".repeat(HOST_AUTHORITY_IPC_MAX_FRAME_BYTES) }),
    /size-out-of-range/);
});

test("IPC decoder rejects non-canonical JSON bytes", () => {
  const json = '{"schemaVersion":"0.1.0","requestId":"' + UUID1 + '","operation":"authority.status.read","payload":{}}';
  const payload = Buffer.from(json, "utf8");
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  assert.throws(() => decodeHostAuthorityIpcFrame(frame), /not-canonical/);
});

test("request validator allows only the four defined operations", () => {
  assert.equal(validateHostAuthorityIpcRequest(request("authority.status.read")).valid, true);
  assert.equal(validateHostAuthorityIpcRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  })).valid, true);
  assert.equal(validateHostAuthorityIpcRequest(request("task.session.close", {
    sessionRef: SESSION
  })).valid, true);
  assert.equal(validateHostAuthorityIpcRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "src/main.mjs"
  })).valid, true);
  assert.equal(validateHostAuthorityIpcRequest({
    schemaVersion: "0.1.0", requestId: UUID1, operation: "key.sign", payload: { signingInput: "attacker" }
  }).reason, "unsupported-operation");
});

test("request validator rejects extra envelope and payload keys", () => {
  const valid = request("authority.status.read");
  assert.equal(validateHostAuthorityIpcRequest({ ...valid, extra: true }).reason, "invalid-request-envelope");
  assert.equal(validateHostAuthorityIpcRequest({ ...valid, payload: { callerSid: "S-1-5-21" } }).reason,
    "invalid-status-payload");
});

test("request validator rejects invalid request identifiers and versions", () => {
  const valid = request("authority.status.read");
  assert.equal(validateHostAuthorityIpcRequest({ ...valid, requestId: "not-a-uuid" }).reason, "invalid-request-id");
  assert.equal(validateHostAuthorityIpcRequest({ ...valid, schemaVersion: "0.2.0" }).reason,
    "unsupported-ipc-version");
});

test("request validator rejects caller identity and grant material in session open", () => {
  const valid = request("task.session.open", { projectRef: "project:alpha", taskRef: "task:one" });
  assert.equal(validateHostAuthorityIpcRequest({
    ...valid, payload: { ...valid.payload, callerSid: "S-1-5-21", manifestDigest: "sha256:abc" }
  }).reason, "invalid-session-open-payload");
});

test("request validator rejects mutation, test, shell and network capabilities", () => {
  const values = ["workspace.create", "workspace.replace", "workspace.test", "shell.exec", "network.fetch"];
  for (const capability of values) {
    assert.equal(validateHostAuthorityIpcRequest(rawRequest("operation.authorize", {
      sessionRef: SESSION, capability, path: "README.md"
    })).reason, "invalid-operation-authorization-payload");
  }
});

test("workspace root is allowed only for directory listing", () => {
  assert.equal(validateHostAuthorityIpcRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.list", path: "."
  })).valid, true);
  assert.equal(validateHostAuthorityIpcRequest(rawRequest("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "."
  })).reason, "invalid-operation-authorization-payload");
});

test("request factory rejects an unsupported operation", () => {
  assert.throws(() => request("key.sign", { value: "x" }), /unsupported-operation/);
});

test("dispatcher requires all trusted host dependencies", () => {
  assert.throws(() => createHostAuthorityIpcDispatcher(), /missing-host-authority-dependency/);
});

test("dispatcher rejects unauthenticated peers before calling authority providers", async () => {
  const f = fixture();
  const result = await f.dispatcher.handleRequest(request("authority.status.read"), { fail: true });
  assert.equal(result.error.code, "caller-authentication-failed");
  assert.equal(f.calls.status.length, 0);
  assert.equal(f.calls.open.length, 0);
});

test("dispatcher rejects a peer whose authenticated role is not Runtime", async () => {
  const f = fixture();
  const result = await f.dispatcher.handleRequest(request("authority.status.read"), {
    role: "interactive-user"
  });
  assert.equal(result.error.code, "caller-not-authorized");
  assert.equal(f.calls.status.length, 0);
});

test("dispatcher status response is allowlisted and non-production", async () => {
  const f = fixture();
  const result = await f.dispatcher.handleRequest(request("authority.status.read"), {});
  assert.equal(result.ok, true);
  assert.equal(result.result.productionEligible, false);
  assert.equal("privateKeyRef" in result.result, false);
  assert.equal("journal" in result.result, false);
});

test("dispatcher rejects a duplicate request ID for the same principal", async () => {
  const f = fixture();
  const first = await f.dispatcher.handleRequest(request("authority.status.read"), {});
  const second = await f.dispatcher.handleRequest(request("authority.status.read"), {});
  assert.equal(first.ok, true);
  assert.equal(second.error.code, "duplicate-request-id");
  assert.equal(f.calls.status.length, 1);
});

test("dispatcher opens a caller-bound task session", async () => {
  const f = fixture();
  const result = await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), { principalId: "runtime:alpha" });
  assert.equal(result.ok, true);
  assert.equal(result.result.sessionRef, SESSION);
  assert.equal(f.calls.open[0].callerPrincipalId, "runtime:alpha");
});

test("dispatcher binds operation authorization to caller, session and exact path", async () => {
  const f = fixture();
  await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), { principalId: "runtime:alpha" });
  const result = await f.dispatcher.handleRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "src/main.mjs"
  }, UUID2), { principalId: "runtime:alpha" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { allowed: true, reasonCode: "authorized" });
  assert.equal(f.calls.authorize[0].callerPrincipalId, "runtime:alpha");
  assert.equal(f.calls.authorize[0].path, "src/main.mjs");
});

test("dispatcher does not allow another principal to use an existing session", async () => {
  const f = fixture();
  await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), { principalId: "runtime:alpha" });
  const result = await f.dispatcher.handleRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "README.md"
  }, UUID2), { principalId: "runtime:beta" });
  assert.equal(result.error.code, "task-session-not-found");
  assert.equal(f.calls.authorize.length, 0);
});

test("dispatcher expires and removes stale sessions", async () => {
  const f = fixture();
  await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), {});
  f.setNow("2100-01-01T00:00:00.000Z");
  const result = await f.dispatcher.handleRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "README.md"
  }, UUID2), {});
  assert.equal(result.error.code, "task-session-expired");
  assert.equal(f.dispatcher.volatileSessionCount, 0);
});

test("dispatcher filters unrecognized authorization reason codes", async () => {
  const f = fixture({ authorizeOperation: async () => ({
    allowed: false, reasonCode: "raw-secret-path-or-provider-error"
  }) });
  await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), {});
  const result = await f.dispatcher.handleRequest(request("operation.authorize", {
    sessionRef: SESSION, capability: "workspace.read", path: "README.md"
  }, UUID2), {});
  assert.deepEqual(result.result, { allowed: false, reasonCode: "denied" });
});

test("dispatcher closes only the caller's own task session", async () => {
  const f = fixture();
  await f.dispatcher.handleRequest(request("task.session.open", {
    projectRef: "project:alpha", taskRef: "task:one"
  }), {});
  const denied = await f.dispatcher.handleRequest(request("task.session.close", {
    sessionRef: SESSION
  }, UUID2), { principalId: "runtime:other" });
  assert.equal(denied.error.code, "task-session-not-found");
  const closed = await f.dispatcher.handleRequest(request("task.session.close", {
    sessionRef: SESSION
  }, UUID3), {});
  assert.deepEqual(closed.result, { closed: true });
  assert.equal(f.dispatcher.volatileSessionCount, 0);
  assert.equal(f.calls.close.length, 1);
});

test("dispatcher hides provider exceptions", async () => {
  const f = fixture({ readPublicStatus: async () => { throw new Error("secret-bearing detail"); } });
  const result = await f.dispatcher.handleRequest(request("authority.status.read"), {});
  assert.equal(result.error.code, "host-authority-operation-failed");
  assert.equal(JSON.stringify(result).includes("secret-bearing detail"), false);
});

test("dispatcher frame handler maps malformed frames to a bounded encoded error", async () => {
  const f = fixture();
  const responseFrame = await f.dispatcher.handleFrame(Buffer.from([0, 0, 0]), {});
  const responseObject = decodeHostAuthorityIpcFrame(responseFrame);
  assert.equal(responseObject.ok, false);
  assert.equal(responseObject.error.code, "invalid-frame");
});

test("Service SID helper derives the documented deterministic candidate", () => {
  const name = "CormiaRuntime";
  const digest = createHash("sha1").update(Buffer.from(name.toUpperCase(), "utf16le")).digest();
  const authorities = [];
  for (let offset = 0; offset < 20; offset += 4) authorities.push(digest.readUInt32LE(offset));
  assert.equal(deriveWindowsServiceSidCandidate(name), "S-1-5-80-" + authorities.join("-"));
});

test("Service SID helper validates names and compares resolved identity", () => {
  assert.throws(() => deriveWindowsServiceSidCandidate(""), /invalid-windows-service-name/);
  assert.throws(() => deriveWindowsServiceSidCandidate("Cormia Runtime"), /invalid-windows-service-name/);
  const sid = deriveWindowsServiceSidCandidate("CormiaRuntime");
  assert.deepEqual(compareWindowsServiceSid(sid.toLowerCase(), sid.toUpperCase()), {
    matches: true, reason: "sid-match"
  });
  assert.deepEqual(compareWindowsServiceSid(sid, "S-1-5-80-1-2-3-4-5"), {
    matches: false, reason: "sid-mismatch"
  });
});
