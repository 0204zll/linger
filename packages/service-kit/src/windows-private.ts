import path from "node:path";

export const WINDOWS_PRIVATE_PREAMBLE = String.raw`$ErrorActionPreference = 'Stop'
# This fixed Windows PowerShell script uses only its own built-in modules.
# A caller's PowerShell 7 modules can prevent Get-Acl from loading.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$script:isAdministrator = $null
# Emit Win32 P/Invoke stubs directly in memory without invoking csc.exe or
# writing temporary assemblies that AV/WDAC/AppLocker may block.
function Ensure-LingerWin32Native {
  if ('LingerWin32Native' -as [type]) { return }
  $asm = [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('LingerWin32'),
    [Reflection.Emit.AssemblyBuilderAccess]::Run
  )
  $mod = $asm.DefineDynamicModule('LingerWin32')
  $tb = $mod.DefineType('LingerWin32Native', [Reflection.TypeAttributes]'Public,Abstract,Sealed')
  $ma = [Reflection.MethodAttributes]'Public,Static,HideBySig,PinvokeImpl'
  $cc = [Runtime.InteropServices.CallingConvention]::Winapi
  $cs = [Runtime.InteropServices.CharSet]::Unicode
  foreach ($def in @(
    @('OpenProcessToken', 'advapi32.dll', [bool], @([IntPtr], [uint32], [IntPtr].MakeByRefType())),
    @('GetTokenInformation', 'advapi32.dll', [bool], @([IntPtr], [int], [IntPtr].MakeByRefType(), [int], [int].MakeByRefType())),
    @('CheckTokenMembership', 'advapi32.dll', [bool], @([IntPtr], [byte[]], [bool].MakeByRefType())),
    @('GetCurrentProcess', 'kernel32.dll', [IntPtr], [Type]::EmptyTypes),
    @('CloseHandle', 'kernel32.dll', [bool], @([IntPtr]))
  )) {
    $m = $tb.DefinePInvokeMethod($def[0], $def[1], $ma, [Reflection.CallingConventions]::Standard, $def[2], [Type[]]$def[3], $cc, $cs)
    $m.SetImplementationFlags($m.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
  }
  $null = $tb.CreateType()
}
function Test-LinkedTokenAdministrator {
  Ensure-LingerWin32Native
  $administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  $binary = [byte[]]::new($administrators.BinaryLength)
  $administrators.GetBinaryForm($binary, 0)
  $token = [IntPtr]::Zero
  if (-not [LingerWin32Native]::OpenProcessToken([LingerWin32Native]::GetCurrentProcess(), [uint32]0x0008, [ref]$token)) { return $false }
  $linked = [IntPtr]::Zero
  $returned = 0
  try {
    if (-not [LingerWin32Native]::GetTokenInformation($token, 19, [ref]$linked, [IntPtr]::Size, [ref]$returned)) { return $false }
  } finally {
    $null = [LingerWin32Native]::CloseHandle($token)
  }
  try {
    $member = $false
    $checked = [LingerWin32Native]::CheckTokenMembership($linked, $binary, [ref]$member)
    return [bool]($checked -and $member)
  } finally {
    $null = [LingerWin32Native]::CloseHandle($linked)
  }
}
# Administrators enabled in this token, or in the elevated token UAC links to
# it (an administrator running without elevation). Standard users lack a linked
# token, so GetTokenInformation(TokenLinkedToken) fails and returns false.
function Test-Administrator {
  if ($null -ne $script:isAdministrator) { return $script:isAdministrator }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $script:isAdministrator = $true
    return $true
  }
  $script:isAdministrator = Test-LinkedTokenAdministrator
  return $script:isAdministrator
}
function Format-PrivateFailure([string]$Code, [string]$Stage, [string]$Ancestor, [string]$Sid, $Exception) {
  try {
    if ($Code -cmatch '^[A-Z][A-Z_]+$') {
      if (-not $Ancestor -and -not $Sid) { return $Code }
      $out = [ordered]@{ code = $Code }
      if ($Ancestor) { $out.ancestor = $Ancestor }
      if ($Sid) { $out.sid = $Sid }
      return ($out | ConvertTo-Json -Compress)
    }
    $out = [ordered]@{ code = 'UNCHECKED' }
    if ($Stage) { $out.stage = $Stage }
    if ($null -ne $Exception) {
      $out.errorType = $Exception.GetType().Name
      $out.hresult = ('0x{0:X8}' -f $Exception.HResult)
    }
    return ($out | ConvertTo-Json -Compress)
  } catch {
    return 'UNCHECKED'
  }
}`;

export const WINDOWS_PRIVATE_CHECK_BODY = String.raw`  $stage = 'target'
  $failAncestor = ''
  $failSid = ''
  if ([string]$request.path -like '\\*') { throw 'UNSAFE_TYPE' }
  if ($request.kind -eq 'location') {
    if (Test-Path -LiteralPath $request.path) {
      $item = Get-Item -LiteralPath $request.path -Force
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$item.PSIsContainer -or !$item.Parent) { throw 'UNSAFE_TYPE' }
      $stage = 'owner'
      $acl = Get-Acl -LiteralPath $item.FullName
      $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
      if ($owner -ne $sid.Value -and !($owner -eq $admins -and (Test-Administrator))) { $failSid = $owner; throw 'UNSAFE_OWNER' }
      $parent = $item.Parent
    } else {
      $probe = [IO.Path]::GetDirectoryName($request.path)
      while ($probe -and !(Test-Path -LiteralPath $probe)) {
        $next = [IO.Path]::GetDirectoryName($probe)
        if ($next -eq $probe) { $probe = $null; break }
        $probe = $next
      }
      if (!$probe) { throw 'UNSAFE_TYPE' }
      $parent = Get-Item -LiteralPath $probe -Force
      if (!$parent.PSIsContainer) { throw 'UNSAFE_TYPE' }
    }
  } else {
    $item = Get-Item -LiteralPath $request.path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($item.PSIsContainer -ne ($request.kind -eq 'directory'))) { throw 'UNSAFE_TYPE' }
    $stage = 'owner'
    $acl = Get-Acl -LiteralPath $item.FullName
    # What an elevated process (Run as administrator, the built-in
    # Administrator) creates is owned by Administrators. For an administrator
    # that owner counts as the user, as in Git for Windows: an administrator
    # can take ownership of any file, so accepting it trusts no other account.
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $sid.Value -and !($owner -eq $admins -and (Test-Administrator))) { $failSid = $owner; throw 'UNSAFE_OWNER' }
    $parent = $item.Directory
    if ($item.PSIsContainer) { $parent = $item.Parent }
  }
  $stage = 'ancestor'
  while ($parent) {
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { $failAncestor = $parent.FullName; throw 'UNSAFE_PARENT_LINK' }
    $parent = $parent.Parent
  }
  if ($request.kind -ne 'location') {
  $stage = 'repair'
  if ($request.repair) {
    # Only the DACL that repair would install can skip propagation. Compare
    # the rules because Windows may add flags to the persisted descriptor.
    $inheritance = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $fullControl = @($rules | Where-Object {
      !$_.IsInherited -and $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' -and
      $_.InheritanceFlags -eq $inheritance -and $_.PropagationFlags -eq 'None'
    } | ForEach-Object { $_.IdentityReference.Value })
    $alreadyRepaired = $acl.AreAccessRulesProtected -and $rules.Count -eq 2 -and
      $fullControl -contains $sid.Value -and $fullControl -contains $system
    if (!$alreadyRepaired) {
      $acl = if ($item.PSIsContainer) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($principal in @($sid, [Security.Principal.SecurityIdentifier]::new($system))) {
        $rule = if ($item.PSIsContainer) {
          [Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        } else { [Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'Allow') }
        $acl.AddAccessRule($rule)
      }
      # DACL-only persistence avoids Set-Acl's SACL privilege requirement.
      $null = $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
      if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl) } else { $item.SetAccessControl($acl) }
      $acl = Get-Acl -LiteralPath $item.FullName
    }
  }
  $stage = 'verify'
  if ($request.kind -eq 'directory' -and !$acl.AreAccessRulesProtected) { throw 'INHERITED_ACCESS' }
  $currentAllowed = $false
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow') {
      if ($rule.IdentityReference.Value -notin @($sid.Value, $system)) { $failSid = $rule.IdentityReference.Value; throw 'SHARED_ACCESS' }
      if ($rule.IdentityReference.Value -eq $sid.Value) { $currentAllowed = $true }
    }
  }
  if (!$currentAllowed) { throw 'MISSING_OWNER_ACCESS' }
  }`;

// The program is fixed. Only a path and operation travel over stdin; no file
// contents, user-controlled PowerShell, or credentials appear in argv/output.
export const WINDOWS_PRIVATE_SCRIPT = `
if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') {
  Write-Output ('{"code":"UNCHECKED","stage":"language_mode","errorType":"' + "$($ExecutionContext.SessionState.LanguageMode)" + '"}')
  exit 1
}
${WINDOWS_PRIVATE_PREAMBLE}
$stage = 'init'
$failAncestor = ''
$failSid = ''
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = 'S-1-5-18'; $admins = 'S-1-5-32-544'
${WINDOWS_PRIVATE_CHECK_BODY}
  exit 0
} catch {
  # Only allowlisted reason codes, offending ancestor/SID, or exception
  # type/HRESULT leave the script; never raw system error prose.
  [Console]::Out.Write((Format-PrivateFailure ([string]$_.Exception.Message) $stage $failAncestor $failSid $_.Exception))
  exit 1
}
`;

const WORKER_OK = "__LINGER_ACL_OK__";
const WORKER_ERR = "__LINGER_ACL_ERR__:";

// Reuses one PowerShell process across sequential ACL checks instead of paying
// a full .NET CLR startup (~1s) for every private directory and file.
export const WINDOWS_PRIVATE_WORKER_SCRIPT = `
if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') {
  Write-Output ('${WORKER_ERR}{"code":"UNCHECKED","stage":"language_mode","errorType":"' + "$($ExecutionContext.SessionState.LanguageMode)" + '"}')
  exit 1
}
${WINDOWS_PRIVATE_PREAMBLE}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = 'S-1-5-18'; $admins = 'S-1-5-32-544'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Length -eq 0) { continue }
  $stage = 'init'
  $failAncestor = ''
  $failSid = ''
  try {
    $request = $line | ConvertFrom-Json
${WINDOWS_PRIVATE_CHECK_BODY}
    [Console]::Out.WriteLine('${WORKER_OK}')
  } catch {
    [Console]::Out.WriteLine('${WORKER_ERR}' + (Format-PrivateFailure ([string]$_.Exception.Message) $stage $failAncestor $failSid $_.Exception))
  }
  [Console]::Out.Flush()
}
`;

/** The code of an error from windowsPrivatePath; its reason says why. */
export const WINDOWS_PRIVATE_PATH_UNSAFE = "WINDOWS_PRIVATE_PATH_UNSAFE";

// The ACL program's reason codes, worded for the error message.
// UNSAFE_PARENT_OWNER and UNSAFE_PARENT_ACCESS stay recognized for
// backward-compatible refusal parsing from older installers.
export const WINDOWS_PRIVATE_REASONS = {
  UNSAFE_TYPE: "is a link, or not the expected file or folder",
  UNSAFE_OWNER: "is owned by another account",
  UNSAFE_PARENT_LINK: "is inside a linked folder",
  UNSAFE_PARENT_OWNER: "is inside a folder another account owns",
  UNSAFE_PARENT_ACCESS:
    "is inside a folder other accounts on this computer can rename or replace",
  INHERITED_ACCESS: "takes its permissions from its parent folder",
  SHARED_ACCESS: "is shared with other accounts",
  MISSING_OWNER_ACCESS: "does not give your account access",
  UNCHECKED: "could not be checked",
} as const;

export type WindowsPrivateReason = keyof typeof WINDOWS_PRIVATE_REASONS;

/** The code and reason of a windowsPrivatePath refusal. */
export interface WindowsPrivateRefusal {
  readonly code: typeof WINDOWS_PRIVATE_PATH_UNSAFE;
  readonly reason: WindowsPrivateReason;
}

export interface ParsedWindowsPrivateFailure {
  readonly reason: WindowsPrivateReason;
  readonly ancestor?: string;
  readonly sid?: string;
  readonly diagnostic?: string;
}

const SID_PATTERN = /^S-1-\d+(?:-\d+)*$/;
const STAGE_PATTERN = /^[a-z_]{1,32}$/;
const ERROR_TYPE_PATTERN = /^[A-Za-z0-9_.]{1,80}$/;
const HRESULT_PATTERN = /^0x[0-9A-Fa-f]{8}$/;
const WORKER_DIAGNOSTIC_PATTERN = /^[a-z0-9_:=., -]{1,160}$/i;

function sanitizeAncestor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

/**
 * Parses the fixed ACL script's structured stdout and worker lifecycle
 * diagnostics, admitting only allowlisted reason codes, validated SIDs,
 * offending ancestor paths, and sanitized exception/worker tokens.
 */
export function parseWindowsPrivateFailure(
  stdout: string,
  workerDiagnostic?: string,
): ParsedWindowsPrivateFailure {
  const trimmed = stdout.trim();
  if (Object.hasOwn(WINDOWS_PRIVATE_REASONS, trimmed)) {
    return { reason: trimmed as WindowsPrivateReason };
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawCode = typeof parsed.code === "string" ? parsed.code.trim() : "";
      const reason: WindowsPrivateReason = Object.hasOwn(
        WINDOWS_PRIVATE_REASONS,
        rawCode,
      )
        ? (rawCode as WindowsPrivateReason)
        : "UNCHECKED";
      const sid =
        typeof parsed.sid === "string" && SID_PATTERN.test(parsed.sid)
          ? parsed.sid
          : undefined;
      const ancestor = reason.startsWith("UNSAFE_PARENT_")
        ? sanitizeAncestor(parsed.ancestor)
        : undefined;
      const diagParts: string[] = [];
      if (
        typeof parsed.stage === "string" &&
        STAGE_PATTERN.test(parsed.stage)
      ) {
        diagParts.push(`stage=${parsed.stage}`);
      }
      if (
        typeof parsed.errorType === "string" &&
        ERROR_TYPE_PATTERN.test(parsed.errorType)
      ) {
        diagParts.push(`type=${parsed.errorType}`);
      }
      if (
        typeof parsed.hresult === "string" &&
        HRESULT_PATTERN.test(parsed.hresult)
      ) {
        diagParts.push(`hresult=${parsed.hresult}`);
      }
      const diagnostic =
        diagParts.length > 0 ? diagParts.join(", ") : undefined;
      return {
        reason,
        ...(ancestor ? { ancestor } : {}),
        ...(sid ? { sid } : {}),
        ...(diagnostic ? { diagnostic } : {}),
      };
    } catch {
      // Fall through to fail-closed UNCHECKED with sanitized worker info.
    }
  }
  const diagnostic =
    workerDiagnostic && WORKER_DIAGNOSTIC_PATTERN.test(workerDiagnostic.trim())
      ? workerDiagnostic.trim()
      : undefined;
  return {
    reason: "UNCHECKED",
    ...(diagnostic ? { diagnostic } : {}),
  };
}

/**
 * The code and reason of a refusal from windowsPrivatePath, from the error
 * itself or from a copy of the two passed between processes; undefined for
 * anything else.
 */
export function windowsPrivateRefusal(
  value: unknown,
): WindowsPrivateRefusal | undefined {
  const { code, reason } = (value ?? {}) as {
    code?: unknown;
    reason?: unknown;
  };
  return code === WINDOWS_PRIVATE_PATH_UNSAFE &&
    typeof reason === "string" &&
    Object.hasOwn(WINDOWS_PRIVATE_REASONS, reason)
    ? { code, reason: reason as WindowsPrivateReason }
    : undefined;
}

function resolveWindowsSystemRoot(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const candidate =
    env.SystemRoot ??
    Object.entries(env).find(
      ([key, value]) =>
        key.toLowerCase() === "systemroot" && typeof value === "string",
    )?.[1];
  return candidate && /^[a-z]:[\\/]/iu.test(candidate)
    ? candidate
    : "C:\\Windows";
}

/** Absolute path to Windows PowerShell 5.1 under the host's SystemRoot. */
export function windowsPowerShellPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return path.win32.join(
    resolveWindowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/**
 * Returns a shallow copy of `env` with `PSModulePath` pinned to Windows
 * PowerShell 5.1's built-in modules directory so PowerShell 7 (`pwsh`)
 * module paths in the caller's environment cannot break built-in cmdlets.
 */
export function windowsPowerShellEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const isolated: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "psmodulepath") continue;
    isolated[key] = value;
  }
  isolated.PSModulePath = path.win32.join(
    resolveWindowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "Modules",
  );
  return isolated;
}

// Launch sites and tests share these arguments so argv quoting matches.
export function windowsPowerShellArguments(script: string): string[] {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
}
