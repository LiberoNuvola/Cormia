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
    foreach ($argument in $Arguments) { [void]$startInfo.ArgumentList.Add($argument) }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) { throw "$Description could not be started." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try { $process.Kill($true); $process.WaitForExit() }
        catch { Write-Warning ("Could not terminate timed-out process: " + $_.Exception.Message) }
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        throw "$Description timed out after $TimeoutSeconds seconds. STDOUT: $stdout STDERR: $stderr"
    }
    $process.WaitForExit()
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    if (-not [string]::IsNullOrWhiteSpace($stdout)) { Write-Output $stdout.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($stderr)) { Write-Output $stderr.TrimEnd() }
    if ($process.ExitCode -ne 0) { throw "$Description failed with exit code $($process.ExitCode)." }
}

function Invoke-BoundedCertificateProvisioning {
    param([Parameter(Mandatory)][string]$OutputPath, [ValidateRange(5, 120)][int]$TimeoutSeconds = 30)

    # Isolate certificate provider/CNG work in a killable child process.
    $certificateScript = @'
$ErrorActionPreference = "Stop"
$certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Cormia PA-04 Ephemeral Broker Fixture" -CertStoreLocation "Cert:\CurrentUser\My" -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -NotBefore (Get-Date).AddMinutes(-5) -NotAfter (Get-Date).AddDays(2)
[System.IO.File]::WriteAllBytes($env:CORMIA_PA04_CERT_PATH, $certificate.RawData)
[Console]::WriteLine("CERTIFICATE_CREATED_THUMBPRINT=" + $certificate.Thumbprint)
'@
    $encodedScript = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($certificateScript))
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = (Get-Process -Id $PID).Path
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    foreach ($argument in @("-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", $encodedScript)) { [void]$startInfo.ArgumentList.Add($argument) }
    $startInfo.Environment["CORMIA_PA04_CERT_PATH"] = $OutputPath

    Write-Output "CERTIFICATE_PROVISIONING: launching isolated PowerShell child (timeout ${TimeoutSeconds}s)."
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) { throw "Certificate provisioning child process could not be started." }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try { $process.Kill($true); $process.WaitForExit() }
        catch { Write-Warning ("Could not terminate certificate provisioning child: " + $_.Exception.Message) }
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        throw "Ephemeral certificate provisioning timed out after $TimeoutSeconds seconds. STDOUT: $stdout STDERR: $stderr"
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    if (-not [string]::IsNullOrWhiteSpace($stdout)) { Write-Output $stdout.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($stderr)) { Write-Output $stderr.TrimEnd() }
    if ($process.ExitCode -ne 0) { throw "Certificate provisioning child failed with exit code $($process.ExitCode)." }
    if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf)) { throw "Certificate child exited without writing its DER output." }
    Write-Output "CERTIFICATE_PROVISIONING: completed within timeout."
}

function Import-TemporaryTrustCertificate {
    param(
        [Parameter(Mandatory)][string]$CertificatePath,
        [Parameter(Mandatory)][string]$StoreName,
        [ValidateRange(5, 60)][int]$TimeoutSeconds = 15
    )
    $script = @'
$ErrorActionPreference = "Stop"
$certificate = Import-Certificate -FilePath $env:CORMIA_PA04_CERT_PATH -CertStoreLocation ("Cert:\CurrentUser\" + $env:CORMIA_PA04_STORE_NAME)
if ($null -eq $certificate) { throw "Import-Certificate returned no certificate object." }
[Console]::WriteLine("CERTIFICATE_STORE_IMPORT=" + $env:CORMIA_PA04_STORE_NAME + ";THUMBPRINT=" + $certificate.Thumbprint)
'@
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($script))
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = (Get-Process -Id $PID).Path
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($argument in @("-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", $encoded)) { [void]$info.ArgumentList.Add($argument) }
    $info.Environment["CORMIA_PA04_CERT_PATH"] = $CertificatePath
    $info.Environment["CORMIA_PA04_STORE_NAME"] = $StoreName

    Write-Output "CERTIFICATE_STORE_IMPORT: starting CurrentUser\$StoreName (timeout ${TimeoutSeconds}s)."
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $info
    if (-not $process.Start()) { throw "Could not start import process for CurrentUser\$StoreName." }
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try { $process.Kill($true); $process.WaitForExit() } catch { }
        $out = $outTask.GetAwaiter().GetResult()
        $err = $errTask.GetAwaiter().GetResult()
        throw "Import into CurrentUser\$StoreName timed out after $TimeoutSeconds seconds. STDOUT: $out STDERR: $err"
    }
    $out = $outTask.GetAwaiter().GetResult()
    $err = $errTask.GetAwaiter().GetResult()
    if (-not [string]::IsNullOrWhiteSpace($out)) { Write-Output $out.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($err)) { Write-Output $err.TrimEnd() }
    if ($process.ExitCode -ne 0) { throw "Import into CurrentUser\$StoreName failed with exit code $($process.ExitCode)." }
}

$expectedSdk = "10.0.405"
$sdk = (dotnet --version).Trim()
if ($LASTEXITCODE -ne 0 -or $sdk -ne $expectedSdk) { throw "Expected .NET SDK $expectedSdk; resolved '$sdk'." }

$programFilesX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
if ([string]::IsNullOrWhiteSpace($programFilesX86)) { throw "Program Files (x86) root was not available." }
$signToolRoot = Join-Path $programFilesX86 "Windows Kits\10\bin"
$signToolPath = $null
$sdkVersionDirectories = Get-ChildItem -LiteralPath $signToolRoot -Directory -ErrorAction Stop | Sort-Object Name -Descending
foreach ($sdkDirectory in $sdkVersionDirectories) {
    $candidate = Join-Path (Join-Path $sdkDirectory.FullName "x64") "signtool.exe"
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $signToolPath = $candidate; break }
}
if (-not $signToolPath) { throw "Windows SDK SignTool x64 was not found in a versioned Windows Kits directory." }

$root = Join-Path $env:RUNNER_TEMP "cormia-pa04-broker-package-trust"
$unsignedDirectory = Join-Path $root "unsigned"
$unsignedExe = Join-Path $root "unsigned.exe"
$tamperedExe = Join-Path $root "tampered.exe"
$approvedExe = Join-Path $unsignedDirectory "CormiaBrokerFixtureApproved.exe"
$verifierExe = (Resolve-Path ".\bin\Release\net10.0\Cormia.BrokerPackageTrust.Qualification.exe").Path
$testCertificate = $null
$testCertificateThumbprint = $null

try {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    $certificatePath = Join-Path $root "ephemeral-publisher.cer"
    Write-Output "Creating one ephemeral Code Signing certificate for this isolated Windows qualification run."
    Invoke-BoundedCertificateProvisioning -OutputPath $certificatePath -TimeoutSeconds 30

    Write-Output "CERTIFICATE_OBJECT: loading public DER certificate."
    $testCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([System.IO.File]::ReadAllBytes($certificatePath))
    $testCertificateThumbprint = $testCertificate.Thumbprint
    Write-Output ("CERTIFICATE_OBJECT: loaded; thumbprint=" + $testCertificateThumbprint)

    $certificateStorePath = "Cert:\CurrentUser\My\$testCertificateThumbprint"
    Write-Output "CERTIFICATE_STORE_CHECK: checking CurrentUser\My."
    if (-not (Test-Path -LiteralPath $certificateStorePath)) { throw "Provisioning child did not install its certificate in CurrentUser\My." }
    Write-Output "CERTIFICATE_STORE_CHECK: CurrentUser\My verified."

    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "Root" -TimeoutSeconds 15
    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "TrustedPublisher" -TimeoutSeconds 15

    $fingerprint = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($testCertificate.RawData))
    Write-Output ("Ephemeral signer certificate provisioned. Thumbprint: " + $testCertificateThumbprint)

    Write-Output "C# FIXTURE BUILD: starting."
    Invoke-BoundedProcess -FilePath "dotnet" -Arguments @("build", ".\BrokerFixture.Approved.csproj", "--configuration", "Release", "--output", $unsignedDirectory, "--nologo") -Description "Build ephemeral signed C# Named Pipe client fixture" -TimeoutSeconds 90
    Write-Output "C# FIXTURE BUILD: completed."
    if (-not (Test-Path -LiteralPath $approvedExe -PathType Leaf)) { throw "The signed process fixture executable was not produced." }
    Copy-Item -LiteralPath $approvedExe -Destination $unsignedExe

    Write-Output "SIGNTOOL: starting embedded Authenticode signing."
    Invoke-BoundedProcess -FilePath $signToolPath -Arguments @("sign", "/fd", "SHA256", "/s", "My", "/sha1", $testCertificateThumbprint, $approvedExe) -Description "Sign ephemeral C# pipe-client PE fixture" -TimeoutSeconds 30
    Write-Output "SIGNTOOL: completed."
    $signature = Get-AuthenticodeSignature -FilePath $approvedExe
    if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) { throw "The ephemeral C# pipe-client fixture did not verify as Authenticode-valid." }
    if ($signature.SignerCertificate.Thumbprint -ne $testCertificateThumbprint) { throw "The C# pipe-client fixture was signed by an unexpected certificate." }

    Copy-Item -LiteralPath $approvedExe -Destination $tamperedExe
    [byte[]]$tamperedBytes = [System.IO.File]::ReadAllBytes($tamperedExe)
    if ($tamperedBytes.Length -lt 2048) { throw "Signed pipe-client fixture unexpectedly small." }
    $tamperedBytes[1024] = $tamperedBytes[1024] -bxor 0x01
    [System.IO.File]::WriteAllBytes($tamperedExe, $tamperedBytes)

    $fileVersionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($approvedExe)
    $expectedProduct = $fileVersionInfo.ProductName
    $numericVersion = [regex]::Match($fileVersionInfo.FileVersion, '^\d+(?:\.\d+){1,3}')
    if (-not $numericVersion.Success -or [string]::IsNullOrWhiteSpace($expectedProduct)) { throw "The signed C# process fixture does not expose product/version metadata." }
    $fileVersion = [Version]::Parse($numericVersion.Value)
    Write-Output ("Ephemeral fixture product: " + $expectedProduct + "; version: " + $fileVersion)
    Write-Output ("Ephemeral signer SHA-256: " + $fingerprint)
    Write-Output "Running file-based Authenticode and policy assertions, followed by live Named Pipe process-image binding."

    Invoke-BoundedProcess -FilePath $verifierExe -Arguments @($approvedExe, $unsignedExe, $tamperedExe, $fingerprint, $expectedProduct, $fileVersion.ToString()) -Description "PA-04 native WinVerifyTrust and pipe-process image binding conformance" -TimeoutSeconds 90
}
finally {
    if (-not [string]::IsNullOrWhiteSpace($testCertificateThumbprint)) {
        foreach ($storeName in @("My", "Root", "TrustedPublisher")) {
            $storePath = "Cert:\CurrentUser\$storeName\$testCertificateThumbprint"
            Remove-Item -LiteralPath $storePath -Force -ErrorAction SilentlyContinue
        }
    }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
