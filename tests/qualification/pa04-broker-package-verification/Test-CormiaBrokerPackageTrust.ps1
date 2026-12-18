param(
    [switch]$InstallEphemeralCurrentUserRootTrust,
    [switch]$UsePreinstalledCurrentUserRootTrust,
    [string]$ExistingCertificatePath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($InstallEphemeralCurrentUserRootTrust -and $UsePreinstalledCurrentUserRootTrust) {
    throw "Choose either automated CurrentUser Root import or preinstalled interactive Root trust, not both."
}
if ($UsePreinstalledCurrentUserRootTrust -and [string]::IsNullOrWhiteSpace($ExistingCertificatePath)) {
    throw "UsePreinstalledCurrentUserRootTrust requires ExistingCertificatePath."
}
if (-not $UsePreinstalledCurrentUserRootTrust -and -not [string]::IsNullOrWhiteSpace($ExistingCertificatePath)) {
    throw "ExistingCertificatePath is accepted only with UsePreinstalledCurrentUserRootTrust."
}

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

function Invoke-CurrentUserCryptoApiStoreOperation {
    param(
        [Parameter(Mandatory)][string]$CertificatePath,
        [Parameter(Mandatory)][ValidateSet("Root", "CA", "TrustedPublisher", "TrustedPeople")][string]$StoreName,
        [Parameter(Mandatory)][ValidateSet("Add", "Remove")][string]$Operation,
        [ValidateRange(5, 60)][int]$TimeoutSeconds = 15
    )

    $certutilPath = Join-Path $env:SystemRoot "System32\certutil.exe"
    if (-not (Test-Path -LiteralPath $certutilPath -PathType Leaf)) {
        throw "Windows certutil.exe was not found."
    }

    $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
        [System.IO.File]::ReadAllBytes($CertificatePath))
    try {
        $thumbprint = $certificate.Thumbprint
    }
    finally {
        $certificate.Dispose()
    }

    if ($Operation -eq "Add") {
        Write-Output ("CERTUTIL_STORE: adding exact ephemeral certificate to CurrentUser\" + $StoreName + " (timeout " + $TimeoutSeconds + "s).")
        Invoke-BoundedProcess -FilePath $certutilPath -Arguments @(
            "-user", "-f", "-addstore", $StoreName, $CertificatePath
        ) -Description ("certutil add CurrentUser\" + $StoreName) -TimeoutSeconds $TimeoutSeconds

        $verification = @(
            Invoke-BoundedProcess -FilePath $certutilPath -Arguments @(
                "-user", "-store", $StoreName, $thumbprint
            ) -Description ("certutil read-back CurrentUser\" + $StoreName) -TimeoutSeconds $TimeoutSeconds
        ) -join [Environment]::NewLine

        if ($verification -notmatch [regex]::Escape($thumbprint)) {
            throw ("certutil did not return the exact thumbprint from CurrentUser\" + $StoreName + ".")
        }
        Write-Output ("CERTIFICATE_STORE_ADD_READBACK=PASS;STORE=" + $StoreName + ";THUMBPRINT=" + $thumbprint)
        return
    }

    Write-Output ("CERTUTIL_STORE: deleting exact ephemeral certificate from CurrentUser\" + $StoreName + " (timeout " + $TimeoutSeconds + "s).")
    Invoke-BoundedProcess -FilePath $certutilPath -Arguments @(
        "-user", "-f", "-delstore", $StoreName, $thumbprint
    ) -Description ("certutil remove CurrentUser\" + $StoreName) -TimeoutSeconds $TimeoutSeconds

    try {
        $verification = @(
            Invoke-BoundedProcess -FilePath $certutilPath -Arguments @(
                "-user", "-store", $StoreName, $thumbprint
            ) -Description ("certutil cleanup read-back CurrentUser\" + $StoreName) -TimeoutSeconds $TimeoutSeconds
        ) -join [Environment]::NewLine

        if ($verification -match [regex]::Escape($thumbprint)) {
            throw ("The ephemeral certificate remains in CurrentUser\" + $StoreName + " after certutil delete.")
        }
    }
    catch {
        if ($_.Exception.Message -notmatch "exit code -2146893807") {
            throw
        }
        Write-Output ("CERTUTIL_STORE_READBACK=ABSENT;STORE=" + $StoreName + ";THUMBPRINT=" + $thumbprint + ";ERROR=CRYPT_E_NOT_FOUND")
    }
    Write-Output ("CERTIFICATE_STORE_REMOVE=PASS;STORE=" + $StoreName + ";THUMBPRINT=" + $thumbprint)
}

function Import-TemporaryTrustCertificate {
    param(
        [Parameter(Mandatory)][string]$CertificatePath,
        [Parameter(Mandatory)][ValidateSet("Root", "TrustedPublisher", "TrustedPeople")][string]$StoreName
    )
    Invoke-CurrentUserCryptoApiStoreOperation -CertificatePath $CertificatePath -StoreName $StoreName -Operation "Add" -TimeoutSeconds 15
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

$scratchBase = if (-not [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) { $env:RUNNER_TEMP } else { $env:TEMP }
if ([string]::IsNullOrWhiteSpace($scratchBase)) { throw "Neither RUNNER_TEMP nor TEMP is available." }
$root = Join-Path $scratchBase "cormia-pa04-broker-package-trust"
$unsignedDirectory = Join-Path $root "unsigned"
$unsignedExe = Join-Path $root "unsigned.exe"
$tamperedExe = Join-Path $root "tampered.exe"
$approvedExe = Join-Path $unsignedDirectory "CormiaBrokerFixtureApproved.exe"
$verifierExe = (Resolve-Path ".\bin\Release\net10.0\Cormia.BrokerPackageTrust.Qualification.exe").Path
$testCertificate = $null
$testCertificateThumbprint = $null
$certificatePath = $null

try {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    if ($UsePreinstalledCurrentUserRootTrust) {
        $certificatePath = [System.IO.Path]::GetFullPath($ExistingCertificatePath)
        if (-not (Test-Path -LiteralPath $certificatePath -PathType Leaf)) {
            throw "The preinstalled interactive trust certificate file was not found."
        }
        Write-Output "AUTHENTICODE_ROOT_TRUST_OPT_IN: using the certificate explicitly installed through the CurrentUser UI."
    }
    else {
        $certificatePath = Join-Path $root "ephemeral-publisher.cer"
        Write-Output "Creating one ephemeral Code Signing certificate for this isolated Windows qualification run."
        Invoke-BoundedCertificateProvisioning -OutputPath $certificatePath -TimeoutSeconds 30
    }

    Write-Output "CERTIFICATE_OBJECT: loading public DER certificate."
    $testCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new([System.IO.File]::ReadAllBytes($certificatePath))
    $testCertificateThumbprint = $testCertificate.Thumbprint
    Write-Output ("CERTIFICATE_OBJECT: loaded; thumbprint=" + $testCertificateThumbprint)

    $certificateStorePath = "Cert:\CurrentUser\My\$testCertificateThumbprint"
    Write-Output "CERTIFICATE_STORE_CHECK: checking CurrentUser\My for the matching private key."
    if (-not (Test-Path -LiteralPath $certificateStorePath)) { throw "The matching certificate is absent from CurrentUser\My." }
    $myCertificate = Get-Item -LiteralPath $certificateStorePath
    if (-not $myCertificate.HasPrivateKey) { throw "The CurrentUser\My certificate does not have its signing private key." }
    Write-Output "CERTIFICATE_STORE_CHECK: CurrentUser\My with private key verified."

    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "TrustedPeople"
    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "TrustedPublisher"

    if ($InstallEphemeralCurrentUserRootTrust) {
        Write-Output "AUTHENTICODE_ROOT_TRUST_OPT_IN: explicitly adding this run's self-signed test signer to CurrentUser\Root only."
        Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "Root"
        Write-Output "AUTHENTICODE_ROOT_TRUST_OPT_IN: CurrentUser\Root exact-thumbprint read-back PASS."
    }
    elseif ($UsePreinstalledCurrentUserRootTrust) {
        $rootStorePath = "Cert:\CurrentUser\Root\$testCertificateThumbprint"
        if (-not (Test-Path -LiteralPath $rootStorePath)) {
            throw "The exact signer thumbprint is not installed in CurrentUser\Root."
        }
        $rootCertificate = Get-Item -LiteralPath $rootStorePath
        if ([Convert]::ToBase64String($rootCertificate.RawData) -ne [Convert]::ToBase64String($testCertificate.RawData)) {
            throw "The CurrentUser\Root certificate DER does not exactly match the temporary signer."
        }
        Write-Output "AUTHENTICODE_ROOT_TRUST_OPT_IN: CurrentUser\Root exact DER/thumbprint read-back PASS; no automated Root-store add performed."
    }
    else {
        Write-Output "AUTHENTICODE_ROOT_TRUST_OPT_IN: disabled; no Root-store write requested."
    }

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
    $reportedSigner = if ($null -ne $signature.SignerCertificate) { $signature.SignerCertificate.Thumbprint } else { "<none>" }
    Write-Output ("GET_AUTHENTICODE_SIGNATURE: Status=" + $signature.Status + "; StatusMessage=" + $signature.StatusMessage + "; SignerThumbprint=" + $reportedSigner)
    if ($null -eq $signature.SignerCertificate) {
        throw "Get-AuthenticodeSignature did not identify an embedded signer certificate."
    }
    if ($signature.SignerCertificate.Thumbprint -ne $testCertificateThumbprint) {
        throw "The C# pipe-client fixture was signed by an unexpected certificate."
    }
    if ($signature.Status -ne "Valid") {
        Write-Output "GET_AUTHENTICODE_SIGNATURE: OS summary is not Valid; continue only to the native same-handle WinVerifyTrust gate for exact status."
    }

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
    $cleanupFailures = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($testCertificateThumbprint)) {
        $storesToRemove = @("CA", "TrustedPeople", "TrustedPublisher")
        if ($InstallEphemeralCurrentUserRootTrust -or $UsePreinstalledCurrentUserRootTrust) {
            $storesToRemove = @("Root") + $storesToRemove
        }
        foreach ($storeName in $storesToRemove) {
            try {
                $removeTimeout = if ($storeName -eq "Root") { 60 } else { 15 }
                Invoke-CurrentUserCryptoApiStoreOperation -CertificatePath $certificatePath -StoreName $storeName -Operation "Remove" -TimeoutSeconds $removeTimeout
            }
            catch {
                $message = "Temporary certificate cleanup failed for CurrentUser\" + $storeName + ": " + $_.Exception.Message
                $cleanupFailures.Add($message)
                Write-Warning $message
            }
        }
        $myStorePath = "Cert:\CurrentUser\My\$testCertificateThumbprint"
        try {
            if (Test-Path -LiteralPath $myStorePath) {
                Remove-Item -LiteralPath $myStorePath -Force -ErrorAction Stop
            }
            if (Test-Path -LiteralPath $myStorePath) {
                throw ("The temporary certificate remains in CurrentUser\My: " + $testCertificateThumbprint)
            }
            Write-Output ("CERTIFICATE_STORE_REMOVE=PASS;STORE=My;THUMBPRINT=" + $testCertificateThumbprint)
        }
        catch {
            $message = "Temporary certificate cleanup failed for CurrentUser\My: " + $_.Exception.Message
            $cleanupFailures.Add($message)
            Write-Warning $message
        }
    }

    try {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop
        if (Test-Path -LiteralPath $root) {
            throw "Temporary qualification directory remains after cleanup."
        }
        Write-Output "QUALIFICATION_TEMP_DIRECTORY_REMOVE=PASS"
    }
    catch {
        $message = "Temporary qualification directory cleanup failed: " + $_.Exception.Message
        $cleanupFailures.Add($message)
        Write-Warning $message
    }

    if ($cleanupFailures.Count -gt 0) {
        throw ("CLEANUP_FAILED: " + ($cleanupFailures -join " | "))
    }
}
