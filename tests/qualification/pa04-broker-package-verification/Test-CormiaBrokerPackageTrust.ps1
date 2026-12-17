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

function Invoke-CurrentUserCryptoApiStoreOperation {
    param(
        [Parameter(Mandatory)][string]$CertificatePath,
        [Parameter(Mandatory)][ValidateSet("Root", "TrustedPublisher")][string]$StoreName,
        [Parameter(Mandatory)][ValidateSet("Add", "Remove")][string]$Operation,
        [ValidateRange(5, 60)][int]$TimeoutSeconds = 15
    )

    $nativeScript = @'
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class CormiaCertStoreNative {
    [StructLayout(LayoutKind.Sequential)]
    private struct CryptHashBlob {
        public uint cbData;
        public IntPtr pbData;
    }

    [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CertOpenStore(
        IntPtr provider, uint encoding, IntPtr providerHandle, uint flags, string storeName);

    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern bool CertAddEncodedCertificateToStore(
        IntPtr store, uint encoding, byte[] encoded, uint length, uint disposition, out IntPtr context);

    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern IntPtr CertFindCertificateInStore(
        IntPtr store, uint encoding, uint findFlags, uint findType,
        ref CryptHashBlob findParameter, IntPtr previousContext);

    [DllImport("crypt32.dll", SetLastError = true)]
    public static extern bool CertFreeCertificateContext(IntPtr context);

    [DllImport("crypt32.dll", SetLastError = true)]
    public static extern bool CertDeleteCertificateFromStore(IntPtr context);

    [DllImport("crypt32.dll", SetLastError = true)]
    public static extern bool CertCloseStore(IntPtr store, uint flags);

    public static IntPtr OpenCurrentUserPhysicalRegistryStore(string storeName) {
        const uint CERT_SYSTEM_STORE_CURRENT_USER = 0x00010000;
        const uint CERT_STORE_OPEN_EXISTING_FLAG = 0x00004000;
        const int CERT_STORE_PROV_SYSTEM_REGISTRY_W = 13;
        return CertOpenStore(
            new IntPtr(CERT_STORE_PROV_SYSTEM_REGISTRY_W),
            0,
            IntPtr.Zero,
            CERT_SYSTEM_STORE_CURRENT_USER | CERT_STORE_OPEN_EXISTING_FLAG,
            storeName);
    }

    public static IntPtr OpenCurrentUserLogicalSystemStore(string storeName) {
        const uint CERT_SYSTEM_STORE_CURRENT_USER = 0x00010000;
        const uint CERT_STORE_OPEN_EXISTING_FLAG = 0x00004000;
        const int CERT_STORE_PROV_SYSTEM_W = 10;
        return CertOpenStore(
            new IntPtr(CERT_STORE_PROV_SYSTEM_W),
            0,
            IntPtr.Zero,
            CERT_SYSTEM_STORE_CURRENT_USER | CERT_STORE_OPEN_EXISTING_FLAG,
            storeName);
    }

    public static bool AddCertificate(IntPtr store, byte[] encoded, out IntPtr context) {
        const uint X509_ASN_ENCODING = 0x00000001;
        const uint PKCS_7_ASN_ENCODING = 0x00010000;
        const uint CERT_STORE_ADD_NEW = 1;
        return CertAddEncodedCertificateToStore(
            store,
            X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
            encoded,
            (uint)encoded.Length,
            CERT_STORE_ADD_NEW,
            out context);
    }

    public static IntPtr FindBySha1(IntPtr store, byte[] sha1) {
        const uint X509_ASN_ENCODING = 0x00000001;
        const uint PKCS_7_ASN_ENCODING = 0x00010000;
        const uint CERT_FIND_SHA1_HASH = 0x00010000;
        IntPtr hashMemory = Marshal.AllocHGlobal(sha1.Length);
        try {
            Marshal.Copy(sha1, 0, hashMemory, sha1.Length);
            var blob = new CryptHashBlob { cbData = (uint)sha1.Length, pbData = hashMemory };
            return CertFindCertificateInStore(
                store,
                X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                0,
                CERT_FIND_SHA1_HASH,
                ref blob,
                IntPtr.Zero);
        }
        finally {
            Marshal.FreeHGlobal(hashMemory);
        }
    }
}
"@

$storeName = $env:CORMIA_PA04_STORE_NAME
$operation = $env:CORMIA_PA04_STORE_OPERATION
$encoded = [System.IO.File]::ReadAllBytes($env:CORMIA_PA04_CERT_PATH)
$certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($encoded)
$thumbprint = $certificate.Thumbprint
$sha1 = $certificate.GetCertHash([System.Security.Cryptography.HashAlgorithmName]::SHA1)

Write-Output ("CRYPTOAPI_STORE: opening physical Registry CurrentUser\" + $storeName + "; operation=" + $operation)
$store = [CormiaCertStoreNative]::OpenCurrentUserPhysicalRegistryStore($storeName)
if ($store -eq [IntPtr]::Zero) {
    $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw ("CertOpenStore physical Registry failed for CurrentUser\" + $storeName + "; Win32=" + $errorCode)
}
Write-Output ("CRYPTOAPI_STORE: physical Registry store opened CurrentUser\" + $storeName)

$addedContext = [IntPtr]::Zero
try {
    if ($operation -eq "Add") {
        Write-Output ("CRYPTOAPI_ADD: calling CertAddEncodedCertificateToStore for CurrentUser\" + $storeName)
        if (-not [CormiaCertStoreNative]::AddCertificate($store, $encoded, [ref]$addedContext)) {
            $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw ("CertAddEncodedCertificateToStore failed for CurrentUser\" + $storeName + "; Win32=" + $errorCode)
        }
        Write-Output ("CRYPTOAPI_ADD: CertAddEncodedCertificateToStore returned success for CurrentUser\" + $storeName)

        $found = [CormiaCertStoreNative]::FindBySha1($store, $sha1)
        if ($found -eq [IntPtr]::Zero) {
            throw ("Certificate read-back by SHA-1 thumbprint failed in CurrentUser\" + $storeName)
        }
        [void][CormiaCertStoreNative]::CertFreeCertificateContext($found)
        Write-Output ("CRYPTOAPI_ADD: physical Registry store read-back passed for CurrentUser\" + $storeName)

        $logicalStore = [CormiaCertStoreNative]::OpenCurrentUserLogicalSystemStore($storeName)
        if ($logicalStore -eq [IntPtr]::Zero) {
            $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            throw ("Logical CertOpenStore read-back failed for CurrentUser\" + $storeName + "; Win32=" + $errorCode)
        }
        try {
            $logicalFound = [CormiaCertStoreNative]::FindBySha1($logicalStore, $sha1)
            if ($logicalFound -eq [IntPtr]::Zero) {
                throw ("Certificate is not visible through the logical CurrentUser\" + $storeName + " system store.")
            }
            [void][CormiaCertStoreNative]::CertFreeCertificateContext($logicalFound)
            [Console]::WriteLine("CERTIFICATE_STORE_ADD_LOGICAL_READBACK=PASS;STORE=" + $storeName + ";THUMBPRINT=" + $thumbprint)
        }
        finally {
            [void][CormiaCertStoreNative]::CertCloseStore($logicalStore, 0)
        }
    }
    elseif ($operation -eq "Remove") {
        $found = [CormiaCertStoreNative]::FindBySha1($store, $sha1)
        if ($found -eq [IntPtr]::Zero) {
            [Console]::WriteLine("CERTIFICATE_STORE_REMOVE=ALREADY_ABSENT;STORE=" + $storeName + ";THUMBPRINT=" + $thumbprint)
        }
        else {
            if (-not [CormiaCertStoreNative]::CertDeleteCertificateFromStore($found)) {
                $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
                throw ("CertDeleteCertificateFromStore failed for CurrentUser\" + $storeName + "; Win32=" + $errorCode)
            }
            [Console]::WriteLine("CERTIFICATE_STORE_REMOVE=PASS;STORE=" + $storeName + ";THUMBPRINT=" + $thumbprint)
        }
    }
}
finally {
    if ($addedContext -ne [IntPtr]::Zero) {
        [void][CormiaCertStoreNative]::CertFreeCertificateContext($addedContext)
    }
    [void][CormiaCertStoreNative]::CertCloseStore($store, 0)
    $certificate.Dispose()
}
'@

    $encodedScript = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($nativeScript))
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = (Get-Process -Id $PID).Path
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($argument in @("-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", $encodedScript)) {
        [void]$info.ArgumentList.Add($argument)
    }
    $info.Environment["CORMIA_PA04_CERT_PATH"] = $CertificatePath
    $info.Environment["CORMIA_PA04_STORE_NAME"] = $StoreName
    $info.Environment["CORMIA_PA04_STORE_OPERATION"] = $Operation

    Write-Output ("CRYPTOAPI_STORE_OPERATION: " + $Operation + " CurrentUser\" + $StoreName + " (timeout " + $TimeoutSeconds + "s).")
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $info
    if (-not $process.Start()) {
        throw ("CryptoAPI store child could not be started for CurrentUser\" + $StoreName + ".")
    }

    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try {
            $process.Kill($true)
            $process.WaitForExit()
        }
        catch {
            Write-Warning ("Could not terminate CryptoAPI child: " + $_.Exception.Message)
        }
        $stdout = $outTask.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
        throw ("CryptoAPI " + $Operation + " CurrentUser\" + $StoreName + " timed out after " + $TimeoutSeconds + " seconds. STDOUT: " + $stdout + " STDERR: " + $stderr)
    }

    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    if (-not [string]::IsNullOrWhiteSpace($stdout)) { Write-Output $stdout.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($stderr)) { Write-Output $stderr.TrimEnd() }
    if ($process.ExitCode -ne 0) {
        throw ("CryptoAPI " + $Operation + " CurrentUser\" + $StoreName + " failed with exit code " + $process.ExitCode + ".")
    }
}

function Import-TemporaryTrustCertificate {
    param(
        [Parameter(Mandatory)][string]$CertificatePath,
        [Parameter(Mandatory)][ValidateSet("Root", "TrustedPublisher")][string]$StoreName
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

    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "Root"
    Import-TemporaryTrustCertificate -CertificatePath $certificatePath -StoreName "TrustedPublisher"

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
        foreach ($storeName in @("Root", "TrustedPublisher")) {
            try {
                Invoke-CurrentUserCryptoApiStoreOperation -CertificatePath $certificatePath -StoreName $storeName -Operation "Remove" -TimeoutSeconds 15
            }
            catch {
                Write-Warning ("Temporary certificate cleanup failed for CurrentUser\" + $storeName + ": " + $_.Exception.Message)
            }
        }
        $myStorePath = "Cert:\CurrentUser\My\$testCertificateThumbprint"
        Remove-Item -LiteralPath $myStorePath -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
