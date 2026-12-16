[CmdletBinding()]
param(
    [string[]]$ServiceNames = @('CormiaHostAuthority', 'CormiaRuntime')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:OS -ne 'Windows_NT') {
    throw 'This probe is Windows-only.'
}

if ($ServiceNames.Count -lt 1 -or $ServiceNames.Count -gt 8) {
    throw 'Supply between 1 and 8 service names.'
}

function Get-ServiceSidCandidate {
    param([Parameter(Mandatory = $true)][string]$Name)
    if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$') {
        throw "Invalid service name: $Name"
    }
    $normalized = $Name.ToUpperInvariant()
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($normalized)
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    try { $digest = $sha1.ComputeHash($bytes) }
    finally { $sha1.Dispose() }
    $rids = New-Object 'System.UInt32[]' 5
    [Buffer]::BlockCopy($digest, 0, $rids, 0, 20)
    return 'S-1-5-80-' + (($rids | ForEach-Object { [string]$_ }) -join '-')
}

function Get-ScServiceSid {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$CandidateSid
    )
    $scPath = Join-Path $env:SystemRoot 'System32\sc.exe'
    try {
        $output = @(& $scPath showsid $Name 2>&1)
        $exitCode = $LASTEXITCODE
        $joined = ($output | ForEach-Object { [string]$_ }) -join "`n"
        $match = [regex]::Match($joined, '(?i)\bS-1-5-80-(?:\d+-){4}\d+\b')
        if ($exitCode -eq 0 -and $match.Success) {
            $sid = $match.Value.ToUpperInvariant()
            return [pscustomobject]@{
                status = 'success'
                exitCode = 0
                serviceSid = $sid
                matchesCandidate = ($sid -eq $CandidateSid.ToUpperInvariant())
            }
        }
        return [pscustomobject]@{
            status = if ($exitCode -eq 0) { 'sid-not-found-in-output' } else { 'sc-command-failed' }
            exitCode = [int]$exitCode
            serviceSid = $null
            matchesCandidate = $false
        }
    }
    catch {
        return [pscustomobject]@{
            status = 'sc-command-error'
            exitCode = $null
            serviceSid = $null
            matchesCandidate = $false
        }
    }
}

function Get-ServiceIdentityRecord {
    param([Parameter(Mandatory = $true)][string]$Name)
    $candidateSid = Get-ServiceSidCandidate -Name $Name
    $scSid = Get-ScServiceSid -Name $Name -CandidateSid $candidateSid

    $service = $null
    $serviceQueryStatus = 'success'
    $serviceQueryError = $null
    try {
        $escapedName = $Name.Replace("'", "''")
        $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='$escapedName'" -ErrorAction Stop
    }
    catch {
        $serviceQueryStatus = 'failed'
        $serviceQueryError = [string]$_.CategoryInfo.Category
    }

    $resolvedSid = $null
    $sidResolution = 'not-registered-or-unresolved'
    $sidType = 'not-registered'
    $state = 'not-registered'
    $startName = $null

    if ($null -ne $service) {
        $state = [string]$service.State
        $startName = [string]$service.StartName
        try {
            $account = New-Object System.Security.Principal.NTAccount('NT SERVICE', $Name)
            $resolvedSid = $account.Translate([System.Security.Principal.SecurityIdentifier]).Value
            $sidResolution = if ($resolvedSid -eq $candidateSid) { 'resolved-and-matched' } else { 'resolved-but-mismatched' }
        }
        catch {
            $sidResolution = 'service-account-name-not-resolvable'
        }

        $scOutput = @(& "$env:SystemRoot\System32\sc.exe" qsidtype $Name 2>&1)
        if ($LASTEXITCODE -eq 0) {
            $joined = ($scOutput | ForEach-Object { [string]$_ }) -join ' '
            if ($joined -match 'UNRESTRICTED') { $sidType = 'unrestricted' }
            elseif ($joined -match 'RESTRICTED') { $sidType = 'restricted' }
            elseif ($joined -match 'NONE') { $sidType = 'none' }
            else { $sidType = 'query-succeeded-unclassified' }
        }
        else { $sidType = 'query-failed' }
    }

    [pscustomobject]@{
        serviceName = $Name
        accountName = "NT SERVICE\$Name"
        serviceQueryStatus = $serviceQueryStatus
        serviceQueryError = $serviceQueryError
        serviceRegistered = ($null -ne $service)
        serviceState = $state
        serviceStartName = $startName
        candidateServiceSid = $candidateSid
        scServiceSid = $scSid.serviceSid
        scShowsidStatus = $scSid.status
        scShowsidExitCode = $scSid.exitCode
        scServiceSidMatchesCandidate = $scSid.matchesCandidate
        osResolvedServiceSid = $resolvedSid
        sidResolution = $sidResolution
        serviceSidType = $sidType
        # This remains false until Windows resolves the NT SERVICE account for a registered service.
        candidateIsVerified = ($sidResolution -eq 'resolved-and-matched')
    }
}

if (-not ('CormiaNativeNamedPipeApiProbeV011' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CormiaNativeNamedPipeApiProbeV011
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetModuleHandleW", SetLastError = true)]
    public static extern IntPtr GetModuleHandleW(string moduleName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "LoadLibraryW", SetLastError = true)]
    public static extern IntPtr LoadLibraryW(string fileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, ExactSpelling = true, SetLastError = true)]
    public static extern IntPtr GetProcAddress(IntPtr module, string procName);

    public static bool HasExport(string moduleName, string procName)
    {
        IntPtr module = GetModuleHandleW(moduleName);
        if (module == IntPtr.Zero) module = LoadLibraryW(moduleName);
        if (module == IntPtr.Zero) return false;
        return GetProcAddress(module, procName) != IntPtr.Zero;
    }
}
'@
}

$nativeApiRequirements = @(
    [pscustomobject]@{ api = 'CreateNamedPipeW'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'ConnectNamedPipe'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'DisconnectNamedPipe'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'GetNamedPipeClientProcessId'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'ReadFile'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'WriteFile'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'CloseHandle'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'LocalFree'; module = 'kernel32.dll' },
    [pscustomobject]@{ api = 'ImpersonateNamedPipeClient'; module = 'advapi32.dll' },
    [pscustomobject]@{ api = 'RevertToSelf'; module = 'advapi32.dll' },
    [pscustomobject]@{ api = 'OpenThreadToken'; module = 'advapi32.dll' },
    [pscustomobject]@{ api = 'GetTokenInformation'; module = 'advapi32.dll' },
    [pscustomobject]@{ api = 'ConvertStringSecurityDescriptorToSecurityDescriptorW'; module = 'advapi32.dll' }
)

$nativeApiChecks = @(
    foreach ($required in $nativeApiRequirements) {
        $available = [CormiaNativeNamedPipeApiProbeV011]::HasExport($required.module, $required.api)
        [pscustomobject]@{
            api = $required.api
            module = $required.module
            available = [bool]$available
        }
    }
)
$nativeNamedPipeApisAvailable = -not ($nativeApiChecks | Where-Object { -not $_.available })

$pipeSecurityType = [Type]::GetType('System.IO.Pipes.PipeSecurity, System.IO.Pipes.AccessControl', $false)
if ($null -eq $pipeSecurityType) {
    $pipeSecurityType = [Type]::GetType('System.IO.Pipes.PipeSecurity, System.Core', $false)
}
$managedPipeSecurityTypeAvailable = ($null -ne $pipeSecurityType)

$records = @(
    foreach ($name in $ServiceNames) { Get-ServiceIdentityRecord -Name $name }
)

$result = [pscustomobject]@{
    schemaVersion = 'cormia-windows-service-identity-preflight-v0.1.1'
    probeMode = 'read-only-scm-sid-and-native-named-pipe-api-discovery'
    osVersion = [Environment]::OSVersion.Version.ToString()
    identities = $records
    nativeNamedPipeApisAvailable = [bool]$nativeNamedPipeApisAvailable
    nativeNamedPipeApiChecks = $nativeApiChecks
    pipeRejectRemoteClientsFlag = '0x00000008'
    managedPipeSecurityTypeAvailable = [bool]$managedPipeSecurityTypeAvailable
    # Kept for consumers of v0.1.0; this is the managed .NET PipeSecurity type check only.
    pipeSecurityApiAvailable = [bool]$managedPipeSecurityTypeAvailable
    pipeSecurityApiMeaning = 'legacy-field: managed .NET PipeSecurity type availability; not native Win32 named-pipe API availability'
    createsServices = $false
    changesServiceConfiguration = $false
    createsPipes = $false
    changesAcl = $false
    createsKeys = $false
    changesTpm = $false
}

$result | ConvertTo-Json -Depth 7
