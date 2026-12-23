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
npm test                 # node:test, no network beyond 127.0.0.1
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
| `VPN_SERVER_LOCATIONS` | Where the servers stand, in the order of the URLs (`Stockholm,Frankfurt`), shown until they say so themselves. |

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
  liveness.js        judges from the traffic counters whether the running tunnel is dead
  network.js         is there a network, and of what kind; the poke through the tunnel
  probe.js           asks and measures the servers   servers.js known servers, cooldowns
  ping.js            round trips: to a server, and through the tunnel
  diagnose.js        no server answers: no internet, a white list, or the servers themselves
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
   the ones that answer are tried in order of latency (see "Ping"). A server that does not speak AmneziaWG,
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
   prompts: the app starts at login (hidden, in the tray), connects and watches the traffic.

### Servers and fail-over

Known servers are the baked-in list plus what those servers advertise in `servers` of
`/api/v1/info` (https only, 16 in total, remembered across restarts, same key pins). In a
developer build it is the one server the user entered plus what it advertises.

- **Auto** (default): a server that fails rests for 2 min, doubling with every failure in a
  row up to 30 min; a success clears that. When every server has failed the state is `error`
  with code `all_servers_down` and the whole round repeats after 5 s, doubling to 60 s (with
  several servers all resting, the rests are ignored). A server that works is never left for a
  faster one; servers are measured again only at start, when the tunnel died, or on
  `testServers()`.
- **Manual** (`selectServer(url)`): only that server is used; failures are retried with the
  same backoff and never switch. `selectServer(null)` goes back to auto without reconnecting.
- A `429` with `Retry-After` rests that server for exactly that long; a `401` with a cached
  enrollment keeps using the cached config; a disconnect by the user sticks.
- During any switch the old tunnel is taken down before the new one comes up.

### Ping

- **To a server** (`servers[].latencyMs`): the time a TCP connection to the host and port of its
  URL takes, best of three. The name is looked up beforehand and does not count.
- **Through the tunnel** (`pingMs`, `pingAt`): the same to port 53 of the first DNS server in the
  tunnel's config, every 2 s, only while connected and with the window on screen. A sample without
  an answer within 3 s is reported as `pingMs: null` with a new `pingAt`. The live ping is for
  display only: it never leads to a restart or a change of server.
- **`testServers()`** measures all servers in any state and never changes the choice. While a
  tunnel is up, the server in use shows its live ping, and the others only show whether they still
  answer: their requests travel through the tunnel, and neither system lets an ordinary program
  past a full tunnel (Linux wants a socket mark, on Windows the engine's firewall rules forbid it).
  They keep their last figure.

### Ad blocking

`setAdblock({ enabled })` puts AdGuard's public DNS servers (`94.140.14.14`, `94.140.15.15`) into the
tunnel's config in place of the enrolled ones; it is off by default and remembered. A running
tunnel is restarted on the same server with the same enrollment, without an OS prompt. Names are
all it can filter: advertising that comes from the same host as the content stays, and a browser
that brings its own encrypted DNS is not affected.

### When no server answers

If not one server was heard from (time-outs and failed connections only), three HTTPS `HEAD`
requests past the tunnel look for the reason, at most once a minute, 4 s each: to `ya.ru`,
`vk.com` and, as a control, `www.cloudflare.com`. Any HTTP answer with a valid certificate counts.

| Russian sites | Foreign site | `error.code`                                                      |
| ------------- | ------------ | ----------------------------------------------------------------- |
| none          | no           | `offline`                                                         |
| at least one  | no           | `whitelist`: only chosen sites are let through                    |
| any           | yes          | `all_servers_down`, or the server's own error if there is only one |

A machine without any network is `offline` without a request. The retries go on as before in all
cases. There is no way around a white list yet (`bypassRoute` is always `false`).

### Noticing a dead server

- **Suspicion**: nothing received for 10 s although data was sent. A tunnel nobody uses is
  silent by nature, so there the check is only made once a minute.
- **Check**: one small DNS query goes into the tunnel. The DNS server need not answer: a living
  VPN server acknowledges the packet with a keepalive after 10 s at the latest, and if it lost
  the session, it answers one of the handshakes the engine starts at 15 and 20 s. Any answer
  within 21 s ends the check. Handshakes and keepalives appear only in the engine's own counters
  (on Linux `strekoza-helper stats`, not the interface statistics).
- **What is no answer**: with only the way to the server cut, its own handshake attempts and data
  repeated by hosts on the internet still come in. The former are recognised by their size. The
  latter do not count if the DNS server answered earlier on this tunnel and now does not; the
  client then asks again every 2 s, and the server's API through the tunnel as well.
- **Verdict "dead"**: the tunnel goes down and all known servers are asked for their info.
  If the current one does not answer but another does, the client moves on at once. Otherwise
  the tunnel is restarted (6 s for a handshake), then enrolled again (6 s; skipped when the
  server was still sending, as it cannot have forgotten the device), then the next server is
  tried.
- **It is not the server's fault** when there is no network (the tunnel stays up and the client
  waits), or when no server answers at all (retried with the backoff above, the current server
  first). Neither puts a server to rest or changes the choice. Waking up from sleep or changing
  the network starts the check from the beginning.
- A server that falls silent again within a minute of a restart that helped is left for another
  one; if there is none, the restarts are spaced out. So are they when every server falls silent
  within 15 s of its handshake, after two rounds of that (1 min, 2 min, then 3 min apart).
- A handshake older than 180 s still leads to a restart, as a safety net.

Time until the user's packets were answered again, measured on Linux with real tunnels between
network namespaces, with constant user traffic: server gone 36 s, peer revoked 39 s, only UDP to
the server blocked 38 s (52 s while downloads were running). Without any traffic a dead server
is found by the once-a-minute check alone: 62 s measured, 90 s at the most. (These figures are from
version 1.0, before the live ping, which is a little traffic of its own while the window is open.)

Started hidden, the app has no window at all until it is opened from the tray or started again
(if the tray cannot be created, the window opens at once). It never raises an OS prompt by
itself then; it waits in the `permission` state until the user presses the button. Turning
auto-connect off also stops the tunnel from starting at boot (Linux); if the system refuses that
change, the switch goes back.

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
