#!/usr/bin/env bash
# Builds the tunnel engine that the Linux client ships (AmneziaWG):
#
#   amneziawg-go   userspace engine, static Go binary              (MIT)
#   awg            configuration tool, static musl binary          (GPL-2.0)
#   awg-quick      upstream wg-quick/linux.bash, byte for byte     (GPL-2.0)
#
# into desktop/resources/vendor/linux/<arch>/ (git-ignored), together with the
# licence texts and a VERSIONS file. electron-builder packs that directory and
# the root helper installs the three programs to /usr/local/lib/strekoza/bin.
#
#   scripts/build-awg-linux.sh [x64|arm64] [--force]
#
# Needs: git, tar, make, sha256sum, Go >= 1.25 (or a Go that may download that
# toolchain), and a C compiler that links static musl binaries for the target:
# "musl-gcc" for a native build (Debian/Ubuntu: apt-get install musl-tools), or
# whatever STREKOZA_AWG_CC names (for example aarch64-linux-musl-gcc).
#
# Sources come from the two commits pinned below and nothing else. They are
# fetched from GitHub, or - with AWG_GO_SRC / AWG_TOOLS_SRC pointing at local
# clones that contain those commits - exported from there without touching the
# clone. To move to a newer upstream change the commit, the version and (for
# awg-quick) the SHA-256 together.

set -euo pipefail

AWG_GO_REPO=https://github.com/amnezia-vpn/amneziawg-go
AWG_GO_COMMIT=1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11
AWG_GO_VERSION=3.1.20261221
AWG_TOOLS_REPO=https://github.com/amnezia-vpn/amneziawg-tools
AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843
AWG_TOOLS_VERSION=3.1.20260812
# src/wg-quick/linux.bash at AWG_TOOLS_COMMIT. The file is shipped unmodified.
AWG_QUICK_SHA256=f4bb0f5d63665ade87f0cb9f2185c43515cff09868637eb311f98f65a318722c

die() {
  printf 'build-awg-linux: %s\n' "$1" >&2
  exit 1
}

host_arch() {
  case $(uname -m) in
    x86_64) echo x64 ;;
    aarch64) echo arm64 ;;
    *) die "unsupported build machine: $(uname -m)" ;;
  esac
}

ARCH=
FORCE=no
for arg in "$@"; do
  case $arg in
    x64 | arm64) ARCH=$arg ;;
    --force) FORCE=yes ;;
    *) die "usage: build-awg-linux.sh [x64|arm64] [--force]" ;;
  esac
done
HOST_ARCH=$(host_arch)
ARCH=${ARCH:-$HOST_ARCH}
case $ARCH in
  x64) GOARCH=amd64 KERNEL_ARCH_DIR=x86_64-linux-gnu ;;
  arm64) GOARCH=arm64 KERNEL_ARCH_DIR=aarch64-linux-gnu ;;
esac

DESKTOP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TARGET_DIR=$DESKTOP_DIR/resources/vendor/linux/$ARCH
PINS="amneziawg-go $AWG_GO_COMMIT $AWG_GO_VERSION
amneziawg-tools $AWG_TOOLS_COMMIT $AWG_TOOLS_VERSION"

# Nothing to do when the directory already holds exactly this build.
up_to_date() {
  [ -f "$TARGET_DIR/VERSIONS" ] && [ -f "$TARGET_DIR/SHA256SUMS" ] || return 1
  [ "$(sed -n '1,2p' "$TARGET_DIR/VERSIONS")" = "$PINS" ] || return 1
  (cd "$TARGET_DIR" && sha256sum --quiet -c SHA256SUMS >/dev/null 2>&1)
}
if [ "$FORCE" = no ] && up_to_date; then
  echo "resources/vendor/linux/$ARCH is up to date (amneziawg-go $AWG_GO_VERSION, amneziawg-tools $AWG_TOOLS_VERSION)."
  exit 0
fi

for tool in git tar make go sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done
CC_STATIC=${STREKOZA_AWG_CC:-}
if [ -z "$CC_STATIC" ]; then
  [ "$ARCH" = "$HOST_ARCH" ] || die "cross-building awg needs STREKOZA_AWG_CC (a musl cross compiler for $ARCH)"
  command -v musl-gcc >/dev/null 2>&1 || die "musl-gcc is required (apt-get install musl-tools) or set STREKOZA_AWG_CC"
  CC_STATIC=musl-gcc
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/strekoza-awg.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

# fetch NAME REPO COMMIT LOCAL_CLONE - export exactly COMMIT into $WORK/NAME.
fetch() {
  local name=$1 repo=$2 commit=$3 clone=$4 dest=$WORK/$1
  mkdir -p "$dest"
  if [ -n "$clone" ]; then
    git -C "$clone" cat-file -e "$commit^{commit}" 2>/dev/null || die "$clone does not contain commit $commit"
    git -C "$clone" archive --format=tar "$commit" | tar -x -C "$dest"
  else
    git -C "$dest" init -q
    git -C "$dest" remote add origin "$repo"
    git -C "$dest" fetch -q --depth 1 origin "$commit"
    git -C "$dest" checkout -q FETCH_HEAD
    [ "$(git -C "$dest" rev-parse HEAD)" = "$commit" ] || die "$name: fetched commit is not $commit"
    rm -rf "$dest/.git"
  fi
}

echo "Fetching sources"
fetch go "$AWG_GO_REPO" "$AWG_GO_COMMIT" "${AWG_GO_SRC:-}"
fetch tools "$AWG_TOOLS_REPO" "$AWG_TOOLS_COMMIT" "${AWG_TOOLS_SRC:-}"

OUT=$WORK/out
mkdir -p "$OUT/licenses"

echo "Building amneziawg-go $AWG_GO_VERSION ($GOARCH)"
# version.go upstream holds a stale constant; this only changes what --version prints.
printf 'package main\n\nconst Version = "%s"\n' "$AWG_GO_VERSION" >"$WORK/go/version.go"
(cd "$WORK/go" && CGO_ENABLED=0 GOOS=linux GOARCH=$GOARCH GOFLAGS=-mod=readonly \
  go build -trimpath -buildvcs=false -ldflags '-s -w' -o "$OUT/amneziawg-go" .)

echo "Building awg $AWG_TOOLS_VERSION ($CC_STATIC, static)"
# musl-gcc does not see the kernel headers of a glibc system; hand it those
# three directories and nothing else from /usr/include.
EXTRA_CFLAGS=
if [ "$CC_STATIC" = musl-gcc ] && [ -d /usr/include/linux ]; then
  mkdir -p "$WORK/kernel-headers"
  ln -s /usr/include/linux "$WORK/kernel-headers/linux"
  ln -s /usr/include/asm-generic "$WORK/kernel-headers/asm-generic"
  if [ -d "/usr/include/$KERNEL_ARCH_DIR/asm" ]; then
    ln -s "/usr/include/$KERNEL_ARCH_DIR/asm" "$WORK/kernel-headers/asm"
  elif [ -d /usr/include/asm ]; then
    ln -s /usr/include/asm "$WORK/kernel-headers/asm"
  fi
  EXTRA_CFLAGS="-idirafter $WORK/kernel-headers"
fi
# CFLAGS through the environment: the Makefile appends its own flags to it.
CFLAGS="-O2 $EXTRA_CFLAGS" make -C "$WORK/tools/src" -j"$(nproc)" CC="$CC_STATIC" LDFLAGS=-static wg >/dev/null
"${STREKOZA_AWG_STRIP:-strip}" "$WORK/tools/src/wg"
install -m 0755 "$WORK/tools/src/wg" "$OUT/awg"

echo "Taking awg-quick as is"
install -m 0755 "$WORK/tools/src/wg-quick/linux.bash" "$OUT/awg-quick"
echo "$AWG_QUICK_SHA256  $OUT/awg-quick" | sha256sum --quiet -c - || die "awg-quick is not the pinned file"

# ---- checks ---------------------------------------------------------------------

if command -v readelf >/dev/null 2>&1; then
  for binary in amneziawg-go awg; do
    if readelf -lW "$OUT/$binary" | grep -q INTERP; then die "$binary is not statically linked"; fi
  done
fi
if [ "$ARCH" = "$HOST_ARCH" ]; then
  go_version=$("$OUT/amneziawg-go" --version | head -n 1)
  [ "$go_version" = "amneziawg-go $AWG_GO_VERSION" ] || die "unexpected engine version: $go_version"
  tools_version=$("$OUT/awg" --version)
  case $tools_version in
    "amneziawg-tools v$AWG_TOOLS_VERSION "*) ;;
    *) die "unexpected tools version: $tools_version" ;;
  esac
fi

# ---- licences and provenance ----------------------------------------------------

install -m 0644 "$WORK/go/LICENSE" "$OUT/licenses/amneziawg-go.LICENSE.txt"
install -m 0644 "$WORK/tools/COPYING" "$OUT/licenses/amneziawg-tools.COPYING.txt"
cat >"$OUT/licenses/README.txt" <<EOF
Third-party programs in this directory
======================================

amneziawg-go  $AWG_GO_VERSION
  Licence: MIT, see amneziawg-go.LICENSE.txt
  Source:  $AWG_GO_REPO/tree/$AWG_GO_COMMIT
  Built with CGO_ENABLED=0 "go build -trimpath"; the only source change is the
  version string in version.go.

awg, awg-quick  (amneziawg-tools $AWG_TOOLS_VERSION)
  Licence: GNU General Public License version 2, see amneziawg-tools.COPYING.txt
  Source:  $AWG_TOOLS_REPO/tree/$AWG_TOOLS_COMMIT
  awg is built from src/ without source changes and linked statically against
  musl libc (MIT licence, https://musl.libc.org). awg-quick is the unmodified
  file src/wg-quick/linux.bash (SHA-256 $AWG_QUICK_SHA256).

The complete corresponding source of these programs is the two commits named
above; the build recipe is desktop/scripts/build-awg-linux.sh in the Strekoza
VPN source tree, which is distributed together with this application.

"WireGuard" is a registered trademark of Jason A. Donenfeld. AmneziaWG is a
project of its respective authors. Strekoza VPN uses the AmneziaWG protocol and
is not affiliated with either.
EOF

{
  printf '%s\n' "$PINS"
  printf 'arch %s\n' "$ARCH"
  printf 'go-toolchain %s\n' "$(go env GOVERSION)"
  printf 'cc %s\n' "$("$CC_STATIC" --version 2>/dev/null | head -n 1 || echo "$CC_STATIC")"
} >"$OUT/VERSIONS"
(cd "$OUT" && sha256sum amneziawg-go awg awg-quick licenses/* VERSIONS >SHA256SUMS)

rm -rf "$TARGET_DIR"
mkdir -p "$(dirname "$TARGET_DIR")"
mv "$OUT" "$TARGET_DIR"
echo "Built resources/vendor/linux/$ARCH:"
(cd "$TARGET_DIR" && ls -l amneziawg-go awg awg-quick && cat VERSIONS)
