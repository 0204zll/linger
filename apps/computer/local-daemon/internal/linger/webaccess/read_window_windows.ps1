$ErrorActionPreference = "Stop"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = $OutputEncoding } catch {}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(2.0, $BudgetSecs))
$root = [System.Windows.Automation.AutomationElement]::RootElement
$docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)

function Find-BrowserPid($profileDir) {
  try {
    $flag = "--user-data-dir=" + $profileDir
    $procs = Get-CimInstance Win32_Process | Where-Object {
      $_.CommandLine -and $_.CommandLine.Contains($flag) -and -not $_.CommandLine.Contains("--type=")
    }
    foreach ($p in $procs) {
      if ($p.ProcessId -gt 0) { return [int]$p.ProcessId }
    }
  } catch {}
  return 0
}

function Get-ElementValue($el) {
  try {
    $pat = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) {
      return [string]$pat.Current.Value
    }
  } catch {}
  return ""
}

function Extract-Doc($doc, $winTitle) {
  $url = Get-ElementValue $doc
  $title = [string]$doc.Current.Name
  if (-not $title) { $title = $winTitle }
  $texts = New-Object System.Collections.Generic.List[string]
  $links = New-Object System.Collections.Generic.List[object]
  $iframes = New-Object System.Collections.Generic.List[string]
  $hasPassword = $false
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($doc, 0, $false))
  $visited = 0
  while ($stack.Count -gt 0 -and $visited -lt 3000 -and [DateTime]::UtcNow -lt $deadline) {
    $item = $stack.Pop()
    $el = $item[0]
    $depth = $item[1]
    $inside = $item[2]
    $visited++
    try {
      $ct = $el.Current.ControlType
      if ($inside -and $ct -eq [System.Windows.Automation.ControlType]::Document) {
        $fu = Get-ElementValue $el
        if ($fu) { $iframes.Add($fu) }
        continue
      }
      if ($el.Current.IsPassword) {
        $hasPassword = $true
      }
      if ($ct -eq [System.Windows.Automation.ControlType]::Hyperlink) {
        $href = Get-ElementValue $el
        $name = ([string]$el.Current.Name).Trim()
        if ($href -and $name) {
          $links.Add(@{ title = $name; url = $href.Trim(); snippet = "" })
        }
      } elseif ($ct -eq [System.Windows.Automation.ControlType]::Text -or $ct -eq [System.Windows.Automation.ControlType]::Header) {
        $txt = ([string]$el.Current.Name).Trim()
        if ($txt -and ($texts.Count -eq 0 -or $texts[$texts.Count - 1] -ne $txt)) {
          $texts.Add($txt)
        }
      }
      if ($depth -lt 30) {
        $child = $walker.GetFirstChild($el)
        $children = New-Object System.Collections.Generic.List[object]
        while ($null -ne $child) {
          $children.Add($child)
          $child = $walker.GetNextSibling($child)
        }
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $stack.Push(@($children[$i], $depth + 1, $true))
        }
      }
    } catch {}
  }
  $joined = [string]::Join("`n", $texts)
  if ($joined.Length -gt 25000) { $joined = $joined.Substring(0, 25000) }
  return @{
    url = $url
    title = $title
    text = $joined
    has_password_input = $hasPassword
    iframe_urls = $iframes.ToArray()
    links = $links.ToArray()
  }
}

function Test-ValidSnapshotUrl($u) {
  if (-not $u) { return $false }
  $lower = $u.ToLowerInvariant()
  return (
    $lower -ne "about:blank" -and
    -not $lower.StartsWith("about:") -and
    -not $lower.StartsWith("chrome:") -and
    -not $lower.StartsWith("chrome-error:") -and
    -not $lower.StartsWith("edge:")
  )
}

function Test-CaptchaIframe($urls) {
  if ($null -eq $urls -or $urls.Count -eq 0) { return $false }
  foreach ($raw in $urls) {
    $u = ([string]$raw).ToLowerInvariant()
    if (
      $u.Contains("challenges.cloudflare.com") -or
      $u.Contains("hcaptcha.com") -or
      $u.Contains("recaptcha.net") -or
      $u.Contains("geo.captcha-delivery.com") -or
      $u.Contains("ct.captcha-delivery.com") -or
      $u.Contains("/recaptcha") -or
      $u.Contains("/sorry")
    ) {
      return $true
    }
  }
  return $false
}

$best = $null
$settledSince = $null
$settledMode = ""
$targetPid = 0
while ([DateTime]::UtcNow -lt $deadline) {
  try {
    if ($targetPid -le 0) {
      $targetPid = Find-BrowserPid $ProfileDir
    }
    if ($targetPid -le 0) {
      Start-Sleep -Milliseconds 200
      continue
    }
    $pidCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$targetPid)
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
    if ($null -ne $wins -and $wins.Count -gt 0) {
      for ($wi = 0; $wi -lt $wins.Count; $wi++) {
        $win = $wins[$wi]
        $doc = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCond)
        if ($null -eq $doc) { continue }
        $snap = Extract-Doc $doc ([string]$win.Current.Name)
        $best = $snap
        $validUrl = Test-ValidSnapshotUrl $snap.url
        $ready = if ($IsSerp -eq 1) { $snap.links.Count -gt 0 } else { $snap.text.Length -ge 200 }
        if ($validUrl -and ($ready -or $snap.has_password_input -or (Test-CaptchaIframe $snap.iframe_urls))) {
          if ($settledMode -ne "fast") {
            $settledMode = "fast"
            $settledSince = [DateTime]::UtcNow
          } elseif (([DateTime]::UtcNow - $settledSince).TotalMilliseconds -ge 800) {
            @{ ok = $true; data = $snap } | ConvertTo-Json -Depth 6 -Compress
            exit 0
          }
        } elseif ($validUrl -and ($snap.text.Length -gt 0 -or $snap.links.Count -gt 0)) {
          if ($settledMode -ne "slow") {
            $settledMode = "slow"
            $settledSince = [DateTime]::UtcNow
          } elseif (([DateTime]::UtcNow - $settledSince).TotalMilliseconds -ge 2500) {
            @{ ok = $true; data = $snap } | ConvertTo-Json -Depth 6 -Compress
            exit 0
          }
        } else {
          $settledMode = ""
          $settledSince = $null
        }
        break
      }
    }
  } catch {}
  Start-Sleep -Milliseconds 250
}

if ($null -ne $best) {
  @{ ok = $true; data = $best } | ConvertTo-Json -Depth 6 -Compress
  exit 0
}
@{ ok = $false; error = "Windows browser window document did not appear before timeout" } | ConvertTo-Json -Depth 4 -Compress
