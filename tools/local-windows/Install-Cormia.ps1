[CmdletBinding()]
param(
    [string]$RepositoryRoot,
    [switch]$SkipDesktopShortcut,
    [switch]$HostInventoryReviewed
)

$ErrorActionPreference = "Stop"

# Safety hold: do not create or update a local checkout until the actual
# existing Windows host layout has been inventoried and the reuse/worktree plan reviewed.
if (-not $HostInventoryReviewed) {
    throw "INSTALLATION ON HOLD: first complete and review the read-only existing Windows host inventory. No local files or Git references have been changed."
}
$RepositoryUrl = "https://github.com/LiberoNuvola/Cormia.git"
$RepositoryName = "LiberoNuvola/Cormia"
$DevelopmentBranch = "work/exp-generalization-crosswalk"
$StateRoot = Join-Path $env:LOCALAPPDATA "Cormia"
$ConfigPath = Join-Path $StateRoot "config.json"

function Write-Info([string]$Message) { Write-Host "[Cormia] $Message" -ForegroundColor Cyan }
function Stop-Install([string]$Message) { throw $Message }

function Invoke-Git {
    param([string]$At, [string[]]$GitArgs)
    $result = & git -C $At @GitArgs 2>&1
    if ($LASTEXITCODE -ne 0) {
        Stop-Install ("git " + ($GitArgs -join " ") + " failed: " + ($result -join [Environment]::NewLine))
    }
    return @($result | ForEach-Object { "$_" })
}

function Get-GitRoot([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return $null }
    $result = & git -C $Path rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return ([string]$result).Trim()
}

function Normalize-Remote([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return "" }
    $normalized = $Value.Trim()
    if ($normalized -match "^git@github\.com:(.+)$") {
        $normalized = "https://github.com/" + $Matches[1]
    } elseif ($normalized -match "^ssh://git@github\.com/(.+)$") {
        $normalized = "https://github.com/" + $Matches[1]
    }
    return $normalized.TrimEnd("/").Replace(".git", "").ToLowerInvariant()
}

function Select-RepositoryRoot {
    if (-not [string]::IsNullOrWhiteSpace($RepositoryRoot)) {
        return [IO.Path]::GetFullPath($RepositoryRoot)
    }

    $scriptRepo = Get-GitRoot $PSScriptRoot
    if ($scriptRepo) {
        Write-Info "Repository rilevato dal percorso dello script: $scriptRepo"
        return $scriptRepo
    }

    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = "Seleziona la cartella Cormia esistente oppure la cartella in cui installare un'unica copia Git."
    $dialog.ShowNewFolderButton = $true
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
        Stop-Install "Installazione annullata dall'utente."
    }
    return [IO.Path]::GetFullPath($dialog.SelectedPath)
}

function Resolve-TargetRoot([string]$SelectedPath) {
    $selectedRepo = Get-GitRoot $SelectedPath
    if ($selectedRepo) { return $selectedRepo }

    $child = Join-Path $SelectedPath "Cormia"
    $childRepo = Get-GitRoot $child
    if ($childRepo) { return $childRepo }

    if (Test-Path -LiteralPath $SelectedPath -PathType Container) {
        $matchingRepos = @()
        foreach ($candidate in @(Get-ChildItem -LiteralPath $SelectedPath -Directory -Force -ErrorAction Stop)) {
            $candidateRoot = Get-GitRoot $candidate.FullName
            if ($candidateRoot) {
                $candidateRemote = & git -C $candidateRoot config --get remote.origin.url 2>$null
                if ($LASTEXITCODE -eq 0 -and (Normalize-Remote ([string]$candidateRemote)) -eq (Normalize-Remote $RepositoryUrl)) {
                    $matchingRepos += $candidateRoot
                }
            }
        }
        if ($matchingRepos.Count -eq 1) {
            Write-Info "Trovato un checkout Cormia esistente nella cartella selezionata: $($matchingRepos[0])"
            return $matchingRepos[0]
        }
        if ($matchingRepos.Count -gt 1) {
            Stop-Install "Trovati più checkout Cormia. Rilancia specificando -RepositoryRoot con il percorso esatto."
        }

        $items = @(Get-ChildItem -LiteralPath $SelectedPath -Force -ErrorAction Stop)
        if ($items.Count -eq 0) { return $SelectedPath }
    }

    if ([IO.Path]::GetFileName($SelectedPath.TrimEnd("\","/")) -ieq "Cormia") {
        return $SelectedPath
    }
    return $child
}

function Get-WorktreeForBranch([string]$RepoRoot, [string]$BranchName) {
    $lines = Invoke-Git -At $RepoRoot -GitArgs @("worktree", "list", "--porcelain")
    $currentPath = $null
    foreach ($line in $lines) {
        if ($line.StartsWith("worktree ")) {
            $currentPath = $line.Substring(9).Trim()
        } elseif ($line -eq ("branch refs/heads/" + $BranchName)) {
            return $currentPath
        }
    }
    return $null
}

function Assert-Clean([string]$Path) {
    $status = Invoke-Git -At $Path -GitArgs @("status", "--porcelain")
    if (($status -join "").Trim().Length -gt 0) {
        Stop-Install "Il worktree contiene modifiche locali o file non tracciati. Non modifico né sovrascrivo il lavoro esistente. Percorso: $Path"
    }
}

$gitCommand = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCommand) { Stop-Install "Git for Windows non è installato o non è nel PATH. Installa Git e rilancia questo script." }

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) { Stop-Install "Node.js non è installato o non è nel PATH. Cormia Core richiede Node.js 22 o superiore." }
$nodeVersionText = (& node --version 2>$null | Select-Object -First 1)
if ($nodeVersionText -notmatch "^v(\d+)\.") { Stop-Install "Impossibile rilevare la versione di Node.js." }
if ([int]$Matches[1] -lt 22) { Stop-Install "Node.js 22 o superiore è richiesto. Versione rilevata: $nodeVersionText" }

$selected = Select-RepositoryRoot
$repoRoot = Resolve-TargetRoot $selected
$repoParent = Split-Path -Parent $repoRoot
if (-not (Test-Path -LiteralPath $repoParent -PathType Container)) {
    New-Item -ItemType Directory -Path $repoParent -Force | Out-Null
}

if (-not (Test-Path -LiteralPath $repoRoot)) {
    Write-Info "Clono $RepositoryName sul ramo operativo $DevelopmentBranch..."
    & git clone --depth 1 --single-branch --branch $DevelopmentBranch $RepositoryUrl $repoRoot
    if ($LASTEXITCODE -ne 0) { Stop-Install "Clone Git non riuscito. Nessun archivio ZIP è stato creato." }
} else {
    $actualRoot = Get-GitRoot $repoRoot
    if (-not $actualRoot) {
        $contents = @(Get-ChildItem -LiteralPath $repoRoot -Force -ErrorAction Stop)
        if ($contents.Count -gt 0) {
            Stop-Install "La cartella di destinazione esiste e non è vuota, ma non è un repository Git. Non la modifico: $repoRoot"
        }
        Write-Info "Clono il repository nella cartella vuota selezionata..."
        & git clone --depth 1 --single-branch --branch $DevelopmentBranch $RepositoryUrl $repoRoot
        if ($LASTEXITCODE -ne 0) { Stop-Install "Clone Git non riuscito." }
    } else {
        $remote = (Invoke-Git -At $repoRoot -GitArgs @("config", "--get", "remote.origin.url") | Select-Object -First 1)
        if ((Normalize-Remote $remote) -ne (Normalize-Remote $RepositoryUrl)) {
            Stop-Install "La cartella selezionata appartiene a un repository diverso. Origin rilevato: $remote"
        }
    }
}

$repoRoot = Get-GitRoot $repoRoot
if (-not $repoRoot) { Stop-Install "Il repository non risulta valido dopo il clone." }

Write-Info "Aggiorno solo i riferimenti Git remoti..."
Invoke-Git -At $repoRoot -GitArgs @("fetch", "--prune", "origin", ("+refs/heads/" + $DevelopmentBranch + ":refs/remotes/origin/" + $DevelopmentBranch)) | Out-Null

$currentBranch = (Invoke-Git -At $repoRoot -GitArgs @("branch", "--show-current") | Select-Object -First 1).Trim()
$workingRoot = $null

if ($currentBranch -eq $DevelopmentBranch) {
    $workingRoot = $repoRoot
} else {
    $workingRoot = Get-WorktreeForBranch -RepoRoot $repoRoot -BranchName $DevelopmentBranch
    if (-not $workingRoot) {
        $workingRoot = Join-Path $StateRoot ("worktrees\" + ($DevelopmentBranch.Replace("/","-")))
        if (Test-Path -LiteralPath $workingRoot) {
            Stop-Install "Il percorso previsto per il worktree esiste ma non è registrato nel repository Git. Verifica manuale richiesta: $workingRoot"
        }

        $branchExists = $true
        & git -C $repoRoot show-ref --verify --quiet ("refs/heads/" + $DevelopmentBranch)
        if ($LASTEXITCODE -ne 0) { $branchExists = $false }

        New-Item -ItemType Directory -Path (Split-Path -Parent $workingRoot) -Force | Out-Null
        if ($branchExists) {
            Invoke-Git -At $repoRoot -GitArgs @("worktree", "add", $workingRoot, $DevelopmentBranch) | Out-Null
        } else {
            Invoke-Git -At $repoRoot -GitArgs @("worktree", "add", "-b", $DevelopmentBranch, $workingRoot, ("origin/" + $DevelopmentBranch)) | Out-Null
        }
    }
}

$worktreeRoot = Get-GitRoot $workingRoot
if (-not $worktreeRoot) { Stop-Install "Il worktree operativo non è valido: $workingRoot" }
$branchNow = (Invoke-Git -At $worktreeRoot -GitArgs @("branch", "--show-current") | Select-Object -First 1).Trim()
if ($branchNow -ne $DevelopmentBranch) { Stop-Install "Il worktree risolve il ramo inatteso '$branchNow'." }

Assert-Clean $worktreeRoot
Invoke-Git -At $worktreeRoot -GitArgs @("branch", "--set-upstream-to", ("origin/" + $DevelopmentBranch), $DevelopmentBranch) | Out-Null
Invoke-Git -At $worktreeRoot -GitArgs @("merge", "--ff-only", ("origin/" + $DevelopmentBranch)) | Out-Null

$head = (Invoke-Git -At $worktreeRoot -GitArgs @("rev-parse", "HEAD") | Select-Object -First 1).Trim()
$remote = (Invoke-Git -At $repoRoot -GitArgs @("config", "--get", "remote.origin.url") | Select-Object -First 1).Trim()

New-Item -ItemType Directory -Path $StateRoot -Force | Out-Null
$config = [ordered]@{
    schemaVersion = "1.0"
    repository = $RepositoryName
    remoteUrl = $remote
    branch = $DevelopmentBranch
    repositoryRoot = $repoRoot
    workingTreeRoot = $worktreeRoot
    configuredAt = (Get-Date).ToString("o")
    updater = "fast-forward-only"
}
$config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ConfigPath -Encoding UTF8

if (-not $SkipDesktopShortcut) {
    try {
        $launcher = Join-Path $worktreeRoot "tools\local-windows\Start-Cormia-Manager.cmd"
        if (Test-Path -LiteralPath $launcher) {
            $desktop = [Environment]::GetFolderPath("Desktop")
            $shortcutPath = Join-Path $desktop "Cormia Manager.lnk"
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($shortcutPath)
            $shortcut.TargetPath = $launcher
            $shortcut.WorkingDirectory = $worktreeRoot
            $shortcut.Description = "Cormia local repository manager"
            $shortcut.Save()
            Write-Info "Collegamento desktop creato: $shortcutPath"
        }
    } catch {
        Write-Warning ("Collegamento desktop non creato: " + $_.Exception.Message)
    }
}

Write-Host ""
Write-Info "Installazione di sviluppo completata."
Write-Host "Repository principale : $repoRoot"
Write-Host "Worktree operativo   : $worktreeRoot"
Write-Host "Ramo                 : $DevelopmentBranch"
Write-Host "HEAD                 : $head"
Write-Host "Configurazione locale: $ConfigPath"
Write-Host ""
Write-Host "Nessun servizio, modello, container o processo è stato avviato o arrestato."
Write-Host "Apri Cormia Manager dal Desktop oppure esegui Start-Cormia-Manager.cmd."
