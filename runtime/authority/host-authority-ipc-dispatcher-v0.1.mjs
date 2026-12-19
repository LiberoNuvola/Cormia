import {
  decodeHostAuthorityIpcFrame,
  encodeHostAuthorityIpcFrame,
  validateHostAuthorityIpcRequest
} from "./host-authority-ipc-contract-v0.1.mjs";

const MAX_SEEN_REQUESTS = 4096;
const MAX_OPEN_SESSIONS = 256;
const SESSION_REF = /^sess_[A-Za-z0-9_-]{16,120}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function response(requestId, result) {
  return { schemaVersion: "0.1.0", requestId, ok: true, result };
}

function errorResponse(requestId, code) {
  return { schemaVersion: "0.1.0", requestId: requestId ?? null, ok: false, error: { code } };
}

function isValidPrincipal(identity) {
  return identity && typeof identity === "object" &&
    typeof identity.principalId === "string" && identity.principalId.length > 0 &&
    identity.role === "cormia-runtime";
}

function validSessionResult(value, nowMs) {
  if (!value || typeof value !== "object" ||
      typeof value.sessionRef !== "string" || !SESSION_REF.test(value.sessionRef) ||
      typeof value.expiresAt !== "string" || !ISO_UTC.test(value.expiresAt)) return false;
  const expiryMs = Date.parse(value.expiresAt);
  return Number.isFinite(expiryMs) && new Date(expiryMs).toISOString() === value.expiresAt && expiryMs > nowMs;
}

/**
 * Creates a transport-neutral IPC dispatcher. `peerContext` MUST come from a
 * trusted OS transport adapter (e.g. authenticated named-pipe client token),
 * never from the decoded request. No production Windows transport is included.
 *
 * Dependencies are trusted host-side providers. In particular openTaskSession
 * must re-resolve mandate, consent, manifest, route, workspace and revocation;
 * callers cannot pass claims or raw grant material through this contract.
 */
export function createHostAuthorityIpcDispatcher({
  authenticatePeer,
  readPublicStatus,
  openTaskSession,
  closeTaskSession,
  authorizeOperation,
  now = () => new Date()
} = {}) {
  for (const [name, fn] of Object.entries({
    authenticatePeer, readPublicStatus, openTaskSession, closeTaskSession, authorizeOperation
  })) {
    if (typeof fn !== "function") throw new TypeError(`missing-host-authority-dependency:${name}`);
  }
  if (typeof now !== "function") throw new TypeError("invalid-host-clock");

  const sessions = new Map();
  const seenRequests = new Map();

  function rememberRequest(principalId, requestId) {
    const key = `${principalId}\0${requestId}`;
    if (seenRequests.has(key)) return false;
    seenRequests.set(key, true);
    while (seenRequests.size > MAX_SEEN_REQUESTS) {
      seenRequests.delete(seenRequests.keys().next().value);
    }
    return true;
  }

  async function dispatch(request, peerContext) {
    const verdict = validateHostAuthorityIpcRequest(request);
    const requestId = verdict.valid ? request.requestId : null;
    if (!verdict.valid) return errorResponse(requestId, verdict.reason);

    let identity;
    try { identity = await authenticatePeer(peerContext); }
    catch { return errorResponse(requestId, "caller-authentication-failed"); }
    if (!isValidPrincipal(identity)) return errorResponse(requestId, "caller-not-authorized");
    const principalId = identity.principalId;
    if (!rememberRequest(principalId, request.requestId)) return errorResponse(requestId, "duplicate-request-id");

    try {
      switch (request.operation) {
        case "authority.status.read": {
          const status = await readPublicStatus({ principalId });
          if (!status || typeof status !== "object" || Array.isArray(status)) {
            return errorResponse(requestId, "authority-status-unavailable");
          }
          // Deliberately narrow the externally visible surface; never return
          // key refs, public-key bytes, fingerprints, consent receipts or journals.
          const result = {
            state: ["ready", "blocked", "unavailable"].includes(status.state) ? status.state : "unavailable",
            keyStatus: ["missing", "pending-pin", "active", "revoked"].includes(status.keyStatus) ? status.keyStatus : "missing",
            mandateStatus: ["missing", "active", "expired", "revoked"].includes(status.mandateStatus) ? status.mandateStatus : "missing",
            consentStatus: ["missing", "valid", "denied", "expired", "invalid"].includes(status.consentStatus) ? status.consentStatus : "missing",
            revocationStatus: ["healthy", "blocked", "unavailable"].includes(status.revocationStatus) ? status.revocationStatus : "unavailable",
            // This transport-neutral prototype is never production eligible.
            productionEligible: false
          };
          return response(requestId, result);
        }
        case "task.session.open": {
          if (sessions.size >= MAX_OPEN_SESSIONS) return errorResponse(requestId, "session-capacity-exceeded");
          const opened = await openTaskSession({
            projectRef: request.payload.projectRef,
            taskRef: request.payload.taskRef,
            callerPrincipalId: principalId
          });
          const currentTime = now();
          if (!(currentTime instanceof Date) || !Number.isFinite(currentTime.getTime()) ||
              !validSessionResult(opened, currentTime.getTime())) {
            return errorResponse(requestId, "task-session-denied");
          }
          if (sessions.has(opened.sessionRef)) return errorResponse(requestId, "session-reference-collision");
          sessions.set(opened.sessionRef, { principalId, expiresAt: opened.expiresAt });
          return response(requestId, { sessionRef: opened.sessionRef, expiresAt: opened.expiresAt });
        }
        case "operation.authorize": {
          const { sessionRef, capability, path } = request.payload;
          const session = sessions.get(sessionRef);
          if (!session || session.principalId !== principalId) return errorResponse(requestId, "task-session-not-found");
          if (Date.parse(session.expiresAt) <= now().getTime()) {
            sessions.delete(sessionRef);
            return errorResponse(requestId, "task-session-expired");
          }
          const decision = await authorizeOperation({
            sessionRef,
            capability,
            path,
            callerPrincipalId: principalId
          });
          if (!decision || typeof decision.allowed !== "boolean") return errorResponse(requestId, "authorization-unavailable");
          const allowedReasonCodes = new Set([
            "authorized", "denied", "capability-not-granted", "path-not-granted",
            "mandate-expired", "mandate-revoked", "consent-invalid",
            "revocation-unavailable", "workspace-mismatch", "task-route-invalid"
          ]);
          return response(requestId, {
            allowed: decision.allowed,
            reasonCode: allowedReasonCodes.has(decision.reasonCode) ? decision.reasonCode :
              (decision.allowed ? "authorized" : "denied")
          });
        }
        case "task.session.close": {
          const { sessionRef } = request.payload;
          const session = sessions.get(sessionRef);
          if (!session || session.principalId !== principalId) return errorResponse(requestId, "task-session-not-found");
          await closeTaskSession({ sessionRef, callerPrincipalId: principalId });
          sessions.delete(sessionRef);
          return response(requestId, { closed: true });
        }
        default:
          return errorResponse(requestId, "unsupported-operation");
      }
    } catch {
      // Do not leak provider exceptions, paths, tokens or host implementation detail.
      return errorResponse(requestId, "host-authority-operation-failed");
    }
  }

  return Object.freeze({
    async handleFrame(frame, peerContext) {
      let request;
      try { request = decodeHostAuthorityIpcFrame(frame); }
      catch (error) {
        return encodeHostAuthorityIpcFrame(errorResponse(null,
          error instanceof RangeError ? "invalid-frame-size" : "invalid-frame"));
      }
      return encodeHostAuthorityIpcFrame(await dispatch(request, peerContext));
    },
    async handleRequest(request, peerContext) {
      return dispatch(request, peerContext);
    },
    get volatileSessionCount() { return sessions.size; }
  });
}
