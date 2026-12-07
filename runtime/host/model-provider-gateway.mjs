/**
 * Host-owned, fixed-binding decorator for Cormia's existing ModelProvider port.
 *
 * The Gateway never selects or switches providers. The host fixes one local
 * provider/model/profile and one accepted Resource Offer before constructing
 * the Planner. Resource admission is delegated to the generic Core
 * ResourceProvider.withLease() port; no concrete ResourceManager is imported.
 *
 * This component does not attest the model process independently. It preserves
 * the adapter's host-configured identity and validates every response against
 * the descriptor selected for this Gateway instance.
 */

import {
  assertModelProviderPort,
  validateModelCancelResult,
  validateModelGenerationRequest,
  validateModelGenerationResponse,
  validateModelProviderDescriptor,
  validateModelProviderHealth
} from "../core/model-provider-contract.mjs";

const LOCAL_ENDPOINT_CLASSES = new Set(["host_process", "host_service"]);

export class HostModelProviderGatewayError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "HostModelProviderGatewayError";
    this.code = code;
  }
}

function requireText(value, name, maxLength = 512) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new TypeError(name + " must be a non-empty bounded string.");
  }
  return value;
}

function copyRequestedCapacity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("requestedCapacity must be an object.");
  }
  if (Object.keys(value).some(key => !["quantity", "unit"].includes(key))) {
    throw new TypeError("requestedCapacity contains an unsupported field.");
  }
  if (typeof value.quantity !== "number" ||
      !Number.isFinite(value.quantity) ||
      value.quantity <= 0) {
    throw new TypeError("requestedCapacity.quantity must be positive and finite.");
  }
  requireText(value.unit, "requestedCapacity.unit", 64);
  return Object.freeze({ quantity: value.quantity, unit: value.unit });
}

function isRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertActiveLeaseContext(context, binding, taskRef) {
  if (!isRecord(context) ||
      !isRecord(context.lease) ||
      context.lease.leaseState !== "active" ||
      context.lease.offerId !== binding.resourceOfferId ||
      context.lease.consumerTaskRef !== taskRef ||
      context.lease.capabilityProfileRef !== binding.capabilityProfileRef ||
      context.lease.reservedCapacity?.quantity !== binding.requestedCapacity.quantity ||
      context.lease.reservedCapacity?.unit !== binding.requestedCapacity.unit ||
      typeof context.assertActive !== "function") {
    throw new HostModelProviderGatewayError(
      "provider_internal_error",
      "Resource Provider did not supply the expected active task-bound inference lease."
    );
  }
  context.assertActive();
}

function assertReleasedLease(lease, binding, taskRef) {
  if (!isRecord(lease) ||
      typeof lease.leaseId !== "string" ||
      lease.leaseState !== "released" ||
      lease.offerId !== binding.resourceOfferId ||
      lease.consumerTaskRef !== taskRef ||
      lease.capabilityProfileRef !== binding.capabilityProfileRef ||
      lease.reservedCapacity?.quantity !== binding.requestedCapacity.quantity ||
      lease.reservedCapacity?.unit !== binding.requestedCapacity.unit ||
      typeof lease.releasedAt !== "string") {
    throw new HostModelProviderGatewayError(
      "provider_internal_error",
      "Resource Provider did not return the matching released inference lease."
    );
  }
}

/**
 * Create a local-only ModelProvider decorator with one immutable provider and
 * generation-profile binding.
 *
 * @param {object} options
 * @param {object} options.provider Existing ModelProvider implementation.
 * @param {object} options.resourceProvider Existing Core ResourceProvider port
 *        exposing withLease(). The host owns its implementation and offers.
 * @param {string} options.resourceOfferId Owner-accepted, validated inference offer.
 * @param {string} options.capabilityProfileRef Host-pinned offer capability profile.
 * @param {{quantity:number,unit:string}} options.requestedCapacity Fixed per-call
 *        capacity request; the unit is defined by the host offer/policy.
 * @param {string} options.generationProfileRef Host-pinned generation profile.
 */
export function createHostModelProviderGateway({
  provider,
  resourceProvider,
  resourceOfferId,
  capabilityProfileRef,
  requestedCapacity,
  generationProfileRef
} = {}) {
  assertModelProviderPort(provider);

  if (!resourceProvider || typeof resourceProvider.withLease !== "function") {
    throw new TypeError("A trusted resourceProvider.withLease port is required.");
  }

  const binding = Object.freeze({
    resourceOfferId: requireText(resourceOfferId, "resourceOfferId"),
    capabilityProfileRef: requireText(capabilityProfileRef, "capabilityProfileRef"),
    requestedCapacity: copyRequestedCapacity(requestedCapacity),
    generationProfileRef: requireText(generationProfileRef, "generationProfileRef", 256)
  });

  let descriptorPromise = null;

  async function loadDescriptor() {
    if (!descriptorPromise) {
      descriptorPromise = (async () => {
        const descriptor = validateModelProviderDescriptor(await provider.describe());
        if (descriptor.locality !== "local" ||
            !LOCAL_ENDPOINT_CLASSES.has(descriptor.endpointClass)) {
          throw new HostModelProviderGatewayError(
            "request_unsupported",
            "The v0 Host Model Provider Gateway accepts host-local providers only."
          );
        }
        return descriptor;
      })();
    }
    return descriptorPromise;
  }

  const gateway = {
    async describe() {
      return structuredClone(await loadDescriptor());
    },

    async health() {
      const descriptor = await loadDescriptor();
      return validateModelProviderHealth(
        await provider.health(),
        { expectedProviderInstanceRef: descriptor.providerInstanceRef }
      );
    },

    async generate(inputRequest) {
      const request = validateModelGenerationRequest(inputRequest);
      if (request.generationProfileRef !== binding.generationProfileRef) {
        throw new HostModelProviderGatewayError(
          "request_unsupported",
          "The request generation profile does not match the host-pinned Gateway binding."
        );
      }

      const descriptor = await loadDescriptor();
      const admission = await resourceProvider.withLease({
        offerId: binding.resourceOfferId,
        consumerTaskRef: request.taskRef,
        capabilityProfileRef: binding.capabilityProfileRef,
        requestedCapacity: binding.requestedCapacity,
        run: async leaseContext => {
          assertActiveLeaseContext(leaseContext, binding, request.taskRef);
          const response = await provider.generate(request);
          // The Resource Provider cannot preempt an in-flight inference. This
          // second assertion makes expiry/revocation fail closed before result
          // acceptance and lets the Resource Provider release in its finally.
          leaseContext.assertActive();
          return response;
        }
      });

      if (!admission || admission.allowed !== true) {
        throw new HostModelProviderGatewayError(
          "provider_resource_exhausted",
          "The host Resource Provider denied model-inference admission."
        );
      }

      assertReleasedLease(admission.lease, binding, request.taskRef);
      return validateModelGenerationResponse(admission.result, {
        request,
        descriptor
      });
    }
  };

  if (typeof provider.cancel === "function") {
    // Preserve the ModelProvider port: cancel receives a request-ref string.
    gateway.cancel = async providerRequestRef => {
      requireText(providerRequestRef, "providerRequestRef", 256);
      return validateModelCancelResult(
        await provider.cancel(providerRequestRef),
        { expectedProviderRequestRef: providerRequestRef }
      );
    };
  }

  return Object.freeze(gateway);
}
