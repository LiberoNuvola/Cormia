# Cormia Local Manager for Windows

- **Status:** provisional development package — **INSTALLATION ON HOLD** pending a complete read-only inventory of the existing the existing host workspace root host
- **Target:** Windows 10/11, Windows PowerShell 5.1 or later
- **Repository:** LiberoNuvola/Cormia
- **Managed branch:** work/exp-generalization-crosswalk
- **Required:** Git for Windows and Node.js 22+
- **Optional:** Docker Desktop, Granite/llama.cpp and Colibrì (diagnostic-only)

## Purpose

This package is intended to give the Windows host one persistent Cormia source checkout and a small GUI to update it from GitHub, inspect local dependencies and run the existing Core test suite. It is not approved for installation until the current host inventory has been reviewed.

The source of truth is the Git repository. The local manager does **not** create versioned ZIP folders, download model weights, install a second copy of Node, or change the existing IMMORTAL Agent, Granite, Colibrì, Control Room or Dagu configuration.

Cormia's current Supervisor is an in-process component, not a Windows service. This package deliberately does not pretend otherwise: it installs the developer/runtime source workspace and its safe maintenance tools, not an unattended autonomous production daemon.

## Read-only inventory of an existing Windows host

This is the next step and does **not** install Cormia. It can be run as one standalone PowerShell file without cloning or downloading a ZIP:

    $audit = Join-Path $env:TEMP "Invoke-Cormia-HostInventory.ps1"
    Invoke-WebRequest "https://raw.githubusercontent.com/LiberoNuvola/Cormia/work/exp-generalization-crosswalk/tools/local-windows/Invoke-Cormia-HostInventory.ps1" -OutFile $audit
    powershell -NoProfile -ExecutionPolicy Bypass -File $audit

The script opens a folder picker. Select the existing AI workspace root (for this machine, the folder currently known as E:\AI).

It records:
- root folders/files and a bounded directory map;
- Git repositories discovered below the selected root, including origin (credentials redacted), branch, HEAD, last commit, upstream, dirty-file names and registered worktrees;
- selected developer tool versions;
- process names, PIDs and executable paths (not full command lines);
- matching Windows services and scheduled tasks;
- selected TCP listeners;
- Docker context and, only when it resolves to a recognized local endpoint, containers, image digests and volumes;
- model artifacts (GGUF/Colibrì/Safetensors/ONNX) found below directories whose names indicate model/cache/runtime;
- current memory, GPU and disk metadata.

It does **not** read configuration-file contents, environment variables, process command lines, API keys or credentials. It does not fetch Git, modify repositories, create worktrees, start/stop services, launch models or start/stop containers. Docker inspection is read-only and bounded by a timeout.

The JSON is saved outside the selected workspace under:

`%LOCALAPPDATA%\Cormia\inventory\host-inventory-YYYYMMDD-HHMMSS.json`

The scan is deliberately depth/count bounded and skips recursive traversal of folders such as `.git`, `node_modules`, model cache roots and runtime data folders (model artifacts are searched separately in model/cache-named roots). Its JSON includes the scan limits and skipped-folder policy; it is an inventory aid, not a byte-for-byte backup. Review and redact the private JSON before sharing it.

**Do not run the installer as part of this audit.** First compare the resulting Git/worktree map with the historical inventory and decide which existing checkout and local components should be reused.

## Install — currently blocked pending host inventory

**Do not run the installer yet.** The existing Windows layout has not been exhaustively inventoried or reconciled with the local checkouts, prototypes, model caches, services and workspaces already present under the existing host workspace root.

The current installer now fails closed unless the explicit `-HostInventoryReviewed` switch is supplied. That switch is a deliberate release gate, not a substitute for actually reviewing the inventory. No local install, clone, worktree creation, Git fetch or service action should occur before the host inventory and reuse plan are confirmed.

After that review, the intended invocation will be:

    powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\local-windows\Install-Cormia.ps1 -HostInventoryReviewed

The installer does not require Administrator privileges.

### One repository, protected main

If the selected local clone is already on **work/exp-generalization-crosswalk**, that clean checkout is reused.

If the primary clone is on another branch (for example **main**), the installer does not switch it. It creates one linked Git worktree for **work/exp-generalization-crosswalk** under **%LOCALAPPDATA%\Cormia\worktrees\**. This is a worktree linked to the same Git object database, not another full clone or ZIP copy.

If the chosen folder is non-empty and is not the expected repository, installation stops rather than overwriting it.

The installer fetches the remote development branch and applies only a fast-forward update. Dirty worktrees are not stashed, reset or overwritten.

## Use Cormia Manager

Launch **Cormia Manager** from the Desktop, or run **Start-Cormia-Manager.cmd** from the local worktree.

| Action | Behavior |
|---|---|
| **Aggiorna da GitHub** | Fetches the existing development branch and fast-forward merges it only when the working tree is clean |
| **Diagnostica locale** | Read-only checks for Git, Node, Docker, the local Git checkout and selected loopback ports; saves a private JSON inventory under %LOCALAPPDATA%\Cormia\inventory\ |
| **Test Core** | Runs node --test against the existing runtime/core/*.test.mjs files and saves a log under %LOCALAPPDATA%\Cormia\logs\ |
| **Apri worktree** | Opens the managed working tree in Explorer |
| **Apri inventario** | Opens the private folder containing diagnostic JSON snapshots |
| **GitHub / Notion** | Opens the remote development branch or the Cormia Control Center |

The GUI starts each maintenance script without elevated privileges. It does not expose a general-purpose shell or arbitrary command editor.

## Update model — no ZIPs

ChatGPT or a maintainer can update files directly in the GitHub working branch. On the PC, click **Aggiorna da GitHub** to fetch those commits into the same local worktree.

The updater:
- accepts only the configured Cormia repository and development branch;
- refuses to run on a different branch;
- refuses if local tracked or untracked changes are present;
- uses git merge --ff-only;
- never runs reset --hard, clean, stash, force checkout or rebase;
- never changes main or merges a pull request.

If the worktree is dirty or has diverged, the update stops and preserves local work. Reconcile it deliberately before trying again.

## Private local state

The manager stores only its local configuration, logs and diagnostic snapshots under:

**%LOCALAPPDATA%\Cormia\**

Typical files:
- **config.json** — repository/worktree paths and selected branch;
- **inventory\snapshot-*.json** — dated local machine observations;
- **logs\** — update, doctor and test output.

These files are outside the Git repository and must not be committed. Do not put credentials, API keys, wallet material or private model prompts in them.

The diagnostic script records host name, versions, local endpoint reachability, listening-port process IDs where available, and local/remote Git revisions. Review/redact the JSON before sharing it.

## Safety and integration limits

- No service is installed, started, stopped or restarted.
- No model server is started; Granite and Colibrì are never loaded together by this package.
- The model endpoint checks are GET-only; no inference is requested by Doctor.
- Docker is inspected but never started or modified.
- No environment variables, API keys, wallet keys, Git credentials or MCP credentials are copied into Cormia.
- The manager does not run IMMORTAL Evolution, apply changes to the legacy Agent, execute wallet/Cardano actions or alter IMMORTAL Plutus V3, Reveal semantics or the 500× payout multiplier.
- A passing Core test suite is repository test evidence, not proof of live Windows autonomous execution.
- A diagnostic snapshot is evidence of the time it ran; it does not guarantee a service remains available later.

## Manual commands

Run from the repository root:

    powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\local-windows\Install-Cormia.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\local-windows\Update-Cormia.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\local-windows\Invoke-Cormia-Doctor.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\local-windows\Invoke-Cormia-CoreTests.ps1

## Future direction

This package is intentionally the first local-management layer. Later increments can add:
- a proper Cormia Core host API and process lifecycle;
- a real Model Gateway and Context & Token Manager;
- trusted mandate/consent/revocation providers;
- task/attempt and evidence inspection in the UI;
- real Windows Resource Manager and execution-profile integration.

Those capabilities must be wired to the existing Core contracts and proven end-to-end before being exposed as operational UI actions.