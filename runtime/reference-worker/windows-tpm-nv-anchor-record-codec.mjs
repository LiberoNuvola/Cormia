import { createHash } from "node:crypto";

export const WINDOWS_TPM_NV_ANCHOR_PROFILE_ID =
  "cormia.windows-tpm-nv-dual-index-anchor/v0.1";
export const WINDOWS_TPM_NV_ANCHOR_RECORD_BYTES = 136;

const MAGIC = Buffer.from("CORMIA01", "ascii");
const CHECKPOINT_DOMAIN =
  "IMMORTAL-AEP|WINDOWS-TPM-NV-ANCHOR-CHECKPOINT|v0.1|";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const U64_MAX = (1n << 64n) - 1n;
const MAX_SAFE_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);

function exactPlainObject(value, expectedKeys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string")) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !descriptor.enumerable ||
      !Object.hasOwn(descriptor, "value");
  })) return false;
  const actual = keys.sort();
  const expected = [...expectedKeys].sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === expected[index]);
}

function fail(code) {
  throw new TypeError(code);
}

function digestBytes(value, nullable, field) {
  if (nullable && value === null) return Buffer.alloc(32, 0);
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) {
    fail("invalid-" + field);
  }
  return Buffer.from(value.slice("sha256:".length), "hex");
}

function isZeroDigest(value) {
  return value.every(byte => byte === 0);
}

function parseCounterHex(value, field = "counter-value") {
  if (typeof value !== "string" || !/^[0-9a-f]{16}$/.test(value)) {
    fail("invalid-" + field);
  }
  return BigInt("0x" + value);
}

function formatCounterHex(value) {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    fail("counter-value-out-of-range");
  }
  return value.toString(16).padStart(16, "0");
}

function validateRecord(record) {
  const keys = [
    "profileId",
    "generationId",
    "counterBaseHex",
    "sequence",
    "headEventDigest",
    "previousEventDigest",
    "checkpointDigest"
  ];
  if (!exactPlainObject(record, keys)) fail("invalid-anchor-record-shape");
  if (record.profileId !== WINDOWS_TPM_NV_ANCHOR_PROFILE_ID) {
    fail("unsupported-anchor-profile");
  }
  if (typeof record.generationId !== "string" ||
      !UUID_PATTERN.test(record.generationId)) {
    fail("invalid-generation-id");
  }
  const counterBase = parseCounterHex(record.counterBaseHex, "counter-base");
  if (!Number.isSafeInteger(record.sequence) || record.sequence < 0) {
    fail("invalid-anchor-sequence");
  }
  const sequence = BigInt(record.sequence);
  if (counterBase + sequence > U64_MAX) fail("counter-sequence-overflow");

  digestBytes(record.checkpointDigest, false, "checkpoint-digest");
  if (record.sequence === 0) {
    if (record.headEventDigest !== null ||
        record.previousEventDigest !== null) {
      fail("invalid-genesis-digest-fields");
    }
  } else {
    digestBytes(record.headEventDigest, false, "head-event-digest");
    if (record.sequence === 1) {
      if (record.previousEventDigest !== null) {
        fail("invalid-first-event-predecessor");
      }
    } else {
      digestBytes(record.previousEventDigest, false, "previous-event-digest");
    }
  }
  return record;
}

/**
 * Encodes only the public anchor state. TPM authorization values, owner
 * authorization, private keys and secret-store references are not accepted.
 *
 * Fixed wire layout (all integers unsigned, big-endian):
 *  0..7    ASCII "CORMIA01"
 *  8..23   generation UUID (16 raw bytes)
 * 24..31   counter base (8 bytes)
 * 32..39   journal sequence (8 bytes)
 * 40..71   head event digest (zero digest for genesis)
 * 72..103  previous event digest (zero for sequence 0 or 1)
 *104..135  SHA-256 digest of the signed checkpoint token
 */
export function encodeWindowsTpmNvAnchorRecord(record) {
  validateRecord(record);
  const bytes = Buffer.alloc(WINDOWS_TPM_NV_ANCHOR_RECORD_BYTES, 0);
  MAGIC.copy(bytes, 0);
  Buffer.from(record.generationId.replaceAll("-", ""), "hex").copy(bytes, 8);
  Buffer.from(record.counterBaseHex, "hex").copy(bytes, 24);
  bytes.writeBigUInt64BE(BigInt(record.sequence), 32);
  digestBytes(record.headEventDigest, true, "head-event-digest").copy(bytes, 40);
  digestBytes(record.previousEventDigest, true, "previous-event-digest").copy(bytes, 72);
  digestBytes(record.checkpointDigest, false, "checkpoint-digest").copy(bytes, 104);
  return Buffer.from(bytes);
}

export function decodeWindowsTpmNvAnchorRecord(input) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array)) {
    fail("invalid-anchor-record-bytes");
  }
  const bytes = Buffer.from(input);
  if (bytes.length !== WINDOWS_TPM_NV_ANCHOR_RECORD_BYTES) {
    fail("invalid-anchor-record-length");
  }
  if (!bytes.subarray(0, 8).equals(MAGIC)) {
    fail("invalid-anchor-record-magic");
  }
  const generationHex = bytes.subarray(8, 24).toString("hex");
  const generationId = [
    generationHex.slice(0, 8),
    generationHex.slice(8, 12),
    generationHex.slice(12, 16),
    generationHex.slice(16, 20),
    generationHex.slice(20)
  ].join("-");
  const sequenceBig = bytes.readBigUInt64BE(32);
  if (sequenceBig > MAX_SAFE_SEQUENCE) fail("anchor-sequence-out-of-range");
  const sequence = Number(sequenceBig);
  const headBytes = bytes.subarray(40, 72);
  const previousBytes = bytes.subarray(72, 104);
  const checkpointBytes = bytes.subarray(104, 136);
  const record = {
    profileId: WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
    generationId,
    counterBaseHex: bytes.subarray(24, 32).toString("hex"),
    sequence,
    headEventDigest: isZeroDigest(headBytes)
      ? null
      : "sha256:" + headBytes.toString("hex"),
    previousEventDigest: isZeroDigest(previousBytes)
      ? null
      : "sha256:" + previousBytes.toString("hex"),
    checkpointDigest: "sha256:" + checkpointBytes.toString("hex")
  };
  validateRecord(record);
  return Object.freeze(record);
}

export function digestWindowsTpmNvCheckpointToken(compactJws) {
  if (typeof compactJws !== "string" ||
      compactJws.length < 1 || compactJws.length > 131072) {
    fail("invalid-checkpoint-token");
  }
  return "sha256:" + createHash("sha256")
    .update(CHECKPOINT_DOMAIN, "utf8")
    .update(compactJws, "utf8")
    .digest("hex");
}

export function expectedWindowsTpmNvCounterHex(record) {
  validateRecord(record);
  const value = parseCounterHex(record.counterBaseHex, "counter-base") +
    BigInt(record.sequence);
  return formatCounterHex(value);
}

/**
 * Classifies the hardware counter against the TPM digest-record projection.
 * PENDING means the full record was written but its single NV_Increment has
 * not yet completed. Journal/checkpoint verification is still mandatory.
 */
export function classifyWindowsTpmNvAnchorPair(record, counterValueHex) {
  validateRecord(record);
  const actual = parseCounterHex(counterValueHex);
  const expected = parseCounterHex(
    expectedWindowsTpmNvCounterHex(record)
  );
  if (actual === expected) return Object.freeze({ status: "COMMITTED" });
  if (record.sequence > 0 && actual === expected - 1n) {
    return Object.freeze({ status: "PENDING" });
  }
  if (actual > expected) {
    return Object.freeze({ status: "COUNTER_AHEAD" });
  }
  return Object.freeze({ status: "COUNTER_BEHIND" });
}