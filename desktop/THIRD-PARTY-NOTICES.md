# Third-party software in the Strekoza VPN desktop client

Strekoza VPN uses the AmneziaWG protocol. The desktop client does not link any
of the programs below into its own code; it installs them and runs them as
separate programs. They are redistributed unmodified, except that
`amneziawg-go` for Linux prints its real version number (`version.go`).

"WireGuard" is a registered trademark of Jason A. Donenfeld. "AmneziaWG" and
"Amnezia" belong to the Amnezia project. Strekoza VPN is not affiliated with
either.

## Linux packages (AppImage, deb)

The packages contain `resources/vendor/linux/<arch>/` with three programs and
the full licence texts in `licenses/` next to them. `VERSIONS` in the same
directory records what they were built from.

| Program | Source | Revision | Licence |
| --- | --- | --- | --- |
| `amneziawg-go` | https://github.com/amnezia-vpn/amneziawg-go | commit `1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11` (v3.1.20261221) | MIT, see `licenses/amneziawg-go.LICENSE.txt` |
| `awg` | https://github.com/amnezia-vpn/amneziawg-tools | commit `ee0f0a9aa34ff0a0da4b3433b9512781cfe02843` (v3.1.20260812) | GPL-2.0, see `licenses/amneziawg-tools.COPYING.txt` |
| `awg-quick` | the same repository and commit, file `src/wg-quick/linux.bash`, byte for byte | the same | GPL-2.0, the same file |

`amneziawg-go` is a static Go binary. The Go modules it is built with (among
them `golang.org/x/crypto`, `golang.org/x/net`, `golang.org/x/sys` and
`gvisor.dev/gvisor`) are listed with their exact versions in `go.mod` and
`go.sum` of the commit above; each of them carries its own licence in its
source. `awg` is linked statically against musl libc (MIT licence).

### Corresponding source (GPL-2.0)

The complete corresponding source of `awg` and `awg-quick` is the commit named
above, publicly available at the URL above, together with the build recipe in
this repository: `desktop/scripts/build-awg-linux.sh`. That script fetches
exactly these commits, verifies them, and produces the files that are packed;
nothing of `awg` and `awg-quick` is patched. If the upstream repository ever becomes unavailable, the
distributor of a Strekoza VPN package provides the same source on request for
as long as the package is distributed and for three years after.

The small `ip` stand-in that the client's root helper writes next to these
programs at setup time is part of Strekoza VPN itself
(`desktop/resources/linux/strekoza-helper`); it is not derived from them.

## Windows installer

The installer contains the unmodified, vendor-signed installer package of
AmneziaWG for Windows and runs it silently when AmneziaWG is not installed yet.

| Program | Source | Revision | Licence |
| --- | --- | --- | --- |
| AmneziaWG for Windows (`amneziawg-amd64-3.1.0.msi`, SHA-256 `a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b`) | https://github.com/amnezia-vpn/amneziawg-windows-client, release 3.1.0 | tag `3.1.0` | MIT (client and tunnel library); the installer definition is GPL-2.0 |
| Wintun (`wintun.dll`, inside that package) | https://www.wintun.net | as shipped in the package | WireGuard LLC's licence for the prebuilt Wintun binaries; redistributed only as part of the unmodified vendor package |

The source of the package is available at the URL above under the named tag.

## The application shell

The client is an Electron application. Electron and the Chromium and Node.js
components inside it carry their own notices: `LICENSE.electron.txt` and
`LICENSES.chromium.html` in the installation directory.

This file is an engineering summary of the upstream licence files, not legal advice.
