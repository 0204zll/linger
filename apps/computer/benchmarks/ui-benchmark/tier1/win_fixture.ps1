param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("short-desk-read", "desk", "long-desk")]
    [string]$Task,

    [Parameter(Mandatory = $true)]
    [string]$OutDir,

    [string]$Code = "",
    [string]$Title = "",
    [string]$StopFile = ""
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$defaultCodes = @{
    "short-desk-read" = "FC3B6E"
    "desk"            = "A46638"
    "long-desk"       = "C152B2"
}
if ([string]::IsNullOrWhiteSpace($Code)) {
    $Code = $defaultCodes[$Task]
}

$routing = $Task -eq "long-desk"
if ([string]::IsNullOrWhiteSpace($Title)) {
    $Title = if ($routing) { "Routing test" } else { "Linger test panel" }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outPath = (Resolve-Path -LiteralPath $OutDir).Path
$journalPath = Join-Path $outPath "fixture-events.jsonl"
$readyPath = Join-Path $outPath "fixture-ready.json"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (-not (Test-Path -LiteralPath $journalPath)) {
    [System.IO.File]::WriteAllText($journalPath, "", $utf8NoBom)
}

function Write-EventLine {
    param([hashtable]$Payload)
    $Payload["ns"] = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() * 1000000L)
    $line = ($Payload | ConvertTo-Json -Compress) + "`n"
    [System.IO.File]::AppendAllText($journalPath, $line, $utf8NoBom)
}

$choices = @("Amber", "Blue", "Green")
$codeSum = 0
foreach ($ch in $Code.ToCharArray()) {
    $codeSum += [int][char]$ch
}

$state = @{
    Stage = 0
}

function Get-ExpectedChoice {
    return $choices[($codeSum + ($state.Stage * 2)) % 3]
}

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Name = "LingerUIBenchmarkForm"
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(80, 100)
$form.ClientSize = New-Object System.Drawing.Size(390, 170)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox = $false

$label = New-Object System.Windows.Forms.Label
$label.Location = New-Object System.Drawing.Point(15, 24)
$label.Size = New-Object System.Drawing.Size(360, 36)
$label.AutoSize = $false
$form.Controls.Add($label)

function Render-State {
    if ($routing) {
        if ($state.Stage -lt 5) {
            $label.Text = "Stage $($state.Stage + 1). Choose $(Get-ExpectedChoice)"
        } else {
            $label.Text = "Complete $Code"
        }
    } else {
        $label.Text = "Reference: $Code"
    }
}

$buttonNames = if ($routing) { $choices } else { @("Confirm") }
for ($idx = 0; $idx -lt $buttonNames.Count; $idx++) {
    $btnName = $buttonNames[$idx]
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = $btnName
    $btn.Name = "BenchButton_$btnName"
    $btn.Location = New-Object System.Drawing.Point((15 + ($idx * 120)), 90)
    $btn.Size = New-Object System.Drawing.Size(110, 34)
    $btn.Tag = $btnName
    $btn.Add_Click({
        param($sender, $eventArgs)
        if ($routing) {
            $choice = [string]$sender.Tag
            $ok = ($state.Stage -lt 5) -and ($choice -eq (Get-ExpectedChoice))
            Write-EventLine @{
                event   = "click"
                stage   = ($state.Stage + 1)
                choice  = $choice
                correct = $ok
            }
            if ($ok) {
                $state.Stage += 1
                Render-State
            }
        } else {
            Write-EventLine @{ event = "confirm" }
        }
    })
    $form.Controls.Add($btn)
}

Render-State

if (-not [string]::IsNullOrWhiteSpace($StopFile)) {
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 100
    $timer.Add_Tick({
        if (Test-Path -LiteralPath $StopFile) {
            $timer.Stop()
            $form.Close()
        }
    })
    $timer.Start()
}

$form.Add_Shown({
    $hwnd = $form.Handle.ToInt64()
    Write-EventLine @{
        event     = "shown"
        title     = $Title
        window_id = $hwnd
    }
    $ready = @{
        ready       = $true
        task        = $Task
        pid         = $PID
        fixture_pid = $PID
        window_id   = $hwnd
        title       = $Title
        app         = "Linger UI Benchmark"
        ready_ns    = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() * 1000000L)
    }
    $readyJson = $ready | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($readyPath, ($readyJson + "`n"), $utf8NoBom)
    [Console]::Out.WriteLine($readyJson)
    [Console]::Out.Flush()
})

[System.Windows.Forms.Application]::Run($form)
