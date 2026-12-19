import { createHash } from "node:crypto";

const SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/;

/**
 * Derive a candidate Windows service SID from the documented Windows service
 * SID construction convention. This is a deterministic candidate only: a
 * production ACL must use the SID resolved by Windows for a registered service
 * and compare it with this value before use.
 */
export function deriveWindowsServiceSidCandidate(serviceName) {
  if (typeof serviceName !== "string" || !SERVICE_NAME_PATTERN.test(serviceName)) {
    throw new TypeError("invalid-windows-service-name");
  }

  const normalized = serviceName.toUpperCase();
  const digest = createHash("sha1").update(Buffer.from(normalized, "utf16le")).digest();
  const subAuthorities = [];
  for (let offset = 0; offset < 20; offset += 4) {
    subAuthorities.push(digest.readUInt32LE(offset));
  }
  return `S-1-5-80-${subAuthorities.join("-")}`;
}

export function compareWindowsServiceSid(candidateSid, resolvedSid) {
  if (typeof candidateSid !== "string" || typeof resolvedSid !== "string") {
    return { matches: false, reason: "sid-missing" };
  }
  const normalize = value => value.toUpperCase();
  return normalize(candidateSid) === normalize(resolvedSid)
    ? { matches: true, reason: "sid-match" }
    : { matches: false, reason: "sid-mismatch" };
}
