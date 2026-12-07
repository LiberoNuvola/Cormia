# Isolated Windows preflight for the Cormia Agent v1 filesystem reader.
# This script never accepts or opens a real Agent root. Tests create temporary fixtures.
$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
    throw "This preflight must run on Windows."
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$nativeDir = Join-Path $repoRoot "runtime/core/native/windows-path-security-verifier"
$nativeTest = Join-Path $repoRoot "runtime/core/windows-agent-v1-path-security-verifier.test.mjs"
$readerTest = Join-Path $repoRoot "runtime/core/immortal-agent-v1-filesystem-snapshot-reader.test.mjs"

foreach ($required in @(
    (Join-Path $nativeDir "binding.gyp"),
    (Join-Path $nativeDir "windows_path_security_verifier.cc"),
    $nativeTest,
    $readerTest
)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Required Cormia preflight source is missing: $required"
    }
}

$node = Get-Command node -ErrorAction Stop
$npm = Get-Command npm -ErrorAction Stop
Write-Host "Cormia isolated Windows Agent v1 preflight"
Write-Host ("Node: " + (& $node.Source --version))
Write-Host ("npm: " + (& $npm.Source --version))
Write-Host "Scope: temporary fixtures only; no live Agent path is accepted or opened."

$nodeGyp = Get-Command node-gyp -ErrorAction SilentlyContinue
Push-Location $nativeDir
try {
    if ($nodeGyp) {
        & $nodeGyp.Source rebuild
    }
    else {
        Write-Host "node-gyp not found globally; using npm exec to obtain an ephemeral copy."
        & $npm.Source exec --yes --package=node-gyp -- node-gyp rebuild
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Native Win32 addon build failed with exit code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}

$addon = Join-Path $nativeDir "build/Release/cormia_windows_path_security_verifier.node"
if (-not (Test-Path -LiteralPath $addon -PathType Leaf)) {
    throw "Native addon build reported success but the expected .node module is missing."
}

& $node.Source --test $nativeTest $readerTest
if ($LASTEXITCODE -ne 0) {
    throw "Isolated Windows preflight tests failed with exit code $LASTEXITCODE."
}

Write-Host ""
Write-Host "CORMIA_WINDOWS_AGENT_V1_PREFLIGHT=PASS"
Write-Host "Confirmed: native build + Windows adversarial tests + native reader composition."
Write-Host "Not tested: real Agent root, real tasks.json, real evidence sidecars, or Agent writer."
