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

$approvedCertificate = $null
$unapprovedCertificate = $null
$approvedRoot = $null
$unapprovedRoot = $null
$approvedPublisher = $null
$unapprovedPublisher = $null

try {
    $password = ConvertTo-SecureString "ephemeral-test-only" -AsPlainText -Force
    $notAfter = (Get-Date).AddDays(2)

    Write-Output "Creating ephemeral code-signing certificates."
    $approvedCertificate = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject "CN=Cormia PA04 Approved Qualification Publisher" `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -KeyExportPolicy Exportable `
        -HashAlgorithm SHA256 `
        -NotAfter $notAfter

    $unapprovedCertificate = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject "CN=Cormia PA04 Unapproved Qualification Publisher" `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -KeyExportPolicy Exportable `
        -HashAlgorithm SHA256 `
        -NotAfter $notAfter

    $root = Join-Path $env:RUNNER_TEMP "cormia-pa04-broker-package-trust"
    New-Item -ItemType Directory -Path $root -Force | Out-Null

    $approvedPfx = Join-Path $root "approved.pfx"
    $approvedCer = Join-Path $root "approved.cer"
    $unapprovedPfx = Join-Path $root "unapproved.pfx"
    $unapprovedCer = Join-Path $root "unapproved.cer"

    Export-PfxCertificate -Cert $approvedCertificate -FilePath $approvedPfx -Password $password | Out-Null
    Export-Certificate -Cert $approvedCertificate -FilePath $approvedCer | Out-Null
    Export-PfxCertificate -Cert $unapprovedCertificate -FilePath $unapprovedPfx -Password $password | Out-Null
    Export-Certificate -Cert $unapprovedCertificate -FilePath $unapprovedCer | Out-Null

    $approvedRoot = Import-Certificate -FilePath $approvedCer -CertStoreLocation "Cert:\CurrentUser\Root"
    $unapprovedRoot = Import-Certificate -FilePath $unapprovedCer -CertStoreLocation "Cert:\CurrentUser\Root"
    $approvedPublisher = Import-Certificate -FilePath $approvedCer -CertStoreLocation "Cert:\CurrentUser\TrustedPublisher"
    $unapprovedPublisher = Import-Certificate -FilePath $unapprovedCer -CertStoreLocation "Cert:\CurrentUser\TrustedPublisher"

    $root = Join-Path $env:RUNNER_TEMP "cormia-pa04-broker-package-trust"
    $approvedDirectory = Join-Path $root "approved"
    $unapprovedDirectory = Join-Path $root "unapproved"
    $oldDirectory = Join-Path $root "old"
    $wrongProductDirectory = Join-Path $root "wrong-product"

    $fixtureProjects = @(
        @{ Project = ".\BrokerFixture.Approved.csproj"; Output = $approvedDirectory },
        @{ Project = ".\BrokerFixture.Unapproved.csproj"; Output = $unapprovedDirectory },
        @{ Project = ".\BrokerFixture.OldVersion.csproj"; Output = $oldDirectory },
        @{ Project = ".\BrokerFixture.WrongProduct.csproj"; Output = $wrongProductDirectory }
    )

    Write-Output "Building signed PE fixtures."
    foreach ($fixture in $fixtureProjects) {
        Invoke-BoundedProcess -FilePath "dotnet" -Arguments @(
            "build", $fixture.Project, "--configuration", "Release",
            "--output", $fixture.Output, "--nologo"
        ) -Description ("Build fixture " + $fixture.Project) -TimeoutSeconds 90
    }

    $approvedExe = Join-Path $approvedDirectory "CormiaBrokerFixtureApproved.exe"
    $unapprovedExe = Join-Path $unapprovedDirectory "CormiaBrokerFixtureUnapproved.exe"
    $oldExe = Join-Path $oldDirectory "CormiaBrokerFixtureOldVersion.exe"
    $wrongProductExe = Join-Path $wrongProductDirectory "CormiaBrokerFixtureWrongProduct.exe"

    $unsignedExe = Join-Path $root "unsigned.exe"
    $tamperedExe = Join-Path $root "tampered.exe"
    Copy-Item -LiteralPath $approvedExe -Destination $unsignedExe
    Copy-Item -LiteralPath $approvedExe -Destination $tamperedExe

    foreach ($entry in @(
        @{ Path = $approvedExe; Pfx = $approvedPfx },
        @{ Path = $oldExe; Pfx = $approvedPfx },
        @{ Path = $wrongProductExe; Pfx = $approvedPfx },
        @{ Path = $unapprovedExe; Pfx = $unapprovedPfx }
    )) {
        Write-Output ("Signing fixture: " + $entry.Path)
        Invoke-BoundedProcess -FilePath $signToolPath -Arguments @(
            "sign", "/fd", "SHA256", "/f", $entry.Pfx,
            "/p", "ephemeral-test-only", $entry.Path
        ) -Description ("Sign fixture " + $entry.Path) -TimeoutSeconds 30
    }

    Write-Output "Creating unsigned and modified-after-signing negative fixtures."
    [byte[]]$tamperedBytes = [System.IO.File]::ReadAllBytes($tamperedExe)
    if ($tamperedBytes.Length -lt 2048) {
        throw "Fixture executable unexpectedly small; cannot perform a meaningful tamper test."
    }
    $tamperedBytes[1024] = $tamperedBytes[1024] -bxor 0x01
    [System.IO.File]::WriteAllBytes($tamperedExe, $tamperedBytes)

    $fingerprint = [Convert]::ToHexString(
        [System.Security.Cryptography.SHA256]::HashData($approvedCertificate.RawData)
    )

    Write-Output "Running native WinVerifyTrust and Cormia publisher/product/version policy assertions."
    Invoke-BoundedProcess -FilePath "dotnet" -Arguments @(
        "run", "--project", ".\BrokerPackageTrust.csproj",
        "--configuration", "Release", "--no-build", "--",
        $approvedExe, $unapprovedExe, $unsignedExe, $tamperedExe,
        $oldExe, $wrongProductExe, $fingerprint,
        "Cormia Broker Trust Fixture", "1.2.0.0"
    ) -Description "PA-04 native WinVerifyTrust conformance" -TimeoutSeconds 45
}
finally {
    foreach ($certificate in @($approvedRoot, $unapprovedRoot, $approvedPublisher, $unapprovedPublisher)) {
        if ($null -ne $certificate) {
            Remove-Item -LiteralPath $certificate.PSPath -Force -ErrorAction SilentlyContinue
        }
    }

    foreach ($certificate in @($approvedCertificate, $unapprovedCertificate)) {
        if ($null -ne $certificate) {
            foreach ($store in @("My", "Root", "TrustedPublisher")) {
                Remove-Item -LiteralPath ("Cert:\CurrentUser\{0}\{1}" -f $store, $certificate.Thumbprint) `
                    -Force -ErrorAction SilentlyContinue
            }
        }
    }
}
