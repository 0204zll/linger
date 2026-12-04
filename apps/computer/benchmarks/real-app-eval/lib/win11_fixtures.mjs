/**
 * win11_fixtures.mjs — Local Windows 11 interactive desktop session checks,
 * GUI launcher helpers (direct or `/IT /RL LIMITED` Scheduled Task fallback),
 * WinUI 3 Notepad TabState cleanup, and pure-Node PNG fixture helpers (`W1-W10`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sanitizeFileToken } from "./env.mjs";
import {
  buildWinTaskXmlPowerShellLines,
  makeNonce,
} from "./fixture_common.mjs";

export function readPossiblyUtf16File(filePath) {
  const raw = fs.readFileSync(filePath);
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.subarray(2).toString("utf16le");
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(raw.length - 2);
    for (let i = 2; i + 1 < raw.length; i += 2) {
      swapped[i - 2] = raw[i + 1];
      swapped[i - 1] = raw[i];
    }
    return swapped.toString("utf16le");
  }
  return raw.toString("utf8");
}

export function runLocalPowerShell(psScript, timeoutMs = 20_000) {
  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ],
    {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

export function preflightWin11Desktop() {
  if (process.platform !== "win32") {
    return { ok: false, skipReason: "SKIP_WIN11_ONLY" };
  }
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WtsEvalHelper {
  [DllImport("kernel32.dll")]
  public static extern uint WTSGetActiveConsoleSessionId();
}
"@
$activeSid = [WtsEvalHelper]::WTSGetActiveConsoleSessionId()
$curSid = (Get-Process -Id $PID).SessionId
$curUser = $env:USERNAME
$explorers = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | ForEach-Object {
  $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner
  [pscustomobject]@{ sessionId = $_.SessionId; user = $o.User }
})
$logonUis = @(Get-Process -Name LogonUI | Where-Object { $_.SessionId -eq $activeSid })
$activeUserExplorer = @($explorers | Where-Object { $_.sessionId -eq $activeSid -and $_.user -ieq $curUser })
$unlocked = ($activeUserExplorer.Count -gt 0) -and ($logonUis.Count -eq 0)
[pscustomobject]@{
  unlocked = $unlocked
  currentSessionId = $curSid
  activeConsoleSessionId = $activeSid
} | ConvertTo-Json -Compress
`;
  try {
    const raw = runLocalPowerShell(ps, 15_000).trim();
    const info = JSON.parse(raw.split(/\r?\n/).pop() || "{}");
    if (!info.unlocked) {
      return { ok: false, skipReason: "SKIP_WIN11_CONSOLE_LOCKED", info };
    }
    return { ok: true, info };
  } catch {
    return { ok: false, skipReason: "SKIP_WIN11_PREFLIGHT_FAILED" };
  }
}

export function launchWin11Interactive(
  psScript,
  tag = "prep",
  waitMs = 15_000,
) {
  if (process.platform !== "win32") return;
  const pre = preflightWin11Desktop();
  if (
    pre.info &&
    Number(pre.info.currentSessionId) ===
      Number(pre.info.activeConsoleSessionId)
  ) {
    runLocalPowerShell(psScript, Math.max(15_000, waitMs + 5_000));
    return;
  }

  const safeTag = sanitizeFileToken(tag, "prep");
  const id = `${safeTag}_${Date.now().toString().slice(-6)}_${makeNonce(4)}`;
  const taskName = `LingerEvalPrep_${id}`;
  const tmpDir = path.join(os.tmpdir(), "linger-win11-prep");
  fs.mkdirSync(tmpDir, { recursive: true });
  const scriptPath = path.join(tmpDir, `${id}.ps1`);
  const xmlPath = path.join(tmpDir, `${id}.xml`);
  const donePath = path.join(tmpDir, `${id}.done`);
  fs.writeFileSync(
    scriptPath,
    `${psScript}\r\nSet-Content -Path '${donePath.replace(/'/g, "''")}' -Value 'ok' -Encoding UTF8\r\n`,
    "utf8",
  );

  const runnerPs = [
    `$scriptPath = '${scriptPath.replace(/'/g, "''")}'`,
    `$xmlPath = '${xmlPath.replace(/'/g, "''")}'`,
    `$donePath = '${donePath.replace(/'/g, "''")}'`,
    `$taskName = '${taskName.replace(/'/g, "''")}'`,
    "try {",
    ...buildWinTaskXmlPowerShellLines({
      scriptPathVar: "$scriptPath",
      xmlPathVar: "$xmlPath",
      executionTimeLimit: "PT15M",
    }).map((l) => `  ${l}`),
    "  schtasks /Create /TN $taskName /F /XML $xmlPath | Out-Null",
    "  if ($LASTEXITCODE -ne 0) { throw ('schtasks /Create failed with exit code ' + $LASTEXITCODE) }",
    "  schtasks /Run /TN $taskName | Out-Null",
    "  if ($LASTEXITCODE -ne 0) { throw ('schtasks /Run failed with exit code ' + $LASTEXITCODE) }",
    `  $deadline = [DateTime]::UtcNow.AddMilliseconds(${waitMs})`,
    "  while (-not (Test-Path $donePath) -and [DateTime]::UtcNow -lt $deadline) {",
    "    Start-Sleep -Milliseconds 200",
    "  }",
    "} finally {",
    "  $ErrorActionPreference = 'Continue'",
    "  schtasks /End /TN $taskName 2>$null | Out-Null",
    "  schtasks /Delete /TN $taskName /F 2>$null | Out-Null",
    "  Remove-Item -Force -ErrorAction SilentlyContinue $scriptPath, $xmlPath, $donePath",
    "}",
  ].join("\n");
  try {
    runLocalPowerShell(runnerPs, Math.max(25_000, waitMs + 15_000));
  } finally {
    try {
      runLocalPowerShell(
        `$ErrorActionPreference = 'Continue'; schtasks /End /TN '${taskName.replace(/'/g, "''")}' 2>$null | Out-Null; schtasks /Delete /TN '${taskName.replace(/'/g, "''")}' /F 2>$null | Out-Null`,
        10_000,
      );
    } catch {
      // ignore
    }
    try {
      fs.rmSync(scriptPath, { force: true });
      fs.rmSync(xmlPath, { force: true });
      fs.rmSync(donePath, { force: true });
    } catch {
      // ignore
    }
  }
}

export function closeWin11ExplorerFolderWindows(prefixPath) {
  if (process.platform !== "win32" || !prefixPath) return;
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$target = [System.IO.Path]::GetFullPath('${String(prefixPath).replace(/'/g, "''")}').TrimEnd('\\').ToLowerInvariant()
$shell = New-Object -ComObject Shell.Application
foreach ($win in @($shell.Windows())) {
  try {
    $folderPath = $win.Document.Folder.Self.Path
    if ($folderPath) {
      $norm = [System.IO.Path]::GetFullPath($folderPath).TrimEnd('\\').ToLowerInvariant()
      if ($norm -eq $target -or $norm.StartsWith($target + '\\')) {
        $win.Quit()
      }
    }
  } catch {}
}
Start-Sleep -Milliseconds 250
`;
  try {
    runLocalPowerShell(ps, 10_000);
  } catch {
    // ignore
  }
}

export function cleanWin11TestApps({ includeSettings = false } = {}) {
  if (process.platform !== "win32") return;
  const extra = includeSettings ? ",SystemSettings" : "";
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
Stop-Process -Name CalculatorApp,Notepad,mspaint,Photos,Microsoft.Photos${extra} -Force
Get-ChildItem "$env:LOCALAPPDATA\\Packages\\Microsoft.WindowsNotepad_*\\LocalState\\TabState" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
Get-ChildItem "$env:LOCALAPPDATA\\Packages\\Microsoft.WindowsNotepad_*\\LocalState\\WindowState" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
Start-Sleep -Milliseconds 300
`;
  try {
    runLocalPowerShell(ps, 15_000);
  } catch {
    // ignore cleanup errors
  }
}
