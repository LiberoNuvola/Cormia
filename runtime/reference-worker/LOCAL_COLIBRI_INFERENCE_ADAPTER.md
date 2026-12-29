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

For a request whose output contract is JSON, the provider checks JSON syntax only when the upstream `finishReason` is not `length`. A length-truncated response may contain incomplete JSON; direct callers must check `finishReason` before parsing its content. The existing Planner rejects incomplete responses and parses and semantically validates a complete plan proposal before it can reach the trusted Runtime. The adapter does **not** claim that the upstream server enforces a JSON Schema or constrained-output mode.

**Identity limitation:** the provider rejects a non-empty server-returned model ID that differs from host configuration. If the response omits the model field, Cormia records `modelIdEvidence: "host_configured"`; if it is present and matches, it records `"server_reported"`. Neither is independent attestation of loaded weights, binary, publisher or model artifact. The `/models` check proves only that the local endpoint advertises the expected ID.

## Shared host composition

`runtime/host/model-task-composition.mjs` now composes any host-supplied local ModelProvider through the same existing Resource Provider, fixed-binding Gateway, Planner and verifier-gated taskExecutor. The original `createLlamaCppHostModelTaskComposition()` remains as a compatibility wrapper around that shared factory.

`createLocalProjectApplicationComposition()` accepts exactly one provider source:
- the existing `llamaCpp` host configuration;
- a preconstructed `modelProvider` plus a host-pinned `generationProfileRef`; or
- a preconstructed `modelTaskExecutionRouter`, which cannot be combined with the fixed-provider options above.

The `llamaCpp` and `modelProvider` modes use the same Project Runtime Registry, Supervisor, task-routing checks, Resource Provider lease and result verifier. Router mode delegates provider selection to the host-injected Router and pins its selected composition for the attempt; it does not receive the fixed-provider Resource Provider lease/verifier options through this factory. Provider choice remains a host decision. No per-request model switching, silent fallback after binding, cloud routing or automatic Colibrì startup is introduced. Granite remains supported and unchanged through its existing adapter.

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


## Structured Qwen3 doctor report and placement analysis — 2026-12-19

The operator supplied the complete `coli doctor --json` output for the existing Qwen3-1.7B Q4_K_M GGUF directory.

### Identity established

- `model_type=qwen3`, `family_id=qwen36`, one 1,282,439,264-byte GGUF shard.
- The model is dense: `configured_experts=0`, `expert_count=0`, `expert_layers=0`, and `expert_bytes=0`.
- Colibrì resolves the family to the `qwen36.exe` engine and reports Vulkan / NVIDIA GeForce RTX 3050.
- The human-readable name “Qwen3.6-35B-A3B family” is the family descriptor label. It is not the checkpoint's model size or identity; the structured `model_type=qwen3` is the precise family key.

### Memory and placement facts

The structured report says:
- Host available memory: 5,166,678,016 bytes.
- RAM planning budget: 4,546,676,654 bytes.
- Dense model weights: 1,276,487,680 bytes.
- Runtime reservation: 5,579,048,192 bytes, including `sequence_state_bytes=1,879,048,192` (about 1.75 GiB).
- Predicted Vulkan chain fit: 28 of 28 layers.
- `dense_on_device_bytes=0`; `trunk_bytes=0`; `tiers.vram.devices=[]`; `expert_capacity=0`.
- Expected bottleneck is reported as RAM bandwidth, not GPU compute.

The planner's placement warning is produced when `dense_bytes + runtime_bytes > ram_budget`. In this report the conservative total is 6,855,535,872 bytes, above the 4,546,676,654-byte RAM budget. The separate `memory.ram=pass` check only means the requested RAM budget is within measured host availability; it does not mean the dense weights plus runtime reservation fit.

The `vram.devices=[]` field belongs to the hot routed-expert tier. With zero experts, an empty expert-tier device list and zero expert capacity are expected; they do not mean the Vulkan device was not detected. The top-level `vulkan` field separately identifies the RTX 3050.

The 28/28 Vulkan chain prediction must not be interpreted as proof that the host copies of the GGUF weights are released. The report explicitly credits zero dense bytes to device-only placement. In the pinned v2.1.0 planner, only tensor formats and names with an audited host-release estimate contribute to `dense_on_device_bytes`; the GGUF's `Q4_K` / `Q6_K` entries do not receive that estimate in the `qwen36` branch. The engine startup/exit log is needed to observe actual Vulkan placement and any host-copy release. Keep this as an unverified runtime behavior, not a pass.

The default descriptor context is 8,192 tokens, consistent with the reported 1.879 GB sequence-state estimate. A 2,048-token smoke context is a reasonable bounded test setting to reduce KV state, but it does not by itself prove the placement warning is eliminated. The actual engine startup and memory outcome remain the acceptance evidence.

### Do not follow the generic `coli run` recommendation blindly

The generic planner suggests `coli run --auto-tier`, but the pinned qwen36 family descriptor sets `has_cli_adapter=false` and explicitly directs users to `coli chat` or `coli serve`. Use the OpenAI-compatible `serve` path for Cormia integration; do not treat the generic `coli run` next-action string as a valid Qwen3 command.

### Next safe gate

First obtain a second, read-only plan at a bounded context:

```powershell
& 'E:\AI\colibri-runtime-v2.1.0-verified\coli.cmd' plan --model 'E:\AI\colibri-models\Qwen3-1.7B-Q4_K_M.colibri' --ctx 2048 --json
```

Review the recalculated sequence state, runtime, placement warning, and Vulkan plan. Only then decide whether to start `coli serve` on loopback with a small output ceiling. At startup, retain the lines identifying Vulkan chain/device-only mode, actual host bytes released (if any), memory allocation outcome and any fallback. Then read the exact model ID from `GET /v1/models` before configuring Cormia.

**Classification:** `QWEN3_IDENTITY_CONFIRMED / VULKAN_DETECTED / FULL_CHAIN_PREDICTED / HOST_RAM_RELEASE_NOT_CREDITED / LIVE_INFERENCE_NOT_OBSERVED`. No local process was started by receipt or analysis of this report.


## Live Qwen3 inference smoke — 2026-12-19

The operator ran a bounded direct inference against the installed Colibrì v2.1.0 runtime and existing Qwen3-1.7B Q4_K_M model, with the Vulkan path enabled for the process:

```powershell
$oldVulkan = $env:COLI_VULKAN
$env:COLI_VULKAN = '1'
try {
    & 'E:\AI\colibri-runtime-v2.1.0-verified\coli.cmd' chat `
      --model 'E:\AI\colibri-models\Qwen3-1.7B-Q4_K_M.colibri' `
      --ctx 2048 `
      --ngen 16 `
      --no-think `
      --stats full
}
finally {
    if ($null -eq $oldVulkan) {
        Remove-Item Env:COLI_VULKAN -ErrorAction SilentlyContinue
    } else {
        $env:COLI_VULKAN = $oldVulkan
    }
}
```

The operator supplied the following successful output:
- The chat request returned `COLIBRI_OK`; the log shows `POST /v1/chat/completions` from `127.0.0.1` with HTTP 200.
- The engine resolved to `qwen36`; the log reported a float16 KV cache of 0.11 GiB at 1,024 positions.
- Vulkan reported the prompt-chunk chain configured for up to 4,352 rows.
- The per-matrix footer reported `0 matmuls on the GPU`, 198 resident matrices / 1,050.0 MiB, with `placed int8 0, int4 0, f32 197`.
- The separate dense-chain footer reported `5 forwards, 227 frames (2973 ops, 985 matmuls, 196 tiled GEMM)`, 388.9 ms waiting for the device, 0.0 ms of routed-expert host time, and 253.6 MiB held on the device.
- The short response completed as 4 generated tokens in about 1 second, reported as 7.75 tok/s. This is a smoke result, not a stable benchmark.

### Correct interpretation of the two Vulkan counters

The pinned v2.1.0 `docs/vulkan.md` explicitly documents two distinct end-of-run metrics:
- `[VK] <engine>: N matmuls on the GPU` is the per-matrix-path counter.
- `[VK] <engine> chain: N forwards, F frames (ops, matmuls, tiled GEMM), ...` is the dense-chain execution summary.

Therefore, the per-matrix value of zero does **not** mean that the GPU did no model computation in this run. The separate chain footer proves that the qwen36 dense chain executed GPU frames, including 985 matrix operations and 196 tiled GEMMs. The run is classified as a live inference and Vulkan dense-chain execution pass.

### Remaining qualification boundary

This smoke test does not yet prove:
- whether host copies of all resident model weights were released, or the exact post-load host-RAM footprint;
- a sustained performance result beyond this very short four-token response;
- the exact model ID advertised by a separately queried `GET /v1/models` response;
- a live Cormia ModelProvider health/generation pass using that server-reported ID;
- a complete Cormia application composition / Supervisor task with durable provider selection evidence.

The successful HTTP 200 request shows a working local chat-completions request, but the exact `GET /v1/models` ID still must be captured independently before host configuration. No model ID is inferred from the directory name or this response.

**Classification:** `LIVE_DIRECT_INFERENCE_PASS / VULKAN_DENSE_CHAIN_EXECUTED / HOST_RAM_RELEASE_UNVERIFIED / API_MODEL_ID_UNVERIFIED / CORMIA_PROVIDER_E2E_PENDING`.

The earlier planning warning remains an unclosed conservative planning result; it is not evidence that the actual runtime failed. Conversely, this successful smoke does not erase the need to measure host memory and the exact device/host placement. Keep the existing provider boundary, loopback-only policy, no-fallback behavior and one-provider-per-attempt selection unchanged.


## Live Colibrì API model identity — 2026-12-19

The operator queried the running loopback server at `http://127.0.0.1:18081/v1/models`. It returned HTTP success with one advertised model:

- Exact API model ID: `qwen3-1.7b-colibri`.
- Owner: `colibri`; object: `model`.
- Capabilities advertised: `chat`, `systemone`.
- Advertised context length and maximum model length: 2,048 tokens.
- The API's `models[0].name` agrees with `data[0].id`.

This is now the only valid host-configured `modelId` for this installed server instance. It supersedes any synthetic fixture ID such as `glm-5.2-colibri` for workstation qualification. The identifier is a server-advertised name, not independent attestation of model weights or binary provenance.

The existing `createColibriModelProvider()` implementation's `health()` checks `GET /v1/models` and returns ready only when the exact configured `modelId` is in `data[].id`. Its `generate()` pins that same ID in the chat request and fails closed if a non-empty response model ID differs. The endpoint must remain `http://127.0.0.1:18081/v1` and loopback-only.

### Next live Cormia Provider gate

Run a direct Node smoke from the Cormia repository root using the real `runtime/core/colibri-model-provider.mjs`, with:
- `baseUrl=http://127.0.0.1:18081/v1`;
- `modelId=qwen3-1.7b-colibri`;
- one host-pinned local descriptor for adapter `cormia.colibri`;
- a bounded text generation request and no tools.

Acceptance requires `health.status=ready`, one completed generation, and response identity matching the same configured model ID when the server reports it. This direct Provider smoke remains distinct from the existing mocked integration test and from a complete Supervisor/Task Store composition.

**Classification:** `LIVE_DIRECT_INFERENCE_PASS / VULKAN_DENSE_CHAIN_EXECUTED / API_MODEL_ID_VERIFIED / CORMIA_PROVIDER_LIVE_HEALTH_AND_GENERATION_PENDING / SUPERVISOR_LIVE_E2E_PENDING / HOST_RAM_RELEASE_UNVERIFIED`.


## Live Cormia ModelProvider health + generation — 2026-12-19

The operator ran the real Core adapter from an isolated, clean Git worktree at source commit `cae2f13d337140bd06629c631f6977f084aaa603`, against the already-running local Colibrì server at `http://127.0.0.1:18081/v1`. No source files were changed for this smoke. The server remained host-local; no Granite fallback was involved.

The test used:
- adapter: `cormia.colibri`;
- provider instance: `provider:local:colibri-qwen3`;
- host-pinned model ID: `qwen3-1.7b-colibri`;
- generation profile: `profile:colibri-local-safe-v0.1`;
- output ceiling: 48 tokens; temperature 0.1; request timeout 120 seconds;
- task purpose: `reason`; text-only input, with no tool dispatch.

### Operator-observed result

- `health()`: `status=ready` at `2026-12-19T04:04:24.043Z`.
- `generate()`: `finishReason=completed`.
- Response identity: adapter `cormia.colibri`, instance `provider:local:colibri-qwen3`, observed model `qwen3-1.7b-colibri`.
- `providerMetadata.modelIdEvidence=server_reported`: the completion response reported a model ID matching the host-pinned ID.
- Exact output: `CORMIA_LIVE_PROVIDER_OK`.
- Provider-reported usage: 37 input tokens, 7 output tokens, 44 total tokens.
- Process exit code 0; final marker: `CORMIA_LIVE_PROVIDER_PASS`.

This is a **live direct Core ModelProvider PASS**: the actual Cormia adapter queried the running Colibrì API, passed its health check, issued a real generation request and validated the completed response against the pinned provider descriptor and request. It is not merely the existing mocked CI integration test.

### Qualification boundary

This result does **not** yet establish:
- a live host Model Task Router selection with production policy resolver and durable selection receipt;
- a Supervisor / Task Store / Application Composition Root end-to-end task;
- a real autonomous coding task, worktree write, test execution or independent result verification;
- production mandate, consent, revocation or OS resource enforcement;
- independent attestation of the Colibrì executable, loaded model weights or artifact provenance;
- actual host-RAM release or sustained throughput/quality benchmarks.

The direct smoke does not activate tools or grant new capabilities. Provider tool-call data remains inert. No automatic fallback or cloud routing was used.

**Classification:** `LIVE_DIRECT_INFERENCE_PASS / API_MODEL_ID_VERIFIED / CORMIA_CORE_MODEL_PROVIDER_LIVE_HEALTH_PASS / CORMIA_CORE_MODEL_PROVIDER_LIVE_GENERATION_PASS / MODEL_ID_SERVER_REPORTED / SUPERVISOR_LIVE_E2E_PENDING / ROUTER_DURABLE_SELECTION_PENDING / AUTONOMOUS_CODING_PENDING / MODEL_ARTIFACT_ATTESTATION_PENDING / HOST_RAM_RELEASE_UNVERIFIED`.

The isolated worktree was clean at the tested commit. The primary Cormia checkout and its unrelated local changes were not modified. PR #5 remains OPEN / DRAFT; this evidence does not merge or activate it.


## Live Colibrì Planner → Application Composition → Supervisor smoke — 2026-12-19

The operator ran a live model-planning orchestration smoke from the isolated worktree `E:\AI\Cormia-colibri-live-smoke-20261219`, with the Colibrì v2.1.0 server already running at `http://127.0.0.1:18081/v1`. The real Cormia modules used were `createColibriModelProvider`, `createLocalProjectApplicationComposition`, the shared host Model Task Composition/Gateway, `createProjectTaskStore`, `createProjectSupervisor`, the Planner, and the Resource Provider adapter.

### Live model output

The real Qwen3 model returned a JSON proposal with contract `cormia.plan-proposal/0.1` and exactly one step:
- operation: `workspace.read`;
- `relativePath=README.md`;
- empty `input` object.

The completion reported model ID `qwen3-1.7b-colibri`, `modelIdEvidence=server_reported`, and `finishReason=completed`. Usage reported 288 input tokens, 52 output tokens, 340 total.

The Planner accepted the JSON under the verified planning context's allow-list containing only `workspace.read`. The supplied Runtime fixture accepted the path and operation.

### Real orchestration code observed

- Application Composition Root constructed the fixed-provider host task composition.
- The real Colibrì ModelProvider was queried for health and generated once.
- The shared host ModelProvider Gateway / Planner path was exercised.
- The Resource Provider and lease adapter path was invoked once and released once.
- The real Project Task Store persisted the temporary test task through revision 4 with state `completed`.
- The real Supervisor started, scheduled one task, and returned one completed result with no skipped tasks and no active tasks left.
- The result verifier port was called once and returned an evidence reference; the temporary journal and lock lived under an OS temporary directory and were removed in the script's `finally` block.

Observed call counters: `modelList=1`, `generate=1`, `snapshots=1`, `acquired=1`, `released=1`, `prepared=1`, `executed=1`, `verified=1`. Final marker: `CORMIA_LIVE_SUPERVISOR_MODEL_PLANNING_PASS`; process exit code 0; `TEMPORARY_FIXTURES_REMOVED=true`.

### Explicit synthetic boundary

This is a live Colibrì planning + real Cormia orchestration-code PASS, but **not** a real workspace operation or production-complete task:
- Project Runtime `preparePlan/executePlan` was a test fixture. It validated the operation/path and returned a synthetic completed execution; it did not read `README.md` or access the actual filesystem.
- Resource Manager snapshot/admission/lease implementation was synthetic. It proves the Resource Provider adapter path and release call, not OS-level resource enforcement.
- Task routing provider, planning-context source and result-verifier implementation were controlled test fixtures. The result evidence reference is synthetic, not an independently persisted verification artifact.
- The temporary Task Store used the real Cormia module and persisted state/events locally, but it was a disposable smoke journal, not the production project store.
- This used one fixed injected ModelProvider, not the host Model Task Execution Router. It therefore does not qualify provider selection policy, durable pre-inference selection receipts, or multi-provider choice.
- No repository file was read or written, no code change was proposed/executed, and no coding test suite was run.

**Classification:** `LIVE_COLIBRI_MODEL_PLANNING_PASS / REAL_APPLICATION_COMPOSITION_PATH / REAL_SUPERVISOR_SCHEDULING_PASS / REAL_TEMPORARY_TASK_STORE_PERSISTENCE_PASS / REAL_GATEWAY_AND_PLANNER_PATH / SYNTHETIC_PROJECT_RUNTIME_EXECUTION / SYNTHETIC_RESOURCE_MANAGER / SYNTHETIC_ROUTE_AND_CONTEXT_PROVIDERS / SYNTHETIC_RESULT_VERIFIER / ROUTER_DURABLE_SELECTION_PENDING / REAL_WORKSPACE_READ_PENDING / AUTONOMOUS_CODING_PENDING / PRODUCTION_TRUST_AND_RESOURCE_ENFORCEMENT_PENDING`.

The test used only the isolated clean worktree and a disposable OS temporary directory. It did not change tracked source files or the primary Cormia checkout. PR #5 remains OPEN / DRAFT and unmerged.


## Live Colibrì Model Task Router probe — blocked by incomplete Project Runtime fixture — 2026-12-19

The operator ran the live Router probe from the isolated Cormia worktree against the local Colibrì v2.1.0 server. The result is **not a Router PASS**: provider selection and inference succeeded, but the Supervisor task ended in `recovery_required` before the synthetic Project Runtime's `executePlan()` was entered.

### Successful evidence before the block

- Router observed the one enabled/eligible binding `binding:colibri-qwen3`, descriptor adapter `cormia.colibri`, model `qwen3-1.7b-colibri`, profile `profile:colibri-local-safe-v0.1`.
- Host selection resolver ran once and selected that binding.
- Selection Evidence Writer wrote a JSON receipt to the disposable OS temp directory, fsynced it, read it back, and verified the serialized record and selected provider identity.
- Router checkpointed `checkpoint:model-selection:decision:colibri-router-live:1` before inference.
- Real Colibrì generation ran once and returned a completed JSON plan with `modelIdEvidence=server_reported`; proposed step was exactly `workspace.read` with `relativePath=README.md`.
- The real Task Store recorded the selection receipt evidence reference and both the selection and plan-ready checkpoints.
- The script removed its temporary directory at exit.

### Failure point and confirmed root cause

Observed task state: `recovery_required`, reason `PLAN_EXECUTION_REQUIRES_RECONCILIATION`. The counters show `preparePlan=1`, but `executePlan=0` and `verify=0`.

The test-local `projectRuntime.getPlanStatus()` implementation returned only:

```js
getPlanStatus() {
  return { state: "READY" };
}
```

This does not satisfy the existing `Project Runtime Registry` contract. The registry calls `getPlanStatus({taskRef, planRef})` and requires all of:
- `status.taskRef === command.taskRef`;
- `status.planDigest === command.expectedPlanDigest`;
- `status.state === "READY"`.

Because the fixture omitted `taskRef` and `planDigest`, the registry returned `REGISTRY_RUNTIME_PLAN_NOT_READY` before invoking `runtime.executePlan()`. The existing canonical Colibrì application integration test already implements the correct fixture pattern: retain the prepared plan and return its matching `taskRef` and `planDigest` from `getPlanStatus()`.

The Supervisor then conservatively recorded `recovery_required` after the verifier-gated executor saw a non-completed Runtime outcome. In this probe the Runtime execute function was not called, so no project filesystem operation occurred. The recovery state belongs to the disposable Task Store, which the script removed; it is not a pending production task.

### Corrective action

Fix only the test harness: retain the plan returned by `preparePlan()`; implement `getPlanStatus({taskRef, planRef})` to return `{taskRef, planDigest: acceptedPlan.planDigest, state: "READY"}` only when both references match, otherwise `null`. Do not modify the Project Runtime Registry, Planner, Router, Supervisor or their fail-closed checks.

Then rerun the same isolated Router probe. Acceptance still requires the live model call, receipt write/read-back before inference, Task Store links to selection receipt/checkpoint, one selected provider for the attempt, and successful completion through the test Runtime/verifier fixtures.

**Classification:** `LIVE_ROUTER_PROVIDER_DISCOVERY_PASS / LIVE_ROUTER_SELECTION_PASS_WITH_SINGLE_SYNTHETIC_CANDIDATE / SELECTION_RECEIPT_WRITE_READBACK_PASS / PRE_INFERENCE_CHECKPOINT_PASS / LIVE_COLIBRI_GENERATION_PASS / PROJECT_RUNTIME_STATUS_FIXTURE_INVALID / RUNTIME_EXECUTE_NOT_ENTERED / TASK_RECOVERY_REQUIRED_IN_DISPOSABLE_STORE / ROUTER_END_TO_END_NOT_PASSED`.

This was a harness-only issue identified from the observed call counts and the registry's existing status precondition. No Cormia source code was changed by the probe. No project file was read or written. No automatic fallback or cloud routing was used. PR #5 remains OPEN / DRAFT and unmerged.

## Live Router smoke: provider-health freshness ordering correction (2026-12-19)

The live Router smoke reached the real Colibri provider health probe but was blocked before host model selection: the observed counters were `health=1`, `resolveSelection=0`, `writeReceipt=0`, and `generate=0`. The Supervisor's Task Store recorded a blocked outcome with no evidence, so this run did not qualify Router selection.

Root cause was in `runtime/host/model-task-execution-router.mjs`: the Router captured `evaluatedAt` before invoking provider `health()`, then compared the provider's `observedAt` against that earlier timestamp. The Colibri adapter timestamps the health observation at the beginning of its HTTP model-list probe; because the HTTP response returns after the Router's earlier timestamp, the observation can appear to be from the future and be rejected as stale. The same ordering existed in the post-selection health recheck.

Correction committed on this branch:
- Commit `ad563b799a664a56343f472f65ad8c4dd3595a33`: capture the evaluation time only after the initial provider health probes have completed, then assess freshness.
- Apply the same ordering to the selected-provider confirmation probe.
- Keep the existing maximum health age, readiness requirement, selection-policy contract, durable receipt, checkpoint, and no-fallback behavior unchanged.
- Commit `13a86b0a473ca370abc15ca769eb7b71897a61a6`: add a regression test where a live-style health observation is timestamped before a delayed response; verify both initial eligibility and the second health check.

Verification at documentation update:
- Colibri push run #67: PASS; syntax and the configured transport/provider/gateway/Runtime test step completed successfully.
- Colibri pull-request run #68: the configured test step completed successfully; overall job was still finalizing.
- The local live Router smoke has **not yet been rerun against the corrected Router source**.

Remaining live-smoke boundary: the smoke still uses one synthetic Colibri candidate, a synthetic selection resolver and evidence writer, and synthetic Resource Manager, Runtime execution, and result verifier. It does not demonstrate multi-provider selection, actual repository reads/writes, production routing policy, or autonomous coding. PR #5 remains OPEN / DRAFT / UNMERGED.

## Live Router smoke: PASS con Colibrì reale e Supervisor (2026-12-19)

The corrected Router source and regression test were copied from the integration branch into the isolated smoke worktree only after verifying that the two target files were clean. Syntax validation passed, and the Router unit suite reported **19 passed, 0 failed**.

The live Router smoke then reported `CORMIA_LIVE_ROUTER_SELECTION_PASS` and `ROUTER LIVE SMOKE: PASS`. It used the real Colibrì loopback service and model `qwen3-1.7b-colibri`; the model returned a valid single-step `cormia.plan-proposal/0.1` for `workspace.read` on `README.md`. The real host Router observed three provider-health calls, invoked the synthetic selection resolver once, wrote/read back one selection receipt, ran one live generation, acquired/released one synthetic resource lease, prepared one plan, invoked the synthetic Runtime execution once, and invoked the synthetic verifier once. The Supervisor Task Store ended in `completed`, revision 5, with the selection and plan-ready checkpoint refs present. Temporary test fixtures were removed.

Important scope qualification:
- This is a genuine live Colibrì inference through Cormia's corrected Model Task Router and real Supervisor/Task Store scheduling path.
- There was only one eligible candidate (Colibrì); the resolver and receipt writer remained synthetic host ports. This does **not** prove policy-driven multi-provider selection between Colibrì and Granite.
- Resource Manager snapshot/lease, project Runtime execution, and result verification remained synthetic. The test did not read the actual repository README, write code, run project tests, or complete an autonomous coding change.
- The task's evidence refs contain the selection receipt twice: once from the selection checkpoint and again in the final Router outcome. The task is completed and the smoke's assertions passed, but the duplicate reference should be reviewed separately for journal evidence normalization/idempotency; no journal behavior was changed as part of this smoke.
- No changes were made to the primary Cormia worktree, `main`, IMMORTAL, PRE-RICH, Arb Agent, V3, Reveal semantics, or the 500× rule. PR #5 remains OPEN / DRAFT / UNMERGED.

## Host preflight for live multi-provider qualification — 2026-12-19

A read-only endpoint check was run on the Windows workstation after the successful live Colibri Router smoke.

Observed:
- Colibri at `http://127.0.0.1:18081/v1/models`: reachable; advertised model ID `qwen3-1.7b-colibri`.
- Granite at `http://127.0.0.1:18080/v1/models`: not reachable; the TCP connection was refused/unavailable at that endpoint. This proves only that the expected endpoint was not listening/reachable at check time; it does not prove that the Granite model/runtime is absent or uninstalled.
- Host RAM free: 3.97 GB.
- NVIDIA GeForce RTX 3050: 8192 MiB total VRAM, 4406 MiB used, 3637 MiB free at the time of the snapshot.

Classification: `COLIBRI_ENDPOINT_REACHABLE / GRANITE_EXPECTED_ENDPOINT_NOT_REACHABLE / MULTI_PROVIDER_LIVE_QUALIFICATION_BLOCKED`.

No model server was started, stopped or restarted. No inference was run against Granite. The next step is a read-only process/listening-port/configuration check to identify whether the existing Granite server is stopped or bound to a different endpoint, then a separate resource-feasibility review before any operator-authorized start. The successful Colibri Router smoke remains qualified only as a single-candidate live Router run; no multi-provider selection is claimed.

### Evidence reference repetition clarification — 2026-12-19

The repeated `evidence:model-selection:colibri-router-live` value in the final Task Store projection is the same selection receipt linked at two lifecycle points: first on the pre-inference selection checkpoint, then again in the Router's normalized terminal task outcome. The Router writes the receipt only once (`writeReceipt=1`); the Task Store aggregates evidence references from checkpoint and completion events. This matches the current Router behavior of checkpointing selection before inference and appending the selection receipt to the final executor outcome. It is not evidence of a second receipt write or a duplicate inference. The smoke remains PASS; no global evidence deduplication change is proposed by this observation.
