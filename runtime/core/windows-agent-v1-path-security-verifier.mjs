/**
 * Windows-native, read-only path security verifier for the IMMORTAL Agent v1
 * evidence reader. The native addon checks reparse metadata and ACLs, and
 * compares the Node-opened file handle with the path-resolved file identity.
 *
 * Build the addon from runtime/core/native/windows-path-security-verifier
 * with: node-gyp rebuild
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ADDON_PATH = fileURLToPath(new URL(
  "./native/windows-path-security-verifier/build/Release/cormia_windows_path_security_verifier.node",
  import.meta.url
));
const PHASES = new Set([
  "configure", "pinned", "before", "after", "open", "after-read"
]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sameWindowsPath(left, right) {
  return path.normalize(left).replaceAll("/", "\\").toLowerCase() ===
    path.normalize(right).replaceAll("/", "\\").toLowerCase();
}

/**
 * Create a host-pinned verifier. Its configured root is never taken from a
 * task, model, evidence sidecar or per-call request.
 *
 * The native implementation is Windows-only and fails closed for UNC paths,
 * unsupported ACL ACE types, unknown owners, untrusted write grants, reparse
 * points, failed handle metadata and mismatched file IDs.
 */
export function createWindowsAgentV1PathSecurityVerifier({ agentRoot } = {}) {
  if (process.platform !== "win32") {
    throw new TypeError("The native Agent path security verifier requires Windows.");
  }
  if (typeof agentRoot !== "string" || agentRoot.length === 0 ||
      !path.isAbsolute(agentRoot)) {
    throw new TypeError("agentRoot must be an absolute host-configured Windows path.");
  }

  const pinnedRoot = path.resolve(agentRoot);
  let addon;
  try {
    addon = require(ADDON_PATH);
  } catch {
    throw new Error(
      "The Windows native path security addon is not built. Run node-gyp rebuild in runtime/core/native/windows-path-security-verifier."
    );
  }
  if (typeof addon?.verifyPathSecurity !== "function" ||
      typeof addon?.getLastFailureReason !== "function") {
    throw new Error("The Windows native path security addon has an invalid interface.");
  }

  const verifyPathSecurity = async function verifyPathSecurity(input) {
    if (!isPlainObject(input)) return Object.freeze({ safe: false });
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => !["path", "kind", "phase", "handle"].includes(key)) ||
        keys.length < 3 || keys.length > 4) {
      return Object.freeze({ safe: false });
    }

    const { path: targetPath, kind, phase } = input;
    if (typeof targetPath !== "string" || !path.isAbsolute(targetPath) ||
        !["directory", "file"].includes(kind) || !PHASES.has(phase)) {
      return Object.freeze({ safe: false });
    }

    const hasHandle = Object.hasOwn(input, "handle");
    if (hasHandle !== (phase === "open" || phase === "after-read") ||
        (hasHandle && kind !== "file")) {
      return Object.freeze({ safe: false });
    }

    if ((phase === "configure" || phase === "pinned") &&
        (kind !== "directory" || !sameWindowsPath(targetPath, pinnedRoot))) {
      return Object.freeze({ safe: false });
    }

    let fd = -1;
    if (hasHandle) {
      const handle = input.handle;
      if (handle === null || typeof handle !== "object" ||
          !Number.isSafeInteger(handle.fd) || handle.fd < 0) {
        return Object.freeze({ safe: false });
      }
      fd = handle.fd;
    }

    let safe = false;
    try {
      safe = addon.verifyPathSecurity(targetPath, pinnedRoot, kind, fd >= 0 ? fd : null) === true;
    } catch {
      safe = false;
    }
    return safe
      ? Object.freeze({ safe: true })
      : Object.freeze({ safe: false });
  };

  // Numeric diagnostics only; no paths, SIDs or security descriptors escape.
  Object.defineProperty(verifyPathSecurity, "lastFailureCode", {
    value: () => addon.getLastFailureReason(),
    enumerable: false
  });
  return verifyPathSecurity;
}
