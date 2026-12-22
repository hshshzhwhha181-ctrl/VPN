#!/usr/bin/env bash
# One-paste installation on a fresh Ubuntu/Debian VPS, meant for the web console
# of a hosting panel, where nothing but a single command is comfortable to enter:
#
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/<branch>/server/bootstrap.sh | bash -s KEY
#
# KEY is the enroll key; everything after it goes to install.sh as is (for
# example --location Amsterdam). Running it again updates the server.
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
LOG_STARTED=0

step() { printf '\n>>> %s\n' "$*"; }

fail() {
  printf '\n=== ERROR: %s ===\n' "$1"
  # Lines with tokens and keys (long hex strings) stay in the log file only.
  [ "$LOG_STARTED" = 0 ] || tail -n 40 "$LOG" | grep -vE '[0-9a-f]{32}|_KEY=' | tail -n 15 || true
  exit 1
}

# A new VPS usually updates itself right after the first boot and holds the
# package manager's lock while doing so.
wait_for_apt() {
  local i
  command -v fuser >/dev/null 2>&1 || return 0
  for ((i = 0; i < 120; i++)); do
    fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1 || return 0
    [ "$i" != 0 ] || step "Waiting for system updates to finish (up to 10 min)"
    sleep 5
  done
  fail "the package manager is still busy, try again later"
}

# The image is compiled on the server; 2 GB of memory is tight for that.
ensure_swap() {
  local total
  total=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  if [ "$total" -ge 3000000 ] || [ "$(wc -l </proc/swaps)" -gt 1 ] || [ -e /swapfile ]; then
    return 0
  fi
  step "Adding 2 GB of swap"
  if fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile; then
    printf '/swapfile none swap sw 0 0\n' >>/etc/fstab
  else
    rm -f /swapfile # not fatal: the build may still fit
  fi >>"$LOG" 2>&1
}

main() {
  local key=${1:-} pubkey
  [ "$(id -u)" = 0 ] || fail "run this as root"
  [ -n "$key" ] || fail "no enroll key given"
  shift
  (umask 077 && : >"$LOG")
  LOG_STARTED=1

  wait_for_apt
  ensure_swap

  step "1/3 Downloading"
  if ! command -v git >/dev/null 2>&1; then
    { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git; } \
      >>"$LOG" 2>&1 </dev/null || fail "could not install git"
  fi
  {
    [ -d "$DIR/.git" ] || git init -q "$DIR"
    git -C "$DIR" fetch -q --depth 1 "$REPO" "$BRANCH" &&
      git -C "$DIR" checkout -q --detach FETCH_HEAD
  } >>"$LOG" 2>&1 </dev/null || fail "could not download the server"

  step "2/3 Installing, this takes 5-10 minutes. Do not close the console"
  "$DIR/server/install.sh" --yes --enroll-key "$key" "$@" >>"$LOG" 2>&1 </dev/null ||
    fail "installation failed"

  step "3/3 Checking"
  pubkey=$("$DIR/server/scripts/strekozactl" summary 2>/dev/null </dev/null |
    sed -n 's/^ *VPN_SERVER_PUBKEYS=//p') || true
  [ -n "$pubkey" ] || fail "the server does not answer"

  printf '\n=== OK: STREKOZA VPN IS RUNNING ===\n'
  printf 'Server key: %s\n' "$pubkey"
}

# Everything is read before anything runs: a connection lost halfway through
# the download cannot execute half of the script.
main "$@"
