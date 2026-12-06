$ErrorActionPreference = "Stop"
$ConfigPath = Join-Path $env:LOCALAPPDATA "Cormia\config.json"
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Configurazione Cormia assente. Esegui prima Install-Cormia.ps1."
}

$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$worktree = [string]$config.workingTreeRoot
$repoRoot = [string]$config.repositoryRoot
$branch = [string]$config.branch
$expectedBranch = "work/exp-generalization-crosswalk"
$expectedRemote = "https://github.com/LiberoNuvola/Cormia.git"

function Normalize-Remote([string]$Value) {
    $normalized = $Value.Trim()
    if ($normalized -match "^git@github\.com:(.+)$") {
        $normalized = "https://github.com/" + $Matches[1]
    } elseif ($normalized -match "^ssh://git@github\.com/(.+)$") {
        $normalized = "https://github.com/" + $Matches[1]
    }
    return $normalized.TrimEnd("/").Replace(".git", "").ToLowerInvariant()
}

if ($config.repository -ne "LiberoNuvola/Cormia" -or $branch -ne $expectedBranch) {
    throw "Configurazione repository/branch inattesa. Aggiornamento interrotto."
}
if (-not (Test-Path -LiteralPath $repoRoot) -or -not (Test-Path -LiteralPath $worktree)) {
    throw "Repository o worktree non trovato. Nessun percorso viene ricreato automaticamente."
}

$remote = (& git -C $repoRoot config --get remote.origin.url 2>&1 | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or (Normalize-Remote ([string]$remote)) -ne (Normalize-Remote $expectedRemote)) {
    throw "Origin Git non corrisponde al repository Cormia atteso."
}

$actualRoot = (& git -C $worktree rev-parse --show-toplevel 2>&1)
if ($LASTEXITCODE -ne 0 -or ([string]$actualRoot).Trim() -ne ([string]$worktree).TrimEnd("\")) {
    throw "La cartella configurata non è il worktree atteso."
}

$currentBranch = (& git -C $worktree branch --show-current 2>&1)
if ($LASTEXITCODE -ne 0 -or ([string]$currentBranch).Trim() -ne $expectedBranch) {
    throw "Il worktree non è sul ramo operativo atteso. Nessuno switch automatico viene eseguito."
}

$status = @(& git -C $worktree status --porcelain 2>&1)
if ($LASTEXITCODE -ne 0) { throw "Impossibile leggere lo stato Git." }
if (($status -join "").Trim().Length -gt 0) {
    throw "Aggiornamento rifiutato: il worktree contiene modifiche locali o file non tracciati. Non eseguo stash, reset o overwrite."
}

Write-Host "[Cormia] Fetch del ramo remoto..."
& git -C $repoRoot fetch origin ("+refs/heads/" + $expectedBranch + ":refs/remotes/origin/" + $expectedBranch)
if ($LASTEXITCODE -ne 0) { throw "Fetch fallito." }

Write-Host "[Cormia] Aggiornamento fast-forward-only..."
& git -C $worktree merge --ff-only ("origin/" + $expectedBranch)
if ($LASTEXITCODE -ne 0) {
    throw "Fast-forward impossibile. Il worktree non è stato resettato; serve una riconciliazione manuale."
}

$head = (& git -C $worktree rev-parse HEAD).Trim()
$remoteHead = (& git -C $repoRoot rev-parse ("origin/" + $expectedBranch)).Trim()
if ($LASTEXITCODE -ne 0 -or $head -ne $remoteHead) {
    throw "Verifica finale HEAD fallita. HEAD locale e remoto non coincidono."
}

Write-Host "[Cormia] Aggiornamento completato."
Write-Host "Branch: $expectedBranch"
Write-Host "HEAD  : $head"
Write-Host "Nessun file locale modificato dall'utente è stato sovrascritto."
