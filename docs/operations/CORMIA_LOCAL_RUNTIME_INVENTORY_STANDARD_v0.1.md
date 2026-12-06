# Cormia Local Runtime Inventory Standard v0.1

- **Date:** 2026-12-06
- **Status:** operational documentation standard
- **Purpose:** maintain a reliable, time-stamped record of what is actually installed, running, integrated and verified on a Cormia host
- **Privacy:** host-specific paths, machine identifiers, model hashes and local endpoints belong in a private operational record, not in this public repository

## 1. Why this inventory exists

A local component can exist in several different states. A model file may be installed while its server is stopped. An API may respond while Cormia does not route any task to it. An adapter may pass mocked tests while never having contacted the real local runtime.

The inventory must preserve these distinctions. A component must never be reported as "integrated", "available" or "end-to-end verified" merely because its files exist.

## 2. Required record fields

Every component observation should record:

| Field | Meaning |
|---|---|
| `hostAlias` | Human-readable host alias; avoid publishing machine identifiers |
| `componentId` | Stable component name (for example `granite-server`, `colibri-runtime`, `cormia-core`) |
| `category` | Runtime, model, adapter, service, repository, container, resource manager, evidence store or UI |
| `version` | Observed version, or `unknown` |
| `installPath` | Exact local path in the private inventory only |
| `artifactDigest` | SHA-256 or immutable image digest when applicable |
| `endpoint` | Exact local endpoint, plus the endpoint's purpose |
| `processState` | Process/service state at the observation time |
| `integrationState` | Whether the component is wired into the intended Cormia path |
| `verificationState` | Strongest state supported by evidence |
| `observedAt` | Timestamp with timezone |
| `evidenceRef` | Log, command output, test receipt, screenshot or artifact reference |
| `limitations` | What the observation does not establish |
| `ownerOrBoundary` | Host owner, Cormia Core, project adapter or external runtime responsibility |

Do not store API keys, passwords, bearer tokens, private keys, wallet material or raw credentials.

## 3. Controlled verification states

Use exactly one highest-supported state per observation.

| State | Definition | Minimum evidence |
|---|---|---|
| `LIVE_VERIFIED` | Component is running now and its intended health endpoint/operation responds | Dated process/service observation plus successful health probe; for an inference provider, also one real inference |
| `PRESENT_VERIFIED` | Artifact or installation is present, and its identity is checked | Exact path plus version and/or digest |
| `INSTALLED_NOT_LIVE` | Installation is verified but no live service/inference has been established | Path/version/digest observation and explicit process/API result |
| `INTEGRATED_NOT_E2E` | Adapter is wired into the intended Cormia composition, but the complete host task path is not yet proven | Source/config binding and an integration test or trace; state remaining host gaps |
| `E2E_VERIFIED` | The declared complete task path ran on the real host | Run/task/attempt IDs, exact source and artifact digests, real operation receipts, real tests, independent verification and final outcome |
| `EXPECTED_ONLY` | A path, endpoint or configuration is expected from documentation but has not been observed | Source document or configuration reference only |
| `HISTORICAL` | Observation is from an earlier date and has not been refreshed | Original dated evidence; explicitly mark it stale |
| `UNKNOWN` | Evidence is absent, ambiguous or insufficient | Explain the missing evidence |
| `BLOCKED` | A safe verification could not proceed due to a stated dependency or policy | Exact blocker and preserved evidence |

A status may be lowered when new evidence contradicts an earlier observation. Never upgrade a status by inference.

## 4. Independent dimensions

For each component, record these dimensions separately where relevant:

1. **Installed:** binary/model/repository/container image exists at the recorded location.
2. **Running:** process/service exists now.
3. **Healthy:** an intended local health check succeeds.
4. **Callable:** a real intended operation succeeds (for a model, a real inference).
5. **Registered:** Cormia host configuration/registry includes the component.
6. **Integrated:** a real Cormia Runtime path invokes it through the declared interface.
7. **Verified end-to-end:** a real task completes through the declared path with evidence and independent verification.

A value in one dimension does not imply any later dimension.

## 5. Repository and local checkout observations

For every Git working copy, record:
- repository identity and remote URL;
- local clone root (private inventory only);
- branch and exact HEAD SHA;
- upstream tracking branch and divergence;
- clean/dirty state and untracked files;
- worktree list and each worktree's branch/HEAD;
- last successful fetch time;
- local changes intentionally not present on GitHub.

For a remote GitHub observation, separately record the repository, branch and remote SHA. Do not claim that a local checkout matches a remote branch until the local HEAD has been read and compared.

## 6. Model/provider observations

For each model provider, record:
- runtime/version and model artifact path/digest;
- context configuration and quantization;
- model ID returned by the real provider;
- endpoint and listening process;
- health response;
- one minimal real inference receipt;
- Cormia provider registration and Model Gateway route;
- whether another model was loaded at the same time;
- measured memory/VRAM and Resource Manager decision;
- fallback behavior, explicitly tested as disabled or allowed by policy.

A mocked HTTP server proves adapter contract behavior, not local-model inference. A successful `doctor` check proves installation/configuration conditions covered by that check, not that the server is running.

## 7. Container, test runner and Resource Manager observations

Record separately:
- Docker Desktop/Engine/Compose versions and daemon health;
- exact image name and immutable digest;
- whether the image was already present and whether pulling was disabled;
- network, filesystem, user, capabilities, CPU, memory, PID and timeout limits;
- whether a real container was launched or a fake runner was used;
- task-bound lease ID, provider, TTL, revocation and release receipts;
- actual OS-level enforcement observed on Windows;
- Resource Manager telemetry and the exact threshold/decision returned.

A fake Docker CLI, synthetic Resource Provider or in-memory lease must be labelled as such. It cannot prove the real host enforcement path.

## 8. Evidence quality and freshness

- Every observation carries an ISO 8601 timestamp with timezone.
- Preserve the original output or a digest-addressed evidence artifact.
- Record the command/UI action used, but redact all secrets before persistence.
- A historical observation remains historical until the same behavior is checked again.
- Recheck running services after reboot, configuration changes, model/runtime updates or process restarts.
- Before a real integration test, refresh all components in its dependency path in the same session.
- Do not silently overwrite an earlier observation; append a new dated observation and mark the previous one superseded where appropriate.

## 9. Where information is stored

- **Public Git repository:** this standard, architecture contracts, non-sensitive component maps, source references and test methodology.
- **Private Notion operational inventory:** real host alias, local paths, endpoints, model and image digests, observed process IDs, version details, dated status and evidence links.
- **Local evidence directory:** raw diagnostic outputs and receipts, with stable IDs/digests referenced from Notion.
- **Project-specific evidence stores:** task/attempt receipts and artifacts. Do not mix private host inventory with project task evidence.

The private inventory is the source of truth for the machine's observed state. GitHub is the source of truth for committed source state. Neither substitutes for the other.

## 10. Cormia-specific minimum gates

Before declaring a local autonomous Cormia task ready:
- the selected local model is `LIVE_VERIFIED` with one real inference;
- the provider is registered and routed through the Model Gateway;
- the Project Registry and real trust providers resolve one project and mandate;
- the Supervisor and Task Store use real durable state;
- the Broker enforces a real task authority;
- the worker uses a real isolated task worktree;
- the test runner uses the exact pinned image digest and real host isolation;
- the Resource Manager admits and releases the actual lease;
- the independent verifier checks the final tree and test evidence;
- the full run has a complete evidence packet and no unresolved mismatch.

Until then, label the system as a set of installed tools, adapters or partial integrations — not an autonomous production Runtime.
