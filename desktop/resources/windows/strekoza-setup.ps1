#Requires -Version 5.1
<#
Strekoza VPN - privileged tunnel setup for Windows.

The application starts this script unelevated. The script then starts itself
once more through UAC ("-Verb RunAs") and the elevated copy does the work with
the AmneziaWG for Windows engine (amneziawg.exe, awg.exe, Wintun):

  install    1. installs AmneziaWG silently from the bundled MSI if amneziawg.exe is absent
             2. removes the tunnel service of the WireGuard-based releases, if present
             3. copies the tunnel config to %ProgramData%\Strekoza VPN\strekoza.conf
             4. installs the tunnel service AmneziaWGTunnel$strekoza
             5. lets the installing user start/stop that one service and update that one file
  uninstall  removes the tunnel service (old and new) and the config; AmneziaWG itself
             stays installed, it may be in use by the user's own tunnels

Only the tunnel service is installed. The AmneziaWG manager service and its
updater are never started, so the engine stays at the version bundled here.

After "install" the application needs no further elevation.

Exit codes: 0 ok, 5 not elevated, 10 AmneziaWG missing and no MSI given, 11 MSI rejected or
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

    # Bundled AmneziaWG MSI; used only when AmneziaWG is not installed.
    [string]$MsiPath,

    # Set on the second, elevated run.
    [switch]$Elevated
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$TunnelName = 'strekoza'
$ServiceName = 'AmneziaWGTunnel$strekoza'
# Left behind by the releases that used WireGuard for Windows.
$LegacyServiceName = 'WireGuardTunnel$strekoza'
# A 32-bit host (the uninstaller) sees "Program Files (x86)" in ProgramFiles.
$ProgramFiles64 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$EngineExe = Join-Path $ProgramFiles64 'AmneziaWG\amneziawg.exe'
$LegacyEngineExe = Join-Path $ProgramFiles64 'WireGuard\wireguard.exe'
# SHA-256 of the one MSI this script will run: amneziawg-amd64-3.1.0.msi.
# Kept in step with scripts/fetch-amneziawg-msi.js (a unit test compares them).
$MsiSha256 = 'a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b'
$MsiSignerPattern = '(^|,\s*)O=Privacy Technologies OU(,|$)'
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

function Test-TunnelService([string]$Name = $ServiceName) {
    return $null -ne (Get-Service -Name $Name -ErrorAction SilentlyContinue)
}

function Write-SetupLog([string]$Message) {
    try {
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        "$(Get-Date -Format o) $Message" | Add-Content -LiteralPath (Join-Path $DataDir 'setup.log')
    } catch {
        # Logging is best effort.
    }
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
    # amneziawg.exe and msiexec.exe are GUI-subsystem programs: only Start-Process -Wait waits for them.
    $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    return $process.ExitCode
}

function Remove-ServiceByName([string]$Name, [string]$Engine) {
    if (-not (Test-TunnelService $Name)) { return }
    if (Test-Path -LiteralPath $Engine) {
        [void](Invoke-Native $Engine @('/uninstalltunnelservice', $TunnelName))
    }
    if (Test-TunnelService $Name) {
        # The engine is gone or did not do it: remove the service by hand.
        & $ScExe stop $Name | Out-Null
        & $ScExe delete $Name | Out-Null
    }
    [void](Wait-Until { -not (Test-TunnelService $Name) } 30)
}

function Remove-TunnelService {
    Remove-ServiceByName $ServiceName $EngineExe
}

function Remove-LegacyTunnelService {
    # A WireGuard tunnel to a server that now speaks only AmneziaWG never
    # connects, and while it is up it swallows all traffic of the machine.
    Remove-ServiceByName $LegacyServiceName $LegacyEngineExe
}

function Test-BundledMsi {
    # The MSI is about to run as SYSTEM. Two checks, in this order of weight:
    #
    # 1. Its SHA-256 must be the one pinned above. This is the check that
    #    decides: it ties the file to the exact release this application was
    #    built and tested with, and it works offline.
    #
    # 2. Its Authenticode signature. The vendor's certificate (Privacy
    #    Technologies OU, issued by Sectigo) expired on 2026-08-30; the
    #    signature carries an RFC 3161 timestamp from before that date, which
    #    is what keeps it valid, and Get-AuthenticodeSignature then reports
    #    "Valid". On a machine that cannot build the chain right now (no
    #    network to fetch a missing root or to check revocation) the same file
    #    reports "UnknownError" or "NotTrusted" instead. Refusing it there
    #    would make setup impossible exactly for users on filtered networks,
    #    and would add nothing: the hash already proved which file this is.
    #    So "Valid" is accepted when the signer is the expected one, a
    #    signature that contradicts the file ("HashMismatch", "NotSigned")
    #    is refused, and anything else is accepted on the strength of the hash
    #    and written to the log.
    $hash = (Get-FileHash -LiteralPath $MsiPath -Algorithm SHA256).Hash
    if ($hash -ne $MsiSha256) {
        Write-SetupLog "MSI rejected: SHA-256 is $hash"
        return $false
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $MsiPath
    $status = [string]$signature.Status
    $subject = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }
    if ($status -eq 'HashMismatch' -or $status -eq 'NotSigned') {
        Write-SetupLog "MSI rejected: signature status $status"
        return $false
    }
    if ($subject -notmatch $MsiSignerPattern) {
        Write-SetupLog "MSI rejected: unexpected signer '$subject'"
        return $false
    }
    if ($status -ne 'Valid') {
        Write-SetupLog "MSI accepted by its pinned SHA-256; signature status is $status ($($signature.StatusMessage))"
    }
    return $true
}

function Install-Engine {
    if (Test-Path -LiteralPath $EngineExe) { return }
    if (-not $MsiPath -or -not (Test-Path -LiteralPath $MsiPath -PathType Leaf)) { exit 10 }
    if (-not (Test-BundledMsi)) { exit 11 }
    $msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
    # DO_NOT_LAUNCH keeps the installer from starting the AmneziaWG window and manager.
    $code = Invoke-Native $msiexec @('/i', (Format-Argument $MsiPath), '/qn', '/norestart', 'DO_NOT_LAUNCH=1')
    # 3010: installed, reboot recommended.
    if (($code -ne 0 -and $code -ne 3010) -or -not (Test-Path -LiteralPath $EngineExe)) {
        Write-SetupLog "msiexec exit code $code"
        exit 11
    }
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
    #   - owned by that user: AmneziaWG for Windows, like WireGuard for Windows,
    #     gives the owner of an unencrypted .conf file access to its tunnel's
    #     control pipe (tunnel/ipcpermissions.go), which is how the application
    #     reads handshake time and traffic with awg.exe unelevated.
    # (Ownership also lets the user edit this file's ACL; that gives nothing
    # beyond rewriting or deleting the file.)
    # A user who can rewrite this file can choose where this machine's traffic
    # goes, but cannot run code as SYSTEM: the tunnel service ignores
    # PreUp/PostUp/PreDown/PostDown unless an administrator has set
    # HKLM\Software\AmneziaWG\DangerousScriptExecution (conf/admin_windows.go).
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

    Install-Engine
    Remove-LegacyTunnelService
    Remove-TunnelService
    Install-Config

    # Creates the service (LocalSystem, automatic start) and starts it.
    $code = Invoke-Native $EngineExe @('/installtunnelservice', (Format-Argument $InstalledConfig))
    if ($code -ne 0 -or -not (Wait-Until { Test-TunnelService } 30)) { exit 12 }

    & $ScExe config $ServiceName start= demand | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 12 }
    Grant-ServiceControl
}

function Uninstall-Tunnel {
    Remove-TunnelService
    Remove-LegacyTunnelService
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
    Write-SetupLog "$Action failed: $_"
    exit 1
}
exit 0
