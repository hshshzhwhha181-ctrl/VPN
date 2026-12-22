# Shared helpers for install.sh and strekozactl. Sourced, not executed.
# shellcheck shell=bash

SERVER_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_FILE="$SERVER_DIR/.env"

say() {
  printf '%s\n' "$*"
}

die() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

compose() {
  docker compose -f "$SERVER_DIR/docker-compose.yml" "$@"
}

# Prints the value of KEY from .env (empty when absent), without quotes.
env_get() {
  local value=""
  if [ -f "$ENV_FILE" ]; then
    value=$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)
  fi
  value=${value%$'\r'}
  case "$value" in
    \"*\") value=${value#\"} value=${value%\"} ;;
    \'*\') value=${value#\'} value=${value%\'} ;;
  esac
  printf '%s' "$value"
}

# Sets KEY=VALUE in .env, replacing an existing line or appending a new one.
env_set() {
  local key=$1 tmp
  tmp=$(mktemp "$ENV_FILE.XXXXXX")
  chmod 600 "$tmp"
  if grep -q "^$key=" "$ENV_FILE" 2>/dev/null; then
    KEY="$key" VALUE="$2" awk '
      index($0, ENVIRON["KEY"] "=") == 1 { print ENVIRON["KEY"] "=" ENVIRON["VALUE"]; next }
      { print }
    ' "$ENV_FILE" >"$tmp"
  else
    {
      if [ -f "$ENV_FILE" ]; then cat "$ENV_FILE"; fi
      printf '%s=%s\n' "$key" "$2"
    } >"$tmp"
  fi
  mv "$tmp" "$ENV_FILE"
}

# N random bytes as hex.
random_hex() {
  od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'
}

# Runs a command inside the running vpn container.
in_vpn() {
  compose exec -T vpn "$@"
}

# Waits until the API answers inside the container.
wait_healthy() {
  local attempts=0
  until in_vpn wget -q -O /dev/null http://127.0.0.1:8080/healthz 2>/dev/null; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 60 ] || return 1
    sleep 2
  done
}

site_url() {
  local domain endpoint
  domain=$(env_get DOMAIN)
  if [ -n "$domain" ]; then
    printf 'https://%s' "$domain"
  else
    endpoint=$(env_get PUBLIC_ENDPOINT)
    printf 'http://%s' "${endpoint%:*}"
  fi
}

invite_link() {
  local key
  key=$(env_get ENROLL_KEY)
  if [ -n "$key" ]; then
    printf '%s/#k=%s' "$(site_url)" "$key"
  else
    site_url
  fi
}

# Normalises a comma-separated list of server base URLs the way the server
# itself does (SERVER_LIST): lower-case origins without a trailing slash or a
# default port, no duplicates, at most 16. Prints the result; on bad input
# explains the problem on stderr and returns 1.
normalize_server_list() {
  local label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  local pattern="^https?://(${label}(\\.${label})*|\\[[0-9a-f:]+\\])(:[0-9]{1,5})?\$"
  local entry result="" count=0 entries=()
  IFS=',' read -r -a entries <<<"$1"
  for entry in "${entries[@]}"; do
    entry=${entry#"${entry%%[![:space:]]*}"}
    entry=${entry%"${entry##*[![:space:]]}"}
    [ -n "$entry" ] || continue
    entry=${entry%/}
    entry=${entry,,}
    if ! [[ $entry =~ $pattern ]]; then
      printf 'Ошибка: «%s» не похоже на адрес сервера. Нужен адрес вида https://vpn.example.com — без пути, параметров, логина и пароля.\n' "$entry" >&2
      return 1
    fi
    case "$entry" in
      https://*:443) entry=${entry%:443} ;;
      http://*:80) entry=${entry%:80} ;;
    esac
    case ",$result," in
      *",$entry,"*) continue ;;
    esac
    result=${result:+$result,}$entry
    count=$((count + 1))
  done
  if [ "$count" -gt 16 ]; then
    printf 'Ошибка: в списке серверов может быть не больше 16 адресов, указано %s.\n' "$count" >&2
    return 1
  fi
  printf '%s' "$result"
}

# This server first, then the rest of SERVER_LIST: the value for VPN_SERVER_URLS.
fleet_urls() {
  normalize_server_list "$(site_url),$(env_get SERVER_LIST)" 2>/dev/null || site_url
}

server_public_key() {
  in_vpn wget -q -O - http://127.0.0.1:8080/api/v1/info | sed -n 's/.*"publicKey":"\([^"]*\)".*/\1/p'
}

# The server's own address inside the tunnel.
tunnel_address() {
  in_vpn node src/netconf.js | sed -n 's|^ADDR4=\([0-9.]*\).*|\1|p'
}
