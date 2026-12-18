param(
    [string]$OutputDirectory = (Join-Path $env:TEMP "Cormia-PA04-InteractiveRootTrust"),
    [ValidateRange(30, 3600)][int]$TimeoutSeconds = 3600
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$certificate = $null
$certificatePath = $null
$thumbprint = $null
$completed = $false

try {
    if (Test-Path -LiteralPath $OutputDirectory) {
        throw "The output directory already exists. Inspect it before retrying: $OutputDirectory"
    }

    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
    $certificatePath = Join-Path $OutputDirectory "Cormia-PA04-Ephemeral-CodeSigning.cer"

    $certificate = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject "CN=Cormia PA-04 Ephemeral Broker Fixture" `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -HashAlgorithm SHA256 `
        -KeyExportPolicy Exportable `
        -NotBefore (Get-Date).AddMinutes(-5) `
        -NotAfter (Get-Date).AddHours(4)

    $thumbprint = $certificate.Thumbprint
    [System.IO.File]::WriteAllBytes($certificatePath, $certificate.RawData)

    $myPath = "Cert:\CurrentUser\My\$thumbprint"
    $myCertificate = Get-Item -LiteralPath $myPath
    if (-not $myCertificate.HasPrivateKey) {
        throw "The per-user signing certificate was created without its private key."
    }

    $publicFileHash = (Get-FileHash -LiteralPath $certificatePath -Algorithm SHA256).Hash
    Write-Output 'PA-04 INTERACTIVE ROOT TRUST - REVIEW BEFORE INSTALLING'
    Write-Output ("Subject: " + $certificate.Subject)
    Write-Output ("Thumbprint: " + $thumbprint)
    Write-Output ("Public CER SHA-256: " + $publicFileHash)
    Write-Output ("NotAfter: " + $certificate.NotAfter.ToString('o'))
    Write-Output "Private key: remains in CurrentUser\My; it is NOT exported."
    Write-Output 'Scope: install this exact public certificate into Current User: Trusted Root Certification Authorities only.'
    Write-Output 'Do NOT choose Local Machine. Do NOT install any other certificate.'
    Write-Output ("Opening Windows certificate viewer: " + $certificatePath)

    Start-Process -FilePath $certificatePath | Out-Null

    Write-Output ""
    Write-Output "In the Windows certificate window:"
    Write-Output "1. Select Install Certificate."
    Write-Output "2. Choose Current User (not Local Machine)."
    Write-Output "3. Choose Place all certificates in the following store."
    Write-Output '4. Browse to Trusted Root Certification Authorities and select OK.'
    Write-Output "5. Review the subject and thumbprint above, then finish the import."
    Write-Output "The script waits for this exact certificate to appear in CurrentUser\Root."

    $rootPath = "Cert:\CurrentUser\Root\$thumbprint"
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (Test-Path -LiteralPath $rootPath) {
            $rootCertificate = Get-Item -LiteralPath $rootPath
            if ([Convert]::ToBase64String($rootCertificate.RawData) -ne [Convert]::ToBase64String($certificate.RawData)) {
                throw "A certificate with the target thumbprint exists in CurrentUser\Root but its DER does not match."
            }
            Write-Output "INTERACTIVE_CURRENTUSER_ROOT_IMPORT=PASS"
            Write-Output ("ROOT_THUMBPRINT_READBACK=PASS;" + $thumbprint)
            Write-Output ("EXISTING_CERTIFICATE_PATH=" + $certificatePath)
            Write-Output "NEXT: run Test-CormiaBrokerPackageTrust.ps1 -UsePreinstalledCurrentUserRootTrust -ExistingCertificatePath <path>."
            $completed = $true
            break
        }
        Start-Sleep -Seconds 1
    }

    if (-not $completed) {
        throw "Timed out waiting for the user-confirmed certificate import into CurrentUser\Root."
    }
}
finally {
    if (-not $completed -and -not [string]::IsNullOrWhiteSpace($thumbprint)) {
        $rootPath = "Cert:\CurrentUser\Root\$thumbprint"
        $myPath = "Cert:\CurrentUser\My\$thumbprint"
        foreach ($storePath in @($rootPath, ("Cert:\CurrentUser\CA\$thumbprint"), ("Cert:\CurrentUser\TrustedPeople\$thumbprint"), ("Cert:\CurrentUser\TrustedPublisher\$thumbprint"), $myPath)) {
            try {
                if (Test-Path -LiteralPath $storePath) {
                    Remove-Item -LiteralPath $storePath -Force -ErrorAction Stop
                }
                if (Test-Path -LiteralPath $storePath) {
                    throw "Certificate remained after cleanup: $storePath"
                }
                Write-Output ("INTERACTIVE_PREPARATION_CLEANUP=PASS;" + $storePath)
            }
            catch {
                Write-Warning ("INTERACTIVE_PREPARATION_CLEANUP_FAILED;" + $storePath + ";" + $_.Exception.Message)
            }
        }
        if (Test-Path -LiteralPath $OutputDirectory) {
            Remove-Item -LiteralPath $OutputDirectory -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}