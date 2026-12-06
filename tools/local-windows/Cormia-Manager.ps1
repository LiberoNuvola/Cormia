$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$StateRoot = Join-Path $env:LOCALAPPDATA "Cormia"
$ConfigPath = Join-Path $StateRoot "config.json"
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    [System.Windows.Forms.MessageBox]::Show("Configurazione locale non trovata. Esegui prima Install-Cormia.ps1.", "Cormia Manager") | Out-Null
    exit 1
}
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$worktree = [string]$config.workingTreeRoot
$scriptRoot = Join-Path $worktree "tools\local-windows"
$logDir = Join-Path $StateRoot "logs"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

$form = New-Object System.Windows.Forms.Form
$form.Text = "Cormia Manager — Local Development"
$form.StartPosition = "CenterScreen"
$form.Size = New-Object System.Drawing.Size(900, 650)
$form.MinimumSize = New-Object System.Drawing.Size(760, 520)

$header = New-Object System.Windows.Forms.Label
$header.Text = "Cormia Local Manager"
$header.Font = New-Object System.Drawing.Font("Segoe UI", 16, [System.Drawing.FontStyle]::Bold)
$header.Location = New-Object System.Drawing.Point(18, 14)
$header.Size = New-Object System.Drawing.Size(500, 32)
$form.Controls.Add($header)

$sub = New-Object System.Windows.Forms.Label
$sub.Text = "Repo: $($config.repository)    Branch: $($config.branch)"
$sub.Font = New-Object System.Drawing.Font("Segoe UI", 9)
$sub.Location = New-Object System.Drawing.Point(20, 50)
$sub.Size = New-Object System.Drawing.Size(820, 22)
$form.Controls.Add($sub)

$status = New-Object System.Windows.Forms.Label
$status.Text = "Worktree: $worktree"
$status.Font = New-Object System.Drawing.Font("Segoe UI", 8)
$status.Location = New-Object System.Drawing.Point(20, 74)
$status.Size = New-Object System.Drawing.Size(840, 34)
$form.Controls.Add($status)

$output = New-Object System.Windows.Forms.TextBox
$output.Location = New-Object System.Drawing.Point(20, 160)
$output.Size = New-Object System.Drawing.Size(845, 420)
$output.Anchor = "Top,Bottom,Left,Right"
$output.Multiline = $true
$output.ReadOnly = $true
$output.ScrollBars = "Both"
$output.WordWrap = $false
$output.Font = New-Object System.Drawing.Font("Consolas", 9)
$form.Controls.Add($output)

function Add-Output([string]$Text) {
    $output.AppendText($Text + [Environment]::NewLine)
}

function Invoke-ManagerScript([string]$Name, [string]$FileName) {
    $scriptPath = Join-Path $scriptRoot $FileName
    if (-not (Test-Path -LiteralPath $scriptPath)) {
        [System.Windows.Forms.MessageBox]::Show("Script non trovato: $scriptPath", "Cormia Manager") | Out-Null
        return
    }

    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $stdout = Join-Path $logDir ("manager-" + $Name + "-" + $stamp + ".out.log")
    $stderr = Join-Path $logDir ("manager-" + $Name + "-" + $stamp + ".err.log")
    $powershell = Join-Path $PSHOME "powershell.exe"
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $scriptPath + '"'

    $output.Clear()
    Add-Output ("Cormia — " + $Name)
    Add-Output ("Avvio: " + (Get-Date).ToString("o"))
    Add-Output "Nessun privilegio amministrativo viene richiesto."
    $form.Cursor = [System.Windows.Forms.Cursors]::WaitCursor
    $form.Refresh()

    try {
        $process = Start-Process -FilePath $powershell -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        if (Test-Path -LiteralPath $stdout) {
            $text = Get-Content -LiteralPath $stdout -Raw
            if ($text) { Add-Output $text }
        }
        if (Test-Path -LiteralPath $stderr) {
            $text = Get-Content -LiteralPath $stderr -Raw
            if ($text) { Add-Output ("[stderr]" + [Environment]::NewLine + $text) }
        }
        Add-Output ""
        if ($process.ExitCode -eq 0) {
            Add-Output ("COMPLETATO — exit code 0. Log: " + $stdout)
        } else {
            Add-Output ("ERRORE — exit code " + $process.ExitCode + ". Log: " + $stderr)
        }
    } catch {
        Add-Output ("ERRORE: " + $_.Exception.Message)
    } finally {
        $form.Cursor = [System.Windows.Forms.Cursors]::Default
    }
}

function New-Button([string]$Text, [int]$Left, [int]$Width, [scriptblock]$Action) {
    $button = New-Object System.Windows.Forms.Button
    $button.Text = $Text
    $button.Location = New-Object System.Drawing.Point($Left, 115)
    $button.Size = New-Object System.Drawing.Size($Width, 32)
    $button.Add_Click($Action)
    $form.Controls.Add($button)
}

New-Button "Aggiorna" 20 135 { Invoke-ManagerScript "update" "Update-Cormia.ps1" }
New-Button "Diagnostica" 165 125 { Invoke-ManagerScript "doctor" "Invoke-Cormia-Doctor.ps1" }
New-Button "Test Core" 300 95 { Invoke-ManagerScript "tests" "Invoke-Cormia-CoreTests.ps1" }
New-Button "Apri worktree" 405 115 {
    if (Test-Path -LiteralPath $worktree) { Start-Process explorer.exe -ArgumentList ('"' + $worktree + '"') }
}
New-Button "Apri inventario" 530 125 {
    $inventoryPath = Join-Path $StateRoot "inventory"
    if (-not (Test-Path -LiteralPath $inventoryPath)) {
        New-Item -ItemType Directory -Path $inventoryPath -Force | Out-Null
    }
    Start-Process explorer.exe -ArgumentList ('"' + $inventoryPath + '"')
}
New-Button "GitHub" 665 85 {
    Start-Process "https://github.com/LiberoNuvola/Cormia/tree/work/exp-generalization-crosswalk"
}
New-Button "Notion" 760 85 {
    Start-Process "https://app.notion.com/p/42ec4454d6d581d4bed5d9fff89859d7"
}

$form.Add_Shown({
    Add-Output "Worktree operativo: $worktree"
    Add-Output "Branch: $($config.branch)"
    Add-Output "Repository principale: $($config.repositoryRoot)"
    Add-Output ""
    Add-Output "Usa Aggiorna da GitHub per ricevere le modifiche committate sul ramo remoto."
    Add-Output "L'aggiornamento è fast-forward-only e viene rifiutato se il worktree è sporco."
    Add-Output "La diagnostica è read-only. I test eseguono solo la suite runtime/core."
})
[void]$form.ShowDialog()
