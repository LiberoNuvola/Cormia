$ErrorActionPreference = "Stop"
$ConfigPath = Join-Path $env:LOCALAPPDATA "Cormia\config.json"
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Configurazione Cormia assente. Esegui prima Install-Cormia.ps1."
}
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$worktree = [string]$config.workingTreeRoot
$expectedBranch = [string]$config.branch

if (-not (Test-Path -LiteralPath (Join-Path $worktree "runtime\core"))) {
    throw "Cartella runtime/core non trovata nel worktree configurato."
}
$branchNow = (& git -C $worktree branch --show-current 2>&1)
if ($LASTEXITCODE -ne 0 -or ([string]$branchNow).Trim() -ne $expectedBranch) {
    throw "Il worktree non è sul ramo operativo configurato. Test interrotti."
}
$status = @(& git -C $worktree status --porcelain 2>&1)
if ($LASTEXITCODE -ne 0) { throw "Impossibile verificare lo stato Git." }
if (($status -join "").Trim().Length -gt 0) {
    Write-Warning "Il worktree contiene modifiche locali. I test le leggeranno ma non modificheranno i sorgenti."
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js non è disponibile nel PATH." }
$nodeVersion = (& node --version 2>&1 | Select-Object -First 1)
if ($nodeVersion -notmatch "^v(\d+)\.") { throw "Versione Node.js non riconosciuta." }
if ([int]$Matches[1] -lt 22) { throw "Node.js 22 o superiore è richiesto; rilevato $nodeVersion." }

$testFiles = @(Get-ChildItem -LiteralPath (Join-Path $worktree "runtime\core") -Filter "*.test.mjs" -File)
if ($testFiles.Count -eq 0) { throw "Nessun test runtime/core/*.test.mjs trovato." }

$logDir = Join-Path $env:LOCALAPPDATA "Cormia\logs"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$logPath = Join-Path $logDir "core-tests-latest.log"

Write-Host "[Cormia] Node: $nodeVersion"
Write-Host "[Cormia] Test Core: $($testFiles.Count) file"
Write-Host "[Cormia] Branch: $expectedBranch"
Write-Host "[Cormia] HEAD: $((& git -C $worktree rev-parse HEAD).Trim())"
Write-Host ""

$testArgs = @("--test") + @($testFiles | ForEach-Object { $_.FullName })
Push-Location $worktree
try {
    & node @testArgs 2>&1 | Tee-Object -FilePath $logPath
    $testExit = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($testExit -ne 0) {
    throw "La suite Core è fallita (exit code $testExit). Log: $logPath"
}
Write-Host ""
Write-Host "[Cormia] Suite Core completata. Log: $logPath"
