#!/usr/bin/env node
/**
 * Opt-in live smoke test for the host-local Granite evidence reasoner.
 *
 * It reads a fixed, sanitized evidence fixture and calls only the configured
 * loopback llama.cpp ModelProvider. It does not access GitHub, tools, the
 * IMMORTAL repository, the task store, Dagu, Cardano or any write interface.
 *
 * Usage:
 *   node runtime/core/run-jev-reveal-reasoning-smoke.mjs
 *   node runtime/core/run-jev-reveal-reasoning-smoke.mjs --output <new-report-path>
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLlamaCppModelProvider } from "./llama-cpp-model-provider.mjs";
import { createModelEvidenceReasoner } from "./model-evidence-reasoner.mjs";

const DEFAULT_BASE_URL = "http://127.0.0.1:18080/v1";
const DEFAULT_MODEL_ID = "ibm-granite/granite-4.2-8b-GGUF:Q4_K_M";
const GENERATION_PROFILE_REF = "profile:cormia-jev-reveal-analysis-v0.1";

function parseOutputArgument(args) {
  if (args.length === 0) return null;
  if (args.length !== 2 || args[0] !== "--output" || !args[1]) {
    throw new Error("Usage: node runtime/core/run-jev-reveal-reasoning-smoke.mjs [--output <new-report-path>]");
  }
  return path.resolve(args[1]);
}

function safeError(error) {
  return {
    name: error?.name ?? "Error",
    code: typeof error?.code === "string" ? error.code : "LOCAL_REASONING_SMOKE_FAILED",
    message: typeof error?.message === "string" ? error.message.slice(0, 500) : "Local reasoning smoke failed."
  };
}

async function main() {
  const outputPath = parseOutputArgument(process.argv.slice(2));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.join(here, "fixtures", "jev-reveal-analysis-evidence-v0.1.json");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));

  if (fixture.schema !== "cormia.model-evidence-fixture.v0.1" ||
      !fixture.task || !Array.isArray(fixture.evidence)) {
    throw new Error("The checked-in JEV reasoning fixture has an unsupported shape.");
  }

  const modelId = process.env.CORMIA_LOCAL_MODEL_ID ?? DEFAULT_MODEL_ID;
  const baseUrl = process.env.CORMIA_LOCAL_MODEL_BASE_URL ?? DEFAULT_BASE_URL;
  const descriptor = {
    contractVersion: "cormia.model-provider/0.1",
    providerAdapterId: "cormia.llama-cpp",
    adapterVersion: "0.1.0",
    providerInstanceRef: "provider:local-granite:host-configured",
    locality: "local",
    endpointClass: "host_service",
    observedModelId: modelId,
    inferenceRuntime: { name: "llama.cpp" },
    featureHints: ["structured_json"]
  };

  const modelProvider = createLlamaCppModelProvider({
    baseUrl,
    modelId,
    generationProfileRef: GENERATION_PROFILE_REF,
    descriptor,
    apiKey: process.env.CORMIA_LOCAL_MODEL_API_KEY,
    enableThinking: process.env.CORMIA_GRANITE_ENABLE_THINKING === "true",
    timeoutMs: 300_000,
    maxResponseBytes: 2_000_000,
    maxInputCharacters: 190_000,
    maxOutputTokens: 2_048,
    temperature: 0.2
  });

  const reasoner = createModelEvidenceReasoner({
    modelProvider,
    generationProfileRef: GENERATION_PROFILE_REF,
    deadlineMs: 300_000,
    requireLocalProvider: true
  });

  const result = await reasoner.analyze({
    taskRef: fixture.task.taskRef,
    attempt: 1,
    goal: fixture.task.goal,
    evidence: fixture.evidence
  });

  const artifact = {
    smokeStatus: "PASS",
    liveLocalInference: true,
    inferenceRuntime: "llama.cpp",
    configuredModelId: modelId,
    providerInstanceRef: result.providerInstanceRef,
    taskRef: result.taskRef,
    analyzedAt: result.analyzedAt,
    evidenceSetDigest: result.evidenceSetDigest,
    responseDigest: result.responseDigest,
    analysisDigest: result.analysisDigest,
    report: result.report,
    limitations: [
      "This is a live local-model reasoning smoke test, not a protocol certification.",
      "The deterministic evidence fixture is supplied by the host; the model does not fetch sources.",
      "The result is not automatically written to the IMMORTAL Agent v0.7/v0.8 task store.",
      "No Git, Dagu, GitHub Actions, wallet or Cardano write operation is performed."
    ]
  };

  if (outputPath) {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, JSON.stringify(artifact, null, 2) + "\n", { flag: "wx" });
    artifact.outputPath = outputPath;
  }
  process.stdout.write(JSON.stringify(artifact, null, 2) + "\n");
}

main().catch(error => {
  process.stderr.write(JSON.stringify({ smokeStatus: "FAIL", error: safeError(error) }, null, 2) + "\n");
  process.exitCode = 1;
});
