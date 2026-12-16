import { randomUUID } from "node:crypto";

import {
  signLocalEs256CompactJwsAsync
} from "../reference-worker/local-es256-jws-profile-async-v0-1.mjs";
import {
  LOCAL_AUTONOMOUS_PROJECT_MANDATE_SCHEMA_ID
} from "../reference-worker/local-autonomous-project-mandate-authority.mjs";
import {
  createSignedTaskRouteProvider,
  TASK_ROUTE_RECEIPT_JWS_TYPE
} from "./signed-task-route-provider.mjs";
import {
  PERSISTENT_TASK_ROUTE_CATALOG_VERSION
} from "./persistent-task-route-catalog.mjs";

export const AUTHENTICATED_TASK_ROUTE_ISSUER_VERSION = "0.1.0";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ROUTE_TTL_DEFAULT_MS = 60 * 60 * 1000;
const ISSUERS = new WeakSet();

export class AuthenticatedTaskRouteIssuerError extends Error {
  constructor(code) {
    super("The Host Authority could not issue an authenticated task route.");
    this.name = "AuthenticatedTaskRouteIssuerError";
    this.code = code;
  }
}

function fail(code) {
  throw new AuthenticatedTaskRouteIssuerError(code);
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactDataObject(value, required, optional = []) {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== "string" || !allowed.has(key))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !descriptors[key]?.enumerable ||
      !Object.hasOwn(descriptors[key], "value"))) return false;
  return required.every(key => Object.hasOwn(value, key));
}

function isText(value, maximum = 512) {
  return typeof value === "string" && value.length > 0 &&
    value.length <= maximum && value.trim() === value;
}

function parseTime(value) {
  if (typeof value !== "string") return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function resolveNow(clock) {
  const value = clock();
  const time = value instanceof Date ? value.getTime() :
    typeof value === "number" ? value :
    typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) fail("TASK_ROUTE_ISSUER_CLOCK_INVALID");
  return new Date(time).toISOString();
}

function assertTrustedPort(port, label, allowTestOnly) {
  if (!isPlainRecord(port)) fail("TASK_ROUTE_ISSUER_" + label + "_PORT_INVALID");
  if (port.productionEligible === true && port.testOnly !== true) return;
  if (allowTestOnly && port.testOnly === true) return;
  fail("TASK_ROUTE_ISSUER_" + label + "_NOT_PRODUCTION_ELIGIBLE");
}

function assertOperationsWithinMandate(requestedOperations, allowedOperations) {
  if (!Array.isArray(requestedOperations) || requestedOperations.length > 64 ||
      requestedOperations.some(item => !isText(item, 128)) ||
      new Set(requestedOperations).size !== requestedOperations.length ||
      !Array.isArray(allowedOperations) ||
      requestedOperations.some(item => !allowedOperations.includes(item))) {
    fail("TASK_ROUTE_ISSUER_TASK_CAPABILITIES_EXCEED_MANDATE");
  }
}

function validateTaskAdmission(admission, expectedTaskRef) {
  const keys = [
    "status", "taskRef", "projectRef", "manifestDigest",
    "manifestVerificationRef", "requestedOperations"
  ];
  if (!exactDataObject(admission, keys) ||
      admission.status !== "verified" ||
      admission.taskRef !== expectedTaskRef ||
      !isText(admission.projectRef, 512) ||
      typeof admission.manifestDigest !== "string" ||
      !DIGEST.test(admission.manifestDigest) ||
      !isText(admission.manifestVerificationRef, 512) ||
      !Array.isArray(admission.requestedOperations)) {
    fail("TASK_ROUTE_ISSUER_TASK_ADMISSION_INVALID");
  }
  return admission;
}

function validateBinding(binding, projectRef, installationScopeRef) {
  if (!exactDataObject(binding, ["receipt", "bindings"]) ||
      !isPlainRecord(binding.receipt) ||
      !isPlainRecord(binding.bindings)) {
    fail("TASK_ROUTE_ISSUER_PROJECT_BINDING_INVALID");
  }
  const receipt = binding.receipt;
  if (receipt.status !== "verified" ||
      receipt.projectRef !== projectRef ||
      receipt.installationScopeRef !== installationScopeRef ||
      !isText(receipt.bindingRef, 256) ||
      !DIGEST.test(receipt.receiptDigest) ||
      !DIGEST.test(receipt.bindingDigest) ||
      !Number.isFinite(parseTime(receipt.expiresAt))) {
    fail("TASK_ROUTE_ISSUER_PROJECT_BINDING_INVALID");
  }
  return binding;
}

function validateExpectedHost(value, projectRef) {
  const keys = [
    "issuerId", "projectRef", "repositoryRef", "workspaceRef", "workerId", "runtimeId"
  ];
  if (!exactDataObject(value, keys) ||
      value.projectRef !== projectRef ||
      keys.some(key => !isText(value[key], 512)) ||
      value.repositoryRef.length < 1 ||
      value.workspaceRef.length < 1) {
    fail("TASK_ROUTE_ISSUER_EXPECTED_HOST_INVALID");
  }
  return value;
}

function validateMandate(mandate, expected) {
  if (!isPlainRecord(mandate) ||
      mandate.verificationStatus !== "verified" ||
      mandate.keyStatus !== "active" ||
      mandate.mandateStatus !== "active" ||
      mandate.issuerId !== expected.issuerId ||
      mandate.claimsDigest !== expected.claimsDigest ||
      !isPlainRecord(mandate.claims) ||
      mandate.claims.mandateId !== expected.mandateId ||
      mandate.claims.project?.projectRef !== expected.projectRef ||
      mandate.claims.project?.repositoryRef !== expected.repositoryRef ||
      mandate.claims.workspace?.workspaceRef !== expected.workspaceRef ||
      mandate.claims.subject?.workerId !== expected.workerId ||
      mandate.claims.subject?.runtimeId !== expected.runtimeId ||
      mandate.claims.operatorPrincipalId !== expected.operatorPrincipalId ||
      !Number.isFinite(parseTime(mandate.claims.expiresAt))) {
    fail("TASK_ROUTE_ISSUER_MANDATE_INVALID");
  }
  return mandate;
}

function validateConsent(result, expected) {
  if (!exactDataObject(result, [
        "verificationStatus", "decision", "mandateId", "issuerId",
        "claimsDigest", "operatorPrincipalId"
      ]) ||
      result.verificationStatus !== "verified" ||
      result.decision !== "approved" ||
      result.mandateId !== expected.mandateId ||
      result.issuerId !== expected.issuerId ||
      result.claimsDigest !== expected.claimsDigest ||
      result.operatorPrincipalId !== expected.operatorPrincipalId) {
    fail("TASK_ROUTE_ISSUER_CONSENT_INVALID");
  }
}

function validateRevocation(result, expected) {
  if (!exactDataObject(result, [
        "verificationStatus", "status", "anchorStatus", "mandateId",
        "issuerId", "claimsDigest"
      ]) ||
      result.verificationStatus !== "verified" ||
      result.status !== "active" ||
      result.anchorStatus !== "healthy" ||
      result.mandateId !== expected.mandateId ||
      result.issuerId !== expected.issuerId ||
      result.claimsDigest !== expected.claimsDigest) {
    fail("TASK_ROUTE_ISSUER_REVOCATION_NOT_CLEAR");
  }
}

/**
 * Candidate-only Host Authority operation. The only caller-supplied selector
 * is taskRef. Project, manifest digest, binding and mandate are all resolved
 * through injected host authorities. No generic signing method is exposed.
 *
 * The issuer does not implement operator consent or anti-rollback revocation.
 * It requires independent providers for both and rejects missing/unhealthy
 * results. Current repo providers for those two trust paths are not production
 * qualified, so this composition remains test-only.
 */
export function createAuthenticatedTaskRouteIssuer({
  taskAdmissionAuthority,
  projectCatalog,
  projectBindingResolver,
  projectMandateContextProvider,
  mandateAuthority,
  operatorConsentAuthority,
  operatorIdentityProvider,
  mandateRevocationAuthority,
  installationScopeProvider,
  routeCatalog,
  signingProvider,
  signingKeyRef,
  clock = () => new Date(),
  idFactory = randomUUID,
  routeTtlMs = ROUTE_TTL_DEFAULT_MS,
  allowTestOnlyDependencies = false
} = {}) {
  const ports = [
    [taskAdmissionAuthority, "TASK_ADMISSION", "resolveVerifiedTaskAdmission"],
    [projectCatalog, "PROJECT_CATALOG", "getProject"],
    [projectBindingResolver, "PROJECT_BINDING", "resolveVerifiedProjectBindings"],
    [projectMandateContextProvider, "MANDATE_CONTEXT", "resolveExpectedHostContext"],
    [mandateAuthority, "MANDATE", "verifyAndLoad"],
    [operatorConsentAuthority, "OPERATOR_CONSENT", "verifyProjectMandateConsent"],
    [operatorIdentityProvider, "OPERATOR_IDENTITY", "resolveAuthenticatedOperatorPrincipal"],
    [mandateRevocationAuthority, "MANDATE_REVOCATION", "verifyMandateNotRevoked"],
    [installationScopeProvider, "INSTALLATION_SCOPE", "resolveInstallationScope"]
  ];
  for (const [port, label, method] of ports) {
    if (!port || typeof port[method] !== "function") {
      throw new TypeError("TASK_ROUTE_ISSUER_" + label + "_PORT_REQUIRED");
    }
    assertTrustedPort(port, label, allowTestOnlyDependencies);
  }
  if (!isPlainRecord(routeCatalog) ||
      routeCatalog.version !== PERSISTENT_TASK_ROUTE_CATALOG_VERSION ||
      typeof routeCatalog.readSignedTaskRouteByTaskRef !== "function" ||
      typeof routeCatalog.readSnapshot !== "function" ||
      typeof routeCatalog.storeSignedTaskRoute !== "function") {
    throw new TypeError("TASK_ROUTE_ISSUER_PERSISTENT_CATALOG_REQUIRED");
  }
  assertTrustedPort(routeCatalog, "ROUTE_CATALOG", allowTestOnlyDependencies);

  if (!signingProvider ||
      typeof signingProvider.getProviderIdentity !== "function" ||
      typeof signingProvider.resolvePublicKey !== "function" ||
      typeof signingProvider.getPublicKey !== "function" ||
      typeof signingProvider.getTrustedBootstrapPin !== "function" ||
      typeof signingProvider.sign !== "function" ||
      !isText(signingKeyRef, 512) ||
      typeof clock !== "function" ||
      typeof idFactory !== "function" ||
      !Number.isSafeInteger(routeTtlMs) ||
      routeTtlMs < 1000 || routeTtlMs > 7 * 24 * 60 * 60 * 1000 ||
      typeof allowTestOnlyDependencies !== "boolean") {
    throw new TypeError("TASK_ROUTE_ISSUER_SIGNING_OR_CONFIGURATION_INVALID");
  }
  const signingIdentityEligible =
    signingProvider.productionEligible === true && signingProvider.testOnly !== true;
  const signingTestEligible =
    allowTestOnlyDependencies && signingProvider.testOnly === true;
  if (!signingIdentityEligible && !signingTestEligible) {
    throw new TypeError("TASK_ROUTE_ISSUER_SIGNING_PROVIDER_NOT_ELIGIBLE");
  }

  const routeProvider = createSignedTaskRouteProvider({
    routeSource: routeCatalog,
    signingProvider,
    clock,
    allowTestOnlyProvider: allowTestOnlyDependencies
  });

  const issuer = Object.freeze({
    version: AUTHENTICATED_TASK_ROUTE_ISSUER_VERSION,
    testOnly: allowTestOnlyDependencies,
    productionEligible: false,
    qualification: "candidate-only-authenticated-route-issuance",
    routeProvider,

    async issueVerifiedTaskRoute(input) {
      if (!exactDataObject(input, ["taskRef"]) || !isText(input.taskRef, 256)) {
        fail("TASK_ROUTE_ISSUER_INPUT_INVALID");
      }
      const taskRef = input.taskRef;
      const now = resolveNow(clock);
      const nowMs = Date.parse(now);

      let admission;
      try {
        admission = validateTaskAdmission(
          await taskAdmissionAuthority.resolveVerifiedTaskAdmission({ taskRef }),
          taskRef
        );
      } catch (error) {
        if (error instanceof AuthenticatedTaskRouteIssuerError) throw error;
        fail("TASK_ROUTE_ISSUER_TASK_ADMISSION_UNAVAILABLE");
      }

      let registration;
      try {
        registration = await projectCatalog.getProject({ projectRef: admission.projectRef });
      } catch {
        fail("TASK_ROUTE_ISSUER_PROJECT_CATALOG_UNAVAILABLE");
      }
      if (!isPlainRecord(registration) ||
          registration.projectRef !== admission.projectRef ||
          registration.registrationStatus !== "active" ||
          !isPlainRecord(registration.descriptor) ||
          registration.verification?.status !== "verified" ||
          registration.descriptor.projectRef !== admission.projectRef ||
          !isText(registration.descriptor.mandateRef?.mandateId, 256) ||
          registration.descriptor.mandateRef.claimsSchemaId !== LOCAL_AUTONOMOUS_PROJECT_MANDATE_SCHEMA_ID ||
          !DIGEST.test(registration.descriptor.mandateRef.claimsDigest) ||
          !DIGEST.test(registration.descriptorDigest) ||
          registration.descriptorDigest !== registration.verification?.descriptorDigest) {
        fail("TASK_ROUTE_ISSUER_PROJECT_NOT_ACTIVE_OR_UNVERIFIED");
      }

      let binding;
      try {
        binding = validateBinding(
          await projectBindingResolver.resolveVerifiedProjectBindings({
            descriptor: registration.descriptor,
            catalogRegistration: registration
          }),
          admission.projectRef,
          routeCatalog.installationScopeRef
        );
      } catch (error) {
        if (error instanceof AuthenticatedTaskRouteIssuerError) throw error;
        fail("TASK_ROUTE_ISSUER_PROJECT_BINDING_UNAVAILABLE");
      }

      if (binding.receipt.repositoryRef !== null &&
          !isText(binding.receipt.repositoryRef, 512)) {
        fail("TASK_ROUTE_ISSUER_PROJECT_BINDING_INVALID");
      }

      let expectedHost;
      try {
        expectedHost = validateExpectedHost(
          await projectMandateContextProvider.resolveExpectedHostContext({
            descriptor: registration.descriptor,
            catalogRegistration: registration,
            bindingReceipt: binding.receipt,
            taskAdmission: admission
          }),
          admission.projectRef
        );
      } catch (error) {
        if (error instanceof AuthenticatedTaskRouteIssuerError) throw error;
        fail("TASK_ROUTE_ISSUER_MANDATE_CONTEXT_UNAVAILABLE");
      }

      if (binding.receipt.repositoryRef !== null &&
          binding.receipt.repositoryRef !== expectedHost.repositoryRef) {
        fail("TASK_ROUTE_ISSUER_BINDING_REPOSITORY_MISMATCH");
      }

      let operatorIdentity;
      try {
        operatorIdentity = await operatorIdentityProvider.resolveAuthenticatedOperatorPrincipal();
      } catch {
        fail("TASK_ROUTE_ISSUER_OPERATOR_IDENTITY_UNAVAILABLE");
      }
      if (!exactDataObject(operatorIdentity, ["verificationStatus", "principalId"]) ||
          operatorIdentity.verificationStatus !== "verified" ||
          !isText(operatorIdentity.principalId, 256)) {
        fail("TASK_ROUTE_ISSUER_OPERATOR_IDENTITY_INVALID");
      }

      let providerIdentity;
      try {
        providerIdentity = await signingProvider.getProviderIdentity();
      } catch {
        fail("TASK_ROUTE_ISSUER_KEY_PROVIDER_UNAVAILABLE");
      }
      if (!isPlainRecord(providerIdentity) ||
          !isText(providerIdentity.issuerId, 256) ||
          providerIdentity.issuerId !== expectedHost.issuerId) {
        fail("TASK_ROUTE_ISSUER_HOST_ISSUER_MISMATCH");
      }

      let scope;
      try {
        scope = await installationScopeProvider.resolveInstallationScope();
      } catch {
        fail("TASK_ROUTE_ISSUER_INSTALLATION_SCOPE_UNAVAILABLE");
      }
      if (!isPlainRecord(scope) ||
          scope.status !== "verified" ||
          scope.installationScopeRef !== routeCatalog.installationScopeRef) {
        fail("TASK_ROUTE_ISSUER_INSTALLATION_SCOPE_INVALID");
      }

      const mandateRef = registration.descriptor.mandateRef;
      let mandate;
      try {
        mandate = await mandateAuthority.verifyAndLoad({
          mandateId: mandateRef.mandateId,
          claimsSchemaId: mandateRef.claimsSchemaId,
          expectedClaimsDigest: mandateRef.claimsDigest,
          expectedHost,
          now
        });
      } catch {
        fail("TASK_ROUTE_ISSUER_MANDATE_UNAVAILABLE");
      }
      validateMandate(mandate, {
        issuerId: expectedHost.issuerId,
        claimsDigest: mandateRef.claimsDigest,
        mandateId: mandateRef.mandateId,
        projectRef: admission.projectRef,
        repositoryRef: expectedHost.repositoryRef,
        workspaceRef: expectedHost.workspaceRef,
        workerId: expectedHost.workerId,
        runtimeId: expectedHost.runtimeId,
        operatorPrincipalId: operatorIdentity.principalId
      });

      assertOperationsWithinMandate(
        admission.requestedOperations,
        mandate.claims.allowedOperations
      );

      const consentExpected = {
        issuerId: expectedHost.issuerId,
        mandateId: mandateRef.mandateId,
        claimsDigest: mandateRef.claimsDigest,
        operatorPrincipalId: mandate.claims.operatorPrincipalId,
        projectRef: admission.projectRef
      };
      let consent;
      try {
        consent = await operatorConsentAuthority.verifyProjectMandateConsent({
          ...consentExpected,
          now
        });
      } catch {
        fail("TASK_ROUTE_ISSUER_CONSENT_UNAVAILABLE");
      }
      validateConsent(consent, consentExpected);

      let revocation;
      try {
        revocation = await mandateRevocationAuthority.verifyMandateNotRevoked({
          issuerId: consentExpected.issuerId,
          mandateId: consentExpected.mandateId,
          claimsDigest: consentExpected.claimsDigest,
          now
        });
      } catch {
        fail("TASK_ROUTE_ISSUER_REVOCATION_UNAVAILABLE");
      }
      validateRevocation(revocation, consentExpected);

      const existingToken = await routeCatalog.readSignedTaskRouteByTaskRef(taskRef);
      if (existingToken !== null) {
        let existingRoute;
        try {
          existingRoute = await routeProvider.resolveVerifiedTaskRoute({ taskRef });
        } catch {
          fail("TASK_ROUTE_ISSUER_EXISTING_ROUTE_INVALID");
        }
        let existingClaims;
        try {
          const segments = existingToken.split(".");
          existingClaims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
        } catch {
          fail("TASK_ROUTE_ISSUER_EXISTING_ROUTE_CLAIMS_INVALID");
        }
        if (!isPlainRecord(existingClaims) ||
            existingRoute.projectRef !== admission.projectRef ||
            existingRoute.manifestDigest !== admission.manifestDigest ||
            existingClaims.projectBindingRef !== binding.receipt.bindingRef ||
            existingClaims.projectBindingReceiptDigest !== binding.receipt.receiptDigest ||
            existingClaims.installationScopeRef !== scope.installationScopeRef ||
            existingClaims.issuerId !== expectedHost.issuerId) {
          fail("TASK_ROUTE_ISSUER_EXISTING_ROUTE_BINDING_CONFLICT");
        }
        return Object.freeze({
          issued: false,
          duplicate: true,
          route: existingRoute,
          manifestVerificationRef: admission.manifestVerificationRef
        });
      }

      const bindingExpiry = parseTime(binding.receipt.expiresAt);
      const mandateExpiry = parseTime(mandate.claims.expiresAt);
      if (!Number.isFinite(bindingExpiry) || !Number.isFinite(mandateExpiry) ||
          bindingExpiry <= nowMs || mandateExpiry <= nowMs) {
        fail("TASK_ROUTE_ISSUER_AUTHORITY_EXPIRED");
      }
      const expiresAt = new Date(Math.min(nowMs + routeTtlMs, bindingExpiry, mandateExpiry))
        .toISOString();
      if (Date.parse(expiresAt) <= nowMs) fail("TASK_ROUTE_ISSUER_AUTHORITY_EXPIRED");

      const routeRef = idFactory();
      if (!isText(routeRef, 256)) fail("TASK_ROUTE_ISSUER_ROUTE_REF_INVALID");
      const claims = Object.freeze({
        schemaVersion: "0.1.0",
        recordType: "cormia.core.task-route-receipt",
        issuerId: expectedHost.issuerId,
        routeRef,
        installationScopeRef: scope.installationScopeRef,
        taskRef,
        projectRef: admission.projectRef,
        manifestDigest: admission.manifestDigest,
        projectBindingRef: binding.receipt.bindingRef,
        projectBindingReceiptDigest: binding.receipt.receiptDigest,
        issuedAt: now,
        expiresAt
      });

      let signedRouteJws;
      try {
        signedRouteJws = await signLocalEs256CompactJwsAsync(claims, {
          provider: signingProvider,
          keyRef: signingKeyRef,
          typ: TASK_ROUTE_RECEIPT_JWS_TYPE,
          allowExperimentalProvider: allowTestOnlyDependencies
        });
      } catch {
        fail("TASK_ROUTE_ISSUER_SIGNING_FAILED");
      }

      const beforeAppend = await routeCatalog.readSnapshot();
      let stored;
      try {
        stored = await routeCatalog.storeSignedTaskRoute({
          taskRef,
          signedRouteJws,
          expectedRevision: beforeAppend.revision
        });
      } catch {
        fail("TASK_ROUTE_ISSUER_CATALOG_COMMIT_FAILED");
      }
      if (!stored || stored.appended !== true || stored.duplicate === true) {
        fail("TASK_ROUTE_ISSUER_CATALOG_COMMIT_NOT_CONFIRMED");
      }

      let verifiedRoute;
      try {
        verifiedRoute = await routeProvider.resolveVerifiedTaskRoute({ taskRef });
      } catch {
        fail("TASK_ROUTE_ISSUER_POST_COMMIT_READBACK_FAILED");
      }
      if (verifiedRoute.projectRef !== admission.projectRef ||
          verifiedRoute.manifestDigest !== admission.manifestDigest) {
        fail("TASK_ROUTE_ISSUER_POST_COMMIT_BINDING_MISMATCH");
      }
      return Object.freeze({
        issued: true,
        duplicate: false,
        route: verifiedRoute,
        manifestVerificationRef: admission.manifestVerificationRef
      });
    }
  });
  ISSUERS.add(issuer);
  return issuer;
}

export function isAuthenticatedTaskRouteIssuer(value) {
  return value !== null && typeof value === "object" && ISSUERS.has(value);
}
