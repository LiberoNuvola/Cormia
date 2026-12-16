import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  computeLocalRevocationEventDigest,
  createLocalRevocationJournalEvent
} from "../reference-worker/local-revocation-anchor-model.mjs";
import {
  createPersistentLocalRevocationStore,
  createPersistentLocalRevocationReconciler
} from "./persistent-local-revocation-store.mjs";

import {
  createWindowsTpmNvDualIndexAnchorController,
  WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE
} from "./windows-tpm-nv-dual-index-anchor-controller.mjs";
import {
  digestWindowsTpmNvCheckpointToken,
  encodeWindowsTpmNvAnchorRecord,
  WINDOWS_TPM_NV_ANCHOR_PROFILE_ID
} from "../reference-worker/windows-tpm-nv-anchor-record-codec.mjs";

const providerId = "cormia-test-tpm-nv-anchor";
const issuerId = "local-host:test-issuer";
const generationId = "123e4567-e89b-42d3-a456-426614174000";
const counterHandle = 0x01000010;
const recordHandle = 0x01000011;
const counterNameHex = "000b" + "1".repeat(64);
const recordNameHex = "000b" + "2".repeat(64);
const counterBaseHex = "0000000000000005";
const genesisToken = "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXUyJ9.eyJraWQiOiJnZW5lc2lzIn0." +
  Buffer.alloc(64, 0x5a).toString("base64url");
const nextToken = "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXUyJ9.eyJraWQiOiJuZXh0In0." +
  Buffer.alloc(64, 0x6b).toString("base64url");
const nextHeadDigest = "sha256:" + "a".repeat(64);
const nextIssuedAt = "2026-12-16T12:00:00.000Z";
const nextCheckpointId = "123e4567-e89b-42d3-a456-426614174001";

function checkpointClaims(token, expectedNextHeadDigest = nextHeadDigest) {
  if (token === genesisToken) {
    return {
      valid: true,
      issuerId,
      claims: {
        schemaVersion: "0.1.0",
        issuerId,
        anchorProviderId: providerId,
        sequence: 0,
        headEventDigest: null,
        issuedAt: "2026-12-16T11:00:00.000Z",
        checkpointId: "123e4567-e89b-42d3-a456-426614174002"
      }
    };
  }
  if (token === nextToken) {
    return {
      valid: true,
      issuerId,
      claims: {
        schemaVersion: "0.1.0",
        issuerId,
        anchorProviderId: providerId,
        sequence: 1,
        headEventDigest: expectedNextHeadDigest,
        issuedAt: nextIssuedAt,
        checkpointId: nextCheckpointId
      }
    };
  }
  return { valid: false };
}

function makeFixture(options = {}) {
  const fixtureNextHeadDigest = options.nextHeadDigest ?? nextHeadDigest;
  const calls = [];
  let counter = BigInt("0x" + counterBaseHex);
  let recordBytes = encodeWindowsTpmNvAnchorRecord({
    profileId: WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
    generationId,
    counterBaseHex,
    sequence: 0,
    headEventDigest: null,
    previousEventDigest: null,
    checkpointDigest: digestWindowsTpmNvCheckpointToken(genesisToken)
  });
  let failIncrementMode = options.failIncrementMode ?? "never";
  let failWriteMode = options.failWriteMode ?? "never";
  const publicOverrides = { ...(options.publicOverrides ?? {}) };

  const client = {
    async readNvPublic(handle) {
      calls.push(["readNvPublic", handle]);
      const common = {
        tbsStatus: 0,
        tpmResponseCode: 0,
        nameAlgorithm: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.nameAlgorithm,
        written: true
      };
      if (handle === counterHandle) {
        return {
          ...common,
          handle,
          nameHex: counterNameHex,
          attributes: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.counter.attributes,
          dataSizeBytes: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.counter.dataSizeBytes,
          ...(publicOverrides.counter ?? {})
        };
      }
      if (handle === recordHandle) {
        return {
          ...common,
          handle,
          nameHex: recordNameHex,
          attributes: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.digestRecord.attributes,
          dataSizeBytes: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.digestRecord.dataSizeBytes,
          ...(publicOverrides.record ?? {})
        };
      }
      throw new Error("unexpected-index-handle");
    },

    async readNv({ handle, size, offset, authorizationRef }) {
      calls.push(["readNv", handle, size, offset, authorizationRef]);
      assert.equal(offset, 0);
      if (handle === counterHandle) {
        assert.equal(size, 8);
        assert.equal(authorizationRef, "auth-ref:counter");
        const data = Buffer.alloc(8);
        data.writeBigUInt64BE(counter);
        return { tbsStatus: 0, tpmResponseCode: 0, data };
      }
      if (handle === recordHandle) {
        assert.equal(size, 136);
        assert.equal(authorizationRef, "auth-ref:record");
        return { tbsStatus: 0, tpmResponseCode: 0, data: Buffer.from(recordBytes) };
      }
      throw new Error("unexpected-index-handle");
    },

    async writeNv({ handle, offset, data, authorizationRef }) {
      calls.push(["writeNv", handle, offset, Buffer.from(data).length, authorizationRef]);
      assert.equal(handle, recordHandle);
      assert.equal(offset, 0);
      assert.equal(Buffer.from(data).length, 136);
      assert.equal(authorizationRef, "auth-ref:record");
      if (failWriteMode === "before") throw new Error("ambiguous-write-before");
      if (failWriteMode === "after") {
        recordBytes = Buffer.from(data);
        throw new Error("ambiguous-write-after");
      }
      recordBytes = Buffer.from(data);
      return { tbsStatus: 0, tpmResponseCode: 0 };
    },

    async incrementNv({ handle, authorizationRef }) {
      calls.push(["incrementNv", handle, authorizationRef]);
      assert.equal(handle, counterHandle);
      assert.equal(authorizationRef, "auth-ref:counter");
      if (failIncrementMode === "before") {
        failIncrementMode = "never";
        throw new Error("ambiguous-increment-before");
      }
      if (failIncrementMode === "after") {
        counter += 1n;
        failIncrementMode = "never";
        throw new Error("ambiguous-increment-after");
      }
      if (failIncrementMode === "tpm-error") {
        return { tbsStatus: 0, tpmResponseCode: 0x0000098e };
      }
      counter += 1n;
      return { tbsStatus: 0, tpmResponseCode: 0 };
    }
  };

  let lockDepth = 0;
  let lockCalls = 0;
  const exclusiveLock = {
    async runExclusive(callback) {
      assert.equal(lockDepth, 0, "controller lock must not be re-entered");
      lockDepth += 1;
      lockCalls += 1;
      try {
        return await callback();
      } finally {
        lockDepth -= 1;
      }
    }
  };

  const descriptor = {
    providerId,
    issuerId,
    generationId,
    counterIndexHandle: counterHandle,
    counterIndexNameHex: counterNameHex,
    recordIndexHandle: recordHandle,
    recordIndexNameHex: recordNameHex,
    counterBaseHex,
    counterAuthorizationRef: "auth-ref:counter",
    recordAuthorizationRef: "auth-ref:record"
  };

  const controller = createWindowsTpmNvDualIndexAnchorController({
    descriptor,
    tpmPort: client,
    exclusiveLock,
    verifyCheckpointToken: async token => checkpointClaims(token, fixtureNextHeadDigest)
  });

  const expected = Object.freeze({
    providerId,
    sequence: 0,
    headEventDigest: null
  });
  const next = Object.freeze({
    providerId,
    sequence: 1,
    headEventDigest: fixtureNextHeadDigest
  });

  return {
    controller,
    calls,
    tpmPort: client,
    recreateWithPort: tpmPort => createWindowsTpmNvDualIndexAnchorController({
      descriptor,
      tpmPort,
      exclusiveLock,
      verifyCheckpointToken: async token => checkpointClaims(token, fixtureNextHeadDigest)
    }),
    expected,
    next,
    genesisToken,
    nextToken,
    readCounter: () => counter,
    readRecordBytes: () => Buffer.from(recordBytes),
    lockCalls: () => lockCalls,
    setCounter: value => { counter = BigInt(value); },
    setRecord: value => { recordBytes = Buffer.from(value); }
  };
}

test("controller is explicitly candidate-only and exposes no provisioning methods", () => {
  const fixture = makeFixture();
  assert.equal(fixture.controller.testOnly, true);
  assert.equal(fixture.controller.productionEligible, false);
  assert.equal(typeof fixture.controller.readAnchor, "function");
  assert.equal(typeof fixture.controller.advanceAnchor, "function");
  assert.equal("defineNvSpace" in fixture.controller, false);
  assert.equal("undefineNvSpace" in fixture.controller, false);
});

test("readAnchor returns only the pinned committed TPM state", async () => {
  const fixture = makeFixture();
  assert.deepEqual(await fixture.controller.readAnchor(), {
    providerId,
    sequence: 0,
    headEventDigest: null
  });
  assert.equal(fixture.calls.some(call => call[0] === "writeNv"), false);
  assert.equal(fixture.calls.some(call => call[0] === "incrementNv"), false);
  assert.equal(fixture.lockCalls(), 1);
});

test("readAnchor rejects an NV Name mismatch even when handle and data size match", async () => {
  const fixture = makeFixture({
    publicOverrides: { record: { nameHex: "000b" + "f".repeat(64) } }
  });
  await assert.rejects(
    fixture.controller.readAnchor(),
    error => error.code === "TPM_RECORD_PUBLIC_AREA_NOT_PINNED"
  );
});

test("readAnchor rejects unexpected NV attributes, including ORDERLY or owner access", async () => {
  const fixture = makeFixture({
    publicOverrides: {
      counter: {
        attributes: WINDOWS_TPM_NV_DUAL_INDEX_PUBLIC_PROFILE.counter.attributes | 0x04000000
      }
    }
  });
  await assert.rejects(
    fixture.controller.readAnchor(),
    error => error.code === "TPM_COUNTER_PUBLIC_AREA_NOT_PINNED"
  );
});

test("readAnchor rejects TBS failure separately from TPM response failure", async () => {
  const tbsFailure = makeFixture({
    publicOverrides: { counter: { tbsStatus: 0x80284001 } }
  });
  await assert.rejects(
    tbsFailure.controller.readAnchor(),
    error => error.code === "TPM_COUNTER_TBS_FAILURE"
  );

  const tpmFailure = makeFixture({
    publicOverrides: { record: { tpmResponseCode: 0x0000098e } }
  });
  await assert.rejects(
    tpmFailure.controller.readAnchor(),
    error => error.code === "TPM_RECORD_COMMAND_FAILURE"
  );
});

test("advance writes exactly one 136-byte record before exactly one counter increment", async () => {
  const fixture = makeFixture();
  const result = await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(result, true);
  const writeIndex = fixture.calls.findIndex(call => call[0] === "writeNv");
  const incrementIndex = fixture.calls.findIndex(call => call[0] === "incrementNv");
  assert.ok(writeIndex >= 0);
  assert.ok(incrementIndex > writeIndex);
  assert.equal(fixture.calls.filter(call => call[0] === "writeNv").length, 1);
  assert.equal(fixture.calls.filter(call => call[0] === "incrementNv").length, 1);
  assert.deepEqual(await fixture.controller.readAnchor(), fixture.next);
});

test("advance refuses a gap larger than one revocation sequence", async () => {
  const fixture = makeFixture();
  await assert.rejects(
    fixture.controller.advanceAnchor(
      fixture.expected,
      { providerId, sequence: 2, headEventDigest: "sha256:" + "b".repeat(64) },
      { checkpointToken: fixture.nextToken }
    ),
    error => error.code === "TPM_ANCHOR_ADVANCE_SHAPE_INVALID"
  );
  assert.equal(fixture.calls.some(call => call[0] === "writeNv"), false);
  assert.equal(fixture.calls.some(call => call[0] === "incrementNv"), false);
});

test("advance requires an independently verified checkpoint bound to the exact next head", async () => {
  const fixture = makeFixture();
  await assert.rejects(
    fixture.controller.advanceAnchor(
      fixture.expected,
      fixture.next,
      { checkpointToken: "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXUyJ9.eyJraWQiOiJ1bmtub3duIn0.c2lnLXVua25vd24" }
    ),
    error => error.code === "TPM_CHECKPOINT_SIGNATURE_OR_CLAIMS_INVALID"
  );
  assert.equal(fixture.calls.some(call => call[0] === "writeNv"), false);
});

test("failed full-record readback prevents the counter increment", async () => {
  const fixture = makeFixture({ failWriteMode: "before" });
  const result = await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(result, false);
  assert.equal(fixture.calls.filter(call => call[0] === "incrementNv").length, 0);
  assert.deepEqual(await fixture.controller.readAnchor(), fixture.expected);
});

test("ambiguous record write is resolved by exact readback before increment", async () => {
  const fixture = makeFixture({ failWriteMode: "after" });
  const result = await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(result, true);
  assert.equal(fixture.calls.filter(call => call[0] === "writeNv").length, 1);
  assert.equal(fixture.calls.filter(call => call[0] === "incrementNv").length, 1);
  assert.deepEqual(await fixture.controller.readAnchor(), fixture.next);
});

test("ambiguous increment that committed is accepted only after readback", async () => {
  const fixture = makeFixture({ failIncrementMode: "after" });
  const result = await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(result, true);
  assert.deepEqual(await fixture.controller.readAnchor(), fixture.next);
});

test("ambiguous increment that did not commit leaves a recoverable PENDING projection", async () => {
  const fixture = makeFixture({ failIncrementMode: "before" });
  const first = await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(first, false);

  const pending = await fixture.controller.readAnchor();
  assert.deepEqual(pending, {
    providerId,
    sequence: 0,
    headEventDigest: null,
    pendingAnchor: {
      sequence: 1,
      headEventDigest: nextHeadDigest
    }
  });

  const recovered = await fixture.controller.advanceAnchor(
    pending,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  );
  assert.equal(recovered, true);
  assert.equal(fixture.calls.filter(call => call[0] === "writeNv").length, 1);
  assert.equal(fixture.calls.filter(call => call[0] === "incrementNv").length, 2);
  assert.deepEqual(await fixture.controller.readAnchor(), fixture.next);
});

test("pending recovery cannot substitute another checkpoint or head", async () => {
  const fixture = makeFixture({ failIncrementMode: "before" });
  assert.equal(await fixture.controller.advanceAnchor(
    fixture.expected,
    fixture.next,
    { checkpointToken: fixture.nextToken }
  ), false);
  const pending = await fixture.controller.readAnchor();

  await assert.rejects(
    fixture.controller.advanceAnchor(
      pending,
      { ...fixture.next, headEventDigest: "sha256:" + "c".repeat(64) },
      { checkpointToken: fixture.nextToken }
    ),
    error => error.code === "TPM_ANCHOR_ADVANCE_SHAPE_INVALID" ||
      error.code === "TPM_PENDING_CANDIDATE_MISMATCH"
  );
});

test("more than one counter increment or a counter rollback is quarantined", async () => {
  const ahead = makeFixture();
  ahead.setCounter(BigInt("0x" + counterBaseHex) + 2n);
  await assert.rejects(
    ahead.controller.readAnchor(),
    error => error.code === "TPM_ANCHOR_PAIR_NOT_RECOVERABLE"
  );

  const behind = makeFixture();
  behind.setCounter(BigInt("0x" + counterBaseHex) - 1n);
  await assert.rejects(
    behind.controller.readAnchor(),
    error => error.code === "TPM_ANCHOR_PAIR_NOT_RECOVERABLE"
  );
});

test("wrong generation or counter baseline in the record is quarantined", async () => {
  const fixture = makeFixture();
  const wrongRecord = {
    profileId: WINDOWS_TPM_NV_ANCHOR_PROFILE_ID,
    generationId: "123e4567-e89b-42d3-a456-426614174099",
    counterBaseHex,
    sequence: 0,
    headEventDigest: null,
    previousEventDigest: null,
    checkpointDigest: digestWindowsTpmNvCheckpointToken(genesisToken)
  };
  fixture.setRecord(encodeWindowsTpmNvAnchorRecord(wrongRecord));
  await assert.rejects(
    fixture.controller.readAnchor(),
    error => error.code === "TPM_DIGEST_RECORD_PIN_MISMATCH"
  );
});

test("the TPM port cannot expose provisioning, Owner Auth or raw-command methods", () => {
  const fixture = makeFixture();
  assert.throws(
    () => fixture.recreateWithPort({
      ...fixture.tpmPort,
      defineNvSpace() {},
      undefineNvSpace() {},
      getOwnerAuth() {},
      submitRawCommand() {}
    }),
    error => error.code === "TPM_CONTROLLER_DEPENDENCY_INVALID"
  );
  assert.deepEqual(
    Object.keys(fixture.controller).sort(),
    [
      "advanceAnchor",
      "productionEligible",
      "providerId",
      "qualification",
      "readAnchor",
      "testOnly",
      "version"
    ].sort()
  );
});


test("persistent revocation reconciler uses the dual-index controller as its separate monotonic anchor", async () => {
  let fixture;
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-nv-anchor-reconciler-"));
  const journalPath = path.join(directory, "revocation-journal.jsonl");
  const checkpointPath = path.join(directory, "revocation-checkpoint.jws");

  try {
    const verifyCheckpointToken = async token => checkpointClaims(token, eventDigest);
    const store = createPersistentLocalRevocationStore({
      journalPath,
      checkpointPath,
      issuerId,
      anchorProviderId: providerId,
      verifyCheckpointToken,
      clock: () => new Date(nextIssuedAt)
    });

    const revocationToken = [
      Buffer.from(JSON.stringify({ alg: "Ed25519", kid: "integration-test-key", typ: "test" }))
        .toString("base64url"),
      Buffer.from("revocation-sequence-1", "utf8").toString("base64url"),
      Buffer.alloc(64, 0x6b).toString("base64url")
    ].join(".");
    const event = createLocalRevocationJournalEvent({
      sequence: 1,
      previousEventDigest: null,
      revocationToken
    });
    const eventDigest = computeLocalRevocationEventDigest(event);
    fixture = makeFixture({ nextHeadDigest: eventDigest });

    const lease = await store.acquireSingleWriterLease();
    try {
      await store.appendEventAndFlush({
        expectedPreviousHead: { sequence: 0, headEventDigest: null },
        event,
        lease
      });
      await store.writeCheckpointAndFlush({
        expectedSequence: 1,
        expectedHeadEventDigest: eventDigest,
        checkpointToken: fixture.nextToken,
        lease
      });
    } finally {
      await store.releaseSingleWriterLease(lease);
    }

    const reconciler = createPersistentLocalRevocationReconciler({
      store,
      monotonicAnchorProvider: fixture.controller,
      expectedIssuerId: issuerId,
      verifyRevocationToken: async token => token === revocationToken
        ? {
            valid: true,
            issuerId,
            claims: { issuerId, sequence: 1 }
          }
        : { valid: false },
      verifyCheckpointToken,
      allowTestOnlyDependencies: true
    });

    const result = await reconciler.reconcile();

    assert.equal(result.allowed, true);
    assert.equal(result.status, "RECOVERED_AHEAD");
    assert.equal(result.storageProductionEligible, false);
    assert.equal(result.anchorProviderId, providerId);
    assert.deepEqual(result.head, {
      sequence: 1,
      headEventDigest: eventDigest
    });
    assert.deepEqual(await fixture.controller.readAnchor(), fixture.next);

    const persisted = await store.readJournalSnapshot();
    assert.equal(persisted.sequence, 1);
    assert.deepEqual(persisted.events, [event]);
    assert.equal(await store.readSignedCheckpoint(), fixture.nextToken);

    const writeIndex = fixture.calls.findIndex(call => call[0] === "writeNv");
    const incrementIndex = fixture.calls.findIndex(call => call[0] === "incrementNv");
    assert.ok(writeIndex >= 0);
    assert.ok(incrementIndex > writeIndex);
    assert.equal(fixture.calls.filter(call => call[0] === "writeNv").length, 1);
    assert.equal(fixture.calls.filter(call => call[0] === "incrementNv").length, 1);
    assert.equal(fixture.calls.filter(call => call[0] === "readNv").every(call =>
      call[4] === "auth-ref:counter" || call[4] === "auth-ref:record"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});