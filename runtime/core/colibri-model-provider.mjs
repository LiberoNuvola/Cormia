/**
 * Cormia ModelProvider adapter for the local Colibrì inference client.
 *
 * The transport client remains separate. This adapter normalizes its API to
 * the shared Core contract while preserving the host-pinned model identity.
 * It never exposes tools to the model and never executes returned tool calls.
 */

import { createHash } from "node:crypto";

import {
  MODEL_PROVIDER_CONTRACT_VERSION,
  assertModelProviderPort,
  validateModelGenerationRequest,
  validateModelGenerationResponse,
  validateModelProviderDescriptor,
  validateModelProviderHealth
} from "./model-provider-contract.mjs";
import { createColibriInferenceAdapter } from "../reference-worker/colibri-inference-adapter.mjs";

const ERROR_MESSAGES = Object.freeze({
  provider_unavailable: "Configured local Colibrì provider is unavailable.",
  provider_timeout: "Configured local Colibrì provider exceeded the request deadline.",
  provider_resource_exhausted: "Local Colibrì provider reported resource exhaustion.",
  request_unsupported: "The Colibrì adapter does not support this request shape.",
  context_limit_exceeded: "The Colibrì request exceeds the configured input limit.",
  generation_truncated: "Colibrì returned a length-truncated generation.",
  provider_refused: "Colibrì refused the generation request.",
  invalid_provider_response: "Colibrì returned an invalid provider response.",
  provider_identity_mismatch: "Colibrì returned a model identity different from host configuration.",
  provider_cancelled: "The Colibrì request was cancelled.",
  provider_internal_error: "The Colibrì provider failed."
});

export class ColibriModelProviderError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code] ?? ERROR_MESSAGES.provider_internal_error);
    this.name = "ColibriModelProviderError";
    this.code = ERROR_MESSAGES[code] ? code : "provider_internal_error";
  }
}

function requireText(value, label, max = 256) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new TypeError(label + " must be a non-empty bounded string.");
  }
  return value;
}

function safeInteger(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(label + " must be a bounded safe integer.");
  }
}

function hostTime(clock) {
  const value = clock();
  const milliseconds = value instanceof Date ? value.getTime() :
    typeof value === "string" ? Date.parse(value) :
    typeof value === "number" ? value : NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new TypeError("clock must return a valid date, timestamp or ISO-8601 value.");
  }
  return new Date(milliseconds);
}

function mapTransportError(error) {
  const code = error?.code;
  if (code === "request-timeout") return "provider_timeout";
  if (code === "request-aborted") return "provider_cancelled";
  if (code === "connection-failed") return "provider_unavailable";
  if (["invalid-json", "invalid-response", "invalid-model-list", "invalid-completion", "response-too-large"].includes(code)) {
    return "invalid_provider_response";
  }
  if (error?.status === 413) return "context_limit_exceeded";
  if (error?.status === 429) return "provider_resource_exhausted";
  if (error?.status === 503) return "provider_unavailable";
  if (error?.status === 400 || error?.status === 422) return "request_unsupported";
  return "provider_internal_error";
}

function buildMessages(request) {
  const messages = [];
  let inputCharacters = 0;
  for (const item of request.input) {
    if (item.kind === "artifact") {
      throw new ColibriModelProviderError("request_unsupported");
    }
    inputCharacters += item.text.length;
    messages.push({
      role: item.kind === "instruction" ? "system" : "user",
      content: item.text
    });
  }
  return { messages, inputCharacters };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const normalized = { source: "provider_reported" };
  const mappings = [
    ["promptTokens", "inputTokens"],
    ["completionTokens", "outputTokens"],
    ["totalTokens", "totalTokens"]
  ];
  for (const [source, target] of mappings) {
    const value = usage[source];
    if (value === null || value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ColibriModelProviderError("invalid_provider_response");
    }
    normalized[target] = value;
  }
  return Object.keys(normalized).length === 1 ? undefined : normalized;
}

function normalizeFinishReason(value) {
  if (value === "length") throw new ColibriModelProviderError("generation_truncated");
  if (value === "content_filter") throw new ColibriModelProviderError("provider_refused");
  if (value === "stop" || value === "tool_calls" || value === "function_call") return "completed";
  throw new ColibriModelProviderError("invalid_provider_response");
}

/**
 * Create a local-only Colibrì ModelProvider.
 *
 * The descriptor and generation profile are host-pinned. The optional API key
 * is passed only to the low-level client and is never included in the returned
 * provider, descriptor, response metadata or errors.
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
  temperature = 0.7,
  fetchImpl = globalThis.fetch,
  clock = () => new Date()
} = {}) {
  requireText(modelId, "modelId", 200);
  requireText(generationProfileRef, "generationProfileRef", 256);
  safeInteger(requestTimeoutMs, "requestTimeoutMs", 1, 600_000);
  safeInteger(maxInputCharacters, "maxInputCharacters", 1, 1_000_000);
  safeInteger(maxOutputTokens, "maxOutputTokens", 1, 1_000_000);
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new TypeError("temperature must be a finite host-configured value between 0 and 2.");
  }
  if (typeof fetchImpl !== "function" || typeof clock !== "function") {
    throw new TypeError("fetchImpl and clock must be host functions.");
  }

  const normalizedDescriptor = validateModelProviderDescriptor(descriptor);
  if (normalizedDescriptor.providerAdapterId !== "cormia.colibri") {
    throw new TypeError("descriptor.providerAdapterId must be cormia.colibri.");
  }
  if (normalizedDescriptor.locality !== "local" ||
      normalizedDescriptor.endpointClass !== "host_service") {
    throw new TypeError("The initial Colibrì ModelProvider accepts host-local services only.");
  }
  if (normalizedDescriptor.observedModelId !== modelId ||
      normalizedDescriptor.inferenceRuntime.name !== "colibri") {
    throw new TypeError("The descriptor must pin the configured Colibrì model and runtime.");
  }

  const client = createColibriInferenceAdapter({
    baseUrl,
    modelId,
    apiKey,
    requestTimeoutMs,
    fetchImpl
  });

  const provider = {
    async describe() {
      return structuredClone(normalizedDescriptor);
    },

    async health() {
      const observedAt = hostTime(clock).toISOString();
      let models;
      try {
        models = await client.listModels();
      } catch {
        return validateModelProviderHealth({
          providerInstanceRef: normalizedDescriptor.providerInstanceRef,
          observedAt,
          status: "unavailable",
          reasonCode: "model_list_unavailable"
        }, { expectedProviderInstanceRef: normalizedDescriptor.providerInstanceRef });
      }
      const ready = models.includes(modelId);
      return validateModelProviderHealth({
        providerInstanceRef: normalizedDescriptor.providerInstanceRef,
        observedAt,
        status: ready ? "ready" : "unavailable",
        ...(ready ? {} : { reasonCode: "configured_model_not_available" })
      }, { expectedProviderInstanceRef: normalizedDescriptor.providerInstanceRef });
    },

    async generate(inputRequest) {
      const request = validateModelGenerationRequest(inputRequest);
      if (request.generationProfileRef !== generationProfileRef) {
        throw new ColibriModelProviderError("request_unsupported");
      }

      const { messages, inputCharacters } = buildMessages(request);
      if (messages.length === 0) {
        throw new ColibriModelProviderError("request_unsupported");
      }
      if (inputCharacters > maxInputCharacters) {
        throw new ColibriModelProviderError("context_limit_exceeded");
      }

      let deadlineSignal;
      if (request.deadlineAt !== undefined) {
        const remainingMs = Date.parse(request.deadlineAt) - hostTime(clock).getTime();
        if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
          throw new ColibriModelProviderError("provider_timeout");
        }
        deadlineSignal = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(remainingMs, requestTimeoutMs))));
      }

      let result;
      try {
        result = await client.chatCompletion({
          messages,
          maxTokens: maxOutputTokens,
          temperature,
          ...(deadlineSignal === undefined ? {} : { signal: deadlineSignal })
        });
      } catch (error) {
        if (deadlineSignal?.aborted) {
          throw new ColibriModelProviderError("provider_timeout");
        }
        throw new ColibriModelProviderError(mapTransportError(error));
      }

      if (!result || typeof result !== "object" || result.model !== modelId) {
        throw new ColibriModelProviderError("provider_identity_mismatch");
      }
      const finishReason = normalizeFinishReason(result.finishReason);
      const toolCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
      let content;
      const warnings = [];
      if (toolCalls.length > 0) {
        content = JSON.stringify({
          content: typeof result.content === "string" ? result.content : null,
          toolCalls: structuredClone(toolCalls)
        });
        warnings.push("provider_tool_call_data_inert");
      } else if (typeof result.content === "string") {
        content = result.content;
      } else {
        throw new ColibriModelProviderError("invalid_provider_response");
      }

      if (Buffer.byteLength(content, "utf8") > 1_000_000) {
        throw new ColibriModelProviderError("invalid_provider_response");
      }
      const usage = normalizeUsage(result.usage);
      const response = {
        contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
        requestRef: request.requestRef,
        ...(typeof result.requestId === "string" &&
          result.requestId.length > 0 &&
          result.requestId.length <= 256
          ? { providerRequestRef: result.requestId }
          : {}),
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
        ...(warnings.length === 0 ? {} : { warnings })
      };
      return validateModelGenerationResponse(response, {
        request,
        descriptor: normalizedDescriptor
      });
    }
  };

  return Object.freeze(assertModelProviderPort(provider));
}
