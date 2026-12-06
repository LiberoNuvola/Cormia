$ErrorActionPreference = "Stop"
$ConfigPath = Join-Path $env:LOCALAPPDATA "Cormia\config.json"
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Configurazione Cormia assente. Esegui prima Install-Cormia.ps1."
}
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$worktree = [string]$config.workingTreeRoot
$repoRoot = [string]$config.repositoryRoot
$branch = [string]$config.branch
$observedAt = (Get-Date).ToString("o")
$stateRoot = Join-Path $env:LOCALAPPDATA "Cormia"
$inventoryDir = Join-Path $stateRoot "inventory"
New-Item -ItemType Directory -Path $inventoryDir -Force | Out-Null

function Get-CommandVersion([string]$Name, [string[]]$Arguments) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $command) { return [ordered]@{ installed = $false; version = $null } }
    $output = & $Name @Arguments 2>&1
    return [ordered]@{ installed = $true; version = (($output | Select-Object -First 1) -join "").Trim() }
}

function Get-GitValue([string]$Path, [string[]]$Arguments) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $output = & git -C $Path @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return (($output | Select-Object -First 1) -join "").Trim()
}

function Test-TcpPort([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        $connected = $async.AsyncWaitHandle.WaitOne(900)
        if (-not $connected) { return $false }
        $client.EndConnect($async)
        return $client.Connected
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Test-HttpGet([string]$Url) {
    try {
        $request = [System.Net.HttpWebRequest]::Create($Url)
        $request.Method = "GET"
        $request.Timeout = 1400
        $request.ReadWriteTimeout = 1400
        $request.AllowAutoRedirect = $false
        $response = $request.GetResponse()
        $status = [int]$response.StatusCode
        $response.Close()
        return [ordered]@{ reachable = $true; statusCode = $status }
    } catch [System.Net.WebException] {
        if ($_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
            $_.Exception.Response.Close()
            return [ordered]@{ reachable = $true; statusCode = $status }
        }
        return [ordered]@{ reachable = $false; statusCode = $null }
    } catch {
        return [ordered]@{ reachable = $false; statusCode = $null }
    }
}

$ports = @(
    [ordered]@{ name = "Granite / llama.cpp"; port = 18080; probe = "http://127.0.0.1:18080/v1/models"; processIds = @() },
    [ordered]@{ name = "Colibri"; port = 8000; probe = "http://127.0.0.1:8000/v1/models"; processIds = @() },
    [ordered]@{ name = "Control Room"; port = 18777; probe = $null; processIds = @() },
    [ordered]@{ name = "Dagu UI"; port = 8525; probe = $null; processIds = @() }
)

foreach ($item in $ports) {
    $item.listening = Test-TcpPort -Port $item.port
    if ($item.probe) {
        $item.http = Test-HttpGet -Url $item.probe
    }
    try {
        $connections = @(Get-NetTCPConnection -State Listen -LocalPort $item.port -ErrorAction Stop)
        $item.processIds = @($connections | Select-Object -ExpandProperty OwningProcess -Unique)
    } catch {
        $item.processIds = @()
    }
}

$gitStatus = $null
if (Test-Path -LiteralPath $worktree) {
    $gitStatus = @(& git -C $worktree status --porcelain 2>$null)
}
$repoSnapshot = [ordered]@{
    repository = $config.repository
    remoteUrl = $config.remoteUrl
    repositoryRoot = $repoRoot
    workingTreeRoot = $worktree
    branchExpected = $branch
    branchObserved = Get-GitValue $worktree @("branch", "--show-current")
    head = Get-GitValue $worktree @("rev-parse", "HEAD")
    remoteHead = Get-GitValue $repoRoot @("ls-remote", "--heads", "origin", $branch)
    dirty = [bool](($gitStatus -join "").Trim().Length -gt 0)
}
if ($repoSnapshot.remoteHead) {
    $repoSnapshot.remoteHead = ($repoSnapshot.remoteHead -split "\s+")[0]
}
$dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
$docker = [ordered]@{
    installed = [bool]$dockerCommand
    clientVersion = $null
    serverReachable = $false
    serverVersion = $null
}
if ($docker.installed) {
    $clientInfo = & docker version --format "{{.Client.Version}}" 2>$null
    if ($LASTEXITCODE -eq 0) {
        $docker.clientVersion = (($clientInfo | Select-Object -First 1) -join "").Trim()
    }
    $dockerInfo = & docker info --format "{{.ServerVersion}}" 2>$null
    $docker.serverReachable = ($LASTEXITCODE -eq 0)
    if ($docker.serverReachable) {
        $docker.serverVersion = (($dockerInfo | Select-Object -First 1) -join "").Trim()
    }
}

$report = [ordered]@{
    schemaVersion = "1.0"
    observedAt = $observedAt
    host = [ordered]@{
        alias = $env:COMPUTERNAME
        os = [Environment]::OSVersion.VersionString
        powershell = $PSVersionTable.PSVersion.ToString()
        node = Get-CommandVersion "node" @("--version")
        git = Get-CommandVersion "git" @("--version")
        docker = $docker
    }
    repository = $repoSnapshot
    endpoints = $ports
    note = "Read-only inventory. No services were started/stopped; no model inference was issued."
}

$fileName = "snapshot-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json"
$outputPath = Join-Path $inventoryDir $fileName
$report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $outputPath -Encoding UTF8
$report | ConvertTo-Json -Depth 10
Write-Host ""
Write-Host "[Cormia] Snapshot locale salvato in: $outputPath"
