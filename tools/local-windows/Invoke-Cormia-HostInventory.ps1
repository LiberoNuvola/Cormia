[CmdletBinding()]
param(
    [string]$RootPath,
    [ValidateRange(1,8)][int]$MaxDepth = 5,
    [ValidateRange(100,5000)][int]$MaxDirectories = 2500,
    [ValidateRange(10,500)][int]$MaxModelArtifacts = 100
)

$ErrorActionPreference = "Stop"
$ObservedAt = (Get-Date).ToString("o")
$StateRoot = Join-Path $env:LOCALAPPDATA "Cormia"
$OutputRoot = Join-Path $StateRoot "inventory"

function Select-InventoryRoot {
    if (-not [string]::IsNullOrWhiteSpace($RootPath)) {
        $resolved = [IO.Path]::GetFullPath($RootPath)
        if (-not (Test-Path -LiteralPath $resolved -PathType Container)) {
            throw "Cartella radice non trovata: $resolved"
        }
        return $resolved
    }

    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = "Seleziona la cartella radice da inventariare. L'audit è read-only."
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
        throw "Audit annullato."
    }
    return [IO.Path]::GetFullPath($dialog.SelectedPath)
}

function Quote-NativeArgument([string]$Value) {
    if ($null -eq $Value) { return '""' }
    return '"' + $Value.Replace('"','\"') + '"'
}

function Invoke-BoundedNative {
    param(
        [Parameter(Mandatory)][string]$Executable,
        [Parameter(Mandatory)][string[]]$Arguments,
        [ValidateRange(1,30)][int]$TimeoutSeconds = 6
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Executable
    $psi.Arguments = (($Arguments | ForEach-Object { Quote-NativeArgument ([string]$_) }) -join " ")
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    try {
        if (-not $process.Start()) {
            return [ordered]@{ ok=$false; exitCode=$null; timedOut=$false; output=""; error="Process start returned false." }
        }
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            try { $process.Kill() } catch {}
            return [ordered]@{ ok=$false; exitCode=$null; timedOut=$true; output=""; error="Timed out after $TimeoutSeconds seconds." }
        }
        $process.WaitForExit()
        $stdout = $stdoutTask.Result
        $stderr = $stderrTask.Result
        return [ordered]@{
            ok = ($process.ExitCode -eq 0)
            exitCode = $process.ExitCode
            timedOut = $false
            output = $stdout
            error = $stderr
        }
    } catch {
        return [ordered]@{ ok=$false; exitCode=$null; timedOut=$false; output=""; error=$_.Exception.Message }
    } finally {
        $process.Dispose()
    }
}

$selectedRoot = Select-InventoryRoot
$driveName = [IO.Path]::GetPathRoot($selectedRoot).TrimEnd("\")
$diskRecord = $null
try {
    $logical = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $driveName + "'") -ErrorAction Stop
    if ($logical) {
        $diskRecord = [ordered]@{
            device = $logical.DeviceID
            fileSystem = $logical.FileSystem
            sizeBytes = [int64]$logical.Size
            freeBytes = [int64]$logical.FreeSpace
        }
    }
} catch {}

$rootChildren = @(Get-ChildItem -LiteralPath $selectedRoot -Force -ErrorAction Stop)
$rootDirectories = @($rootChildren | Where-Object { $_.PSIsContainer } | ForEach-Object {
    [ordered]@{ name=$_.Name; path=$_.FullName; lastWriteTime=$_.LastWriteTime.ToString("o"); attributes=[string]$_.Attributes }
})
$rootFiles = @($rootChildren | Where-Object { -not $_.PSIsContainer } | ForEach-Object {
    [ordered]@{ name=$_.Name; bytes=[int64]$_.Length; lastWriteTime=$_.LastWriteTime.ToString("o") }
})

$excludedDirectoryNames = @(
    ".git","node_modules",".pnpm-store",".cache","cache","caches","llama-cache",
    "models","model","colibri-models","logs","data","runs","build","dist",
    "target","bin","obj","coverage",".venv","venv","vendor"
)
$directoryQueue = New-Object System.Collections.Queue
$directoryQueue.Enqueue([pscustomobject]@{ path=$selectedRoot; depth=0 })
$visitedDirectories = 0
$discoveredDirectories = New-Object System.Collections.Generic.List[object]
$modelCandidateRoots = New-Object System.Collections.Generic.List[string]
$repositoryPaths = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$repositoryTruncation = $false

$script:GitExe = $null
$gitCommand = Get-Command git -ErrorAction SilentlyContinue
if ($gitCommand) { $script:GitExe = $gitCommand.Source }

while ($directoryQueue.Count -gt 0) {
    if ($visitedDirectories -ge $MaxDirectories) {
        $repositoryTruncation = $true
        break
    }
    $current = $directoryQueue.Dequeue()
    $visitedDirectories++
    $currentPath = [string]$current.path

    $gitEntry = Join-Path $currentPath ".git"
    if (Test-Path -LiteralPath $gitEntry) {
        if ($script:GitExe) {
            $topResult = Invoke-BoundedNative -Executable $script:GitExe -Arguments @("-C",$currentPath,"rev-parse","--show-toplevel") -TimeoutSeconds 4
            if ($topResult.ok) { [void]$repositoryPaths.Add(([string]$topResult.output).Trim()) }
        }
    }

    if ([int]$current.depth -ge $MaxDepth) { continue }

    try {
        $dirs = @(Get-ChildItem -LiteralPath $currentPath -Directory -Force -ErrorAction Stop)
    } catch { continue }

    foreach ($dir in $dirs) {
        $name = $dir.Name
        if ($name -match '(?i)model|cache|colibri|granite') {
            if (-not $modelCandidateRoots.Contains($dir.FullName)) { $modelCandidateRoots.Add($dir.FullName) }
        }
        if ($excludedDirectoryNames -contains $name.ToLowerInvariant()) { continue }
        if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
        if ($discoveredDirectories.Count -lt 2500) {
            $discoveredDirectories.Add([ordered]@{
                path=$dir.FullName
                depth=([int]$current.depth + 1)
                lastWriteTime=$dir.LastWriteTime.ToString("o")
            })
        }
        $directoryQueue.Enqueue([pscustomobject]@{ path=$dir.FullName; depth=([int]$current.depth + 1) })
    }
}

function Get-GitResult([string]$RepoPath, [string[]]$GitArguments) {
    if (-not $script:GitExe) {
        return [ordered]@{ ok=$false; output=""; error="Git not found." }
    }
    return Invoke-BoundedNative -Executable $script:GitExe -Arguments (@("-C",$RepoPath) + $GitArguments) -TimeoutSeconds 5
}

function Get-GitText([string]$RepoPath, [string[]]$GitArguments) {
    $result = Get-GitResult -RepoPath $RepoPath -GitArguments $GitArguments
    if ($result.ok) { return ([string]$result.output).Trim() }
    return $null
}

function Sanitize-Remote([string]$Remote) {
    if ([string]::IsNullOrWhiteSpace($Remote)) { return $null }
    $value = $Remote.Trim()
    $value = [regex]::Replace($value, '(https?://)[^/@\s]+:[^/@\s]+@', '$1<redacted>@')
    $value = [regex]::Replace($value, '(https?://)[^/@\s]+@', '$1<redacted>@')
    return $value
}

function Get-RepositoryRecord([string]$RepoPath) {
    $remote = Get-GitText -RepoPath $RepoPath -GitArguments @("config","--get","remote.origin.url")
    $branchName = Get-GitText -RepoPath $RepoPath -GitArguments @("branch","--show-current")
    $head = Get-GitText -RepoPath $RepoPath -GitArguments @("rev-parse","HEAD")
    $lastCommit = Get-GitText -RepoPath $RepoPath -GitArguments @("log","-1","--format=%cI%x09%s")
    $upstream = Get-GitText -RepoPath $RepoPath -GitArguments @("rev-parse","--abbrev-ref","--symbolic-full-name","@{u}")
    $status = Get-GitText -RepoPath $RepoPath -GitArguments @("status","--porcelain=v1","-uall")
    $statusLines = @()
    if (-not [string]::IsNullOrWhiteSpace($status)) {
        $statusLines = @($status -split '\r?\n' | Where-Object { $_ })
    }
    $aheadBehind = $null
    if ($upstream) {
        $ab = Get-GitText -RepoPath $RepoPath -GitArguments @("rev-list","--left-right","--count",("HEAD..." + $upstream))
        if ($ab) { $aheadBehind = $ab }
    }
    $worktrees = Get-GitText -RepoPath $RepoPath -GitArguments @("worktree","list","--porcelain")
    return [ordered]@{
        path = $RepoPath
        gitDirectoryEntry = if (Test-Path -LiteralPath (Join-Path $RepoPath ".git") -PathType Leaf) { "worktree-file" } else { "directory-or-other" }
        origin = Sanitize-Remote $remote
        branch = $branchName
        head = $head
        lastCommit = $lastCommit
        upstream = $upstream
        aheadBehind = $aheadBehind
        dirty = ($statusLines.Count -gt 0)
        dirtyEntryCount = $statusLines.Count
        dirtyEntries = @($statusLines | Select-Object -First 250)
        dirtyEntriesTruncated = ($statusLines.Count -gt 250)
        worktreesPorcelain = $worktrees
    }
}

$repositories = @()
foreach ($repoPath in @($repositoryPaths | Sort-Object)) {
    $repositories += Get-RepositoryRecord $repoPath
}

$toolNames = @("git","node","npm","python","py","docker","pwsh","powershell","llama-server.exe","coli")
$tools = @()
foreach ($name in $toolNames) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) {
        $version = $null
        if ($name -in @("git","node","npm","python","py","docker")) {
            $ver = Invoke-BoundedNative -Executable $cmd.Source -Arguments @("--version") -TimeoutSeconds 3
            if ($ver.ok) { $version = (($ver.output -split '\r?\n')[0]).Trim() }
        }
        $tools += [ordered]@{ name=$name; source=$cmd.Source; version=$version }
    }
}

$interestingProcessNames = @("node.exe","llama-server.exe","colibri.exe","qwen36.exe","docker.exe","com.docker.backend.exe","com.docker.proxy.exe","python.exe","dagu.exe")
$processes = @()
try {
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop |
        Where-Object { $interestingProcessNames -contains $_.Name.ToLowerInvariant() } |
        ForEach-Object {
            [ordered]@{
                processId=[int]$_.ProcessId
                parentProcessId=[int]$_.ParentProcessId
                name=$_.Name
                executablePath=$_.ExecutablePath
                creationDate=if ($_.CreationDate) { ([Management.ManagementDateTimeConverter]::ToDateTime($_.CreationDate)).ToString("o") } else { $null }
            }
        })
} catch {}

$interestingServicePattern = '(?i)cormia|immortal|docker|llama|colibri|dagu'
$services = @()
try {
    $services = @(Get-CimInstance Win32_Service -ErrorAction Stop |
        Where-Object { $_.Name -match $interestingServicePattern -or $_.DisplayName -match $interestingServicePattern } |
        ForEach-Object {
            [ordered]@{ name=$_.Name; displayName=$_.DisplayName; state=$_.State; startMode=$_.StartMode; processId=[int]$_.ProcessId }
        })
} catch {}

$scheduledTasks = @()
try {
    if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
        $scheduledTasks = @(Get-ScheduledTask -ErrorAction Stop |
            Where-Object { $_.TaskName -match $interestingServicePattern -or $_.TaskPath -match $interestingServicePattern } |
            ForEach-Object { [ordered]@{ taskName=$_.TaskName; taskPath=$_.TaskPath; state=[string]$_.State } })
    }
} catch {}

$ports = @(8000,8525,18080,18181,18777,18778)
$listeners = @()
try {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop |
        Where-Object { $ports -contains [int]$_.LocalPort } |
        ForEach-Object {
            [ordered]@{ localAddress=$_.LocalAddress; localPort=[int]$_.LocalPort; owningProcessId=[int]$_.OwningProcess }
        })
} catch {}

$docker = [ordered]@{ installed=$false; context=$null; endpoint=$null; localEndpoint=$false; daemonReachable=$false; containers=@(); images=@(); volumes=@(); errors=@() }
$dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
if ($dockerCommand) {
    $docker.installed = $true
    $contextResult = Invoke-BoundedNative -Executable $dockerCommand.Source -Arguments @("context","show") -TimeoutSeconds 4
    if ($contextResult.ok) { $docker.context = (($contextResult.output -split '\r?\n')[0]).Trim() }
    if ($docker.context) {
        $endpointResult = Invoke-BoundedNative -Executable $dockerCommand.Source -Arguments @("context","inspect","--format","{{json .Endpoints.docker.Host}}",$docker.context) -TimeoutSeconds 4
        if ($endpointResult.ok) {
            try { $docker.endpoint = (ConvertFrom-Json (($endpointResult.output -split '\r?\n')[0])) } catch {}
        }
    }
    $docker.localEndpoint = ($docker.endpoint -match '^(npipe://|unix://|tcp://(127\.0\.0\.1|localhost):)')
    if ($docker.localEndpoint) {
        $psResult = Invoke-BoundedNative -Executable $dockerCommand.Source -Arguments @("ps","-a","--format","{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}") -TimeoutSeconds 8
        $docker.daemonReachable = $psResult.ok
        if ($psResult.ok) { $docker.containers = @($psResult.output -split '\r?\n' | Where-Object { $_ }) }
        else { $docker.errors += [string]$psResult.error }
        $imageResult = Invoke-BoundedNative -Executable $dockerCommand.Source -Arguments @("images","--digests","--format","{{.Repository}}|{{.Tag}}|{{.Digest}}|{{.ID}}") -TimeoutSeconds 8
        if ($imageResult.ok) { $docker.images = @($imageResult.output -split '\r?\n' | Where-Object { $_ } | Select-Object -First 200) }
        else { $docker.errors += [string]$imageResult.error }
        $volumeResult = Invoke-BoundedNative -Executable $dockerCommand.Source -Arguments @("volume","ls","--format","{{.Name}}") -TimeoutSeconds 8
        if ($volumeResult.ok) { $docker.volumes = @($volumeResult.output -split '\r?\n' | Where-Object { $_ } | Select-Object -First 200) }
        else { $docker.errors += [string]$volumeResult.error }
    } else {
        $docker.errors += "Docker query skipped: current context endpoint is not a recognized local endpoint."
    }
}

$modelSearchRoots = @(
    @($modelCandidateRoots) +
    @(
        $discoveredDirectories |
            Where-Object { [string]$_["path"] -match '(?i)model|cache|colibri|granite' } |
            ForEach-Object { [string]$_["path"] }
    )
) | Select-Object -Unique
$modelArtifacts = @()
foreach ($candidateRoot in $modelSearchRoots) {
    if ($modelArtifacts.Count -ge $MaxModelArtifacts) { break }
    try {
        $remaining = $MaxModelArtifacts - $modelArtifacts.Count
        $found = @(Get-ChildItem -LiteralPath $candidateRoot -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -in @(".gguf",".colibri",".safetensors",".onnx") } |
            Select-Object -First $remaining)
        foreach ($item in $found) {
            $modelArtifacts += [ordered]@{
                path=$item.FullName
                extension=$item.Extension
                bytes=[int64]$item.Length
                lastWriteTime=$item.LastWriteTime.ToString("o")
            }
        }
    } catch {}
}

$memory = $null
try {
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    $memory = [ordered]@{
        totalPhysicalBytes=[int64]$os.TotalVisibleMemorySize * 1KB
        freePhysicalBytes=[int64]$os.FreePhysicalMemory * 1KB
    }
} catch {}

$gpu = @()
try {
    $gpu = @(Get-CimInstance Win32_VideoController -ErrorAction Stop |
        ForEach-Object { [ordered]@{ name=$_.Name; adapterRamBytes=$_.AdapterRAM; driverVersion=$_.DriverVersion } })
} catch {}

New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null
$OutputPath = Join-Path $OutputRoot ("host-inventory-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")

# Build report dictionaries incrementally for Windows PowerShell 5.1 compatibility.
$scopeRecord = New-Object System.Collections.Specialized.OrderedDictionary
$scopeRecord.Add("rootPath", $selectedRoot)
$scopeRecord.Add("maxDepth", $MaxDepth)
$scopeRecord.Add("maxDirectories", $MaxDirectories)
$scopeRecord.Add("visitedDirectories", $visitedDirectories)
$scopeRecord.Add("repositoryScanTruncated", $repositoryTruncation)
$scopeRecord.Add("excludedDirectoryNames", $excludedDirectoryNames)

$hostRecord = New-Object System.Collections.Specialized.OrderedDictionary
$hostRecord.Add("computerName", $env:COMPUTERNAME)
$hostRecord.Add("osVersion", [Environment]::OSVersion.VersionString)
$hostRecord.Add("powershellVersion", $PSVersionTable.PSVersion.ToString())
$hostRecord.Add("memory", $memory)
$hostRecord.Add("gpu", $gpu)
$hostRecord.Add("disk", $diskRecord)

$safetyRecord = New-Object System.Collections.Specialized.OrderedDictionary
$safetyRecord.Add("repositoryFetchPerformed", $false)
$safetyRecord.Add("gitMutationPerformed", $false)
$safetyRecord.Add("serviceMutationPerformed", $false)
$safetyRecord.Add("modelStartedOrStopped", $false)
$safetyRecord.Add("containerStartedOrStopped", $false)
$safetyRecord.Add("configFilesRead", $false)
$safetyRecord.Add("processCommandLinesCollected", $false)
$safetyRecord.Add("credentialsCollected", $false)

$limitations = [string[]]@(
    "Directory scan is depth- and count-bounded; excluded cache/data/build folders are recorded but not recursively enumerated.",
    "Git state uses local metadata only; no fetch, pull, checkout, reset, stash or clean was run.",
    "Process command lines and configuration file contents are deliberately not collected.",
    "Docker inspection runs only when the selected Docker context resolves to a recognized local endpoint."
)

$report = New-Object System.Collections.Specialized.OrderedDictionary
$report.Add("schemaVersion", "1.0")
$report.Add("observedAt", $ObservedAt)
$report.Add("scope", $scopeRecord)
$report.Add("host", $hostRecord)
$report.Add("tools", $tools)
$report.Add("rootDirectories", $rootDirectories)
$report.Add("rootFiles", $rootFiles)
$report.Add("directoryMap", $discoveredDirectories.ToArray())
$report.Add("gitRepositories", $repositories)
$report.Add("processes", $processes)
$report.Add("services", $services)
$report.Add("scheduledTasks", $scheduledTasks)
$report.Add("tcpListeners", $listeners)
$report.Add("docker", $docker)
$report.Add("modelArtifacts", $modelArtifacts)
$report.Add("safety", $safetyRecord)
$report.Add("limitations", $limitations)

$report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $OutputPath -Encoding UTF8
Write-Host ""
Write-Host "[Cormia] Host inventory completed (read-only)." -ForegroundColor Cyan
Write-Host "Root: $selectedRoot"
Write-Host "Root directories: $($rootDirectories.Count)"
Write-Host "Git repositories found: $($repositories.Count)"
Write-Host "Interesting processes: $($processes.Count)"
Write-Host "Matching services: $($services.Count)"
Write-Host "TCP listeners inspected: $($listeners.Count)"
Write-Host "Model artifacts found: $($modelArtifacts.Count)"
Write-Host ""
Write-Host "JSON evidence saved to: $OutputPath"
Write-Host "Review and redact this private report before sharing it."
