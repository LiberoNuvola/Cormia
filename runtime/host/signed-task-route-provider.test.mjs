import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import test from "node:test";

import {
  signLocalEs256CompactJwsAsync
} from "../reference-worker/local-es256-jws-profile-async-v0-1.mjs";
import {
  createSignedTaskRouteProvider,
  isSignedTaskRouteProvider,
  TASK_ROUTE_RECEIPT_JWS_TYPE
} from "./signed-task-route-provider.mjs";

const NOW = new Date("2026-12-15T20:00:00.000Z");
const TASK_REF = "task:cormia:test-001";
const PROJECT_REF = "project:cormia";
const ISSUER = "issuer:cormia-local-host";
const KEY_ID = "cormia-route-test-key";
const KEY_REF = "Cormia.LocalHost.ES256.RouteTest";
const DIGEST = "sha256:" + "a".repeat(64);

async function makeHarness(options = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const publicKeySha256 = "sha256:" + createHash("sha256")
    .update("IMMORTAL-AEP|LOCAL-HOST-AUTHORITY-SPKI|v0.1|", "utf8")
    .update(spki)
    .digest("hex");
  let identityUnavailable = false;
  const identity = Object.freeze({
    providerId: "test-route-signing-provider",
    issuerId: ISSUER,
    testOnly: true,
    productionEligible: false
  });
  const metadata = Object.freeze({
    issuerId: ISSUER,
    keyId: KEY_ID,
    algorithm: "ES256",
    status: "active",
    role: "local-host-authority",
    publicKeySpkiDerBase64: spki.toString("base64"),
    publicKeySha256
  });
  const signingProvider = Object.freeze({
    testOnly: true,
    productionEligible: false,
    async getProviderIdentity() {
      if (options.identityFailure && identityUnavailable) {
        throw new Error("sensitive provider detail");
      }
      return identity;
    },
    async getPublicKey(keyRef) {
      assert.equal(keyRef, KEY_REF);
      return metadata;
    },
    async getTrustedBootstrapPin(issuerId) {
      return issuerId === ISSUER ? Object.freeze({
        issuerId: ISSUER,
        providerId: identity.providerId,
        keyId: KEY_ID,
        algorithm: "ES256",
        publicKeySha256
      }) : null;
    },
    async sign(keyRef, bytes) {
      assert.equal(keyRef, KEY_REF);
      return cryptoSign("sha256", bytes, {
        key: privateKey,
        dsaEncoding: "ieee-p1363"
      });
    },
    async resolvePublicKey(keyId) {
      if (options.keyProviderMismatch || keyId !== KEY_ID) return null;
      return Object.freeze({ ...metadata, providerId: identity.providerId });
    }
  });

  const defaultClaims = {
    schemaVersion: "0.1.0",
    recordType: "cormia.core.task-route-receipt",
    issuerId: ISSUER,
    routeRef: "task-route:cormia:test-001",
    installationScopeRef: "installation:cormia:test",
    taskRef: TASK_REF,
    projectRef: PROJECT_REF,
    manifestDigest: DIGEST,
    projectBindingRef: "binding:cormia:test",
    projectBindingReceiptDigest: "sha256:" + "b".repeat(64),
    issuedAt: "2026-12-15T19:00:00.000Z",
    expiresAt: "2026-12-15T21:00:00.000Z"
  };
  const claims = { ...defaultClaims, ...(options.claims ?? {}) };
  const token = options.token ?? await signLocalEs256CompactJwsAsync(claims, {
    provider: signingProvider,
    keyRef: KEY_REF,
    typ: TASK_ROUTE_RECEIPT_JWS_TYPE,
    allowExperimentalProvider: true
  });
  identityUnavailable = true;
  const routeSource = Object.freeze({
    testOnly: true,
    productionEligible: false,
    async readSignedTaskRouteByTaskRef(taskRef) {
      if (options.sourceFailure) throw new Error("private path leaked");
      assert.equal(typeof taskRef, "string");
      return options.sourceRecord === undefined ? token : options.sourceRecord;
    }
  });
  const provider = createSignedTaskRouteProvider({
    routeSource,
    signingProvider,
    clock: options.clock ?? (() => NOW),
    allowTestOnlyProvider: options.allowTestOnlyProvider ?? true
  });
  return { provider, routeSource, signingProvider, claims, token };
}

test("verifies a host-signed task route and returns the exact Core route contract", async () => {
  const h = await makeHarness();
  const route = await h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF });
  assert.deepEqual(Object.keys(route).sort(), [
    "manifestDigest", "projectRef", "routeDigest", "schemaVersion", "status", "taskRef"
  ]);
  assert.equal(route.schemaVersion, "0.1.0");
  assert.equal(route.status, "verified");
  assert.equal(route.taskRef, TASK_REF);
  assert.equal(route.projectRef, PROJECT_REF);
  assert.equal(route.manifestDigest, DIGEST);
  assert.match(route.routeDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(Object.isFrozen(route), true);
});

test("provider is module-branded and remains explicitly test-only in the fixture", async () => {
  const h = await makeHarness();
  assert.equal(isSignedTaskRouteProvider(h.provider), true);
  assert.equal(h.provider.testOnly, true);
  assert.equal(h.provider.productionEligible, false);
  assert.equal(isSignedTaskRouteProvider({ ...h.provider }), false);
});

test("rejects a caller-supplied project selector or undeclared lookup field", async () => {
  const h = await makeHarness();
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF, projectRef: "project:attacker" }),
    error => error?.code === "TASK_ROUTE_LOOKUP_INPUT_INVALID"
  );
});

test("rejects a taskRef substitution even when the JWS itself is valid", async () => {
  const h = await makeHarness();
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: "task:other" }),
    error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
  );
});

test("returns null only when the trusted route source reports no record", async () => {
  const h = await makeHarness({ sourceRecord: null });
  assert.equal(await h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }), null);
});

test("maps route source exceptions to a stable non-sensitive error", async () => {
  const h = await makeHarness({ sourceFailure: true });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_SOURCE_UNAVAILABLE" &&
      !error.message.includes("private path")
  );
});

test("rejects malformed or oversized source records", async () => {
  const h = await makeHarness({ sourceRecord: { token: "not-a-token" } });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_SOURCE_RECORD_INVALID"
  );
});

test("rejects a tampered JWS signature", async () => {
  const h = await makeHarness();
  const tampered = h.token.slice(0, -1) + (h.token.endsWith("A") ? "B" : "A");
  const provider = createSignedTaskRouteProvider({
    routeSource: { testOnly: true, async readSignedTaskRouteByTaskRef() { return tampered; } },
    signingProvider: h.signingProvider,
    clock: () => NOW,
    allowTestOnlyProvider: true
  });
  await assert.rejects(
    () => provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
  );
});

test("rejects extra claim fields despite a valid signature", async () => {
  const h = await makeHarness({ claims: { projectSelector: "project:attacker" } });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
  );
});

test("rejects mismatched task, project-binding digest and malformed digests", async () => {
  for (const claims of [
    { taskRef: "task:other" },
    { projectBindingReceiptDigest: "sha256:xyz" },
    { manifestDigest: "sha256:short" },
    { installationScopeRef: "" }
  ]) {
    const h = await makeHarness({ claims });
    await assert.rejects(
      () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
    );
  }
});

test("rejects non-canonical and reversed validity timestamps", async () => {
  for (const claims of [
    { issuedAt: "2026-12-15T19:00:00Z" },
    { expiresAt: "2026-12-15T18:00:00.000Z" }
  ]) {
    const h = await makeHarness({ claims });
    await assert.rejects(
      () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
    );
  }
});

test("rejects a route issued in the future or already expired", async () => {
  for (const claims of [
    { issuedAt: "2026-12-15T20:01:00.000Z", expiresAt: "2026-12-15T21:00:00.000Z" },
    { issuedAt: "2026-12-15T18:00:00.000Z", expiresAt: "2026-12-15T20:00:00.000Z" }
  ]) {
    const h = await makeHarness({ claims });
    await assert.rejects(
      () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_OUTSIDE_VALIDITY_WINDOW"
    );
  }
});

test("rejects an invalid host clock", async () => {
  const h = await makeHarness({ clock: () => "not-a-date" });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_HOST_CLOCK_INVALID"
  );
});

test("requires explicit test-only opt-in for ephemeral test signing providers", async () => {
  const h = await makeHarness({ allowTestOnlyProvider: false });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_KEY_PROVIDER_NOT_ELIGIBLE"
  );
});

test("rejects unavailable or mismatched key-provider identity", async () => {
  const h = await makeHarness({ keyProviderMismatch: true });
  await assert.rejects(
    () => h.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_SIGNATURE_OR_CLAIMS_INVALID"
  );
  const broken = await makeHarness({ identityFailure: true });
  await assert.rejects(
    () => broken.provider.resolveVerifiedTaskRoute({ taskRef: TASK_REF }),
    error => error?.code === "TASK_ROUTE_KEY_PROVIDER_UNAVAILABLE"
  );
});

test("does not claim production eligibility for a test-only source or key provider", async () => {
  const h = await makeHarness();
  assert.equal(h.provider.productionEligible, false);
});
