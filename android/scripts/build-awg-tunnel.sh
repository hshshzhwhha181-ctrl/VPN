#!/usr/bin/env bash
#
# Builds the AmneziaWG tunnel library for the Android app from pinned upstream sources:
#
#     android/libs/awg-tunnel-<version>.aar
#
# There is no official Maven artifact of the library, and a binary of unknown origin has no place
# in a VPN client, so the AAR is neither downloaded nor committed: it is built here, from the
# exact commits named below, and the Gradle build consumes the resulting file. One change of our
# own is applied to them: awg-tunnel.patch, which says itself what it is for.
#
# What the build fetches (nothing else):
#   - the three pinned git commits (github.com)
#   - Android SDK packages that are missing: platform, build-tools, NDK, CMake (dl.google.com)
#   - the Gradle distribution of this project's wrapper (services.gradle.org), unless cached
#   - the Android Gradle plugin and two AndroidX libraries (dl.google.com, Maven Central)
#   - the Go toolchain named in upstream's Makefile, checked against the sha256 pinned there
#     (dl.google.com), and the Go modules pinned by upstream's go.sum (proxy.golang.org)
#
# Usage:
#   scripts/build-awg-tunnel.sh            build unless the AAR for the current pins exists
#   scripts/build-awg-tunnel.sh --force    rebuild from a clean checkout
#   scripts/build-awg-tunnel.sh --check    exit 0 if the AAR for the current pins exists, else 1
#
# Environment:
#   ANDROID_HOME          Android SDK (default: ANDROID_SDK_ROOT, then sdk.dir of local.properties)
#   STREKOZA_AWG_CACHE    sources, Go module and build caches
#                         (default: ${XDG_CACHE_HOME:-~/.cache}/strekoza/awg-tunnel)
#   GRADLE_USER_HOME      as usual; the Go toolchain tarball is kept in its caches/golang
#   AWG_GRADLE            Gradle launcher to use instead of this project's ./gradlew
#   AWG_ANDROID_REPO, AWG_TOOLS_REPO, AWG_ELF_CLEANER_REPO
#                         alternative git URLs (mirrors); the commit ids are verified regardless
#
# Requirements: bash, git, JDK 17+, GNU make, flock, curl, patch, tar, unzip, sha256sum and a
# host C compiler (cc). Linux x86_64 or macOS.

set -euo pipefail

# ---- Pins ---------------------------------------------------------------------------------------
# To move to another upstream release: change the commit ids here and strekoza.awgTunnelVersion
# in gradle.properties, run the script, then run the app's tests and a release build.

AWG_ANDROID_COMMIT=2323d14f1ce3d6bca9129e22d93701636b0250d6     # amneziawg-android v3.1.5
AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843       # submodule tunnel/tools/amneziawg-tools
AWG_ELF_CLEANER_COMMIT=7efc05090675ec6161b7def862728086a26c3b1f # submodule tunnel/tools/elf-cleaner

AWG_ANDROID_REPO=${AWG_ANDROID_REPO:-https://github.com/amnezia-vpn/amneziawg-android}
AWG_TOOLS_REPO=${AWG_TOOLS_REPO:-https://github.com/amnezia-vpn/amneziawg-tools}
AWG_ELF_CLEANER_REPO=${AWG_ELF_CLEANER_REPO:-https://github.com/termux/termux-elf-cleaner}

# sha256 of the AAR these pins and the patch produce on Linux x86_64. The build turned out to be
# deterministic there (same hash from two independent checkouts in different directories). Another
# host platform may legitimately produce other bytes, so a difference is reported, not fatal.
AWG_AAR_SHA256_LINUX_X86_64=f47600bc0fc9495ca5b850889f1215559d10c93269680dc396888120f43bd6fd

# The package name is compiled into the two root-only command line tools of the AAR (which the
# app does not ship). It is set anyway so that the build has no dependency on upstream's default.
APP_PACKAGE=app.strekoza.vpn
# CMake release the Android Gradle plugin asks for when a project names none.
CMAKE_VERSION=3.22.1
ABIS=(arm64-v8a armeabi-v7a x86 x86_64)

# ---- Helpers ------------------------------------------------------------------------------------

log() { printf '[awg-tunnel] %s\n' "$*" >&2; }
die() { printf '[awg-tunnel] error: %s\n' "$*" >&2; exit 1; }

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

property() { # property <file> <name>
    sed -n "s/^[[:space:]]*$2[[:space:]]*=[[:space:]]*//p" "$1" | tail -n 1 | tr -d '\r'
}

MODE=build
case "${1:-}" in
    "") ;;
    --force) MODE=force ;;
    --check) MODE=check ;;
    -h|--help) sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
esac

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ANDROID_DIR=$(dirname "$SCRIPT_DIR")

VERSION=$(property "$ANDROID_DIR/gradle.properties" 'strekoza\.awgTunnelVersion')
[[ $VERSION =~ ^[0-9]+(\.[0-9]+){1,3}$ ]] || die "strekoza.awgTunnelVersion is missing from $ANDROID_DIR/gradle.properties"

OUT_DIR=$ANDROID_DIR/libs
AAR=$OUT_DIR/awg-tunnel-$VERSION.aar
INFO=$OUT_DIR/awg-tunnel-$VERSION.buildinfo
PATCH=$SCRIPT_DIR/awg-tunnel.patch
PIN="android=$AWG_ANDROID_COMMIT tools=$AWG_TOOLS_COMMIT elf-cleaner=$AWG_ELF_CLEANER_COMMIT package=$APP_PACKAGE patch=$(sha256_of "$PATCH")"

# ---- Idempotence: nothing to do when the AAR of exactly these pins is already there ----------------

up_to_date() {
    [[ -f $AAR && -f $INFO ]] || return 1
    [[ $(property "$INFO" pin) == "$PIN" ]] || return 1
    [[ $(property "$INFO" sha256) == "$(sha256_of "$AAR")" ]]
}

if [[ $MODE != force ]] && up_to_date; then
    log "up to date: $AAR"
    printf 'sha256  %s  %s\n' "$(sha256_of "$AAR")" "${AAR#"$ANDROID_DIR"/}"
    exit 0
fi
if [[ $MODE == check ]]; then
    log "missing or built from other pins: $AAR"
    exit 1
fi

# ---- Host tools ---------------------------------------------------------------------------------

for tool in git java make flock curl patch tar unzip cc; do
    command -v "$tool" >/dev/null 2>&1 || die "'$tool' is required but was not found in PATH"
done
java_major=$(java -XshowSettings:properties -version 2>&1 | sed -n 's/^[[:space:]]*java\.specification\.version = //p' | head -n 1)
[[ ${java_major%%.*} -ge 17 ]] 2>/dev/null || die "JDK 17 or newer is required (found: ${java_major:-unknown})"

CACHE=${STREKOZA_AWG_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/strekoza/awg-tunnel}
mkdir -p "$CACHE"
CACHE=$(cd "$CACHE" && pwd)
case "$CACHE/" in "$ANDROID_DIR"/*) die "the cache directory must be outside the repository: $CACHE" ;; esac

# ---- Sources: three commits, fetched by id and verified ---------------------------------------------

# fetch_commit <dir> <url> <commit>: leaves <dir> as a checkout of exactly <commit>.
fetch_commit() {
    local dir=$1 url=$2 commit=$3
    if [[ $(git -C "$dir" rev-parse --verify -q HEAD 2>/dev/null || true) != "$commit" ]]; then
        log "fetching $commit from $url"
        rm -rf "$dir"
        mkdir -p "$dir"
        git -C "$dir" init -q
        git -C "$dir" remote add origin "$url"
        git -C "$dir" -c protocol.version=2 fetch -q --depth 1 origin "$commit"
        git -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD
    else
        log "cached: $commit ($(basename "$dir"))"
    fi
    # git names a commit by the hash of its content, so this check covers every tracked file,
    # whichever server or mirror the objects came from.
    [[ $(git -C "$dir" rev-parse HEAD) == "$commit" ]] || die "$dir is not at $commit"
    git -C "$dir" diff --quiet HEAD -- || die "tracked files in $dir differ from commit $commit (use --force)"
}

SRC=$CACHE/src/amneziawg-android-$AWG_ANDROID_COMMIT
if [[ $MODE == force ]]; then rm -rf "$SRC"; fi
mkdir -p "$CACHE/src"
# An earlier run has left its patched files behind. One that could not fetch them has left a repository
# without a commit: that is for fetch_commit, which starts anew.
if [[ -d $SRC/.git ]] && git -C "$SRC" rev-parse --verify -q HEAD >/dev/null; then
    git -C "$SRC" checkout -q -- .
fi

fetch_commit "$SRC" "$AWG_ANDROID_REPO" "$AWG_ANDROID_COMMIT"

# The submodule commits are part of the pinned commit; make sure they are the ones reviewed.
submodule_commit() { git -C "$SRC" ls-tree HEAD "$1" | awk '$2 == "commit" { print $3 }'; }
[[ $(submodule_commit tunnel/tools/amneziawg-tools) == "$AWG_TOOLS_COMMIT" ]] \
    || die "upstream pins amneziawg-tools at $(submodule_commit tunnel/tools/amneziawg-tools), expected $AWG_TOOLS_COMMIT"
[[ $(submodule_commit tunnel/tools/elf-cleaner) == "$AWG_ELF_CLEANER_COMMIT" ]] \
    || die "upstream pins elf-cleaner at $(submodule_commit tunnel/tools/elf-cleaner), expected $AWG_ELF_CLEANER_COMMIT"
fetch_commit "$SRC/tunnel/tools/amneziawg-tools" "$AWG_TOOLS_REPO" "$AWG_TOOLS_COMMIT"
fetch_commit "$SRC/tunnel/tools/elf-cleaner" "$AWG_ELF_CLEANER_REPO" "$AWG_ELF_CLEANER_COMMIT"

upstream_version=$(property "$SRC/gradle.properties" amneziawgVersionName)
[[ $upstream_version == "$VERSION" ]] \
    || die "the pinned commit is version $upstream_version, but gradle.properties says strekoza.awgTunnelVersion=$VERSION"

git -C "$SRC" apply "$PATCH" || die "$PATCH does not fit the pinned commit"

# Toolchain versions come from upstream's own build files.
setting() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\{0,1\}\([^\"]*\)\"\{0,1\}[[:space:]]*$/\1/p" "$SRC/settings.gradle.kts" | head -n 1; }
NDK_VERSION=$(setting ndkVersion)
BUILD_TOOLS_VERSION=$(setting buildToolsVersion)
COMPILE_SDK=$(setting compileSdk)
GO_VERSION=$(sed -n 's/^GO_VERSION := //p' "$SRC/tunnel/tools/libwg-go/Makefile")
[[ -n $NDK_VERSION && -n $BUILD_TOOLS_VERSION && -n $COMPILE_SDK && -n $GO_VERSION ]] \
    || die "could not read the toolchain versions from upstream's build files"
log "upstream $VERSION: NDK $NDK_VERSION, build-tools $BUILD_TOOLS_VERSION, platform android-$COMPILE_SDK, Go $GO_VERSION"

# ---- Android SDK packages -------------------------------------------------------------------------

SDK=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
if [[ -z $SDK && -f $ANDROID_DIR/local.properties ]]; then
    SDK=$(property "$ANDROID_DIR/local.properties" 'sdk\.dir')
fi
[[ -n $SDK && -d $SDK ]] || die "Android SDK not found: set ANDROID_HOME (or sdk.dir in android/local.properties)"
SDK=$(cd "$SDK" && pwd)

find_sdkmanager() {
    local candidate
    for candidate in "$SDK"/cmdline-tools/latest/bin/sdkmanager "$SDK"/cmdline-tools/*/bin/sdkmanager; do
        if [[ -x $candidate ]]; then printf '%s\n' "$candidate"; return 0; fi
    done
    command -v sdkmanager 2>/dev/null
}

# need_package <sdkmanager id> <directory that proves it is installed>
missing=()
need_package() { if [[ -d $SDK/$2 ]]; then log "found: $1"; else missing+=("$1"); fi; }
need_package "platforms;android-$COMPILE_SDK" "platforms/android-$COMPILE_SDK"
need_package "build-tools;$BUILD_TOOLS_VERSION" "build-tools/$BUILD_TOOLS_VERSION"
need_package "ndk;$NDK_VERSION" "ndk/$NDK_VERSION"

install_packages() {
    local sdkmanager
    sdkmanager=$(find_sdkmanager) || return 1
    log "installing with sdkmanager: $*"
    # The progress bar is useless in a log; the output is shown only when the installation fails.
    if ! "$sdkmanager" --sdk_root="$SDK" --install "$@" > "$CACHE/sdkmanager.log" 2>&1; then
        tr '\r' '\n' < "$CACHE/sdkmanager.log" | tail -n 20 >&2
        return 1
    fi
}

if (( ${#missing[@]} > 0 )); then
    install_packages "${missing[@]}" || die "could not install ${missing[*]} - install the Android command line tools \
and run: sdkmanager --install ${missing[*]}  (accept the licences first: sdkmanager --licenses)"
fi

CMAKE_DIR=
if [[ -d $SDK/cmake/$CMAKE_VERSION ]]; then
    log "found: cmake;$CMAKE_VERSION"
elif install_packages "cmake;$CMAKE_VERSION"; then
    :
elif command -v cmake >/dev/null 2>&1 && command -v ninja >/dev/null 2>&1; then
    # Last resort for machines without SDK access: the host's CMake and Ninja.
    CMAKE_DIR=$(dirname "$(dirname "$(command -v cmake)")")
    log "warning: cmake;$CMAKE_VERSION is not in the SDK, using $(cmake --version | head -n 1) from $CMAKE_DIR"
else
    die "CMake is missing: run sdkmanager --install 'cmake;$CMAKE_VERSION'"
fi

# ---- Build --------------------------------------------------------------------------------------

{
    printf 'sdk.dir=%s\n' "$SDK"
    if [[ -n $CMAKE_DIR ]]; then printf 'cmake.dir=%s\n' "$CMAKE_DIR"; fi
} > "$SRC/local.properties"

GRADLE=${AWG_GRADLE:-$ANDROID_DIR/gradlew}
command -v "$GRADLE" >/dev/null 2>&1 || die "Gradle launcher not found: $GRADLE"

# Go modules and Go's build cache stay in our cache directory instead of the user's ~/go. The
# Go toolchain itself is downloaded and sha256-checked by upstream's Makefile, which also sets
# GOTOOLCHAIN=local, so no other toolchain can be substituted. go.sum pins every module.
export GOPATH=$CACHE/gopath
export GOCACHE=$CACHE/gocache
export GOFLAGS=-mod=readonly
export ANDROID_PACKAGE_NAME=$APP_PACKAGE
export ANDROID_HOME=$SDK
unset ANDROID_SDK_ROOT ANDROID_NDK_HOME ANDROID_NDK_ROOT GOROOT GOBIN GOTOOLCHAIN

# Upstream's CMake target for the engine does not notice changed Go files and would hand out the
# library of an earlier build.
rm -rf "${SRC:?}/tunnel/build" "${SRC:?}/tunnel/.cxx"

log "building :tunnel:assembleRelease (this compiles amneziawg-go for ${#ABIS[@]} ABIs and takes a few minutes)"
# --no-build-cache: the native libraries must come out of this checkout, not out of a Gradle
# build cache entry of unknown history.
"$GRADLE" -p "$SRC" --no-daemon --no-build-cache --console=plain :tunnel:assembleRelease >&2

BUILT=$SRC/tunnel/build/outputs/aar/tunnel-release.aar
[[ -f $BUILT ]] || die "the build did not produce $BUILT"

# ---- Check and install the result ---------------------------------------------------------------

listing=$(unzip -Z1 "$BUILT")
grep -qx 'classes.jar' <<<"$listing" || die "classes.jar is missing from the AAR"
grep -qx 'AndroidManifest.xml' <<<"$listing" || die "AndroidManifest.xml is missing from the AAR"
for abi in "${ABIS[@]}"; do
    grep -qx "jni/$abi/libwg-go.so" <<<"$listing" || die "jni/$abi/libwg-go.so is missing from the AAR"
done
unzip -p "$BUILT" classes.jar > "$CACHE/classes.jar.tmp"
# Not through a pipe: grep -q leaves at the first match, and unzip then fails on a busy machine.
listing=$(unzip -Z1 "$CACHE/classes.jar.tmp")
grep -qx 'org/amnezia/awg/backend/GoBackend.class' <<<"$listing" \
    || die "org.amnezia.awg.backend.GoBackend is missing from the AAR"
# The patched Java side would crash with an engine that does not have the patch.
for abi in "${ABIS[@]}"; do
    unzip -p "$BUILT" "jni/$abi/libwg-go.so" | grep -ac Java_org_amnezia_awg_GoBackend_awgStart >/dev/null || die "the engine for $abi was built without $PATCH"
done
rm -f "$CACHE/classes.jar.tmp"

mkdir -p "$OUT_DIR"
# Older AARs of this library would end up on nobody's classpath, but they are confusing.
find "$OUT_DIR" -maxdepth 1 \( -name 'awg-tunnel-*.aar' -o -name 'awg-tunnel-*.buildinfo' \) -delete
cp "$BUILT" "$AAR.tmp"
mv "$AAR.tmp" "$AAR"
SHA=$(sha256_of "$AAR")
{
    printf 'pin=%s\n' "$PIN"
    printf 'sha256=%s\n' "$SHA"
    printf 'version=%s\n' "$VERSION"
    printf 'ndk=%s\n' "$NDK_VERSION"
    printf 'go=%s\n' "$GO_VERSION"
    printf 'built=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$INFO"

log "built $AAR ($(wc -c < "$AAR" | tr -d ' ') bytes)"
if [[ $SHA == "$AWG_AAR_SHA256_LINUX_X86_64" ]]; then
    log "sha256 matches the reference build"
elif [[ $(uname -s)-$(uname -m) == Linux-x86_64 ]]; then
    log "warning: sha256 differs from the reference build ($AWG_AAR_SHA256_LINUX_X86_64) - check the toolchain versions above"
else
    log "note: the reference sha256 is for Linux x86_64 hosts; this host is $(uname -s) $(uname -m)"
fi
printf 'sha256  %s  %s\n' "$SHA" "${AAR#"$ANDROID_DIR"/}"
