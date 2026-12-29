/**
 * Colibri adapter for Cormia's existing ModelProvider v0.1 port.
 *
 * The upstream inference engine stays external. This bridge translates the
 * local OpenAI-compatible HTTP client into Cormia's provider contract; it
 * does not grant capabilities, execute tool calls, or attest model weights.
 */
import { createHash } from "node:crypto";
import {
  MODEL_PROVIDER_CONTRACT_VERSION,
  ModelProviderContractError,
  assertModelProviderPort,
  validateModelGenerationRequest,
  validateModelGenerationResponse,
  validateModelProviderDescriptor,
  validateModelProviderHealth
} from "./model-provider-contract.mjs";
import {
  ColibriAdapterError,
  createColibriInferenceAdapter
} from "../reference-worker/colibri-inference-adapter.mjs";

const ERROR_MESSAGES = Object.freeze({
  provider_unavailable: "Configured local Colibri provider is unavailable.",
  provider_timeout: "Configured local Colibri provider exceeded its deadline.",
  provider_resource_exhausted: "Configured local Colibri provider is resource constrained.",
  request_unsupported: "The Colibri adapter does not support this request.",
  context_limit_exceeded: "The Colibri adapter rejected the request size.",
  invalid_provider_response: "Colibri returned an invalid provider response.",
  provider_identity_mismatch: "Colibri reported a model identity different from host configuration.",
  provider_internal_error: "The Colibri provider failed."
});

export class ColibriModelProviderError extends Error {
  constructor(code, { requestRef = null, cause = undefined } = {}) {
    super(ERROR_MESSAGES[code] ?? ERROR_MESSAGES.provider_internal_error, { cause });
    this.name = "ColibriModelProviderError";
    this.code = ERROR_MESSAGES[code] ? code : "provider_internal_error";
    this.requestRef = requestRef;
  }
}

function requireText(value, label, max = 256) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new TypeError(label + " must be a non-empty bounded string.");
  }
  return value;
}

function readClock(clock) {
  const value = clock();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("clock must return a valid Date.");
  }
  return value;
}

function deadlineSignal(deadlineAt, clock, requestRef, requestTimeoutMs) {
  if (deadlineAt === undefined) return undefined;
  const deadline = Date.parse(deadlineAt);
  const remaining = deadline - readClock(clock).getTime();
  if (!Number.isFinite(deadline) || remaining <= 0) {
    throw new ColibriModelProviderError("provider_timeout", { requestRef });
  }
  // The provider request timeout remains the hard upper bound. A distant task
  // deadline must never overflow AbortSignal.timeout() or weaken host policy.
  const boundedRemaining = Math.min(requestTimeoutMs, Math.ceil(remaining));
  return AbortSignal.timeout(Math.max(1, boundedRemaining));
}

function mapAdapterError(error, requestRef) {
  if (!(error instanceof ColibriAdapterError)) {
    return new ColibriModelProviderError("provider_internal_error", { requestRef, cause: error });
  }
  if (error.code === "request-timeout" || error.code === "request-aborted") {
    return new ColibriModelProviderError("provider_timeout", { requestRef, cause: error });
  }
  if (error.code === "connection-failed") {
    return new ColibriModelProviderError("provider_unavailable", { requestRef, cause: error });
  }
  if (error.status === 413) {
    return new ColibriModelProviderError("context_limit_exceeded", { requestRef, cause: error });
  }
  if (error.status === 429 || error.status === 503) {
    return new ColibriModelProviderError("provider_resource_exhausted", { requestRef, cause: error });
  }
  if (error.status === 408 || error.status === 504) {
    return new ColibriModelProviderError("provider_timeout", { requestRef, cause: error });
  }
  if (error.status === 400 || error.status === 422) {
    return new ColibriModelProviderError("request_unsupported", { requestRef, cause: error });
  }
  if (["invalid-json", "invalid-response", "invalid-completion", "invalid-model-list"].includes(error.code)) {
    return new ColibriModelProviderError("invalid_provider_response", { requestRef, cause: error });
  }
  return new ColibriModelProviderError("provider_internal_error", { requestRef, cause: error });
}

function buildMessages(request) {
  const messages = [];
  for (const item of request.input) {
    if (item.kind === "artifact") {
      throw new ColibriModelProviderError("request_unsupported", { requestRef: request.requestRef });
    }
    const role = item.kind === "instruction" ? "system" : "user";
    const previous = messages[messages.length - 1];
    if (previous?.role === role) previous.content += "\n\n" + item.text;
    else messages.push({ role, content: item.text });
  }
  if (messages.length === 0) {
    throw new ColibriModelProviderError("request_unsupported", { requestRef: request.requestRef });
  }
  return messages;
}

function mapFinishReason(reason, requestRef) {
  if (reason === "stop" || reason === "tool_calls") return "completed";
  if (reason === "length") return "length";
  throw new ColibriModelProviderError("invalid_provider_response", { requestRef });
}

function normalizeUsage(usage, requestRef) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const result = { source: "provider_reported" };
  const mappings = [
    ["promptTokens", "inputTokens"],
    ["completionTokens", "outputTokens"],
    ["totalTokens", "totalTokens"]
  ];
  for (const [source, target] of mappings) {
    const value = usage[source];
    if (value === null || value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ColibriModelProviderError("invalid_provider_response", { requestRef });
    }
    result[target] = value;
  }
  return Object.keys(result).length === 1 ? undefined : result;
}

/**
 * Construct one host-pinned Colibri ModelProvider instance.
 * The outer host still owns Gateway, Resource Provider, Planner and Runtime.
 */
export function createColibriModelProvider({
  baseUrl = "http://127.0.0.1:8000/v1",
  modelId,
  generationProfileRef,
  descriptor,
  apiKey,
  requestTimeoutMs = 120_000,
  maxInputCharacters = 250_000,
  maxOutputTokens = 2_048,
  temperature = 0.1,
  fetchImpl = globalThis.fetch,
  clock = () => new Date()
} = {}) {
  requireText(modelId, "modelId", 256);
  requireText(generationProfileRef, "generationProfileRef", 256);
  if (!Number.isSafeInteger(maxInputCharacters) || maxInputCharacters < 1 || maxInputCharacters > 1_000_000) {
    throw new TypeError("maxInputCharacters must be a bounded positive integer.");
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1_000_000) {
    throw new TypeError("maxOutputTokens must be a bounded positive integer.");
  }
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new TypeError("temperature must be a finite host-configured value between 0 and 2.");
  }
  if (typeof clock !== "function") throw new TypeError("clock must be a function.");

  const normalizedDescriptor = validateModelProviderDescriptor(descriptor);
  if (normalizedDescriptor.providerAdapterId !== "cormia.colibri" ||
      normalizedDescriptor.observedModelId !== modelId ||
      normalizedDescriptor.locality !== "local" ||
      !["host_process", "host_service"].includes(normalizedDescriptor.endpointClass)) {
    throw new TypeError("descriptor must pin this Colibri model to a host-local provider instance.");
  }

  const client = createColibriInferenceAdapter({
    baseUrl, modelId, apiKey, requestTimeoutMs, fetchImpl
  });

  const provider = {
    async describe() {
      return structuredClone(normalizedDescriptor);
    },

    async health() {
      const observedAt = readClock(clock).toISOString();
      try {
        const models = await client.listModels();
        const ready = models.includes(modelId);
        return validateModelProviderHealth({
          providerInstanceRef: normalizedDescriptor.providerInstanceRef,
          observedAt,
          status: ready ? "ready" : "unavailable",
          ...(ready ? {} : { reasonCode: "configured_model_not_advertised" })
        }, { expectedProviderInstanceRef: normalizedDescriptor.providerInstanceRef });
      } catch {
        return validateModelProviderHealth({
          providerInstanceRef: normalizedDescriptor.providerInstanceRef,
          observedAt,
          status: "unavailable",
          reasonCode: "model_list_probe_failed"
        }, { expectedProviderInstanceRef: normalizedDescriptor.providerInstanceRef });
      }
    },

    async generate(inputRequest) {
      const request = validateModelGenerationRequest(inputRequest);
      if (request.generationProfileRef !== generationProfileRef) {
        throw new ColibriModelProviderError("request_unsupported", { requestRef: request.requestRef });
      }
      const messages = buildMessages(request);
      const inputCharacters = messages.reduce((sum, item) => sum + item.content.length, 0);
      if (inputCharacters > maxInputCharacters) {
        throw new ColibriModelProviderError("context_limit_exceeded", { requestRef: request.requestRef });
      }

      let completion;
      try {
        completion = await client.chatCompletion({
          messages,
          maxTokens: maxOutputTokens,
          temperature,
          signal: deadlineSignal(request.deadlineAt, clock, request.requestRef, requestTimeoutMs)
        });
      } catch (error) {
        if (error instanceof ColibriModelProviderError) throw error;
        throw mapAdapterError(error, request.requestRef);
      }

      if (completion.modelReported && completion.model !== modelId) {
        throw new ColibriModelProviderError("provider_identity_mismatch", { requestRef: request.requestRef });
      }

      const toolCalls = Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
      let content = completion.content;
      const warnings = [];
      if (toolCalls.length > 0) {
        content = JSON.stringify({ content, toolCalls });
        warnings.push("provider_tool_call_data_inert");
      } else if (typeof content !== "string") {
        throw new ColibriModelProviderError("invalid_provider_response", { requestRef: request.requestRef });
      }

      if (request.outputContract.format === "json" &&
          toolCalls.length === 0 && completion.finishReason !== "length") {
        try {
          JSON.parse(content);
        } catch {
          throw new ColibriModelProviderError("invalid_provider_response", { requestRef: request.requestRef });
        }
      }

      const finishReason = mapFinishReason(completion.finishReason, request.requestRef);
      const usage = normalizeUsage(completion.usage, request.requestRef);
      const response = {
        contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
        requestRef: request.requestRef,
        ...(completion.requestId ? { providerRequestRef: completion.requestId.slice(0, 256) } : {}),
        observedProvider: {
          providerAdapterId: normalizedDescriptor.providerAdapterId,
          providerInstanceRef: normalizedDescriptor.providerInstanceRef,
          observedModelId: modelId,
          ...(normalizedDescriptor.observedModelRevision === undefined
            ? {}
            : { observedModelRevision: normalizedDescriptor.observedModelRevision })
        },
        output: {
          format: request.outputContract.format,
          content,
          contentDigest: "sha256:" + createHash("sha256").update(content, "utf8").digest("hex")
        },
        finishReason,
        ...(usage === undefined ? {} : { usage }),
        ...(warnings.length === 0 ? {} : { warnings }),
        providerMetadata: {
          modelIdEvidence: completion.modelReported ? "server_reported" : "host_configured",
          upstreamFinishReason: completion.finishReason
        }
      };
      try {
        return validateModelGenerationResponse(response, {
          request,
          descriptor: normalizedDescriptor
        });
      } catch (error) {
        if (error instanceof ModelProviderContractError) {
          throw new ColibriModelProviderError("invalid_provider_response", {
            requestRef: request.requestRef,
            cause: error
          });
        }
        throw error;
      }
    }
  };

  return Object.freeze(assertModelProviderPort(provider));
}
