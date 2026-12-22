#Requires -Version 5.1
<#
Strekoza VPN - privileged tunnel setup for Windows.

The application starts this script unelevated. The script then starts itself
once more through UAC ("-Verb RunAs") and the elevated copy does the work with
the official WireGuard for Windows engine:

  install    1. installs WireGuard silently from the bundled MSI if wireguard.exe is absent
             2. copies the tunnel config to %ProgramData%\Strekoza VPN\strekoza.conf
             3. installs the tunnel service WireGuardTunnel$strekoza
             4. lets the installing user start/stop that one service and update that one file
  uninstall  removes the tunnel service and the config (WireGuard itself stays installed)

After "install" the application needs no further elevation.

Exit codes: 0 ok, 5 not elevated, 10 WireGuard missing and no MSI given, 11 MSI rejected or
failed, 12 tunnel service could not be installed, 13 access rights could not be applied,
1223 the user declined the UAC prompt, 1 anything else.

Only the paths and the user SID come from the caller; everything else is a
constant of this file. Values are passed as parameters, never spliced into
script text.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('install', 'uninstall')]
    [string]$Action,

    # Tunnel config prepared by the application.
    [string]$ConfigPath,

    # SID of the interactive user who will control the tunnel.
    [string]$UserSid,

    # Bundled WireGuard MSI; used only when WireGuard is not installed.
    [string]$MsiPath,

    # Set on the second, elevated run.
    [switch]$Elevated
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$TunnelName = 'strekoza'
$ServiceName = 'WireGuardTunnel$strekoza'
# A 32-bit host (the uninstaller) sees "Program Files (x86)" in ProgramFiles.
$ProgramFiles64 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$WireGuardExe = Join-Path $ProgramFiles64 'WireGuard\wireguard.exe'
$DataDir = Join-Path $env:ProgramData 'Strekoza VPN'
$InstalledConfig = Join-Path $DataDir "$TunnelName.conf"
$ScExe = Join-Path $env:SystemRoot 'System32\sc.exe'
$IcaclsExe = Join-Path $env:SystemRoot 'System32\icacls.exe'
$SidPattern = '^S-1-(5-21|12-1)(-[0-9]{1,10}){4}$'

function Format-Argument([string]$Value) {
    # Windows paths cannot contain a double quote; a trailing backslash would escape the closing one.
    if ($Value -match '"' -or $Value.EndsWith('\')) { throw "Unsupported character in argument: $Value" }
    return '"' + $Value + '"'
}

function Test-TunnelService {
    return $null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)
}

function Wait-Until([scriptblock]$Condition, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return [bool](& $Condition)
}

function Invoke-Native([string]$FilePath, [string[]]$Arguments) {
    # wireguard.exe and msiexec.exe are GUI-subsystem programs: only Start-Process -Wait waits for them.
    $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    return $process.ExitCode
}

function Remove-TunnelService {
    if (-not (Test-TunnelService)) { return }
    if (Test-Path -LiteralPath $WireGuardExe) {
        [void](Invoke-Native $WireGuardExe @('/uninstalltunnelservice', $TunnelName))
    } else {
        & $ScExe stop $ServiceName | Out-Null
        & $ScExe delete $ServiceName | Out-Null
    }
    [void](Wait-Until { -not (Test-TunnelService) } 30)
}

function Install-WireGuard {
    if (Test-Path -LiteralPath $WireGuardExe) { return }
    if (-not $MsiPath -or -not (Test-Path -LiteralPath $MsiPath -PathType Leaf)) { exit 10 }
    # The MSI is about to run as SYSTEM: accept it only with a valid WireGuard signature.
    $signature = Get-AuthenticodeSignature -LiteralPath $MsiPath
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)O=WireGuard LLC(,|$)') {
        exit 11
    }
    $msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
    $code = Invoke-Native $msiexec @('/i', (Format-Argument $MsiPath), '/qn', '/norestart', 'DO_NOT_LAUNCH=1')
    # 3010: installed, reboot recommended.
    if (($code -ne 0 -and $code -ne 3010) -or -not (Test-Path -LiteralPath $WireGuardExe)) { exit 11 }
}

function Install-Config {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    # The directory is closed to everyone but SYSTEM and administrators, so the
    # user can neither add files next to the config nor replace it with a link.
    & $IcaclsExe $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 13 }

    Copy-Item -LiteralPath $ConfigPath -Destination $InstalledConfig -Force

    # The config file itself:
    #   - read + write (no delete) for the installing user, so the application can
    #     refresh it after re-enrolling without another UAC prompt;
    #   - owned by that user: WireGuard for Windows lets the owner of a .conf file
    #     query its tunnel with wg.exe (docs/enterprise.md), which is how the
    #     application reads handshake time and traffic unelevated.
    # (Ownership also lets the user edit this file's ACL; that gives nothing
    # beyond rewriting or deleting the file.)
    # A user who can rewrite this file can choose where this machine's traffic
    # goes, but cannot run code as SYSTEM: the tunnel service ignores
    # PreUp/PostUp/PreDown/PostDown unless an administrator has set
    # HKLM\Software\WireGuard\DangerousScriptExecution (docs/adminregistry.md).
    & $IcaclsExe $InstalledConfig /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' "*${UserSid}:(R,W)" | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 13 }
    & $IcaclsExe $InstalledConfig /setowner "*$UserSid" | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 13 }
}

function Grant-ServiceControl {
    # Append one ACE for the installing user to the service DACL:
    #
    #   (A;;CCLCSWRPWPLORC;;;<user SID>)
    #    A   allow
    #    CC  SERVICE_QUERY_CONFIG       LC  SERVICE_QUERY_STATUS
    #    SW  SERVICE_ENUMERATE_DEPENDENTS
    #    RP  SERVICE_START              WP  SERVICE_STOP
    #    LO  SERVICE_INTERROGATE        RC  READ_CONTROL
    #
    # Deliberately NOT granted: DC (SERVICE_CHANGE_CONFIG), WD (WRITE_DAC),
    # WO (WRITE_OWNER), SD (DELETE). The service runs as LocalSystem, and anyone
    # who may change its configuration can point its binary path at a program of
    # their choice, i.e. become SYSTEM. This is why the start type is fixed here
    # ("demand") and start-at-login is done by the application instead.
    $ace = "(A;;CCLCSWRPWPLORC;;;$UserSid)"
    $sddl = ((& $ScExe sdshow $ServiceName) | Where-Object { $_ }) -join ''
    if ($LASTEXITCODE -ne 0 -or $sddl -notmatch '^D:') { exit 13 }
    if ($sddl.Contains($ace)) { return }
    # The DACL ("D:...") comes first; an optional SACL ("S:...") follows it.
    $saclAt = $sddl.IndexOf('S:(')
    $updated = if ($saclAt -ge 0) { $sddl.Insert($saclAt, $ace) } else { $sddl + $ace }
    & $ScExe sdset $ServiceName $updated | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 13 }
}

function Install-Tunnel {
    if ($UserSid -notmatch $SidPattern) { throw 'Invalid user SID' }
    if (-not $ConfigPath -or -not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw 'Config file not found' }

    Install-WireGuard
    Remove-TunnelService
    Install-Config

    # Creates the service (LocalSystem, automatic start) and starts it.
    $code = Invoke-Native $WireGuardExe @('/installtunnelservice', (Format-Argument $InstalledConfig))
    if ($code -ne 0 -or -not (Wait-Until { Test-TunnelService } 30)) { exit 12 }

    & $ScExe config $ServiceName start= demand | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 12 }
    Grant-ServiceControl
}

function Uninstall-Tunnel {
    Remove-TunnelService
    if (Test-Path -LiteralPath $DataDir) { Remove-Item -LiteralPath $DataDir -Recurse -Force }
}

# ---- stage 1: ask for elevation ---------------------------------------------

if (-not $Elevated) {
    $arguments = @(
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', (Format-Argument $PSCommandPath),
        '-Action', $Action, '-Elevated'
    )
    if ($ConfigPath) { $arguments += @('-ConfigPath', (Format-Argument $ConfigPath)) }
    if ($UserSid) {
        if ($UserSid -notmatch $SidPattern) { throw 'Invalid user SID' }
        $arguments += @('-UserSid', $UserSid)
    }
    if ($MsiPath) { $arguments += @('-MsiPath', (Format-Argument $MsiPath)) }

    $powershell = Join-Path $PSHOME 'powershell.exe'
    try {
        $process = Start-Process -FilePath $powershell -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    } catch {
        # ERROR_CANCELLED: the user said no to the UAC prompt.
        exit 1223
    }
    exit $process.ExitCode
}

# ---- stage 2: elevated --------------------------------------------------------

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 5 }

try {
    if ($Action -eq 'install') { Install-Tunnel } else { Uninstall-Tunnel }
} catch {
    try {
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        "$(Get-Date -Format o) $Action failed: $_" | Add-Content -LiteralPath (Join-Path $DataDir 'setup.log')
    } catch {
        # Logging is best effort.
    }
    exit 1
}
exit 0
