$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Invoke-BoundedProcess {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$Arguments,
        [Parameter(Mandatory)][string]$Description,
        [ValidateRange(1, 600)][int]$TimeoutSeconds = 60
    )

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $FilePath
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    foreach ($argument in $Arguments) {
        [void]$startInfo.ArgumentList.Add($argument)
    }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) {
        throw "$Description could not be started."
    }

    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try {
            $process.Kill($true)
            $process.WaitForExit()
        }
        catch {
            Write-Warning ("Could not terminate timed-out process: " + $_.Exception.Message)
        }

        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        $separator = [Environment]::NewLine
        throw "$Description timed out after $TimeoutSeconds seconds.$separator STDOUT:$separator$stdout$separator STDERR:$separator$stderr"
    }

    $process.WaitForExit()
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    if (-not [string]::IsNullOrWhiteSpace($stdout)) {
        Write-Output $stdout.TrimEnd()
    }
    if (-not [string]::IsNullOrWhiteSpace($stderr)) {
        Write-Output $stderr.TrimEnd()
    }
    if ($process.ExitCode -ne 0) {
        throw "$Description failed with exit code $($process.ExitCode)."
    }
}

$expectedSdk = "10.0.405"
$sdk = (dotnet --version).Trim()
if ($LASTEXITCODE -ne 0 -or $sdk -ne $expectedSdk) {
    throw "Expected .NET SDK $expectedSdk; resolved '$sdk'."
}

$programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
if ([string]::IsNullOrWhiteSpace($programFilesX86)) {
    throw "Program Files (x86) root was not available."
}
$signToolRoot = Join-Path $programFilesX86 "Windows Kits\10\bin"
$signToolPath = $null
$sdkVersionDirectories = Get-ChildItem -LiteralPath $signToolRoot -Directory -ErrorAction Stop |
    Sort-Object Name -Descending
foreach ($sdkDirectory in $sdkVersionDirectories) {
    $candidate = Join-Path (Join-Path $sdkDirectory.FullName "x64") "signtool.exe"
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $signToolPath = $candidate
        break
    }
}
if (-not $signToolPath) {
    throw "Windows SDK SignTool x64 was not found in a versioned Windows Kits directory."
}

$signature = Get-AuthenticodeSignature -FilePath $signToolPath
if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) {
    throw "The Windows SDK SignTool fixture is not Authenticode-valid on this runner."
}
$fingerprint = [Convert]::ToHexString(
    [System.Security.Cryptography.SHA256]::HashData($signature.SignerCertificate.RawData)
)
$fileVersionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($signToolPath)
$expectedProduct = $fileVersionInfo.ProductName
$numericVersion = [regex]::Match($fileVersionInfo.FileVersion, '^\d+(?:\.\d+){1,3}')
if (-not $numericVersion.Success) {
    throw "The signed SignTool fixture does not expose a numeric file-version prefix."
}
$fileVersion = [Version]::Parse($numericVersion.Value)
if ([string]::IsNullOrWhiteSpace($expectedProduct)) {
    throw "The signed SignTool fixture does not expose a ProductName."
}


$windowsPowerShellPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
if (-not (Test-Path -LiteralPath $windowsPowerShellPath -PathType Leaf)) {
    throw "Windows PowerShell executable was not found at its system path."
}
$pipeClientSignature = Get-AuthenticodeSignature -FilePath $windowsPowerShellPath
if ($pipeClientSignature.Status -ne "Valid" -or $null -eq $pipeClientSignature.SignerCertificate) {
    throw "Windows PowerShell pipe-client fixture is not Authenticode-valid on this runner."
}
$pipeClientFingerprint = [Convert]::ToHexString(
    [System.Security.Cryptography.SHA256]::HashData($pipeClientSignature.SignerCertificate.RawData)
)
$pipeClientVersionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($windowsPowerShellPath)
$pipeClientProduct = $pipeClientVersionInfo.ProductName
$pipeClientNumericVersion = [regex]::Match($pipeClientVersionInfo.FileVersion, '^\d+(?:\.\d+){1,3}')
if (-not $pipeClientNumericVersion.Success -or [string]::IsNullOrWhiteSpace($pipeClientProduct)) {
    throw "Windows PowerShell pipe-client product/version metadata is unavailable."
}
$pipeClientVersion = [Version]::Parse($pipeClientNumericVersion.Value)

$root = Join-Path $env:RUNNER_TEMP "cormia-pa04-broker-package-trust"
$unsignedDirectory = Join-Path $root "unsigned"
$unsignedExe = Join-Path $unsignedDirectory "CormiaBrokerFixtureApproved.exe"
$tamperedExe = Join-Path $root "tampered.exe"
$verifierExe = (Resolve-Path ".\bin\Release\net10.0\Cormia.BrokerPackageTrust.Qualification.exe").Path

try {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    Write-Output ("Using Windows SDK SignTool fixture. Product: " + $expectedProduct + "; version: " + $fileVersion)
    Write-Output ("Approved signer SHA-256: " + $fingerprint)

    Invoke-BoundedProcess -FilePath "dotnet" -Arguments @(
        "build", ".\BrokerFixture.Approved.csproj",
        "--configuration", "Release", "--output", $unsignedDirectory, "--nologo"
    ) -Description "Build unsigned PE fixture" -TimeoutSeconds 90

    Copy-Item -LiteralPath $signToolPath -Destination $tamperedExe
    [byte[]]$tamperedBytes = [System.IO.File]::ReadAllBytes($tamperedExe)
    if ($tamperedBytes.Length -lt 2048) {
        throw "Signed SignTool fixture unexpectedly small."
    }
    $tamperedBytes[1024] = $tamperedBytes[1024] -bxor 0x01
    [System.IO.File]::WriteAllBytes($tamperedExe, $tamperedBytes)

    Write-Output "Running native WinVerifyTrust and Cormia signer/product/version policy assertions, then binding the live pipe client process image."
    Invoke-BoundedProcess -FilePath $verifierExe -Arguments @(
        $signToolPath, $unsignedExe, $tamperedExe, $fingerprint,
        $expectedProduct, $fileVersion.ToString(),
        $windowsPowerShellPath, $pipeClientFingerprint,
        $pipeClientProduct, $pipeClientVersion.ToString()
    ) -Description "PA-04 native WinVerifyTrust and pipe-process image binding conformance" -TimeoutSeconds 60
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
