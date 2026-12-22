#!/usr/bin/env bash
# One-paste installation on a fresh Ubuntu/Debian VPS, meant for the web console
# of a hosting panel, where nothing but a single command is comfortable to enter:
#
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/<branch>/server/bootstrap.sh | bash -s KEY
#
# KEY is the enroll key; everything after it goes to install.sh as is (for
# example --location Amsterdam). Running it again updates the server; it is also
# the way to continue after a failure.
#
# The screen shows only progress and the server's public key, so a photo of it is
# safe to share. The admin token and the invite link stay in the log on the
# server: strekozactl summary prints them. Messages are ASCII because the text
# console of a VPS often has no Cyrillic font.
set -euo pipefail

REPO=${STREKOZA_REPO:-https://github.com/hshshzhwhha181-ctrl/VPN}
BRANCH=${STREKOZA_BRANCH:-claude/funny-cannon-kz7f81}
DIR=${STREKOZA_DIR:-/opt/strekoza}
LOG=${STREKOZA_LOG:-/root/strekoza-install.log}
LOCK=/run/strekoza-install.lock
EDITS=/root/strekoza-local-changes.patch
KEY=""
LOG_STARTED=0
FINISHED=0
DOTS=""

# Never fatal: the console may have been closed meanwhile.
step() { printf '\n>>> %s\n' "$*" || true; }

# install.sh speaks Russian: transliterate its messages. The patterns are plain
# byte sequences, so this works in any locale.
to_ascii() {
  local pairs script="" from to
  pairs='а a б b в v г g д d е e ё e ж zh з z и i й y к k л l м m н n о o п p
    р r с s т t у u ф f х kh ц ts ч ch ш sh щ sch ъ - ы y ь - э e ю yu я ya
    А A Б B В V Г G Д D Е E Ё E Ж Zh З Z И I Й Y К K Л L М M Н N О O П P
    Р R С S Т T У U Ф F Х Kh Ц Ts Ч Ch Ш Sh Щ Sch Ъ - Ы Y Ь - Э E Ю Yu Я Ya'
  # shellcheck disable=SC2086 # split into words on purpose
  set -- $pairs
  while [ $# -gt 0 ]; do
    from=$1 to=${2#-}
    script+="s/$from/$to/g;"
    shift 2
  done
  LC_ALL=C sed "$script"'s/«/"/g;s/»/"/g;s/—/-/g;s/–/-/g;s/…/.../g;s/\x1b\[[0-9;]*m//g' | LC_ALL=C tr -cd '\11\12\40-\176'
}

stop_dots() {
  [ -n "$DOTS" ] || return 0
  { kill "$DOTS" && wait "$DOTS"; } 2>/dev/null || true
  DOTS=""
  printf '\n' || true
}

# Dots on the screen: the work goes on, and the console is not closed as idle.
start_dots() {
  (while sleep 10 && kill -0 $$; do printf '.'; done) 2>/dev/null 9>&- &
  DOTS=$!
}

fail() {
  FINISHED=1
  stop_dots
  printf '\n=== ERROR: %s ===\n' "$1"
  if [ "$LOG_STARTED" = 1 ]; then
    # Lines with the enroll key or a token stay in the log file only.
    tail -n 60 "$LOG" | grep -avE '[0-9a-f]{32}|_KEY=|#k=' | grep -avF -- "$KEY" | tail -n 15 | to_ascii || true
    printf '\nRun the same command again to continue. Full log: %s\n' "$LOG"
  fi
  exit 1
}

on_exit() {
  [ "$FINISHED" = 1 ] || fail "stopped before the end"
}

# The image build needs about 600 MB, so this is only a reserve for a small
# server that is installing its own updates at the same time.
ensure_swap() {
  local total free
  total=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  free=$(df -kP / | awk 'NR == 2 {print $4}')
  if [ "$total" -ge 3000000 ] || [ "$(wc -l </proc/swaps)" -gt 1 ] || [ "$free" -lt 6000000 ]; then
    return 0
  fi
  step "Adding 2 GB of swap"
  # An unusable file left by an interrupted run is made anew.
  if swapon /swapfile ||
    { rm -f /swapfile && fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile; }; then
    # The leading newline: fstab may lack the last one.
    grep -q '^/swapfile ' /etc/fstab || printf '\n/swapfile none swap sw 0 0\n' >>/etc/fstab
  else
    rm -f /swapfile # not fatal: the build fits without it
  fi >>"$LOG" 2>&1
}

# A new VPS usually updates itself right after the first boot and keeps the
# package manager busy, hence the patience.
install_git() {
  local i
  export DEBIAN_FRONTEND=noninteractive
  for ((i = 0; i < 60; i++)); do
    # Finishes an installation that was cut off halfway; otherwise does nothing.
    dpkg --configure -a || true
    if apt-get update -qq && apt-get -o DPkg::Lock::Timeout=600 install -y -qq git ca-certificates; then
      return 0
    fi
    sleep 10
  done
  return 1
}

# Brings the program files to the state of the branch. Settings (.env), keys and
# installers are not tracked by git and stay in place.
sync_files() {
  git -C "$DIR" fetch -q --depth 1 "$REPO" "$BRANCH" || return 1
  # Edits of the program files must not block an update: they are put aside.
  if git -C "$DIR" rev-parse -q --verify HEAD >/dev/null && ! git -C "$DIR" diff --quiet HEAD; then
    git -C "$DIR" diff HEAD >>"$EDITS"
    printf 'local edits are saved in %s\n' "$EDITS"
  fi
  git -C "$DIR" checkout -q -f --detach FETCH_HEAD
}

download() {
  local i
  # Never ask for a password, never hang on a stalled connection.
  export GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=60
  for ((i = 0; i < 5; i++)); do
    # Left by a run that was cut off halfway; no other one is active (see LOCK).
    rm -f "$DIR"/.git/*.lock
    if mkdir -p "$DIR" && git init -q "$DIR" && sync_files; then
      return 0
    fi
    # The network is fine and yet it fails again and again: the local
    # repository is damaged (a power cut, a full disk) and is made anew.
    if [ "$i" -ge 2 ] && git ls-remote --exit-code "$REPO" "$BRANCH" >/dev/null; then
      rm -rf "$DIR/.git"
    fi
    sleep 5
  done
  return 1
}

main() {
  local pubkey
  [ "$(id -u)" = 0 ] || fail "run this as root"
  KEY=${1:-}
  [[ $KEY =~ ^[A-Za-z0-9._~-]{16,128}$ ]] ||
    fail "the enroll key is missing or damaged (16-128 letters, digits and . _ ~ - are expected)"
  shift

  # A console that was closed, reopened and given the command again must not
  # start a second installation next to the first one.
  exec 9>"$LOCK"
  flock -n 9 || fail "the installation is already running, wait for it (its log: $LOG)"
  trap '' HUP # a closed console does not stop the work
  umask 022   # with a stricter one the server could not read its own files
  (umask 077 && : >"$LOG")
  LOG_STARTED=1

  ensure_swap

  step "1/3 Downloading"
  start_dots
  command -v git >/dev/null 2>&1 || install_git >>"$LOG" 2>&1 </dev/null || fail "could not install git"
  download >>"$LOG" 2>&1 </dev/null || fail "could not download the server"
  stop_dots

  step "2/3 Installing, this takes 5-10 minutes. Do not close the console"
  start_dots
  "$DIR/server/install.sh" --yes --enroll-key "$KEY" "$@" >>"$LOG" 2>&1 </dev/null ||
    fail "installation failed"
  stop_dots

  step "3/3 Checking"
  pubkey=$("$DIR/server/scripts/strekozactl" summary 2>/dev/null </dev/null |
    sed -n 's/^ *VPN_SERVER_PUBKEYS=//p') || true
  [ -n "$pubkey" ] || fail "the server does not answer"

  FINISHED=1
  printf '\n=== OK: STREKOZA VPN IS RUNNING ===\n'
  printf 'Server key: %s\n' "$pubkey"
}

trap on_exit EXIT
# Everything is read before anything runs: a connection lost halfway through
# the download cannot execute half of the script.
main "$@"
