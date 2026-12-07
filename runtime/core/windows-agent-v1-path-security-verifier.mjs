/**
 * Windows-native, read-only path security verifier and bounded file reader.
 * The native addon owns both the verified Win32 file handle and the bytes read
 * from it; it never interprets Node/libuv FileHandle.fd as a CRT descriptor.
 *
 * Build from runtime/core/native/windows-path-security-verifier with:
 * node-gyp rebuild
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ADDON_PATH = fileURLToPath(new URL(
  "./native/windows-path-security-verifier/build/Release/cormia_windows_path_security_verifier.node",
  import.meta.url
));
const PHASES = new Set(["configure", "pinned", "before", "after"]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isWithinRelative(relative) {
  return relative === "" ||
    (relative !== ".." &&
     !relative.startsWith(".." + path.sep) &&
     !path.isAbsolute(relative));
}

function sameWindowsPath(left, right) {
  return path.normalize(left).replaceAll("/", "\\").toLowerCase() ===
    path.normalize(right).replaceAll("/", "\\").toLowerCase();
}

export function createWindowsAgentV1PathSecurityVerifier({ agentRoot } = {}) {
  if (process.platform !== "win32") {
    throw new TypeError("The native Agent path security verifier requires Windows.");
  }
  if (typeof agentRoot !== "string" || agentRoot.length === 0 ||
      !path.isAbsolute(agentRoot)) {
    throw new TypeError("agentRoot must be an absolute host-configured Windows path.");
  }

  const configuredRoot = path.resolve(agentRoot);
  let addon;
  try {
    addon = require(ADDON_PATH);
  } catch {
    throw new Error(
      "The Windows native path security addon is not built. Run node-gyp rebuild in runtime/core/native/windows-path-security-verifier."
    );
  }
  if (typeof addon?.createPinnedRoot !== "function" ||
      typeof addon?.verifyPathSecurity !== "function" ||
      typeof addon?.readVerifiedFile !== "function") {
    throw new Error("The Windows native path security addon has an invalid interface.");
  }

  let pinned;
  try {
    pinned = addon.createPinnedRoot(configuredRoot);
  } catch {
    throw new Error("The configured Windows Agent root could not be pinned securely.");
  }
  if (!pinned || !pinned.token || typeof pinned.path !== "string" ||
      !path.isAbsolute(pinned.path)) {
    throw new Error("The Windows native path security addon returned an invalid root pin.");
  }

  const rootToken = pinned.token;
  const canonicalRoot = path.resolve(pinned.path);

  function mapPathToPinnedRoot(targetPath) {
    if (typeof targetPath !== "string" || !path.isAbsolute(targetPath)) {
      throw new TypeError("The path must be absolute.");
    }
    const absolute = path.resolve(targetPath);
    if (sameWindowsPath(absolute, configuredRoot)) return canonicalRoot;
    if (sameWindowsPath(absolute, canonicalRoot)) return canonicalRoot;

    let relative = path.relative(configuredRoot, absolute);
    if (!isWithinRelative(relative)) {
      relative = path.relative(canonicalRoot, absolute);
    }
    if (!isWithinRelative(relative)) {
      throw new TypeError("The path is outside the pinned Agent root.");
    }
    const mapped = path.resolve(canonicalRoot, relative);
    const mappedRelative = path.relative(canonicalRoot, mapped);
    if (!isWithinRelative(mappedRelative)) {
      throw new TypeError("The mapped path is outside the pinned Agent root.");
    }
    return mapped;
  }

  const verifyPathSecurity = async function verifyPathSecurity(input) {
    if (!isPlainObject(input)) return Object.freeze({ safe: false });
    const keys = Reflect.ownKeys(input);
    if (keys.length !== 3 ||
        keys.some(key => !["path", "kind", "phase"].includes(key))) {
      return Object.freeze({ safe: false });
    }

    const { path: targetPath, kind, phase } = input;
    if (typeof targetPath !== "string" || !path.isAbsolute(targetPath) ||
        !["directory", "file"].includes(kind) || !PHASES.has(phase)) {
      return Object.freeze({ safe: false });
    }

    let nativePath;
    try {
      nativePath = mapPathToPinnedRoot(targetPath);
    } catch {
      return Object.freeze({ safe: false });
    }

    if ((phase === "configure" || phase === "pinned") &&
        (kind !== "directory" || !sameWindowsPath(nativePath, canonicalRoot))) {
      return Object.freeze({ safe: false });
    }

    try {
      return Object.freeze({
        safe: addon.verifyPathSecurity(nativePath, rootToken, kind) === true
      });
    } catch {
      return Object.freeze({ safe: false });
    }
  };

  Object.defineProperty(verifyPathSecurity, "readFile", {
    enumerable: false,
    value: async function readFile(targetPath, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
          maxBytes > 8 * 1024 * 1024) {
        throw Object.assign(new Error("Invalid bounded read size."), {
          code: "EVIDENCE_FILE_READ_FAILED"
        });
      }
      const nativePath = mapPathToPinnedRoot(targetPath);
      return addon.readVerifiedFile(nativePath, rootToken, maxBytes);
    }
  });

  Object.defineProperty(verifyPathSecurity, "pinnedRootPath", {
    value: canonicalRoot,
    enumerable: false
  });
  return verifyPathSecurity;
}
