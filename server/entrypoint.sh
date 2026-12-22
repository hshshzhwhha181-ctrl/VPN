#!/bin/sh
# Container entrypoint: prepares the AmneziaWG interface and the firewall,
# runs the API server and removes everything it created on exit.
#
# The interface key, the obfuscation profile and the peers are applied by the
# Node process from the state file; this script only does the system-level
# plumbing.
set -eu

cd "$(dirname "$0")"

log() {
  printf '{"t":"%s","level":"%s","msg":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2"
}

fatal() {
  log error "$1"
  exit 1
}

# Network parameters come from the same configuration code the server uses.
NETCONF=$(node src/netconf.js) || exit 1
conf() {
  printf '%s\n' "$NETCONF" | sed -n "s/^$1=//p"
}

if [ "$(conf BACKEND)" = "mock" ]; then
  exec node src/index.js
fi

IFACE=$(conf IFACE)
MTU=$(conf MTU)
SUBNET4=$(conf SUBNET4)
ADDR4=$(conf ADDR4)
SUBNET6=$(conf SUBNET6)
ADDR6=$(conf ADDR6)
BLOCK_LAN=${BLOCK_LAN:-true}
# auto: the kernel module when the host has it, otherwise amneziawg-go;
# userspace: always amneziawg-go; kernel: fail without the module.
AWG_ENGINE=${AWG_ENGINE:-auto}

FWD_CHAIN=STREKOZA-FWD
NAT_CHAIN=STREKOZA-NAT
MSS_CHAIN=STREKOZA-MSS

NODE_PID=""
WGGO_PID=""
OWN_IFACE=0
IPV6=0
STOPPING=0
WGGO_FAILED=0

# Picks the iptables flavour that works with the host kernel (nft or legacy).
pick_iptables() {
  for candidate in "$1" "$1-legacy"; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -w -t nat -S >/dev/null 2>&1; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

create_interface() {
  if ip link show dev "$IFACE" >/dev/null 2>&1; then
    log info "interface $IFACE already exists, reusing it"
    return
  fi
  OWN_IFACE=1
  if [ "$AWG_ENGINE" != userspace ]; then
    if ip link add dev "$IFACE" type amneziawg 2>/dev/null; then
      log info "using the amneziawg kernel module"
      return
    fi
    [ "$AWG_ENGINE" != kernel ] || fatal "AWG_ENGINE=kernel, but the host has no amneziawg kernel module"
  fi
  command -v amneziawg-go >/dev/null 2>&1 || fatal "no amneziawg kernel module and amneziawg-go is not installed"
  [ -c /dev/net/tun ] || fatal "no amneziawg kernel module and /dev/net/tun is missing"
  log info "using amneziawg-go (userspace engine)"
  # Foreground mode keeps it our child, so its exit can be noticed below.
  WG_PROCESS_FOREGROUND=1 LOG_LEVEL=error amneziawg-go -f "$IFACE" &
  WGGO_PID=$!
  attempts=0
  until awg show "$IFACE" >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    if [ "$attempts" -gt 50 ] || ! kill -0 "$WGGO_PID" 2>/dev/null; then
      fatal "amneziawg-go failed to create $IFACE"
    fi
    sleep 0.1
  done
}

# (Re)creates one of our chains empty and makes sure the parent chain jumps to it.
chain() {
  ipt=$1 table=$2 parent=$3 name=$4
  "$ipt" -w -t "$table" -N "$name" 2>/dev/null || "$ipt" -w -t "$table" -F "$name"
  "$ipt" -w -t "$table" -C "$parent" -j "$name" 2>/dev/null || "$ipt" -w -t "$table" -I "$parent" 1 -j "$name"
}

# shellcheck disable=SC2317 # reached through the EXIT trap
unchain() {
  ipt=$1 table=$2 parent=$3 name=$4
  "$ipt" -w -t "$table" -D "$parent" -j "$name" 2>/dev/null || true
  "$ipt" -w -t "$table" -F "$name" 2>/dev/null || true
  "$ipt" -w -t "$table" -X "$name" 2>/dev/null || true
}

# Forwarding policy, NAT and MSS clamping for one address family.
# $1 iptables binary, $2 VPN subnet, remaining arguments: private destinations.
firewall() {
  ipt=$1 subnet=$2
  shift 2

  chain "$ipt" filter FORWARD "$FWD_CHAIN"
  # Clients never talk to each other through the server.
  "$ipt" -w -A "$FWD_CHAIN" -i "$IFACE" -o "$IFACE" -j DROP
  # Clients must not reach private networks behind the server (the Docker
  # host, neighbouring containers, the provider's internal network) unless
  # the owner switched that off explicitly.
  case "$BLOCK_LAN" in
    false | 0 | no | off) ;;
    *)
      for net in "$@"; do
        "$ipt" -w -A "$FWD_CHAIN" -i "$IFACE" -d "$net" -j DROP
      done
      ;;
  esac
  "$ipt" -w -A "$FWD_CHAIN" -i "$IFACE" -s "$subnet" -j ACCEPT
  "$ipt" -w -A "$FWD_CHAIN" -o "$IFACE" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  "$ipt" -w -A "$FWD_CHAIN" -i "$IFACE" -j DROP
  "$ipt" -w -A "$FWD_CHAIN" -o "$IFACE" -j DROP

  chain "$ipt" nat POSTROUTING "$NAT_CHAIN"
  "$ipt" -w -t nat -A "$NAT_CHAIN" -s "$subnet" ! -o "$IFACE" -j MASQUERADE

  # Best effort: with the tunnel MTU already low this is only a safety net.
  chain "$ipt" mangle FORWARD "$MSS_CHAIN"
  for direction in -i -o; do
    "$ipt" -w -t mangle -A "$MSS_CHAIN" "$direction" "$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu ||
      log warn "TCP MSS clamping is unavailable"
  done
}

# shellcheck disable=SC2317 # reached through the EXIT trap
unfirewall() {
  unchain "$1" filter FORWARD "$FWD_CHAIN"
  unchain "$1" nat POSTROUTING "$NAT_CHAIN"
  unchain "$1" mangle FORWARD "$MSS_CHAIN"
}

# shellcheck disable=SC2317 # EXIT trap
cleanup() {
  [ -n "${IPT4:-}" ] && unfirewall "$IPT4"
  [ "$IPV6" = 1 ] && unfirewall "$IPT6"
  if [ "$OWN_IFACE" = 1 ]; then
    if [ -n "$WGGO_PID" ]; then
      kill "$WGGO_PID" 2>/dev/null || true
      wait "$WGGO_PID" 2>/dev/null || true
    else
      ip link del dev "$IFACE" 2>/dev/null || true
    fi
  fi
  log info "network cleaned up"
}

# shellcheck disable=SC2317 # TERM/INT trap
stop() {
  STOPPING=1
  [ -n "$NODE_PID" ] && kill -TERM "$NODE_PID" 2>/dev/null
  return 0
}

# Turns a forwarding sysctl on. In Docker /proc/sys is read-only and the
# value comes from the compose file (sysctls), so only the result matters.
enable_forwarding() {
  if [ "$(cat "$1" 2>/dev/null)" != 1 ]; then
    { echo 1 >"$1"; } 2>/dev/null || true
  fi
  [ "$(cat "$1" 2>/dev/null)" = 1 ]
}

trap cleanup EXIT
trap stop TERM INT

case "$AWG_ENGINE" in
  auto | kernel | userspace) ;;
  *) fatal "AWG_ENGINE: expected auto, kernel or userspace" ;;
esac
command -v awg >/dev/null 2>&1 || fatal "the awg tool is not installed"

IPT4=$(pick_iptables iptables) || { unset IPT4; fatal "iptables does not work here: the container needs the NET_ADMIN capability"; }

create_interface
ip address replace "$ADDR4" dev "$IFACE"

# IPv6 is served only when the host can actually route it; otherwise clients
# get no IPv6 address, and their IPv6 traffic stays blocked inside the tunnel
# instead of leaking past it.
if [ -n "$ADDR6" ]; then
  if [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 1)" = 0 ] &&
    [ -n "$(ip -6 route show default 2>/dev/null)" ] &&
    IPT6=$(pick_iptables ip6tables); then
    IPV6=1
    ip -6 address replace "$ADDR6" dev "$IFACE"
  else
    log warn "no IPv6 connectivity on this host, serving IPv4 only"
    export WG_SUBNET6=""
  fi
fi

ip link set dev "$IFACE" mtu "$MTU" up

enable_forwarding /proc/sys/net/ipv4/ip_forward ||
  fatal "IPv4 forwarding is off: set sysctl net.ipv4.ip_forward=1"
if [ "$IPV6" = 1 ]; then
  enable_forwarding /proc/sys/net/ipv6/conf/all/forwarding ||
    fatal "IPv6 forwarding is off: set sysctl net.ipv6.conf.all.forwarding=1"
fi

firewall "$IPT4" "$SUBNET4" 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10
if [ "$IPV6" = 1 ]; then
  firewall "$IPT6" "$SUBNET6" fc00::/7 fe80::/10
fi
log info "network ready"

[ "$STOPPING" = 0 ] || exit 0
node src/index.js &
NODE_PID=$!

# Watch the server; if amneziawg-go dies underneath it, stop the server so
# that the container restarts with a fresh interface.
while [ "$STOPPING" = 0 ] && kill -0 "$NODE_PID" 2>/dev/null; do
  if [ -n "$WGGO_PID" ] && ! kill -0 "$WGGO_PID" 2>/dev/null; then
    log error "amneziawg-go exited unexpectedly"
    WGGO_FAILED=1
    stop
    break
  fi
  sleep 2 &
  wait $! 2>/dev/null || true
done

# `wait` returns early when a signal arrives, so repeat until the server is gone.
STATUS=0
wait "$NODE_PID" || STATUS=$?
while kill -0 "$NODE_PID" 2>/dev/null; do
  STATUS=0
  wait "$NODE_PID" || STATUS=$?
done
[ "$WGGO_FAILED" = 0 ] || STATUS=1
exit "$STATUS"
