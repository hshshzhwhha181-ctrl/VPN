#Requires -Version 5.1
<#
Strekoza VPN - Windows tunnel smoke test for CI.

Meant for a GitHub "windows-latest" runner (the job already runs elevated).
Run from anywhere:

    powershell -NoProfile -ExecutionPolicy Bypass -File desktop/scripts/ci-smoke-windows.ps1

It needs Node.js on PATH and network access to download.wireguard.com.

What it proves, on a real Windows with the real WireGuard engine:
  1. the pinned WireGuard MSI downloads, verifies and installs silently;
  2. resources/windows/strekoza-setup.ps1 installs the tunnel service;
  3. the service runs, is set to manual start and carries the expected DACL entry;
  4. the config file has the expected owner and access rights;
  5. a STANDARD (non-admin) user named in -UserSid can stop/start the service and
     rewrite the config - and cannot reconfigure the service; whether that user may
     also query the tunnel with wg.exe is reported, not asserted;
  6. the Node driver (src/core/drivers/windows.js) drives the same service, and its
     fallback statistics parser understands real netsh output;
  7. uninstall removes the service and the config.

The tunnel is harmless: it routes only 10.66.0.0/22 to an endpoint in the
TEST-NET-1 documentation range, sets no DNS, and is removed at the end.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$DesktopDir = Split-Path -Parent $PSScriptRoot
$SetupScript = Join-Path $DesktopDir 'resources\windows\strekoza-setup.ps1'
$ServiceName = 'WireGuardTunnel$strekoza'
$InstalledConfig = Join-Path $env:ProgramData 'Strekoza VPN\strekoza.conf'
$WireGuardDir = Join-Path $env:ProgramFiles 'WireGuard'
$ScExe = Join-Path $env:SystemRoot 'System32\sc.exe'
$PowerShellExe = Join-Path $PSHOME 'powershell.exe'
$TestUser = 'szsmoke'
$WorkDir = Join-Path ([IO.Path]::GetTempPath()) ("strekoza-smoke-" + [Guid]::NewGuid().ToString('N'))

function Assert-That([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
    Write-Host "ok - $Message"
}

function Get-ServiceState {
    $output = (& $ScExe query $ServiceName) -join "`n"
    if ($LASTEXITCODE -ne 0) { return 0 }
    if ($output -match 'STATE\s*:\s*(\d+)') { return [int]$Matches[1] }
    return 0
}

function Wait-ServiceState([int]$Wanted, [int]$Seconds = 30) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if ((Get-ServiceState) -eq $Wanted) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return (Get-ServiceState) -eq $Wanted
}

function Invoke-Setup([string[]]$Arguments) {
    # -Elevated skips the UAC stage: the CI job is already elevated.
    $all = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$SetupScript`"") + $Arguments + @('-Elevated')
    $process = Start-Process -FilePath $PowerShellExe -ArgumentList $all -Wait -PassThru -WindowStyle Hidden
    return $process.ExitCode
}

function Invoke-AsTestUser([pscredential]$Credential, [string]$FilePath, [string[]]$Arguments) {
    # No -Wait: together with -Credential it makes Windows PowerShell watch the
    # whole process tree through a job object, which another user's process may
    # refuse. Reading Handle first keeps ExitCode available after the exit.
    $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Credential $Credential `
        -WorkingDirectory $env:SystemRoot -PassThru
    [void]$process.Handle
    $process.WaitForExit()
    return $process.ExitCode
}

$failed = $false
try {
    New-Item -ItemType Directory -Path $WorkDir | Out-Null

    # --- prepare: MSI, a throw-away standard user, a harmless config ---------
    Push-Location $DesktopDir
    try { & node scripts/fetch-wireguard-msi.js } finally { Pop-Location }
    Assert-That ($LASTEXITCODE -eq 0) 'pinned WireGuard MSI fetched and hash-verified'
    $msi = Get-ChildItem -Path (Join-Path $DesktopDir 'resources\vendor') -Filter 'wireguard-amd64-*.msi' | Select-Object -First 1

    $passwordText = 'Sz!' + [Guid]::NewGuid().ToString('N') + 'aA1'
    $password = ConvertTo-SecureString $passwordText -AsPlainText -Force
    New-LocalUser -Name $TestUser -Password $password -AccountNeverExpires -PasswordNeverExpires | Out-Null
    # BUILTIN\Users (by SID, the name is localised): a standard user, allowed to log on.
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $TestUser
    $userSid = (Get-LocalUser -Name $TestUser).SID.Value
    $credential = New-Object pscredential("$env:COMPUTERNAME\$TestUser", $password)
    Assert-That ($userSid -match '^S-1-5-21-') "standard test user created ($userSid)"

    Push-Location $DesktopDir
    try {
        $keyLine = & node -e "const k=require('./src/core/keys');console.log(k.generateKeyPair().privateKey+' '+k.generateKeyPair().publicKey)"
    } finally {
        Pop-Location
    }
    $keys = ([string]$keyLine).Trim().Split(' ')
    Assert-That ($keys.Count -eq 2) 'test keys generated'
    $configText = @(
        '[Interface]', "PrivateKey = $($keys[0])", 'Address = 10.66.3.250/32', 'MTU = 1280', '',
        '[Peer]', "PublicKey = $($keys[1])", 'Endpoint = 192.0.2.1:51820', 'AllowedIPs = 10.66.0.0/22', 'PersistentKeepalive = 25', ''
    ) -join "`n"
    $stagedConfig = Join-Path $WorkDir 'strekoza.conf'
    [IO.File]::WriteAllText($stagedConfig, $configText)

    # --- 1-2: install ----------------------------------------------------------
    $code = Invoke-Setup @('-Action', 'install', '-ConfigPath', "`"$stagedConfig`"", '-UserSid', $userSid, '-MsiPath', "`"$($msi.FullName)`"")
    Assert-That ($code -eq 0) "setup script 'install' exits 0 (got $code)"
    Assert-That (Test-Path (Join-Path $WireGuardDir 'wireguard.exe')) 'WireGuard engine installed from the bundled MSI'

    # --- 3: service ------------------------------------------------------------
    Assert-That (Wait-ServiceState 4) 'tunnel service is RUNNING'
    $qc = (& $ScExe qc $ServiceName) -join "`n"
    Assert-That ($qc -match 'START_TYPE\s*:\s*3') 'service start type is DEMAND_START'
    Assert-That ($qc -match 'SERVICE_START_NAME\s*:\s*LocalSystem') 'service runs as LocalSystem'
    $sddl = ((& $ScExe sdshow $ServiceName) | Where-Object { $_ }) -join ''
    Assert-That ($sddl.Contains("(A;;CCLCSWRPWPLORC;;;$userSid)")) 'service DACL holds the start/stop/query entry for the user'
    $userAces = [regex]::Matches($sddl, '\(A;;([A-Z]*);;;' + [regex]::Escape($userSid) + '\)')
    Assert-That ($userAces.Count -eq 1) 'exactly one DACL entry for the user'
    $rights = [regex]::Matches($userAces[0].Groups[1].Value, '..') | ForEach-Object { $_.Value }
    Assert-That (-not ($rights | Where-Object { $_ -in @('DC', 'WD', 'WO', 'SD') })) 'the user entry has no change-config / write-DAC / owner / delete right'

    # --- 4: config file --------------------------------------------------------
    $acl = Get-Acl -LiteralPath $InstalledConfig
    $ownerSid = (New-Object Security.Principal.NTAccount($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
    Assert-That ($ownerSid -eq $userSid) 'config file is owned by the user'
    Assert-That ($acl.AreAccessRulesProtected) 'config file does not inherit access rules'
    $dirAcl = Get-Acl -LiteralPath (Split-Path -Parent $InstalledConfig)
    $dirSids = $dirAcl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique
    Assert-That (($dirSids -join ',') -eq 'S-1-5-18,S-1-5-32-544') 'config directory is open to SYSTEM and Administrators only'

    # --- 5: the standard user, with no elevation --------------------------------
    Assert-That ((Invoke-AsTestUser $credential $ScExe @('stop', $ServiceName)) -eq 0) 'standard user may stop the service'
    Assert-That (Wait-ServiceState 1) 'service STOPPED'
    Assert-That ((Invoke-AsTestUser $credential $ScExe @('start', $ServiceName)) -eq 0) 'standard user may start the service'
    Assert-That (Wait-ServiceState 4) 'service RUNNING again'
    $wgCode = Invoke-AsTestUser $credential (Join-Path $WireGuardDir 'wg.exe') @('show', 'strekoza', 'dump')
    # Informational: the client works either way (see status() in src/core/drivers/windows.js).
    if ($wgCode -eq 0) {
        Write-Host "ok - standard user (owner of the .conf) may run 'wg show strekoza dump': handshake times are available"
    } else {
        Write-Host "note - 'wg show' is refused for a standard user (exit $wgCode): the client falls back to adapter byte counters"
    }
    $appendCode = Invoke-AsTestUser $credential (Join-Path $env:SystemRoot 'System32\cmd.exe') @('/d', '/c', "echo.>> `"$InstalledConfig`"")
    Assert-That ($appendCode -eq 0) 'standard user may rewrite the config file'
    $createCode = Invoke-AsTestUser $credential (Join-Path $env:SystemRoot 'System32\cmd.exe') @('/d', '/c', "echo x> `"$(Join-Path (Split-Path -Parent $InstalledConfig) 'other.txt')`"")
    Assert-That ($createCode -ne 0) 'standard user may NOT create files next to the config'
    $reconfigCode = Invoke-AsTestUser $credential $ScExe @('config', $ServiceName, 'binPath=', 'C:\Windows\System32\cmd.exe')
    Assert-That ($reconfigCode -ne 0) 'standard user may NOT reconfigure the service'
    Assert-That (((& $ScExe qc $ServiceName) -join "`n") -match 'wireguard\.exe') 'service binary path is unchanged'

    # --- 6: the Node driver against the real service ----------------------------
    $driverScript = @'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createWindowsDriver, parseSubinterfaces } = require('./src/core/drivers/windows');
(async () => {
  const driver = createWindowsDriver({ resourcesDir: 'resources' });
  const conf = process.env.ProgramData + '\\Strekoza VPN\\strekoza.conf';
  assert.equal(await driver.isEngineInstalled(), true);
  assert.equal(await driver.needsFirstTimeSetup(), false);
  let st = await driver.status({ fresh: true });
  assert.equal(st.running, true);
  assert.equal(st.handshakeKnown, true, 'wg.exe path works for an administrator');
  await driver.down({ interactive: false });
  assert.equal((await driver.status({ fresh: true })).running, false);
  const text = fs.readFileSync(conf, 'utf8').trimEnd() + '\n';
  await driver.writeConfig(text, { interactive: false });
  assert.equal(fs.readFileSync(conf, 'utf8'), text);
  await driver.up({ interactive: false });
  st = await driver.status({ fresh: true });
  assert.equal(st.running, true);
  console.log('driver status', JSON.stringify(st));
  const table = execFileSync(process.env.SystemRoot + '\\System32\\netsh.exe', ['interface', 'ipv4', 'show', 'subinterfaces'], { encoding: 'utf8' });
  assert.ok(parseSubinterfaces(table, 'strekoza'), 'fallback byte counters parse from real netsh output');
})().catch((err) => { console.error(err); process.exit(1); });
'@
    $driverFile = Join-Path $WorkDir 'driver-smoke.js'
    [IO.File]::WriteAllText($driverFile, $driverScript)
    Push-Location $DesktopDir
    try { & node -e "require(process.argv[1])" $driverFile } finally { Pop-Location }
    Assert-That ($LASTEXITCODE -eq 0) 'Node driver: status, down, writeConfig, up against the real service'

    # --- 7: uninstall ------------------------------------------------------------
    $code = Invoke-Setup @('-Action', 'uninstall')
    Assert-That ($code -eq 0) "setup script 'uninstall' exits 0 (got $code)"
    Assert-That ($null -eq (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) 'tunnel service removed'
    Assert-That (-not (Test-Path (Split-Path -Parent $InstalledConfig))) 'config directory removed'

    Write-Host 'Windows tunnel smoke test passed.'
} catch {
    $failed = $true
    Write-Host "FAILED: $_"
    $log = Join-Path $env:ProgramData 'Strekoza VPN\setup.log'
    if (Test-Path $log) { Write-Host '--- setup.log ---'; Get-Content $log | Write-Host }
} finally {
    # Leave the runner as it was found, whatever happened above.
    try { [void](Invoke-Setup @('-Action', 'uninstall')) } catch { Write-Host "cleanup: $_" }
    try { Remove-LocalUser -Name $TestUser -ErrorAction SilentlyContinue } catch { Write-Host "cleanup: $_" }
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { exit 1 }
exit 0
