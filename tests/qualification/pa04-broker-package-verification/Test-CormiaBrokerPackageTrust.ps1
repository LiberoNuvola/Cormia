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

# Use the PowerShell 7 host already running this CI script. It must have an
# embedded PE signature accepted by the native WinTrust handle-based verifier.
$pipeClientPath = Join-Path $PSHOME "pwsh.exe"
if (-not (Test-Path -LiteralPath $pipeClientPath -PathType Leaf)) {
    throw "PowerShell 7 executable for the signed Named Pipe client was not found."
}
$signature = Get-AuthenticodeSignature -FilePath $pipeClientPath
if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) {
    throw "PowerShell 7 process fixture is not Authenticode-valid on this runner."
}
$fingerprint = [Convert]::ToHexString(
    [System.Security.Cryptography.SHA256]::HashData($signature.SignerCertificate.RawData)
)
$fileVersionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($pipeClientPath)
$expectedProduct = $fileVersionInfo.ProductName
$numericVersion = [regex]::Match($fileVersionInfo.FileVersion, '^\d+(?:\.\d+){1,3}')
if (-not $numericVersion.Success -or [string]::IsNullOrWhiteSpace($expectedProduct)) {
    throw "The PowerShell 7 fixture does not expose a numeric version and product identity."
}
$fileVersion = [Version]::Parse($numericVersion.Value)

$root = Join-Path $env:RUNNER_TEMP "cormia-pa04-broker-package-trust"
$unsignedDirectory = Join-Path $root "unsigned"
$unsignedExe = Join-Path $root "unsigned.exe"
$tamperedExe = Join-Path $root "tampered.exe"
$unsignedFixtureExe = Join-Path $unsignedDirectory "CormiaBrokerFixtureApproved.exe"
$pipeClientScript = Join-Path $root "pipe-client.ps1"
$verifierExe = (Resolve-Path ".\bin\Release\net10.0\Cormia.BrokerPackageTrust.Qualification.exe").Path

try {
    New-Item -ItemType Directory -Path $root -Force | Out-Null

    Write-Output "Building an unsigned PE fixture for the negative file-verification case."
    Invoke-BoundedProcess -FilePath "dotnet" -Arguments @(
        "build", ".\BrokerFixture.Approved.csproj",
        "--configuration", "Release", "--output", $unsignedDirectory, "--nologo"
    ) -Description "Build unsigned PE fixture" -TimeoutSeconds 90

    if (-not (Test-Path -LiteralPath $unsignedFixtureExe -PathType Leaf)) {
        throw "The unsigned C# PE fixture was not produced."
    }
    Copy-Item -LiteralPath $unsignedFixtureExe -Destination $unsignedExe

    Copy-Item -LiteralPath $pipeClientPath -Destination $tamperedExe
    [byte[]]$tamperedBytes = [System.IO.File]::ReadAllBytes($tamperedExe)
    if ($tamperedBytes.Length -lt 2048) {
        throw "Signed PowerShell 7 fixture unexpectedly small."
    }
    $tamperedBytes[1024] = $tamperedBytes[1024] -bxor 0x01
    [System.IO.File]::WriteAllBytes($tamperedExe, $tamperedBytes)

    $clientScript = @'
param([Parameter(Mandatory=$true)][string]$PipeName)
$ErrorActionPreference = "Stop"
$client = [System.IO.Pipes.NamedPipeClientStream]::new(
    ".",
    $PipeName,
    [System.IO.Pipes.PipeDirection]::InOut
)
try {
    $client.Connect(15000)
    $client.WriteByte([byte]0x5A)
    $client.Flush()
    $acknowledgement = $client.ReadByte()
    if ($acknowledgement -ne 0xA5) {
        throw "Named Pipe server did not send the expected ACK."
    }
}
finally {
    $client.Dispose()
}
exit 0
'@
    [System.IO.File]::WriteAllText(
        $pipeClientScript,
        $clientScript,
        [System.Text.UTF8Encoding]::new($false)
    )

    Write-Output ("Embedded-signature process fixture: " + $pipeClientPath)
    Write-Output ("Process fixture product: " + $expectedProduct + "; version: " + $fileVersion)
    Write-Output ("Process fixture signer SHA-256: " + $fingerprint)
    Write-Output "Running file-based Authenticode assertions and live Named Pipe process-image binding."

    Invoke-BoundedProcess -FilePath $verifierExe -Arguments @(
        $pipeClientPath, $unsignedExe, $tamperedExe,
        $fingerprint, $expectedProduct, $fileVersion.ToString(),
        $pipeClientScript
    ) -Description "PA-04 native WinVerifyTrust and pipe-process image binding conformance" -TimeoutSeconds 60
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
