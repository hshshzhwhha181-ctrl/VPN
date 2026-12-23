# Third-party software in Strekoza VPN

Strekoza VPN speaks the AmneziaWG protocol and does so with the programs of the
AmneziaWG project, which it distributes unmodified (the server image only
corrects the version number that amneziawg-go prints). This file names every
such piece, where it comes from and under which licence.

"WireGuard" is a registered trademark of Jason A. Donenfeld. "AmneziaWG" and
"Amnezia" belong to the Amnezia project. Strekoza VPN is not affiliated with
either.

## What is distributed, and in which package

| Component | Licence | Version | In |
| --- | --- | --- | --- |
| [amneziawg-go](https://github.com/amnezia-vpn/amneziawg-go), the tunnel engine | MIT | v3.1.20261221, commit `1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11` | server image, Linux app, Android app (inside the tunnel library) |
| [amneziawg-tools](https://github.com/amnezia-vpn/amneziawg-tools): `awg`, `awg-quick` | GPL-2.0 (most C files: GPL-2.0 or MIT) | v3.1.20260812, commit `ee0f0a9aa34ff0a0da4b3433b9512781cfe02843` | server image (`awg`), Linux app (both) |
| [amneziawg-android](https://github.com/amnezia-vpn/amneziawg-android), the tunnel library | Apache-2.0 | v3.1.5, commit `2323d14f1ce3d6bca9129e22d93701636b0250d6` | Android app |
| [AmneziaWG for Windows](https://github.com/amnezia-vpn/amneziawg-windows-client), `amneziawg-amd64-3.1.0.msi` | MIT; installer definition GPL-2.0; its `awg.exe` is part of amneziawg-tools | 3.1.0, SHA-256 `a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b` | Windows app |
| [Wintun](https://www.wintun.net), `wintun.dll` | WireGuard LLC's licence for the prebuilt binaries | 0.14.1 | Windows app, only inside the package above |
| [Tektur](https://www.github.com/hyvyys/Tektur), font | SIL OFL 1.1 | subset in `web/shared/fonts/` | site, all apps |
| [Golos Text](https://github.com/googlefonts/golos-text), font | SIL OFL 1.1 | subset in `web/shared/fonts/` | site, all apps |
| [circle-flags](https://github.com/HatScripts/circle-flags), country flags | MIT | 2.8.3; 51 of its flags, minified, in `web/shared/flags/` | site, all apps |
| [Natural Earth](https://www.naturalearthdata.com), 1:50m land polygons, the map | public domain | taken from the npm package [world-atlas](https://github.com/topojson/world-atlas) 2.0.2 (ISC); a grid of 0.25 degrees in `web/shared/landmap.js` | site, all apps |

Copyright holders:

- amneziawg-go: Copyright (C) 2017-2025 WireGuard LLC
- AmneziaWG for Windows: Copyright (C) 2018-2022 WireGuard LLC
- amneziawg-tools: Copyright (C) 2015-2020 Jason A. Donenfeld and the authors
  named in the source files
- amneziawg-android: the authors named in the source files
- Tektur: Copyright 2023 The Tektur Project Authors
- Golos Text: Copyright 2019 The Golos Text Project Authors
- circle-flags: Copyright (c) 2026 HatScripts
- world-atlas: Copyright 2013-2019 Michael Bostock

The four AmneziaWG projects also contain the changes of the Amnezia project.

## Where the licence texts are

| Package | Place |
| --- | --- |
| Server image | `/usr/share/licenses/amneziawg-go/`, `/usr/share/licenses/amneziawg-tools/` |
| Linux app | `resources/vendor/linux/x64/licenses/`; see also `resources/THIRD-PARTY-NOTICES.md` |
| Windows app | `resources\THIRD-PARTY-NOTICES.md`; the texts are in the source repositories linked above |
| Android app | the texts are in the source repositories linked above: `COPYING` of amneziawg-android, `LICENSE` of amneziawg-go |
| Fonts | `web/shared/fonts/OFL-Tektur.txt`, `web/shared/fonts/OFL-GolosText.txt`, copied into every app and onto the site |
| Flags | `web/shared/flags/LICENSE.txt`, copied into every app and onto the site |
| Map | Natural Earth asks for no notice; the text of world-atlas is below |

## The map

`web/shared/landmap.js` says for every quarter of a degree whether it is land or
sea. It was computed once from the file `land-50m.json` of world-atlas 2.0.2, which
holds the land polygons of Natural Earth in another format. Antarctica and lakes are
left out. The package itself is not distributed. Its licence:

> Copyright 2013-2019 Michael Bostock
>
> Permission to use, copy, modify, and/or distribute this software for any purpose
> with or without fee is hereby granted, provided that the above copyright notice
> and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
> REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
> FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
> INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
> OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
> TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
> THIS SOFTWARE.

## Pictures made for this project

The pictures of the drone, the night backdrop and the short flight film in
`web/shared/art/` were generated with an image and video model for this project.

## Source code of the GPL-2.0 programs

The complete corresponding source of `awg` and `awg-quick` is the commit of
amneziawg-tools named above, together with the build recipes of this repository:

- `server/Dockerfile` for the server image,
- `desktop/scripts/build-awg-linux.sh` for the Linux app.

Both fetch exactly that commit, verify it and build it without changes.
`awg-quick` is the file `src/wg-quick/linux.bash` of the same commit, byte for
byte.

**Written offer.** Whoever gives you a Strekoza VPN package that contains these
programs will, on request, provide the same source in machine-readable form for
no more than the cost of the transfer. The offer is open to anyone and is valid
for three years from the day the package was last distributed. Send the request
to the person or site you received the package from.

If you distribute packages built from this repository, this offer is yours to
keep: store a copy of the amneziawg-tools commit in case its repository
disappears.

The Android library is built together with `awg` and `awg-quick` for rooted
phones. The Strekoza VPN app leaves these two files out.

## Other components

- amneziawg-go is a static binary. It contains the Go runtime and the modules
  `golang.org/x/crypto`, `golang.org/x/net` and `golang.org/x/sys` (all
  BSD-3-Clause) in the versions named in `go.mod` of its commit.
- `awg` is linked statically against musl libc (MIT).
- The desktop apps are built on [Electron](https://www.electronjs.org) 45.8.2
  (MIT). Its notices, and those of Chromium and Node.js inside it, are
  `LICENSE.electron.txt` and `LICENSES.chromium.html` next to the program.
- The Android app contains AndroidX libraries and the Kotlin standard and
  coroutines libraries (Apache-2.0). The versions are in
  `android/gradle/libs.versions.toml`.
- The server image is built on your own server from the official images of
  Node.js, Go and Alpine Linux; their packages carry their own licences. The
  Caddy web server (Apache-2.0) runs from its own official image.
- [termux-elf-cleaner](https://github.com/termux/termux-elf-cleaner), commit
  `7efc05090675ec6161b7def862728086a26c3b1f`, is used only while the Android
  library is being built.
- The optional AmneziaWG kernel module (GPL-2.0) is not distributed here:
  `install.sh --kernel-module` installs it from the Amnezia project's own
  repository.

This file is an engineering summary of the upstream licence files, not legal
advice.
