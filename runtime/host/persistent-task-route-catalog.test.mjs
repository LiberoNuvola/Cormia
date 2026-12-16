import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createPersistentTaskRouteCatalog,
  isPersistentTaskRouteCatalog
} from "./persistent-task-route-catalog.mjs";
import {
  createAuthenticatedTaskRouteIssuer,
  isAuthenticatedTaskRouteIssuer
} from "./authenticated-task-route-issuer.mjs";

const NOW = new Date("2026-12-15T20:00:00.000Z");
const TASK_REF = "task:cormia:route-test-001";
const PROJECT_REF = "project:cormia:route-test";
const ISSUER = "issuer:cormia-local-host";
const KEY_ID = "cormia-route-issuer-test-key";
const KEY_REF = "Cormia.LocalHost.ES256.RouteIssuerTest";
const INSTALLATION_SCOPE = "installation:cormia:test";
const MANIFEST_DIGEST = "sha256:" + "a".repeat(64);
const DESCRIPTOR_DIGEST = "sha256:" + "b".repeat(64);
const MANDATE_DIGEST = "sha256:" + "c".repeat(64);
const BINDING_DIGEST = "sha256:" + "d".repeat(64);
const BINDING_RECEIPT_DIGEST = "sha256:" + "e".repeat(64);
const OPERATOR = "principal:authenticated-operator";

function testPort(methods) {
  return Object.freeze({
    testOnly: true,
    productionEligible: false,
    ...methods
  });
}

async function makeSigningProvider() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1"
  });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const publicKeySha256 = "sha256:" + createHash("sha256")
    .update("IMMORTAL-AEP|LOCAL-HOST-AUTHORITY-SPKI|v0.1|", "utf8")
    .update(spki)
    .digest("hex");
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
  return Object.freeze({
    testOnly: true,
    productionEligible: false,
    async getProviderIdentity() { return identity; },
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
      return keyId === KEY_ID
        ? Object.freeze({ ...metadata, providerId: identity.providerId })
        : null;
    }
  });
}

async function temporaryCatalog() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cormia-route-catalog-"));
  const catalogPath = path.join(directory, "task-routes.jsonl");
  const catalog = createPersistentTaskRouteCatalog({
    catalogPath,
    installationScopeRef: INSTALLATION_SCOPE,
    clock: () => NOW,
    idFactory: (() => {
      let n = 0;
      return () => "route-catalog-event-" + (++n);
    })()
  });
  return { directory, catalogPath, catalog };
}

function compactTestJws(suffix = "one") {
  return "aGVhZGVy.Y2xhaW1z.c2ln" + (suffix === "one" ? "" : "QQ");
}

test("catalog is a candidate-only host source and exposes no task/project state", async () => {
  const temp = await temporaryCatalog();
  try {
    assert.equal(isPersistentTaskRouteCatalog(temp.catalog), true);
    assert.equal(temp.catalog.testOnly, true);
    assert.equal(temp.catalog.productionEligible, false);
    assert.equal((await temp.catalog.readSnapshot()).routeCount, 0);
    assert.equal("projectRef" in temp.catalog, false);
  } finally {
    await rm(temp.directory, { recursive: true, force: true });
  }
});

test("catalog durably appends one immutable taskRef-to-JWS mapping and reopens it", async () => {
  const temp = await temporaryCatalog();
  try {
    const jws = compactTestJws();
    const first = await temp.catalog.storeSignedTaskRoute({
      taskRef: TASK_REF,
      signedRouteJws: jws,
      expectedRevision: 0
    });
    assert.equal(first.appended, true);
    assert.equal(first.snapshot.revision, 1);
    assert.equal(first.snapshot.routeCount, 1);
    assert.equal(first.snapshot.routes[0].taskRef, TASK_REF);
    assert.equal("signedRouteJws" in first.snapshot.routes[0], false);
    assert.equal(await temp.catalog.readSignedTaskRouteByTaskRef(TASK_REF), jws);

    const reopened = createPersistentTaskRouteCatalog({
      catalogPath: temp.catalogPath,
      installationScopeRef: INSTALLATION_SCOPE,
      clock: () => NOW
    });
    assert.equal(await reopened.readSignedTaskRouteByTaskRef(TASK_REF), jws);
    assert.equal((await reopened.readSnapshot()).lastEventDigest, first.snapshot.lastEventDigest);
  } finally {
    await rm(temp.directory, { recursive: true, force: true });
  }
});

test("catalog idempotently accepts the identical token but never rebinds a task", async () => {
  const temp = await temporaryCatalog();
  try {
    const jws = compactTestJws();
    await temp.catalog.storeSignedTaskRoute({
      taskRef: TASK_REF, signedRouteJws: jws, expectedRevision: 0
    });
    const duplicate = await temp.catalog.storeSignedTaskRoute({
      taskRef: TASK_REF, signedRouteJws: jws, expectedRevision: 1
    });
    assert.equal(duplicate.appended, false);
    assert.equal(duplicate.duplicate, true);
    await assert.rejects(
      () => temp.catalog.storeSignedTaskRoute({
        taskRef: TASK_REF, signedRouteJws: compactTestJws("two"), expectedRevision: 1
      }),
      error => error?.code === "TASK_ROUTE_CATALOG_TASK_ALREADY_BOUND"
    );
  } finally {
    await rm(temp.directory, { recursive: true, force: true });
  }
});

test("catalog uses compare-and-set revision and rejects undeclared project selectors", async () => {
  const temp = await temporaryCatalog();
  try {
    await assert.rejects(
      () => temp.catalog.storeSignedTaskRoute({
        taskRef: TASK_REF,
        projectRef: "project:attacker",
        signedRouteJws: compactTestJws(),
        expectedRevision: 0
      }),
      error => error?.code === "TASK_ROUTE_CATALOG_COMMAND_INVALID"
    );
    await temp.catalog.storeSignedTaskRoute({
      taskRef: TASK_REF, signedRouteJws: compactTestJws(), expectedRevision: 0
    });
    await assert.rejects(
      () => temp.catalog.storeSignedTaskRoute({
        taskRef: "task:other", signedRouteJws: compactTestJws("two"), expectedRevision: 0
      }),
      error => error?.code === "TASK_ROUTE_CATALOG_REVISION_CONFLICT"
    );
  } finally {
    await rm(temp.directory, { recursive: true, force: true });
  }
});

test("catalog fails closed on incomplete tails and non-canonical journal records", async () => {
  const temp = await temporaryCatalog();
  try {
    await temp.catalog.storeSignedTaskRoute({
      taskRef: TASK_REF, signedRouteJws: compactTestJws(), expectedRevision: 0
    });
    const bytes = await readFile(temp.catalogPath, "utf8");
    await import("node:fs/promises").then(fs => fs.writeFile(temp.catalogPath, bytes.slice(0, -1)));
    await assert.rejects(
      () => temp.catalog.readSnapshot(),
      error => error?.code === "TASK_ROUTE_CATALOG_TORN_TAIL"
    );
  } finally {
    await rm(temp.directory, { recursive: true, force: true });
  }
});

async function makeIssuerHarness(overrides = {}) {
  const temp = await temporaryCatalog();
  const signingProvider = await makeSigningProvider();
  const registration = {
    projectRef: PROJECT_REF,
    descriptor: {
      projectRef: PROJECT_REF,
      mandateRef: {
        mandateId: "00000000-0000-4000-8000-000000000001",
        claimsSchemaId: "urn:immortal-aep:schema:local-autonomous-project-mandate:0.1.0",
        claimsDigest: MANDATE_DIGEST
      }
    },
    descriptorDigest: DESCRIPTOR_DIGEST,
    registrationStatus: "active",
    verification: {
      status: "verified",
      descriptorDigest: DESCRIPTOR_DIGEST
    }
  };
  const bindingReceipt = {
    status: "verified",
    projectRef: PROJECT_REF,
    installationScopeRef: INSTALLATION_SCOPE,
    bindingRef: "binding:cormia:route-test",
    repositoryRef: "repo:cormia",
    workspaceBindingRef: "workspace-binding:cormia",
    bindingDigest: BINDING_DIGEST,
    receiptDigest: BINDING_RECEIPT_DIGEST,
    expiresAt: "2026-12-15T22:00:00.000Z"
  };
  const expectedHost = {
    issuerId: ISSUER,
    projectRef: PROJECT_REF,
    repositoryRef: "repo:cormia",
    workspaceRef: "workspace:cormia",
    workerId: "worker:cormia",
    runtimeId: "runtime:cormia"
  };
  const mandateClaims = {
    mandateId: registration.descriptor.mandateRef.mandateId,
    operatorPrincipalId: OPERATOR,
    project: { projectRef: PROJECT_REF, repositoryRef: "repo:cormia" },
    workspace: { workspaceRef: "workspace:cormia" },
    subject: { workerId: "worker:cormia", runtimeId: "runtime:cormia" },
    allowedOperations: ["workspace.read", "workspace.patch"],
    expiresAt: "2026-12-15T23:00:00.000Z"
  };

  const ports = {
    taskAdmissionAuthority: testPort({
      async resolveVerifiedTaskAdmission(input) {
        assert.deepEqual(Object.keys(input), ["taskRef"]);
        return {
          status: "verified",
          taskRef: input.taskRef,
          projectRef: PROJECT_REF,
          manifestDigest: MANIFEST_DIGEST,
          manifestVerificationRef: "manifest-verification:route-test",
          requestedOperations: ["workspace.read", "workspace.patch"]
        };
      }
    }),
    projectCatalog: testPort({
      async getProject(input) {
        assert.deepEqual(input, { projectRef: PROJECT_REF });
        return registration;
      }
    }),
    projectBindingResolver: testPort({
      async resolveVerifiedProjectBindings(input) {
        assert.equal(input.descriptor, registration.descriptor);
        assert.equal(input.catalogRegistration, registration);
        return { receipt: bindingReceipt, bindings: Object.freeze({
          repositoryRef: "repo:cormia",
          projectRootRelativePath: ".",
          workspaceBindingRef: "workspace-binding:cormia"
        }) };
      }
    }),
    projectMandateContextProvider: testPort({
      async resolveExpectedHostContext() { return expectedHost; }
    }),
    mandateAuthority: testPort({
      async verifyAndLoad(input) {
        assert.equal(input.mandateId, registration.descriptor.mandateRef.mandateId);
        assert.equal(input.expectedHost, expectedHost);
        return {
          verificationStatus: "verified",
          keyStatus: "active",
          mandateStatus: "active",
          issuerId: ISSUER,
          claimsDigest: MANDATE_DIGEST,
          claims: mandateClaims
        };
      }
    }),
    operatorConsentAuthority: testPort({
      async verifyProjectMandateConsent(input) {
        assert.equal(input.operatorPrincipalId, OPERATOR);
        return {
          verificationStatus: "verified",
          decision: "approved",
          mandateId: input.mandateId,
          issuerId: input.issuerId,
          claimsDigest: input.claimsDigest,
          operatorPrincipalId: OPERATOR
        };
      }
    }),
    operatorIdentityProvider: testPort({
      async resolveAuthenticatedOperatorPrincipal() {
        return { verificationStatus: "verified", principalId: OPERATOR };
      }
    }),
    mandateRevocationAuthority: testPort({
      async verifyMandateNotRevoked(input) {
        return {
          verificationStatus: "verified",
          status: "active",
          anchorStatus: "healthy",
          mandateId: input.mandateId,
          issuerId: input.issuerId,
          claimsDigest: input.claimsDigest
        };
      }
    }),
    installationScopeProvider: testPort({
      async resolveInstallationScope() {
        return { status: "verified", installationScopeRef: INSTALLATION_SCOPE };
      }
    })
  };
  for (const [key, value] of Object.entries(overrides.ports ?? {})) {
    if (value === null) delete ports[key];
    else if (value !== undefined) ports[key] = value;
  }

  const issuer = createAuthenticatedTaskRouteIssuer({
    ...ports,
    routeCatalog: temp.catalog,
    signingProvider,
    signingKeyRef: KEY_REF,
    clock: () => NOW,
    idFactory: () => "route-ref:" + TASK_REF,
    allowTestOnlyDependencies: true,
    ...(overrides.issuerOptions ?? {})
  });
  return {
    ...temp,
    issuer,
    signingProvider,
    ports,
    registration,
    bindingReceipt,
    expectedHost,
    mandateClaims
  };
}

test("authenticated issuer resolves project and manifest from host admission, checks all authorities, then persists", async () => {
  const h = await makeIssuerHarness();
  try {
    assert.equal(isAuthenticatedTaskRouteIssuer(h.issuer), true);
    assert.equal(h.issuer.productionEligible, false);
    const result = await h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF });
    assert.equal(result.issued, true);
    assert.equal(result.duplicate, false);
    assert.equal(result.route.taskRef, TASK_REF);
    assert.equal(result.route.projectRef, PROJECT_REF);
    assert.equal(result.route.manifestDigest, MANIFEST_DIGEST);
    assert.equal(result.manifestVerificationRef, "manifest-verification:route-test");
    assert.equal("signedRouteJws" in result, false);
    assert.equal(await h.catalog.readSignedTaskRouteByTaskRef(TASK_REF) !== null, true);
    assert.equal((await h.catalog.readSnapshot()).routeCount, 1);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("issuer returns an already-issued immutable route without creating a second event", async () => {
  const h = await makeIssuerHarness();
  try {
    const first = await h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF });
    const before = await h.catalog.readSnapshot();
    const second = await h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF });
    const after = await h.catalog.readSnapshot();
    assert.equal(first.issued, true);
    assert.equal(second.issued, false);
    assert.equal(second.duplicate, true);
    assert.deepEqual(second.route, first.route);
    assert.equal(after.revision, before.revision);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("issuer rejects reuse when the independently verified Project Binding receipt changes", async () => {
  const h = await makeIssuerHarness();
  try {
    await h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF });
    h.bindingReceipt.receiptDigest = "sha256:" + "f".repeat(64);
    await assert.rejects(
      () => h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_EXISTING_ROUTE_BINDING_CONFLICT"
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("issuer rejects model-supplied project selectors and unverified admissions", async () => {
  const h = await makeIssuerHarness();
  try {
    await assert.rejects(
      () => h.issuer.issueVerifiedTaskRoute({
        taskRef: TASK_REF, projectRef: "project:attacker"
      }),
      error => error?.code === "TASK_ROUTE_ISSUER_INPUT_INVALID"
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }

  const h2 = await makeIssuerHarness({
    ports: {
      taskAdmissionAuthority: testPort({
        async resolveVerifiedTaskAdmission(input) {
          return {
            status: "unverified",
            taskRef: input.taskRef,
            projectRef: PROJECT_REF,
            manifestDigest: MANIFEST_DIGEST,
            manifestVerificationRef: "fixture",
            requestedOperations: []
          };
        }
      })
    }
  });
  try {
    await assert.rejects(
      () => h2.issuer.issueVerifiedTaskRoute({ taskRef: "task:unverified" }),
      error => error?.code === "TASK_ROUTE_ISSUER_TASK_ADMISSION_INVALID"
    );
  } finally {
    await rm(h2.directory, { recursive: true, force: true });
  }
});

test("issuer rejects inactive projects and mismatched Project Binding receipts", async () => {
  const h = await makeIssuerHarness();
  try {
    h.registration.registrationStatus = "disabled";
    await assert.rejects(
      () => h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_PROJECT_NOT_ACTIVE_OR_UNVERIFIED"
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }

  const h2 = await makeIssuerHarness({
    ports: {
      projectBindingResolver: testPort({
        async resolveVerifiedProjectBindings() {
          return {
            receipt: { ...h.bindingReceipt, projectRef: "project:other" },
            bindings: {}
          };
        }
      })
    }
  });
  try {
    await assert.rejects(
      () => h2.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_PROJECT_BINDING_INVALID"
    );
  } finally {
    await rm(h2.directory, { recursive: true, force: true });
  }
});

test("issuer refuses a mandate that does not cover every verified requested operation", async () => {
  const h = await makeIssuerHarness({
    ports: {
      taskAdmissionAuthority: testPort({
        async resolveVerifiedTaskAdmission(input) {
          return {
            status: "verified",
            taskRef: input.taskRef,
            projectRef: PROJECT_REF,
            manifestDigest: MANIFEST_DIGEST,
            manifestVerificationRef: "manifest-verification:route-test",
            requestedOperations: ["workspace.read", "workspace.delete"]
          };
        }
      })
    }
  });
  try {
    await assert.rejects(
      () => h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_TASK_CAPABILITIES_EXCEED_MANDATE"
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});

test("issuer requires independently verified operator consent and healthy revocation anchor", async () => {
  const h = await makeIssuerHarness({
    ports: {
      operatorConsentAuthority: testPort({
        async verifyProjectMandateConsent() {
          return {
            verificationStatus: "verified",
            decision: "denied",
            mandateId: "00000000-0000-4000-8000-000000000001",
            issuerId: ISSUER,
            claimsDigest: MANDATE_DIGEST,
            operatorPrincipalId: OPERATOR
          };
        }
      })
    }
  });
  try {
    await assert.rejects(
      () => h.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_CONSENT_INVALID"
    );
    assert.equal((await h.catalog.readSnapshot()).routeCount, 0);
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }

  const h2 = await makeIssuerHarness({
    ports: {
      mandateRevocationAuthority: testPort({
        async verifyMandateNotRevoked() {
          return {
            verificationStatus: "verified",
            status: "active",
            anchorStatus: "unavailable",
            mandateId: "00000000-0000-4000-8000-000000000001",
            issuerId: ISSUER,
            claimsDigest: MANDATE_DIGEST
          };
        }
      })
    }
  });
  try {
    await assert.rejects(
      () => h2.issuer.issueVerifiedTaskRoute({ taskRef: TASK_REF }),
      error => error?.code === "TASK_ROUTE_ISSUER_REVOCATION_NOT_CLEAR"
    );
    assert.equal((await h2.catalog.readSnapshot()).routeCount, 0);
  } finally {
    await rm(h2.directory, { recursive: true, force: true });
  }
});

test("issuer fails closed when any trust provider is absent or not production-eligible", async () => {
  const h = await makeIssuerHarness();
  try {
    assert.throws(
      () => createAuthenticatedTaskRouteIssuer({
        taskAdmissionAuthority: h.ports.taskAdmissionAuthority,
        projectCatalog: h.ports.projectCatalog,
        projectBindingResolver: h.ports.projectBindingResolver,
        projectMandateContextProvider: h.ports.projectMandateContextProvider,
        mandateAuthority: h.ports.mandateAuthority,
        operatorConsentAuthority: h.ports.operatorConsentAuthority,
        operatorIdentityProvider: h.ports.operatorIdentityProvider,
        installationScopeProvider: h.ports.installationScopeProvider,
        routeCatalog: h.catalog,
        signingProvider: h.signingProvider,
        signingKeyRef: KEY_REF,
        clock: () => NOW,
        allowTestOnlyDependencies: true
      }),
      /TASK_ROUTE_ISSUER_MANDATE_REVOCATION_PORT_REQUIRED/
    );
    assert.throws(
      () => createAuthenticatedTaskRouteIssuer({
        ...h.ports,
        operatorIdentityProvider: undefined,
        routeCatalog: h.catalog,
        signingProvider: h.signingProvider,
        signingKeyRef: KEY_REF,
        clock: () => NOW,
        allowTestOnlyDependencies: true
      }),
      /TASK_ROUTE_ISSUER_OPERATOR_IDENTITY_PORT_REQUIRED/
    );
  } finally {
    await rm(h.directory, { recursive: true, force: true });
  }
});
