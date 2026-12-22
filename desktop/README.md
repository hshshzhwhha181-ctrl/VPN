# Strekoza VPN — desktop client (Windows, Linux)

Electron shell around the shared app screen (`../web/app`). The tunnel itself is the
official WireGuard engine of the operating system; this app enrolls the device,
installs the tunnel once and keeps it connected.

## Commands

```sh
npm install
npm test                 # node:test, no network beyond 127.0.0.1:18200-18201
                         # (the PowerShell syntax check runs when pwsh is on PATH or in STREKOZA_PWSH)
npm run lint
npm start                # development run, loads ../web/app/index.html
npm run dist:linux       # dist/strekoza-vpn-<version>.AppImage and .deb
npm run dist:win         # dist/strekoza-vpn-setup-<version>.exe (fetches the pinned WireGuard MSI)
npm run icons            # re-render icons from build/*.svg (needs a display; xvfb-run on servers)
```

Build-time configuration (all optional, read by `npm run dist:*`):

| Variable            | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `VPN_SERVER_URL`    | Server baked into the client. Without it the app asks for a server. |
| `VPN_ENROLL_KEY`    | Sent as `X-Enroll-Key` when enrolling.                              |
| `VPN_SERVER_PUBKEY` | Expected WireGuard public key of that server (pin).                 |

Development switches (ignored by packaged builds): `STREKOZA_DRIVER=mock` uses the
in-memory tunnel driver, `STREKOZA_UI_ROOT` points at another UI checkout,
`STREKOZA_SMOKE_OUT=<prefix>` runs the scripted UI smoke test (`src/shell/smoke.js`).
Running as root (containers) needs `--no-sandbox`: `xvfb-run npx electron --no-sandbox .`

## Layout

```
src/core/            no Electron imports, unit-tested
  controller.js      state machine: enroll, install, connect, watchdog, backoff
  enroll.js          server API client; validate.js holds the strict response checks
  config.js          wg-quick config rendering       keys.js   X25519 keys
  store.js           persistent state (atomic JSON)  invite.js invite link forms
  drivers/           windows.js, linux.js, mock.js behind one interface (index.js)
src/shell/           window, tray, IPC validation, start at login, paths
src/main.js, src/preload.js
resources/linux/strekoza-helper        the only code that runs as root on Linux
resources/windows/strekoza-setup.ps1   the only code that runs elevated on Windows
scripts/             build-time helpers and the Windows CI smoke test
```

## How a connection comes up

1. First launch: generate a keypair locally, `POST /api/v1/enroll`, validate the answer,
   render the config.
2. One-time privileged setup, a single OS prompt:
   - **Windows** (UAC): install WireGuard from the bundled MSI if missing, put the config in
     `%ProgramData%\Strekoza VPN`, install the tunnel service `WireGuardTunnel$strekoza`, let the
     installing user start/stop it and rewrite its config.
   - **Linux** (polkit): install `wireguard-tools` if missing, write
     `/etc/wireguard/strekoza.conf`, enable and start `wg-quick@strekoza`, install the helper to
     `/usr/local/lib/strekoza` with a polkit action for the active local user.
3. From then on no prompts: the app starts at login (hidden, in the tray), connects, watches
   the handshake, restarts the tunnel when it goes stale, enrolls again if the server forgot
   the device, and backs off (2 s doubling to 60 s) while the server is unreachable.

Started hidden, the app never raises an OS prompt by itself; it waits in the `permission`
state until the user presses the button. Turning auto-connect off also stops the tunnel from
starting at boot (Linux); if the system refuses that change, the switch goes back.

## Security notes

- Renderer: sandboxed, context-isolated, no Node; it can reach only `window.strekozaNative`.
  Every IPC request is validated in `src/shell/ipc.js`. Only the app's own files load; remote
  requests, navigation, new windows and permission requests are refused.
- A `strekoza://` link changes the VPN server, so it always asks for confirmation first.
- Server responses are untrusted. Only whitelisted, validated values reach the config; the
  Linux root helper validates the config again with its own allow-list parser and rejects
  hook keys (`PreUp`, `PostUp`, `PreDown`, `PostDown`), `SaveConfig`, `Table`, `FwMark`.
- Windows: the user gets start/stop/query on the one service, **not** the right to change its
  configuration (that right equals SYSTEM, because the binary path could be replaced). For that
  reason the service start type stays "manual" and start at login is done by the app. WireGuard
  for Windows ignores script hooks in a config unless an administrator set
  `HKLM\Software\WireGuard\DangerousScriptExecution` (official `adminregistry.md`), so the
  user-writable config cannot be turned into code execution.
- Both platforms: after setup, the active local user can point this machine's traffic at a
  WireGuard peer of their choice without a password. That is the price of prompt-free
  reconnects and re-enrollment.
- Secrets at rest: Windows encrypts them with DPAPI (Electron `safeStorage`); on Linux the state
  file is protected by its `0600` mode (a keyring may be locked when the app starts at login).

## Windows verification

Nothing Windows-specific can run on Linux. `scripts/ci-smoke-windows.ps1` is the test for a
`windows-latest` CI runner: it installs the tunnel with a harmless config, checks the service,
its DACL and the config ACL, exercises start/stop/`wg show`/config rewrite as a temporary
standard user, runs the Node driver against the real service and cleans up.
