import test from "node:test";
import assert from "node:assert/strict";

import { MODEL_PROVIDER_CONTRACT_VERSION } from "./model-provider-contract.mjs";
import { createColibriModelProvider } from "./colibri-model-provider.mjs";

const NOW = new Date("2026-12-18T07:00:00.000Z");
const MODEL_ID = "glm-local-test";
const PROFILE = "profile:colibri-safe-v0.1";
const INSTANCE = "provider:local:colibri-test";

function descriptor(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    providerAdapterId: "cormia.colibri",
    adapterVersion: "0.1.0",
    providerInstanceRef: INSTANCE,
    locality: "local",
    endpointClass: "host_service",
    observedModelId: MODEL_ID,
    inferenceRuntime: { name: "colibri", version: "2.1.0" },
    featureHints: [],
    ...overrides
  };
}

function request(overrides = {}) {
  return {
    contractVersion: MODEL_PROVIDER_CONTRACT_VERSION,
    requestRef: "request:colibri-test:1",
    taskRef: "task:colibri-test:1",
    attemptRef: "attempt:colibri-test:1",
    purpose: "plan",
    input: [
      { kind: "instruction", text: "Return one JSON object." },
      { kind: "text", text: "Create a bounded plan." }
    ],
    outputContract: { format: "json", schemaRef: "cormia.plan-proposal/0.1" },
    generationProfileRef: PROFILE,
    deadlineAt: new Date(NOW.getTime() + 10_000).toISOString(),
    ...overrides
  };
}

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function completion(overrides = {}) {
  return {
    id: "chatcmpl:colibri-test",
    model: MODEL_ID,
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: JSON.stringify({ contractVersion: "cormia.plan-proposal/0.1", steps: [{ operation: "workspace.read", input: {}, relativePath: "README.md" }] }) }
    }],
    usage: { prompt_tokens: 14, completion_tokens: 22, total_tokens: 36 },
    ...overrides
  };
}

function createProvider(fetchImpl, overrides = {}) {
  return createColibriModelProvider({
    baseUrl: "http://127.0.0.1:8000/v1",
    modelId: MODEL_ID,
    generationProfileRef: PROFILE,
    descriptor: descriptor(),
    requestTimeoutMs: 30_000,
    maxOutputTokens: 512,
    temperature: 0,
    fetchImpl,
    clock: () => new Date(NOW),
    ...overrides
  });
}

test("exposes the shared ModelProvider descriptor and a host-probed exact model health", async () => {
  const calls = [];
  const provider = createProvider(async (url, options) => {
    calls.push({ url, options });
    return response({ object: "list", data: [{ id: MODEL_ID }, { id: "other-model" }] });
  });

  assert.deepEqual(await provider.describe(), descriptor());
  assert.deepEqual(await provider.health(), {
    providerInstanceRef: INSTANCE,
    observedAt: NOW.toISOString(),
    status: "ready"
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8000/v1/models");
});

test("health is unavailable when the exact host-configured model is not listed", async () => {
  const provider = createProvider(async () => response({
    object: "list", data: [{ id: "different-model" }]
  }));
  const health = await provider.health();
  assert.equal(health.status, "unavailable");
  assert.equal(health.reasonCode, "configured_model_not_available");
});

test("health failure is normalized without leaking upstream diagnostics", async () => {
  const provider = createProvider(async () => {
    throw new Error("PRIVATE PROMPT OR SECRET");
  });
  const health = await provider.health();
  assert.equal(health.status, "unavailable");
  assert.equal(health.reasonCode, "model_list_unavailable");
  assert.equal(JSON.stringify(health).includes("PRIVATE PROMPT OR SECRET"), false);
});

test("maps a completed Colibrì chat response to the ModelProvider contract", async () => {
  let captured;
  const provider = createProvider(async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return response(completion());
  });

  const result = await provider.generate(request());
  assert.equal(captured.url, "http://127.0.0.1:8000/v1/chat/completions");
  assert.equal(captured.body.model, MODEL_ID);
  assert.equal(captured.body.stream, false);
  assert.equal(captured.body.max_tokens, 512);
  assert.equal(captured.body.temperature, 0);
  assert.deepEqual(captured.body.messages, [
    { role: "system", content: "Return one JSON object." },
    { role: "user", content: "Create a bounded plan." }
  ]);
  assert.equal(result.contractVersion, MODEL_PROVIDER_CONTRACT_VERSION);
  assert.equal(result.requestRef, "request:colibri-test:1");
  assert.equal(result.providerRequestRef, "chatcmpl:colibri-test");
  assert.deepEqual(result.observedProvider, {
    providerAdapterId: "cormia.colibri",
    providerInstanceRef: INSTANCE,
    observedModelId: MODEL_ID
  });
  assert.equal(result.finishReason, "completed");
  assert.equal(result.output.format, "json");
  assert.equal(result.output.contentDigest.startsWith("sha256:"), true);
  assert.deepEqual(result.usage, {
    inputTokens: 14,
    outputTokens: 22,
    totalTokens: 36,
    source: "provider_reported"
  });
});

test("host-held API key is used only in the transport request and never returned", async () => {
  let authorization;
  const secret = "host-only-colibri-key";
  const provider = createProvider(async (_url, options) => {
    authorization = options.headers.authorization;
    return response(completion());
  }, { apiKey: secret });

  await provider.generate(request());
  assert.equal(authorization, "Bearer " + secret);
  assert.equal(JSON.stringify(await provider.describe()).includes(secret), false);
  assert.equal(JSON.stringify(await provider.generate(request({ requestRef: "request:colibri-test:2" }))).includes(secret), false);
});

test("rejects a generation profile mismatch before network access", async () => {
  let calls = 0;
  const provider = createProvider(async () => { calls += 1; return response(completion()); });
  await assert.rejects(
    () => provider.generate(request({ generationProfileRef: "profile:unapproved" })),
    error => error.code === "request_unsupported"
  );
  assert.equal(calls, 0);
});

test("rejects artifact inputs rather than resolving references inside the model adapter", async () => {
  let calls = 0;
  const provider = createProvider(async () => { calls += 1; return response(completion()); });
  await assert.rejects(
    () => provider.generate(request({
      input: [{ kind: "artifact", artifactRef: "artifact:private" }]
    })),
    error => error.code === "request_unsupported"
  );
  assert.equal(calls, 0);
});

test("rejects an oversized normalized input before network access", async () => {
  let calls = 0;
  const provider = createProvider(async () => { calls += 1; return response(completion()); }, {
    maxInputCharacters: 12
  });
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "context_limit_exceeded"
  );
  assert.equal(calls, 0);
});

test("rejects an expired request deadline before network access", async () => {
  let calls = 0;
  const provider = createProvider(async () => { calls += 1; return response(completion()); });
  await assert.rejects(
    () => provider.generate(request({ deadlineAt: new Date(NOW.getTime() - 1).toISOString() })),
    error => error.code === "provider_timeout"
  );
  assert.equal(calls, 0);
});

test("enforces the Core request deadline through the Colibrì abort signal", async () => {
  const provider = createProvider(async (_url, options) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("deadline signal was not delivered")), 500);
    options.signal.addEventListener("abort", () => {
      clearTimeout(keepAlive);
      reject(options.signal.reason);
    }, { once: true });
  }), { requestTimeoutMs: 30_000 });

  await assert.rejects(
    () => provider.generate(request({ deadlineAt: new Date(NOW.getTime() + 10).toISOString() })),
    error => error.code === "provider_timeout"
  );
});

test("classifies length-truncated generations as incomplete", async () => {
  const provider = createProvider(async () => response(completion({
    choices: [{
      index: 0, finish_reason: "length",
      message: { role: "assistant", content: "partial JSON" }
    }]
  })));
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "generation_truncated"
  );
});

test("rejects a server-observed model identity mismatch", async () => {
  const provider = createProvider(async () => response(completion({ model: "different-model" })));
  await assert.rejects(
    () => provider.generate(request()),
    error => error.code === "provider_identity_mismatch"
  );
});

test("keeps unexpected model tool calls inert and marks the response with a warning", async () => {
  let calls = 0;
  const provider = createProvider(async () => {
    calls += 1;
    return response(completion({
      choices: [{
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1", type: "function",
            function: { name: "workspace.write", arguments: "{\"path\":\"README.md\"}" }
          }]
        }
      }]
    }));
  });

  const result = await provider.generate(request());
  assert.equal(calls, 1);
  assert.deepEqual(result.warnings, ["provider_tool_call_data_inert"]);
  const parsed = JSON.parse(result.output.content);
  assert.equal(parsed.toolCalls[0].function.name, "workspace.write");
});

test("maps rate limiting, transport timeout and malformed upstream errors to typed Core outcomes", async t => {
  const cases = [
    { name: "rate limited", status: 429, expected: "provider_resource_exhausted" },
    { name: "request timeout", timeout: true, expected: "provider_timeout" },
    { name: "malformed response", malformed: true, expected: "invalid_provider_response" }
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const provider = createProvider(async () => {
        if (item.timeout) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
        if (item.malformed) return new Response("not-json", { status: 200 });
        return response({ error: { code: "busy" } }, item.status);
      });
      await assert.rejects(
        () => provider.generate(request()),
        error => error.code === item.expected
      );
    });
  }
});

test("descriptor must match the Colibrì adapter, local endpoint and configured model", () => {
  assert.throws(() => createProvider(async () => response(completion()), {
    descriptor: descriptor({ providerAdapterId: "cormia.llama-cpp" })
  }), /providerAdapterId/);
  assert.throws(() => createProvider(async () => response(completion()), {
    descriptor: descriptor({ locality: "remote" })
  }), /host-local/);
  assert.throws(() => createProvider(async () => response(completion()), {
    descriptor: descriptor({ observedModelId: "different-model" })
  }), /configured Colibrì model/);
});

test("does not claim a portable cancellation port", () => {
  const provider = createProvider(async () => response(completion()));
  assert.equal(provider.cancel, undefined);
});
