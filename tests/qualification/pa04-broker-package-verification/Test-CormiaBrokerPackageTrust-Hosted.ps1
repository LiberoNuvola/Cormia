$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$expectedSdk = "10.0.405"
$sdk = (dotnet --version).Trim()
if ($LASTEXITCODE -ne 0 -or $sdk -ne $expectedSdk) {
    throw "Expected .NET SDK $expectedSdk; resolved '$sdk'."
}

$runnerPowerShell = Join-Path $PSHOME "pwsh.exe"
if (-not (Test-Path -LiteralPath $runnerPowerShell -PathType Leaf)) {
    throw "The hosted PowerShell 7 executable was not found."
}

$signature = Get-AuthenticodeSignature -FilePath $runnerPowerShell
if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) {
    throw "The runner PowerShell executable is not trusted by the standard Authenticode policy."
}
$signer = $signature.SignerCertificate
$signerSha256 = [Convert]::ToHexString(
    [System.Security.Cryptography.SHA256]::HashData($signer.RawData))

$fileVersionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($runnerPowerShell)
$productName = $fileVersionInfo.ProductName
$versionMatch = [regex]::Match($fileVersionInfo.FileVersion, '^\d+(?:\.\d+){1,3}')
if (-not $versionMatch.Success -or [string]::IsNullOrWhiteSpace($productName)) {
    throw "The OS-trusted PowerShell fixture does not expose valid product/version metadata."
}
$minimumVersion = [Version]::Parse($versionMatch.Value)

$scratchBase = if (-not [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    $env:RUNNER_TEMP
} else {
    $env:TEMP
}
if ([string]::IsNullOrWhiteSpace($scratchBase)) {
    throw "Neither RUNNER_TEMP nor TEMP is available."
}

$root = Join-Path $scratchBase "cormia-pa04-hosted-native-qualification"
$unsignedDirectory = Join-Path $root "unsigned"
$unsignedExe = Join-Path $root "unsigned.exe"
$tamperedExe = Join-Path $root "tampered-pwsh.exe"
$pipeClientScript = Join-Path $root "PipeClient.ps1"
$verifierExe = (Resolve-Path ".\bin\Release\net10.0\Cormia.BrokerPackageTrust.Qualification.exe").Path

try {
    New-Item -ItemType Directory -Path $root -Force | Out-Null

    Write-Output "HOSTED_TRUSTED_PROCESS_FIXTURE: standard Authenticode Status=Valid."
    Write-Output ("HOSTED_PROCESS_FIXTURE_PATH=" + $runnerPowerShell)
    Write-Output ("HOSTED_PROCESS_FIXTURE_SIGNER_THUMBPRINT=" + $signer.Thumbprint)
    Write-Output ("HOSTED_PROCESS_FIXTURE_SIGNER_SHA256=" + $signerSha256)
    Write-Output ("HOSTED_PROCESS_FIXTURE_PRODUCT=" + $productName)
    Write-Output ("HOSTED_PROCESS_FIXTURE_VERSION=" + $minimumVersion)
    Write-Output "HOSTED_PROCESS_FIXTURE_POLICY=runner-derived;NOT_CORMIA_PUBLISHER_POLICY"
    Write-Output "CERTIFICATE_STORE_MUTATION=NONE"

    Write-Output "BUILD_UNSIGNED_CSHARP_NEGATIVE_FIXTURE: start."
    & dotnet build ".\BrokerFixture.Approved.csproj" --configuration Release --output $unsignedDirectory --nologo
    if ($LASTEXITCODE -ne 0) {
        throw "The unsigned C# negative fixture build failed with exit code $LASTEXITCODE."
    }
    $fixtureExe = Join-Path $unsignedDirectory "CormiaBrokerFixtureApproved.exe"
    if (-not (Test-Path -LiteralPath $fixtureExe -PathType Leaf)) {
        throw "The unsigned C# negative fixture executable was not produced."
    }
    Copy-Item -LiteralPath $fixtureExe -Destination $unsignedExe
    Write-Output "BUILD_UNSIGNED_CSHARP_NEGATIVE_FIXTURE=PASS"

    Copy-Item -LiteralPath $runnerPowerShell -Destination $tamperedExe
    [byte[]]$tamperedBytes = [System.IO.File]::ReadAllBytes($tamperedExe)
    if ($tamperedBytes.Length -lt 2048) {
        throw "The signed PowerShell fixture is unexpectedly small."
    }
    $tamperedBytes[1024] = $tamperedBytes[1024] -bxor 0x01
    [System.IO.File]::WriteAllBytes($tamperedExe, $tamperedBytes)
    Write-Output "TAMPERED_OS_TRUSTED_FIXTURE=READY"

    $pipeClientContent = @'
param([Parameter(Mandatory)][string]$PipeName)
$ErrorActionPreference = "Stop"
$client = [System.IO.Pipes.NamedPipeClientStream]::new(
    ".",
    $PipeName,
    [System.IO.Pipes.PipeDirection]::InOut)
try {
    $client.Connect(15000)
    $client.WriteByte([byte]0x5A)
    $client.Flush()
    $acknowledgement = $client.ReadByte()
    if ($acknowledgement -ne 0xA5) {
        throw "The Named Pipe server did not send the expected ACK."
    }
}
finally {
    $client.Dispose()
}
'@
    [System.IO.File]::WriteAllText(
        $pipeClientScript,
        $pipeClientContent,
        [System.Text.UTF8Encoding]::new($false))

    Write-Output "RUN_NATIVE_CSHARP_VERIFIER: OS-trusted PowerShell process fixture + live Named Pipe."
    & $verifierExe $runnerPowerShell $unsignedExe $tamperedExe $signerSha256 $productName $minimumVersion.ToString() --powershell-client $pipeClientScript
    $verifierExitCode = $LASTEXITCODE
    Write-Output ("PA04_HOSTED_NATIVE_VERIFIER_EXIT=" + $verifierExitCode)
    if ($verifierExitCode -ne 0) {
        throw "The native hosted verifier failed with exit code $verifierExitCode."
    }
    Write-Output "HOSTED_QUALIFICATION_BOUNDARY=OS_TRUSTED_RUNNER_PROCESS_FIXTURE;NOT_SIGNED_CSHARP_CLIENT;NOT_CORMIA_BROKER"
}
finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $root) {
        throw "Hosted qualification temporary directory remains after cleanup."
    }
    Write-Output "HOSTED_QUALIFICATION_TEMP_CLEANUP=PASS"
}
