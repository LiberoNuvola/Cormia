import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  computeLocalRevocationEventDigest,
  createLocalRevocationJournalEvent
} from "../reference-worker/local-revocation-anchor-model.mjs";
import {
  createPersistentLocalRevocationStore,
  createPersistentLocalRevocationReconciler,
  isPersistentLocalRevocationStore
} from "./persistent-local-revocation-store.mjs";

const ISSUER = "issuer:cormia-revocation-test";
const ANCHOR_PROVIDER = "test-anchor:cormia-revocation";
const NOW = "2026-12-16T04:30:00.000Z";

function fakeJws(label) {
  const header = Buffer.from(JSON.stringify({
    alg: "Ed25519",
    kid: "revocation-test-key",
    typ: "test"
  })).toString("base64url");
  const payload = Buffer.from(label, "utf8").toString("base64url");
  const signature = Buffer.alloc(64, 0x5a).toString("base64url");
  return header + "." + payload + "." + signature;
}

function makeCheckpointClaims(sequence, headEventDigest, checkpointId = "00000000-0000-4000-8000-000000000001") {
  return {
    schemaVersion: "0.1.0",
    issuerId: ISSUER,
    anchorProviderId: ANCHOR_PROVIDER,
    sequence,
    headEventDigest,
    issuedAt: NOW,
    checkpointId
  };
}

async function makeHarness() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-revocation-store-"));
  const journalPath = path.join(directory, "revocation-journal.jsonl");
  const checkpointPath = path.join(directory, "revocation-checkpoint.jws");
  const checkpointResults = new Map();
  const revocationResults = new Map();

  const verifyCheckpointToken = async token =>
    checkpointResults.get(token) ?? { valid: false };

  const store = createPersistentLocalRevocationStore({
    journalPath,
    checkpointPath,
    issuerId: ISSUER,
    anchorProviderId: ANCHOR_PROVIDER,
    verifyCheckpointToken,
    clock: () => new Date(NOW)
  });

  function registerRevocation(token, sequence, options = {}) {
    revocationResults.set(token, {
      valid: options.valid ?? true,
      issuerId: options.issuerId ?? ISSUER,
      claims: {
        issuerId: options.issuerId ?? ISSUER,
        sequence
      }
    });
  }

  function registerCheckpoint(token, claims, options = {}) {
    checkpointResults.set(token, {
      valid: options.valid ?? true,
      issuerId: options.issuerId ?? ISSUER,
      claims
    });
  }

  function createEvent(sequence, previousEventDigest, token = fakeJws("revocation-" + sequence)) {
    registerRevocation(token, sequence);
    return createLocalRevocationJournalEvent({
      sequence,
      previousEventDigest,
      revocationToken: token
    });
  }

  async function appendEvents(events) {
    const lease = await store.acquireSingleWriterLease();
    try {
      let head = { sequence: 0, headEventDigest: null };
      for (const event of events) {
        const result = await store.appendEventAndFlush({
          expectedPreviousHead: head,
          event,
          lease
        });
        head = result.head;
      }
      return head;
    } finally {
      await store.releaseSingleWriterLease(lease);
    }
  }

  async function writeCheckpoint(sequence, headEventDigest, checkpointId) {
    const claims = makeCheckpointClaims(sequence, headEventDigest, checkpointId);
    const token = fakeJws("checkpoint-" + sequence + "-" + (checkpointId ?? "one"));
    registerCheckpoint(token, claims);
    const lease = await store.acquireSingleWriterLease();
    try {
      return await store.writeCheckpointAndFlush({
        expectedSequence: sequence,
        expectedHeadEventDigest: headEventDigest,
        checkpointToken: token,
        lease
      });
    } finally {
      await store.releaseSingleWriterLease(lease);
    }
  }

  function createAnchor(initial = { sequence: 0, headEventDigest: null }, options = {}) {
    const state = {
      providerId: options.providerId ?? ANCHOR_PROVIDER,
      sequence: initial.sequence,
      headEventDigest: initial.headEventDigest
    };
    let advanceCount = 0;
    const provider = Object.freeze({
      providerId: state.providerId,
      testOnly: true,
      productionEligible: false,
      async readAnchor() {
        return { ...state };
      },
      async advanceAnchor(expected, next) {
        advanceCount += 1;
        if (options.failAdvance === true ||
            state.providerId !== expected.providerId ||
            state.sequence !== expected.sequence ||
            state.headEventDigest !== expected.headEventDigest) {
          return false;
        }
        if (options.dropAdvanceReadback === true) return true;
        state.sequence = next.sequence;
        state.headEventDigest = next.headEventDigest;
        return true;
      }
    });
    return { provider, state, advanceCount: () => advanceCount };
  }

  function createReconciler(anchor) {
    return createPersistentLocalRevocationReconciler({
      store,
      monotonicAnchorProvider: anchor.provider,
      expectedIssuerId: ISSUER,
      verifyRevocationToken: async token =>
        revocationResults.get(token) ?? { valid: false },
      verifyCheckpointToken,
      allowTestOnlyDependencies: true
    });
  }

  return {
    directory,
    journalPath,
    checkpointPath,
    store,
    verifyCheckpointToken,
    registerRevocation,
    registerCheckpoint,
    createEvent,
    appendEvents,
    writeCheckpoint,
    createAnchor,
    createReconciler
  };
}

test("store is branded and explicitly non-production, with an empty genesis snapshot", async () => {
  const h = await makeHarness();
  try {
    assert.equal(isPersistentLocalRevocationStore(h.store), true);
    assert.equal(h.store.testOnly, true);
    assert.equal(h.store.productionEligible, false);
    assert.equal(h.store.qualification, "candidate-only-local-journal-and-checkpoint-store");
    assert.deepEqual(await h.store.readJournalSnapshot(), {
      eventCount: 0,
      sequence: 0,
      headEventDigest: null,
      events: []
    });
    assert.equal(await h.store.readSignedCheckpoint(), null);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("appends a canonical revocation event, flushes it and reopens the same durable head", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    const lease = await h.store.acquireSingleWriterLease();
    let result;
    try {
      result = await h.store.appendEventAndFlush({
        expectedPreviousHead: { sequence: 0, headEventDigest: null },
        event,
        lease
      });
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
    const digest = computeLocalRevocationEventDigest(event);
    assert.equal(result.appended, true);
    assert.equal(result.eventDigest, digest);
    assert.equal(result.head.sequence, 1);
    assert.equal(result.head.headEventDigest, digest);
    assert.equal(result.durability.fileFlushed, true);

    const reopened = createPersistentLocalRevocationStore({
      journalPath: h.journalPath,
      checkpointPath: h.checkpointPath,
      issuerId: ISSUER,
      anchorProviderId: ANCHOR_PROVIDER,
      verifyCheckpointToken: h.verifyCheckpointToken
    });
    const snapshot = await reopened.readJournalSnapshot();
    assert.equal(snapshot.sequence, 1);
    assert.equal(snapshot.headEventDigest, digest);
    assert.deepEqual(snapshot.events[0], event);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("single-writer lease excludes another store instance and can be released", async () => {
  const h = await makeHarness();
  try {
    const second = createPersistentLocalRevocationStore({
      journalPath: h.journalPath,
      checkpointPath: h.checkpointPath,
      issuerId: ISSUER,
      anchorProviderId: ANCHOR_PROVIDER,
      verifyCheckpointToken: h.verifyCheckpointToken
    });
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await assert.rejects(
        () => second.acquireSingleWriterLease(),
        error => error?.code === "REVOCATION_STORE_SINGLE_WRITER_LOCKED"
      );
      assert.equal((await h.store.readJournalSnapshot({ lease })).sequence, 0);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
    const nextLease = await second.acquireSingleWriterLease();
    await second.releaseSingleWriterLease(nextLease);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("rejects stale compare-and-set heads and leaves the journal unchanged", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await assert.rejects(
        () => h.store.appendEventAndFlush({
          expectedPreviousHead: {
            sequence: 1,
            headEventDigest: "sha256:" + "a".repeat(64)
          },
          event,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_JOURNAL_HEAD_CONFLICT"
      );
      assert.equal((await h.store.readJournalSnapshot({ lease })).sequence, 0);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("rejects sequence gaps, predecessor substitution and extra event claims", async () => {
  const h = await makeHarness();
  try {
    const lease = await h.store.acquireSingleWriterLease();
    try {
      const wrongSequence = h.createEvent(2, null);
      await assert.rejects(
        () => h.store.appendEventAndFlush({
          expectedPreviousHead: { sequence: 0, headEventDigest: null },
          event: wrongSequence,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_EVENT_SEQUENCE_OR_LINK_INVALID"
      );

      const extra = {
        ...h.createEvent(1, null),
        operatorPrincipalId: "principal:untrusted"
      };
      await assert.rejects(
        () => h.store.appendEventAndFlush({
          expectedPreviousHead: { sequence: 0, headEventDigest: null },
          event: extra,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_EVENT_SEQUENCE_OR_LINK_INVALID"
      );
      assert.equal((await h.store.readJournalSnapshot({ lease })).sequence, 0);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("fails closed on a torn final journal record without automatic truncation", async () => {
  const h = await makeHarness();
  try {
    await h.appendEvents([h.createEvent(1, null)]);
    const contents = await readFile(h.journalPath, "utf8");
    await writeFile(h.journalPath, contents.slice(0, -1), "utf8");
    await assert.rejects(
      () => h.store.readJournalSnapshot(),
      error => error?.code === "REVOCATION_STORE_JOURNAL_TORN_TAIL"
    );
    assert.equal((await readFile(h.journalPath, "utf8")).endsWith("\n"), false);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("fails closed on noncanonical journal event serialization", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    await writeFile(h.journalPath, JSON.stringify(event) + "\n", "utf8");
    await assert.rejects(
      () => h.store.readJournalSnapshot(),
      error => error?.code === "REVOCATION_STORE_JOURNAL_NONCANONICAL_EVENT"
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("writes and reads a signed checkpoint only when it binds the exact persisted journal head", async () => {
  const h = await makeHarness();
  try {
    const head = await h.appendEvents([h.createEvent(1, null)]);
    const claims = makeCheckpointClaims(head.sequence, head.headEventDigest);
    const token = fakeJws("checkpoint-for-sequence-one");
    h.registerCheckpoint(token, claims);

    const lease = await h.store.acquireSingleWriterLease();
    let result;
    try {
      result = await h.store.writeCheckpointAndFlush({
        expectedSequence: head.sequence,
        expectedHeadEventDigest: head.headEventDigest,
        checkpointToken: token,
        lease
      });
      assert.equal(await h.store.readSignedCheckpoint({ lease }), token);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
    assert.equal(result.committed, true);
    assert.equal(result.sequence, 1);
    assert.match(result.checkpointTokenDigest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(result.durability.fileFlushed, true);
    assert.equal(result.durability.atomicReplace, true);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("rejects a checkpoint with a wrong issuer, anchor provider or journal head", async () => {
  const h = await makeHarness();
  try {
    const lease = await h.store.acquireSingleWriterLease();
    try {
      const token = fakeJws("wrong-checkpoint");
      h.registerCheckpoint(token, {
        ...makeCheckpointClaims(0, null),
        anchorProviderId: "other-anchor"
      });
      await assert.rejects(
        () => h.store.writeCheckpointAndFlush({
          expectedSequence: 0,
          expectedHeadEventDigest: null,
          checkpointToken: token,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_CHECKPOINT_BINDING_INVALID"
      );

      const badSignature = fakeJws("invalid-signature-checkpoint");
      h.registerCheckpoint(badSignature, makeCheckpointClaims(0, null), { valid: false });
      await assert.rejects(
        () => h.store.writeCheckpointAndFlush({
          expectedSequence: 0,
          expectedHeadEventDigest: null,
          checkpointToken: badSignature,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_CHECKPOINT_SIGNATURE_OR_CLAIMS_INVALID"
      );
      assert.equal(await h.store.readSignedCheckpoint({ lease }), null);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("refuses to write a checkpoint for a stale snapshot", async () => {
  const h = await makeHarness();
  try {
    const token = fakeJws("stale-checkpoint");
    h.registerCheckpoint(token, makeCheckpointClaims(1, "sha256:" + "a".repeat(64)));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await assert.rejects(
        () => h.store.writeCheckpointAndFlush({
          expectedSequence: 1,
          expectedHeadEventDigest: "sha256:" + "a".repeat(64),
          checkpointToken: token,
          lease
        }),
        error => error?.code === "REVOCATION_STORE_CHECKPOINT_JOURNAL_HEAD_MISMATCH"
      );
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("atomically replaces a prior checkpoint without changing the journal", async () => {
  const h = await makeHarness();
  try {
    const first = fakeJws("genesis-checkpoint-first");
    h.registerCheckpoint(first, makeCheckpointClaims(0, null));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await h.store.writeCheckpointAndFlush({
        expectedSequence: 0,
        expectedHeadEventDigest: null,
        checkpointToken: first,
        lease
      });
      const second = fakeJws("genesis-checkpoint-second");
      h.registerCheckpoint(second, makeCheckpointClaims(
        0,
        null,
        "00000000-0000-4000-8000-000000000002"
      ));
      const replaced = await h.store.writeCheckpointAndFlush({
        expectedSequence: 0,
        expectedHeadEventDigest: null,
        checkpointToken: second,
        lease
      });
      assert.equal(await h.store.readSignedCheckpoint({ lease }), second);
      assert.equal(replaced.committed, true);
      assert.equal((await h.store.readJournalSnapshot({ lease })).sequence, 0);
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("reconciler returns HEALTHY when the signed journal, checkpoint and separate anchor match", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    const head = await h.appendEvents([event]);
    const token = fakeJws("healthy-checkpoint");
    h.registerCheckpoint(token, makeCheckpointClaims(1, head.headEventDigest));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await h.store.writeCheckpointAndFlush({
        expectedSequence: 1,
        expectedHeadEventDigest: head.headEventDigest,
        checkpointToken: token,
        lease
      });
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }

    const anchor = h.createAnchor({
      sequence: 1,
      headEventDigest: head.headEventDigest
    });
    const result = await h.createReconciler(anchor).reconcile();
    assert.equal(result.allowed, true);
    assert.equal(result.status, "HEALTHY");
    assert.equal(result.head.sequence, 1);
    assert.equal(result.storageProductionEligible, false);
    assert.equal(anchor.advanceCount(), 0);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("reconciler advances a lagging anchor only after verifying the full chain and then reads it back", async () => {
  const h = await makeHarness();
  try {
    const first = h.createEvent(1, null);
    const firstDigest = computeLocalRevocationEventDigest(first);
    const second = h.createEvent(2, firstDigest);
    const head = await h.appendEvents([first, second]);
    const token = fakeJws("ahead-checkpoint");
    h.registerCheckpoint(token, makeCheckpointClaims(2, head.headEventDigest));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await h.store.writeCheckpointAndFlush({
        expectedSequence: 2,
        expectedHeadEventDigest: head.headEventDigest,
        checkpointToken: token,
        lease
      });
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }

    const anchor = h.createAnchor({
      sequence: 1,
      headEventDigest: firstDigest
    });
    const result = await h.createReconciler(anchor).reconcile();
    assert.equal(result.allowed, true);
    assert.equal(result.status, "RECOVERED_AHEAD");
    assert.equal(result.head.sequence, 2);
    assert.equal(anchor.state.sequence, 2);
    assert.equal(anchor.state.headEventDigest, head.headEventDigest);
    assert.equal(anchor.advanceCount(), 1);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("reconciler denies a false-positive anchor commit when readback does not match", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    const head = await h.appendEvents([event]);
    const token = fakeJws("readback-failure-checkpoint");
    h.registerCheckpoint(token, makeCheckpointClaims(1, head.headEventDigest));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await h.store.writeCheckpointAndFlush({
        expectedSequence: 1,
        expectedHeadEventDigest: head.headEventDigest,
        checkpointToken: token,
        lease
      });
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }

    const anchor = h.createAnchor(
      { sequence: 0, headEventDigest: null },
      { dropAdvanceReadback: true }
    );
    const result = await h.createReconciler(anchor).reconcile();
    assert.equal(result.allowed, false);
    assert.equal(result.status, "ANCHOR_ADVANCE_FAILED");
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("reconciler rejects a journal that is behind the independent anchor", async () => {
  const h = await makeHarness();
  try {
    const event = h.createEvent(1, null);
    const head = await h.appendEvents([event]);
    const token = fakeJws("rollback-checkpoint");
    h.registerCheckpoint(token, makeCheckpointClaims(1, head.headEventDigest));
    const lease = await h.store.acquireSingleWriterLease();
    try {
      await h.store.writeCheckpointAndFlush({
        expectedSequence: 1,
        expectedHeadEventDigest: head.headEventDigest,
        checkpointToken: token,
        lease
      });
    } finally {
      await h.store.releaseSingleWriterLease(lease);
    }

    const anchor = h.createAnchor({
      sequence: 2,
      headEventDigest: "sha256:" + "f".repeat(64)
    });
    const result = await h.createReconciler(anchor).reconcile();
    assert.equal(result.allowed, false);
    assert.equal(result.status, "ROLLBACK");
    assert.equal(anchor.advanceCount(), 0);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("reconciler refuses a missing or mismatched monotonic anchor provider", async () => {
  const h = await makeHarness();
  try {
    assert.throws(
      () => createPersistentLocalRevocationReconciler({
        store: h.store,
        monotonicAnchorProvider: null,
        expectedIssuerId: ISSUER,
        verifyRevocationToken: async () => ({ valid: true }),
        verifyCheckpointToken: h.verifyCheckpointToken,
        allowTestOnlyDependencies: true
      }),
      /REVOCATION_RECONCILER_MONOTONIC_ANCHOR_REQUIRED/
    );

    const wrongAnchor = h.createAnchor(
      { sequence: 0, headEventDigest: null },
      { providerId: "other-anchor" }
    );
    assert.throws(
      () => h.createReconciler(wrongAnchor),
      /REVOCATION_RECONCILER_CONFIGURATION_INVALID/
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});