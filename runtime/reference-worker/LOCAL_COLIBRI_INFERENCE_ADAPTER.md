# Colibrì local inference adapter

**Status:** transport adapter and Core ModelProvider bridge implemented; synthetic host Runtime integration test added. Live local inference, Windows qualification and artifact verification remain pending.  
**Decision:** adapt the upstream HTTP interface; do not copy, fork, vendor or modify the Colibrì engine.

## Upstream reviewed

- Project: [JustVugg/colibri](https://github.com/JustVugg/colibri)
- Reviewed release: [v2.1.0](https://github.com/JustVugg/colibri/releases/tag/v2.1.0)
- Engine license and notices: [LICENSE](https://github.com/JustVugg/colibri/blob/v2.1.0/LICENSE), [NOTICE](https://github.com/JustVugg/colibri/blob/v2.1.0/NOTICE).
- API contract: [OpenAI-compatible API](https://github.com/JustVugg/colibri/blob/v2.1.0/docs/api.md).
- Reference GLM-5.2 artifact: [mastouri/GLM-5.2-colibri-int4-g64-with-int8-mtp](https://huggingface.co/mastouri/GLM-5.2-colibri-int4-g64-with-int8-mtp).

Runtime and model weights are separate licensed artifacts. The adapter does not redistribute either. Re-check the exact binary release, notices, model card, artifact revision and checksums before deployment; this record is not a legal opinion or a supply-chain attestation.

## Transport boundary

`runtime/reference-worker/colibri-inference-adapter.mjs` is a narrow Node client for a locally running Colibrì HTTP server. It exposes only:
- `GET /v1/models` through `listModels()`;
- non-streaming `POST /v1/chat/completions` through `chatCompletion()`.

The default endpoint is `http://127.0.0.1:8000/v1`. Only explicit loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) and the clean `/v1` path are accepted. Redirects are rejected. An optional API key is injected by trusted host configuration and is not returned or logged. The client does not start/stop Colibrì, install binaries, download weights, or read environment variables.

Returned tool calls are **model proposals only**. The transport client never executes them. Cormia's capability and policy layer remains responsible for validating tool name, arguments, task scope and current authority before dispatch. An API-compatible tool call is not authorization, an execution receipt, proof of useful work or an accepted task result.

The client marks `finish_reason: "length"` as incomplete, exposes whether the server actually reported a model ID, and avoids copying upstream error bodies into thrown diagnostics.

## Core ModelProvider v0.1 bridge

`runtime/core/colibri-model-provider.mjs` exports `createColibriModelProvider()` and adapts the transport client to the existing `cormia.model-provider/0.1` contract:
- `describe()` returns a host-pinned descriptor with adapter ID `cormia.colibri`;
- `health()` checks `GET /v1/models` and is ready only when the exact configured model ID is advertised;
- `generate()` maps Cormia instruction/text inputs to non-streaming chat messages, pins the generation profile and model ID, observes the task deadline, normalizes usage and errors, and validates response identity;
- artifact inputs are rejected because this adapter does not resolve files;
- model tool calls remain inert output data with a warning; the provider exposes no dispatch capability or cancellation method.

For a request whose output contract is JSON, the adapter checks JSON syntax. It does **not** claim that the upstream server enforces a JSON Schema or constrained-output mode. The existing Planner parses and semantically validates the plan proposal before it can reach the trusted Runtime.

**Identity limitation:** the provider rejects a non-empty server-returned model ID that differs from host configuration. If the response omits the model field, Cormia records `modelIdEvidence: "host_configured"`; if it is present and matches, it records `"server_reported"`. Neither is independent attestation of loaded weights, binary, publisher or model artifact. The `/models` check proves only that the local endpoint advertises the expected ID.

## Shared host composition

`runtime/host/model-task-composition.mjs` now composes any host-supplied local ModelProvider through the same existing Resource Provider, fixed-binding Gateway, Planner and verifier-gated taskExecutor. The original `createLlamaCppHostModelTaskComposition()` remains as a compatibility wrapper around that shared factory.

`createLocalProjectApplicationComposition()` accepts exactly one provider source:
- the existing `llamaCpp` host configuration; or
- a preconstructed `modelProvider` plus a host-pinned `generationProfileRef`.

Both options use the same Project Runtime Registry, Supervisor, task-routing checks, Resource Provider lease and result verifier. Provider choice remains a host decision made before composition. One composition instance has one fixed provider/model/profile: no per-request model switching, silent fallback, cloud routing or automatic Colibrì startup is introduced. Granite remains supported and unchanged through its existing adapter.

## Verification boundary

The dedicated tests cover the transport client, the Core ModelProvider contract and the shared application composition path. The Colibrì application integration test uses:
- the real Cormia ModelProvider bridge, Gateway, Planner, Task Store and Supervisor modules;
- the existing IMMORTAL Resource Provider bridge with a synthetic ResourceManager;
- a mocked loopback Colibrì-compatible `/models` and `/chat/completions` endpoint;
- a synthetic Project Runtime and verifier.

This is **synthetic end-to-end integration**, not a live Colibrì server/model run. It does not prove Windows isolation, production mandate/consent/revocation providers, Resource Manager OS enforcement, model quality, local throughput, loaded-weight identity or production readiness.

Before live use, pin the Colibrì release archive and the model/tokenizer artifacts by revision and checksum; review applicable security advisories; keep the service bound to loopback; and qualify the exact local hardware and loader configuration. The model directory is a native-code loader trust boundary, not inert data.


## Local workstation inventory — read-only check, 2026-12-18

The connected Windows workstation was inspected without starting or changing the Colibrì service:
- A Colibrì runtime directory labelled `colibri-runtime-v2.1.0-verified` is present, including `colibri.exe`, `coli.cmd`, `openai_server.py` and the model-family executables.
- A Colibrì v2.1.0 source tree is present separately.
- The local model directory contains `Qwen3-1.7B-Q4_K_M.gguf` and companion `.colibri` metadata for the Qwen3 1.7B model.
- No Colibrì/`coli` process was visible in the process inventory at inspection time; therefore no live `/v1/models` response or inference was obtained.

The CI fixtures use `glm-5.2-colibri` as a synthetic model ID. That is **not** evidence that GLM-5.2 is installed on this workstation. The adapter does not hardcode that ID: the host must set `modelId` to the exact identifier returned by the running local service's `GET /v1/models`. Do not infer the server model ID from the directory or filename. The Colibrì API documentation describes a text-only OpenAI-compatible `/v1/models` and `/v1/chat/completions` surface; live endpoint compatibility remains pending.

The upstream API documentation describes one generation at a time per server process, with concurrent requests queued. A live Resource Offer should therefore advertise a single inference slot unless a measured server configuration proves otherwise. This is a capacity planning input, not a new semaphore or resource authority in Cormia.

## Host Model Task Router integration — 2026-12-18

The host application can now receive a preconstructed `modelTaskExecutionRouter` as its task-executor port. In this mode, the Application Composition Root does not construct a llama.cpp composition or require a single injected ModelProvider; the Router selects one host-approved fixed composition per attempt and pins it until that attempt terminates.

The Router checks exact provider descriptor and fresh health, revalidates the selected provider immediately before inference, requires a durable write/read-back selection receipt and records that receipt in the Supervisor Task Store before the selected executor runs. It cannot change provider identity mid-attempt and does not silently fall back.

PR #5 CI push [run #50240866937](https://github.com/LiberoNuvola/Cormia/actions/runs/50240866937) and PR [run #50240875357](https://github.com/LiberoNuvola/Cormia/actions/runs/50240875357) passed **108/108 tests**. The Router policy and selection evidence writer remain host-injected synthetic ports; this is not live Colibrì inference or production routing.


## Live Colibrì smoke preflight — 2026-12-18 (blocked before execution)

A second read-only workstation check confirmed the following:
- The Colibrì runtime reports version 2.1.0 and the Qwen3 1.7B Q4_K_M model directory is present, including the GGUF file.
- A listener query for TCP ports 8000, 8080, 8081 and 18080 returned no rows at the time of the check. No service was started and no port was reserved.
- The Colibrì process was still absent from the process inventory. No request to `/v1/models`, no model-family/engine diagnostic and no inference request completed.
- The next Desktop Commander operation was rejected because the account had reached its monthly Desktop Commander usage limit. This is an execution/tooling blocker; it is not a Colibrì runtime error.

**Classification:** `LOCAL_ARTIFACTS_PRESENT / PREFLIGHT_PARTIAL / LIVE_INFERENCE_NOT_OBSERVED`.

No model ID has been inferred from the Qwen3 directory name. No runtime files, model files, environment variables, API credentials, service configuration or ports were changed. Granite was not started, stopped or reconfigured. Resume only when authorized Desktop Commander calls are available: run the documented `coli doctor` diagnostic against the exact model directory, inspect the Qwen3 family/engine mapping, start the API on a verified free loopback port, obtain the real `GET /v1/models` ID, then exercise the Cormia adapter with that exact host-pinned ID. Keep the test explicitly local-only with no fallback.


## Pinned Colibrì v2.1.0 compatibility cross-check — 2026-12-19

The upstream documentation was checked at the exact installed release tag `v2.1.0`, not against the moving default branch:

- [v2.1.0 GGUF architecture table](https://github.com/JustVugg/colibri/blob/v2.1.0/docs/gguf.md) maps GGUF architecture `qwen3` (dense Qwen3) and `qwen3moe` to the `qwen36` engine.
- [v2.1.0 Windows launcher](https://github.com/JustVugg/colibri/blob/v2.1.0/c/coli.cmd) documents `coli.cmd doctor --model <model-directory>`; the [v2.1.0 quickstart](https://github.com/JustVugg/colibri/blob/v2.1.0/docs/quickstart.md) describes `doctor` as a read-only diagnostic.
- [v2.1.0 API guide](https://github.com/JustVugg/colibri/blob/v2.1.0/docs/api.md) documents the loopback OpenAI-compatible server and `GET /v1/models`. The real model ID must be read from the running endpoint; it must not be inferred from the directory name or CI fixture.

**Expected mapping, pending local confirmation:** if the installed GGUF header/config identifies the model as architecture `qwen3`, the expected Colibrì family engine is `qwen36`. The upstream mapping is source-level compatibility evidence only. The local model metadata has not yet been read by `coli doctor`, so local engine resolution is not yet qualified.

### Exact read-only resume diagnostic

On the connected Windows workstation, once authorized Desktop Commander access is restored, run:

```powershell
& 'E:\AI\colibri-runtime-v2.1.0-verified\coli.cmd' doctor --model 'E:\AI\colibri-models\Qwen3-1.7B-Q4_K_M.colibri'
```

This is the diagnostic gate only. Do not run `coli setup`, download/import another model, update the runtime, or change backend configuration as part of this check. Capture the full diagnostic output and confirm the resolved family/engine before starting the server.

### Live smoke sequence after the diagnostic passes

1. Recheck listeners and select a genuinely free port; keep the server bound only to `127.0.0.1`.
2. Start the already-installed model with the pinned v2.1.0 runtime. Do not change CUDA/Vulkan/CPU configuration during this first qualification.
3. Read `GET /v1/models` and capture the exact returned model ID. That value alone is eligible to become the host-pinned `modelId`; synthetic IDs such as `glm-5.2-colibri` are not valid substitutes.
4. Send one small direct completion to prove the local server can load and generate with this model.
5. Exercise the Cormia Colibrì ModelProvider with the same exact ID: health check, one bounded generation, matching response identity, and no fallback.
6. Only after those pass, run the shared Cormia host composition/Supervisor smoke and retain the Task Store/evidence output proving which provider/model was bound to the attempt.

**Current classification remains:** `LOCAL_ARTIFACTS_PRESENT / PREFLIGHT_PARTIAL / LIVE_INFERENCE_NOT_OBSERVED`. The upstream mapping does not change this status. No local command was run, no model ID was assumed, and no runtime/model/port/configuration was changed by this documentation update.


## User-run Colibrì doctor result — 2026-12-19

The operator ran the documented read-only `coli.cmd doctor` against the installed Qwen3 1.7B Q4_K_M directory. The supplied human-readable output reports:
- model directory/config/tokenizer/persistence readable and valid;
- model family registered; engine binary and Vulkan loader ready; safetensors headers valid;
- disk available and the RAM budget itself considered viable;
- one placement warning; no model process or generated response was demonstrated by this diagnostic.

### Family label interpretation

The human-readable check `model.family` prints `resolved.descriptor.display_name`, not the checkpoint's exact display variant. In the pinned v2.1.0 [family registry](https://github.com/JustVugg/colibri/blob/v2.1.0/c/family_registry.py), the `qwen36` engine family explicitly registers `qwen3` (dense Qwen3, 0.6B–32B) as well as other Qwen model types. Therefore the phrase "Qwen3.6-35B-A3B family is registered" is an engine-family label; it does **not** establish that the local file is a 35B checkpoint. The human output does not expose `model_type`; use `doctor --json` to capture the structured `family_id` and `model_type`.

### Placement warning interpretation

The pinned v2.1.0 [resource planner](https://github.com/JustVugg/colibri/blob/v2.1.0/c/resource_plan.py) emits the dense-model warning when:

```text
dense_bytes + runtime_bytes > ram_budget
```

The human report shows approximately 1.3 GB dense weights + 5.6 GB runtime reservation against a 4.7 GB RAM budget (about 6.9 GB combined before any additional headroom). Thus the warning is not claiming that 1.3 GB alone exceeds 4.7 GB. The separate `memory.ram: viable` check does not cancel the placement warning: it establishes that the planner's RAM budget is within measured available memory, not that the full dense model plus runtime reservation fits that budget. No inference should be claimed from this diagnostic.

### Next read-only gate

Run the structured report before loading the model:

```powershell
& 'E:\AI\colibri-runtime-v2.1.0-verified\coli.cmd' doctor --model 'E:\AI\colibri-models\Qwen3-1.7B-Q4_K_M.colibri' --json
```

Use its `model.family` details to confirm exact `family_id` and `model_type`, and its `plan` details to inspect `dense_bytes`, `runtime_bytes`, `budget_bytes`, `dense_on_device_bytes`, and Vulkan placement before starting the engine. This remains a read-only check. Do not start `coli run`, `chat` or `serve` until this report is reconciled with the placement warning.

**Classification:** `MODEL_ARTIFACT_AND_ENGINE_PREFLIGHT_PASS / PLACEMENT_WARNING_OPEN / LIVE_INFERENCE_NOT_OBSERVED`. No local process was started by the diagnostic.
