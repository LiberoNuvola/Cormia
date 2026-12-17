$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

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
        dotnet build $fixture.Project --configuration Release --output $fixture.Output --nologo
        if ($LASTEXITCODE -ne 0) {
            throw "Could not build fixture $($fixture.Project)."
        }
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
        & $signToolPath sign /fd SHA256 /f $entry.Pfx /p "ephemeral-test-only" $entry.Path
        if ($LASTEXITCODE -ne 0) {
            throw "SignTool failed to sign $($entry.Path)."
        }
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
    dotnet run --project .\BrokerPackageTrust.csproj --configuration Release --no-build -- `
        $approvedExe `
        $unapprovedExe `
        $unsignedExe `
        $tamperedExe `
        $oldExe `
        $wrongProductExe `
        $fingerprint `
        "Cormia Broker Trust Fixture" `
        "1.2.0.0"

    if ($LASTEXITCODE -ne 0) {
        throw "Broker package trust conformance failed."
    }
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
