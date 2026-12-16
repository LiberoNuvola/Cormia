import test from "node:test";
import assert from "node:assert/strict";
import {
  WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
  WINDOWS_TPM_NV_ANCHOR_RECORD_BYTES,
  classifyWindowsTpmNvAnchorPair,
  decodeWindowsTpmNvAnchorRecord,
  digestWindowsTpmNvCheckpointToken,
  encodeWindowsTpmNvAnchorRecord,
  expectedWindowsTpmNvCounterHex
} from "./windows-tpm-nv-anchor-record-codec.mjs";

const genesis = {
  profileId: WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
  generationId: "2f0e2c70-5d4b-4a2f-9f38-86a8b8b31e08",
  counterBaseHex: "0000000000000123",
  sequence: 0,
  headEventDigest: null,
  previousEventDigest: null,
  checkpointDigest: "sha256:" + "a".repeat(64)
};

function atSequence(sequence) {
  return {
    ...genesis,
    sequence,
    headEventDigest: sequence === 0 ? null : "sha256:" + "b".repeat(64),
    previousEventDigest: sequence < 2 ? null : "sha256:" + "c".repeat(64)
  };
}

test("encodes the fixed 136-byte record and round-trips genesis", () => {
  const encoded = encodeWindowsTpmNvAnchorRecord(genesis);
  assert.equal(encoded.length, WINDOWS_TPM_NV_ANCHOR_RECORD_BYTES);
  assert.deepEqual(decodeWindowsTpmNvAnchorRecord(encoded), genesis);
});

test("encodes and decodes first and later revocation sequence states", () => {
  for (const sequence of [1, 2, 100]) {
    const record = atSequence(sequence);
    assert.deepEqual(
      decodeWindowsTpmNvAnchorRecord(encodeWindowsTpmNvAnchorRecord(record)),
      record
    );
  }
});

test("uses a 64-bit big-endian counter base and sequence", () => {
  const record = atSequence(2);
  const bytes = encodeWindowsTpmNvAnchorRecord(record);
  assert.equal(bytes.subarray(24, 32).toString("hex"), record.counterBaseHex);
  assert.equal(bytes.readBigUInt64BE(32), 2n);
});

test("computes expected hardware counter without floating point", () => {
  const record = atSequence(7);
  assert.equal(expectedWindowsTpmNvCounterHex(record), "000000000000012a");
});

test("classifies committed and one-step pending hardware states", () => {
  const record = atSequence(7);
  assert.equal(classifyWindowsTpmNvAnchorPair(record, "000000000000012a").status,
    "COMMITTED");
  assert.equal(classifyWindowsTpmNvAnchorPair(record, "0000000000000129").status,
    "PENDING");
});

test("rejects counter rollback, unexplained advance and more than one step lag", () => {
  const record = atSequence(7);
  assert.equal(classifyWindowsTpmNvAnchorPair(record, "0000000000000128").status,
    "COUNTER_BEHIND");
  assert.equal(classifyWindowsTpmNvAnchorPair(record, "000000000000012b").status,
    "COUNTER_AHEAD");
  assert.equal(classifyWindowsTpmNvAnchorPair(record, "000000000000012c").status,
    "COUNTER_AHEAD");
});

test("genesis cannot be pending because no revocation event exists to increment", () => {
  assert.equal(classifyWindowsTpmNvAnchorPair(genesis, "0000000000000123").status,
    "COMMITTED");
  assert.equal(classifyWindowsTpmNvAnchorPair(genesis, "0000000000000122").status,
    "COUNTER_BEHIND");
});

test("rejects unsupported profile, unknown properties and malformed identifiers", () => {
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    profileId: "other"
  }), /unsupported-anchor-profile/);
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    privateKey: "not-allowed"
  }), /invalid-anchor-record-shape/);
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    generationId: "not-a-uuid"
  }), /invalid-generation-id/);
});

test("rejects malformed or missing digests and inconsistent genesis fields", () => {
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    checkpointDigest: "not-a-digest"
  }), /invalid-checkpoint-digest/);
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    headEventDigest: "sha256:" + "b".repeat(64)
  }), /invalid-genesis-digest-fields/);
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...atSequence(2),
    previousEventDigest: null
  }), /invalid-previous-event-digest/);
});

test("rejects sequence/base overflow before writing bytes", () => {
  assert.throws(() => encodeWindowsTpmNvAnchorRecord({
    ...genesis,
    counterBaseHex: "ffffffffffffffff",
    sequence: 1
  }), /counter-sequence-overflow/);
});

test("rejects byte buffers with an incorrect size or magic", () => {
  assert.throws(() => decodeWindowsTpmNvAnchorRecord(Buffer.alloc(135)),
    /invalid-anchor-record-length/);
  const corrupted = encodeWindowsTpmNvAnchorRecord(genesis);
  corrupted[0] ^= 0xff;
  assert.throws(() => decodeWindowsTpmNvAnchorRecord(corrupted),
    /invalid-anchor-record-magic/);
});

test("rejects sequence values outside the safe journal model", () => {
  const bytes = encodeWindowsTpmNvAnchorRecord(genesis);
  bytes.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 32);
  assert.throws(() => decodeWindowsTpmNvAnchorRecord(bytes),
    /anchor-sequence-out-of-range/);
});

test("checkpoint digest is domain-separated and binds the exact compact token", () => {
  const token = "eyJhbGciOiJFUzI1NiJ9.eyJpc3N1ZXJJZCI6ImxvY2FsIn0.signature";
  const digest = digestWindowsTpmNvCheckpointToken(token);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(digest, digestWindowsTpmNvCheckpointToken(token + "x"));
  assert.throws(() => digestWindowsTpmNvCheckpointToken(""), /invalid-checkpoint-token/);
});

test("does not invoke property getters while validating the record", () => {
  let getterCalls = 0;
  const record = { ...genesis };
  Object.defineProperty(record, "sequence", {
    enumerable: true,
    get() {
      getterCalls++;
      return 0;
    }
  });
  assert.throws(() => encodeWindowsTpmNvAnchorRecord(record),
    /invalid-anchor-record-shape/);
  assert.equal(getterCalls, 0);
});

test("logical JSON schema matches the codec's closed v0.1 projection", async () => {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(
    new URL("../../schemas/windows-tpm-nv-anchor-record-v0.1.schema.json", import.meta.url),
    "utf8"
  );
  const schema = JSON.parse(raw);
  assert.equal(schema.$id, "urn:cormia:windows-tpm-nv-anchor-record:0.1.0");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.profileId.const, WINDOWS_TPM_NV_ANCHOR_PROFILE_ID);
  assert.deepEqual([...schema.required].sort(), [
    "profileId",
    "generationId",
    "counterBaseHex",
    "sequence",
    "headEventDigest",
    "previousEventDigest",
    "checkpointDigest"
  ].sort());
  assert.equal(schema.properties.counterBaseHex.pattern, "^[0-9a-f]{16}$");
  assert.equal(schema.properties.sequence.maximum, Number.MAX_SAFE_INTEGER);
});