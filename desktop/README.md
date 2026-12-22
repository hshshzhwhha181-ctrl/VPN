# Strekoza VPN — desktop client (Windows, Linux)

Electron shell around the shared app screen (`../web/app`). The tunnel speaks AmneziaWG
(WireGuard with an obfuscated wire image) and runs on the upstream AmneziaWG engine, which the
app brings with it; this app picks a server, enrolls the device, installs the tunnel once and
keeps it connected, moving to another server by itself when the current one stops answering.
There is no plain-WireGuard mode: a server that does not hand out a valid obfuscation profile
is not connected to.

## Commands

```sh
npm install
npm test                 # node:test, no network beyond 127.0.0.1:18200-18201
                         # (the PowerShell syntax check runs when pwsh is on PATH or in STREKOZA_PWSH)
npm run lint
npm start                # development run, loads ../web/app/index.html
npm run dist:linux       # dist/strekoza-vpn-<version>.AppImage and .deb (builds the engine first)
npm run dist:win         # dist/strekoza-vpn-setup-<version>.exe (fetches the pinned AmneziaWG MSI)
npm run build:awg        # only the Linux engine -> resources/vendor/linux/x64 (see below)
npm run fetch:amneziawg  # only the Windows MSI -> resources/vendor (size and SHA-256 checked)
npm run icons            # re-render icons from build/*.svg (needs a display; xvfb-run on servers)
```

Build-time configuration (all optional, read by `npm run dist:*`):

| Variable             | Meaning                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `VPN_SERVER_URLS`    | Servers baked into the client, comma-separated. Without any the app asks for a server.   |
| `VPN_ENROLL_KEY`     | Sent as `X-Enroll-Key` when enrolling (one key for the whole fleet).                     |
| `VPN_SERVER_PUBKEYS` | Public keys the servers may have, comma-separated. When set, any other server is refused. |

`VPN_SERVER_URL` and `VPN_SERVER_PUBKEY` are accepted as one-element aliases; with both forms
set the lists are joined, the plural one first.

Development switches (ignored by packaged builds):

- `STREKOZA_DRIVER=mock` uses the in-memory tunnel driver; `mock-tcp` is the same driver, but
  "the peer answers" only while a TCP connection to the config's endpoint succeeds, so stopping
  a `test/helpers/fake-server.js` makes its tunnel fall silent (fail-over by hand).
- `STREKOZA_BUILD_CONFIG=<file>` reads the baked-in servers from another JSON file.
- `STREKOZA_STATE_LOG=<file>` appends every change of status, server and server list as a JSON line.
- `STREKOZA_UI_ROOT` points at another UI checkout.
- `STREKOZA_SMOKE_OUT=<prefix>` runs the scripted UI smoke test (`src/shell/smoke.js`).

Running as root (containers) needs `--no-sandbox`: `xvfb-run npx electron --no-sandbox .`

### The bundled engine

- **Linux**: `scripts/build-awg-linux.sh [x64|arm64] [--force]` builds `amneziawg-go` (static Go
  binary) and `awg` (static, musl) from two pinned upstream commits and takes `awg-quick`
  unmodified (its SHA-256 is pinned), into `resources/vendor/linux/<arch>/` together with the
  licence texts, `VERSIONS` and `SHA256SUMS`. Needs git, make, Go and `musl-gcc`
  (`apt-get install musl-tools`); `AWG_GO_SRC` / `AWG_TOOLS_SRC` may point at local clones
  instead of GitHub. The directory is git-ignored and packed by electron-builder.
- **Windows**: `scripts/fetch-amneziawg-msi.js` downloads the official AmneziaWG MSI of the
  pinned version and refuses it unless size and SHA-256 match. The setup script checks the same
  hash again on the user's machine before running it.

`THIRD-PARTY-NOTICES.md` (shipped in `resources/`) names versions, licences and sources.

## Layout

```
src/core/            no Electron imports, unit-tested
  controller.js      state machine: choose a server, enroll, install, connect, watchdog, fail-over
  probe.js           measures the servers            servers.js known servers, cooldowns
  enroll.js          server API client; validate.js holds the strict response checks
                     (including the AmneziaWG profile rules)
  config.js          awg-quick config rendering      keys.js   X25519 keys
  store.js           persistent state (atomic JSON)  invite.js invite link forms
  drivers/           windows.js, linux.js, mock.js behind one interface (index.js)
src/shell/           window, tray, IPC validation, start at login, paths
src/main.js, src/preload.js
resources/linux/strekoza-helper        the only code that runs as root on Linux
resources/windows/strekoza-setup.ps1   the only code that runs elevated on Windows
scripts/             build-time helpers (engine build, MSI fetch) and the Windows CI smoke test
THIRD-PARTY-NOTICES.md                 licences of what the packages bundle
```

## How a connection comes up

1. Choose a server: every known server is asked for `GET /api/v1/info` at once (4 s limit) and
   the ones that answer are tried in order of latency. A server that does not speak AmneziaWG,
   or speaks a generation this build does not know, is not usable.
2. For that server: generate a keypair locally (one per device), `POST /api/v1/enroll`, validate
   the answer including its `awg` profile, render the config. Enrollments are cached per server.
3. One-time privileged setup, a single OS prompt:
   - **Windows** (UAC): install AmneziaWG from the bundled MSI if missing (hash-checked, its
     own window is not launched), put the config in `%ProgramData%\Strekoza VPN`, install the
     tunnel service `AmneziaWGTunnel$strekoza`, let the installing user start/stop it and rewrite
     its config. A tunnel service left by a WireGuard-based release is removed.
   - **Linux** (polkit): copy the bundled engine to `/usr/local/lib/strekoza/bin`, write
     `/etc/strekoza/strekoza.conf` and the unit `strekoza-awg.service` (which runs the bundled
     `awg-quick` with the bundled userspace engine), enable and start it, install the helper to
     `/usr/local/lib/strekoza` with a polkit action for the active local user. `wg-quick@strekoza`
     and `/etc/wireguard/strekoza.conf` of a WireGuard-based release are retired. From the
     system it needs bash, iproute2, nftables or iptables, systemd and a `resolvconf`
     (systemd-resolved's or openresolv); no WireGuard or AmneziaWG package.
4. The first server whose tunnel completes a handshake within 12 s wins. From then on no
   prompts: the app starts at login (hidden, in the tray), connects and watches the handshake.

### Servers and fail-over

Known servers are the baked-in list plus what those servers advertise in `servers` of
`/api/v1/info` (https only, 16 in total, remembered across restarts, same key pins). In a
developer build it is the one server the user entered plus what it advertises.

- **Auto** (default): a server that fails rests for 2 min, doubling with every failure in a
  row up to 30 min; a success clears that. When every server has failed the state is `error`
  with code `all_servers_down` and the whole round repeats after 5 s, doubling to 60 s (with
  several servers all resting, the rests are ignored). While connected, a handshake older than
  180 s restarts the tunnel on the same server, then enrolls again once, and only then moves on
  to the next server. A server that works is never left for a faster one; servers are measured
  again only at start, when a switch is needed, or on `refreshServers()`.
- **Manual** (`selectServer(url)`): only that server is used; failures are retried with the
  same backoff and never switch. `selectServer(null)` goes back to auto without reconnecting.
- A `429` with `Retry-After` rests that server for exactly that long; a `401` with a cached
  enrollment keeps using the cached config; a disconnect by the user sticks.
- During any switch the old tunnel is taken down before the new one comes up.

Started hidden, the app never raises an OS prompt by itself; it waits in the `permission`
state until the user presses the button. Turning auto-connect off also stops the tunnel from
starting at boot (Linux); if the system refuses that change, the switch goes back.

## Security notes

- Renderer: sandboxed, context-isolated, no Node; it can reach only `window.strekozaNative`.
  Every IPC request is validated in `src/shell/ipc.js`. Only the app's own files load; remote
  requests, navigation, new windows and permission requests are refused.
- A `strekoza://` link changes the VPN server, so it always asks for confirmation first.
- Server responses are untrusted. Only whitelisted, validated values reach the config; the
  Linux root helper validates the config again with its own allow-list parser (the AmneziaWG
  keys `Jc`, `Jmin`, `Jmax`, `S1`-`S4`, `H1`-`H4`, `I1`-`I5` with their ranges and cross-checks
  included), requires the obfuscation keys to be present, and rejects hook keys (`PreUp`,
  `PostUp`, `PreDown`, `PostDown`), `SaveConfig`, `Table`, `FwMark`.
- An enrollment without a valid `awg` profile is an error, never a reason to connect without
  obfuscation; an unknown profile version asks the user to update the app.
- The engine is pinned: the Linux build takes two fixed upstream commits, the Windows MSI is
  accepted by SHA-256 (its signature is checked too, but the publisher's certificate has
  expired, so the hash is what decides).
- Windows: the user gets start/stop/query on the one service, **not** the right to change its
  configuration (that right equals SYSTEM, because the binary path could be replaced). For that
  reason the service start type stays "manual" and start at login is done by the app. AmneziaWG
  for Windows, like WireGuard for Windows, ignores script hooks in a config unless an
  administrator set `HKLM\Software\AmneziaWG\DangerousScriptExecution`, so the user-writable
  config cannot be turned into code execution.
- Both platforms: after setup, the active local user can point this machine's traffic at an
  AmneziaWG peer of their choice without a password. That is the price of prompt-free
  reconnects and re-enrollment.
- Secrets at rest: Windows encrypts them with DPAPI (Electron `safeStorage`); on Linux the state
  file is protected by its `0600` mode (a keyring may be locked when the app starts at login).

## Windows verification

Nothing Windows-specific can run on Linux. `scripts/ci-smoke-windows.ps1` is the test for a
`windows-latest` CI runner: it installs the tunnel with a harmless config, checks the service,
its DACL and the config ACL, exercises start/stop/`awg show`/config rewrite as a temporary
standard user, checks that the obfuscation profile reached the engine and that a config with a
broken profile does not come up, runs the Node driver against the real service and cleans up.
It has not been run yet: no Windows machine was available where this was written.
