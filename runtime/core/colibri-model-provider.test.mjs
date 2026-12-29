import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "./model-provider-contract.mjs";
import { ColibriModelProviderError, createColibriModelProvider } from "./colibri-model-provider.mjs";

const MODEL_ID = "glm-5.2-colibri";
const PROFILE = "profile:colibri-local-safe-v0.1";
const NOW = new Date("2026-12-18T07:00:00.000Z");

function descriptor(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.colibri",
    adapterVersion: "0.1.0",
    providerInstanceRef: "provider:local:colibri-primary",
    locality: "local",
    endpointClass: "host_service",
    observedModelId: MODEL_ID,
    inferenceRuntime: { name: "Colibri", version: "2.1.0" },
    featureHints: [],
    ...overrides
  };
}

function request(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    requestRef: "request:colibri:1",
    taskRef: "task:colibri:1",
    attemptRef: "attempt:colibri:1",
    purpose: "plan",
    input: [
      { kind: "instruction", text: "Return one JSON proposal." },
      { kind: "text", text: "Inspect this fixture." }
    ],
    outputContract: { format: "json", schemaRef: "cormia.plan-proposal/0.1" },
    generationProfileRef: PROFILE,
    ...overrides
  };
}

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function makeProvider({ fetchImpl, providerDescriptor = descriptor(), clock = () => new Date(NOW) } = {}) {
  const calls = { list: 0, generate: 0, body: null };
  const implementation = fetchImpl ?? (async (url, init = {}) => {
    if (url.endsWith("/models")) {
      calls.list += 1;
      return response({ data: [{ id: MODEL_ID }] });
    }
    calls.generate += 1;
    calls.body = JSON.parse(init.body);
    return response({
      id: "chatcmpl:colibri-test",
      model: MODEL_ID,
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify({ contractVersion: "cormia.plan-proposal/0.1", steps: [{ operation: "workspace.read", input: { path: "README.md" } }] }) }
      }],
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 }
    });
  });
  const provider = createColibriModelProvider({
    baseUrl: "http://127.0.0.1:8000/v1",
    modelId: MODEL_ID,
    generationProfileRef: PROFILE,
    descriptor: providerDescriptor,
    requestTimeoutMs: 1_000,
    maxOutputTokens: 256,
    temperature: 0.1,
    fetchImpl: async (url, init) => {
      if (fetchImpl) return fetchImpl(url, init);
      return implementation(url, init);
    },
    clock
  });
  return { provider, calls };
}

test("implements the ModelProvider port and pins one host-local Colibri descriptor", async () => {
  const { provider, calls } = makeProvider();
  assert.deepEqual(await provider.describe(), descriptor());
  assert.equal((await provider.health()).status, "ready");
  assert.equal(calls.list, 1);
  assert.equal("cancel" in provider, false, "the HTTP adapter does not claim request-ID cancellation");
});

test("health is unavailable when the configured model is not advertised", async () => {
  const { provider } = makeProvider({
    fetchImpl: async () => response({ data: [{ id: "different-model" }] })
  });
  const health = await provider.health();
  assert.equal(health.status, "unavailable");
  assert.equal(health.reasonCode, "configured_model_not_advertised");
});

test("maps planning requests to one non-streaming Colibri call and normalizes its response", async () => {
  const { provider, calls } = makeProvider();
  const req = request();
  const result = await provider.generate(req);

  assert.equal(calls.generate, 1);
  assert.equal(calls.body.model, MODEL_ID);
  assert.equal(calls.body.stream, false);
  assert.equal(calls.body.max_tokens, 256);
  assert.deepEqual(calls.body.messages, [
    { role: "system", content: "Return one JSON proposal." },
    { role: "user", content: "Inspect this fixture." }
  ]);
  assert.equal("tools" in calls.body, false);
  assert.equal(result.requestRef, req.requestRef);
  assert.equal(result.providerRequestRef, "chatcmpl:colibri-test");
  assert.equal(result.observedProvider.providerAdapterId, "cormia.colibri");
  assert.equal(result.output.format, "json");
  assert.equal(JSON.parse(result.output.content).steps.length, 1);
  assert.equal(result.output.contentDigest, "sha256:" + createHash("sha256").update(result.output.content).digest("hex"));
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 12, totalTokens: 22, source: "provider_reported" });
  assert.equal(result.providerMetadata.modelIdEvidence, "server_reported");
  assert.equal(result.finishReason, "completed");
});

test("rejects a generation profile mismatch before any provider request", async () => {
  const { provider, calls } = makeProvider();
  await assert.rejects(
    () => provider.generate(request({ generationProfileRef: "profile:other" })),
    error => error.code === "request_unsupported"
  );
  assert.equal(calls.generate, 0);
});

test("fails closed when the server reports a different model ID", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => {
      if (init.method !== "POST") return response({ data: [{ id: MODEL_ID }] });
      return response({
        model: "different-model",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }]
      });
    }
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "provider_identity_mismatch"
  );
});

test("does not promote a length-truncated completion to success", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          model: MODEL_ID,
          choices: [{ finish_reason: "length", message: { role: "assistant", content: "{\"partial\":" } }]
        })
  });
  const result = await provider.generate(request({ outputContract: { format: "text" } }));
  assert.equal(result.finishReason, "length");
});

test("rejects malformed JSON when the ModelProvider request requires JSON output", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          model: MODEL_ID,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "not-json" } }]
        })
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "invalid_provider_response"
  );
});

test("normalizes oversized upstream output validation failures with request correlation", async () => {
  const oversizedContent = "x".repeat(1_000_001);
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          id: "chatcmpl:oversized",
          model: MODEL_ID,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: oversizedContent } }]
        })
  });
  await assert.rejects(
    () => provider.generate(request({ outputContract: { format: "text" } })),
    error => error instanceof ColibriModelProviderError &&
      error.code === "invalid_provider_response" &&
      error.requestRef === "request:colibri:1" &&
      error.cause?.name === "ModelProviderContractError"
  );
});

test("normalizes whitespace-only upstream request IDs with request correlation", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          id: "   ",
          model: MODEL_ID,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }]
        })
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error instanceof ColibriModelProviderError &&
      error.code === "invalid_provider_response" &&
      error.requestRef === "request:colibri:1" &&
      error.cause?.name === "ModelProviderContractError"
  );
});

test("retains request correlation for invalid upstream token usage", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          model: MODEL_ID,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }],
          usage: { prompt_tokens: -1 }
        })
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error instanceof ColibriModelProviderError &&
      error.code === "invalid_provider_response" &&
      error.requestRef === "request:colibri:1"
  );
});

test("keeps model tool calls inert and marks the result with a warning", async () => {
  const { provider } = makeProvider({
    fetchImpl: async (_url, init) => init.method !== "POST"
      ? response({ data: [{ id: MODEL_ID }] })
      : response({
          model: MODEL_ID,
          choices: [{
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_1", type: "function", function: { name: "workspace.read", arguments: "{}" } }]
            }
          }]
        })
  });
  const result = await provider.generate(request({ outputContract: { format: "text" } }));
  assert.deepEqual(result.warnings, ["provider_tool_call_data_inert"]);
  assert.equal(JSON.parse(result.output.content).toolCalls.length, 1);
  assert.equal("execute" in provider, false);
});

test("rejects artifact inputs because this adapter has no artifact resolver", async () => {
  const { provider, calls } = makeProvider();
  await assert.rejects(
    () => provider.generate(request({ input: [{ kind: "artifact", artifactRef: "artifact:1" }] })),
    error => error.code === "request_unsupported"
  );
  assert.equal(calls.generate, 0);
});

test("rejects expired task deadlines before invoking the local API", async () => {
  const { provider, calls } = makeProvider();
  await assert.rejects(
    () => provider.generate(request({ deadlineAt: "2026-12-18T06:59:59.000Z" })),
    error => error.code === "provider_timeout"
  );
  assert.equal(calls.generate, 0);
});

test("caps a distant task deadline at the configured request timeout", async () => {
  const { provider, calls } = makeProvider();
  const result = await provider.generate(request({
    deadlineAt: "2027-03-01T00:00:00.000Z"
  }));
  assert.equal(result.finishReason, "completed");
  assert.equal(calls.generate, 1);
});

test("maps connection failures to bounded errors without exposing credentials or upstream bodies", async () => {
  const secret = "local-colibri-secret";
  const { provider } = makeProvider({
    fetchImpl: async () => { throw new Error("transport failed " + secret); }
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "provider_unavailable" && !error.message.includes(secret)
  );
});
