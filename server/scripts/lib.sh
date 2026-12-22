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

server_public_key() {
  in_vpn wget -q -O - http://127.0.0.1:8080/api/v1/info | sed -n 's/.*"publicKey":"\([^"]*\)".*/\1/p'
}
