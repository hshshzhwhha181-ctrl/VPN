#!/usr/bin/env bash
# Installs or updates a Strekoza VPN server on a fresh Ubuntu/Debian VPS:
#
#   sudo ./install.sh            # asks a few questions, every one has a default
#   sudo ./install.sh --yes      # unattended, all defaults
#
# Safe to re-run: existing settings and keys in .env are kept, the containers
# are rebuilt and restarted.
set -euo pipefail

# shellcheck source=server/scripts/lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/scripts/lib.sh"

ASSUME_YES=0
ARG_DOMAIN=""
ARG_HOST=""
ARG_LOCATION=""
WITH_ENROLL_KEY=1

usage() {
  cat <<'USAGE'
Установка сервера «Стрекоза VPN».

  sudo ./install.sh [параметры]

  -y, --yes            не задавать вопросов, взять значения по умолчанию
      --domain ИМЯ     домен сайта (для него будет получен HTTPS-сертификат)
      --host АДРЕС     публичный IP-адрес или имя сервера (по умолчанию определяется сам)
      --location ТЕКСТ расположение сервера, которое увидят пользователи
      --no-enroll-key  не защищать регистрацию ключом приглашения
  -h, --help           показать эту справку
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y | --yes) ASSUME_YES=1 ;;
    --domain) ARG_DOMAIN=${2:?"--domain: укажите имя"} && shift ;;
    --host) ARG_HOST=${2:?"--host: укажите адрес"} && shift ;;
    --location) ARG_LOCATION=${2:?"--location: укажите текст"} && shift ;;
    --no-enroll-key) WITH_ENROLL_KEY=0 ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && exit 2 ;;
  esac
  shift
done

# Without a terminal there is nobody to answer.
[ -t 0 ] || ASSUME_YES=1

# ask "Question" "default" -> answer on stdout
ask() {
  local answer=""
  if [ "$ASSUME_YES" = 0 ]; then
    read -r -p "$1 [${2:-нет}]: " answer || true
  fi
  printf '%s' "${answer:-$2}"
}

is_hostname() {
  [[ $1 =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$ ]]
}

is_ipv4() {
  [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
}

detect_public_ip() {
  local ip service
  for service in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com; do
    ip=$(curl -4 -fsS --max-time 5 "$service" 2>/dev/null | tr -d '[:space:]') || continue
    if is_ipv4 "$ip"; then
      printf '%s' "$ip"
      return 0
    fi
  done
  # Fall back to the address of the default route.
  ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p') || true
  if is_ipv4 "$ip"; then
    printf '%s' "$ip"
  fi
}

check_system() {
  [ "$(id -u)" = 0 ] || die "запустите установку от имени root: sudo ./install.sh"
  local id="" like=""
  if [ -r /etc/os-release ]; then
    id=$(. /etc/os-release && printf '%s' "${ID:-}")
    like=$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")
  fi
  case " $id $like " in
    *" ubuntu "* | *" debian "*) ;;
    *) die "поддерживаются только Ubuntu и Debian." ;;
  esac
}

install_docker() {
  export DEBIAN_FRONTEND=noninteractive
  if ! command -v curl >/dev/null 2>&1; then
    say "Устанавливаю curl…"
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates >/dev/null
  fi
  if ! command -v docker >/dev/null 2>&1; then
    say "Устанавливаю Docker…"
    local script
    script=$(mktemp)
    curl -fsSL https://get.docker.com -o "$script"
    sh "$script" >/dev/null
    rm -f "$script"
  fi
  if ! docker compose version >/dev/null 2>&1; then
    say "Устанавливаю Docker Compose…"
    apt-get update -qq
    apt-get install -y -qq docker-compose-plugin >/dev/null 2>&1 ||
      apt-get install -y -qq docker-compose-v2 >/dev/null
  fi
  if ! docker info >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || true
    docker info >/dev/null 2>&1 || die "Docker установлен, но не запущен. Проверьте: systemctl status docker"
  fi
}

configure() {
  local fresh=0 domain host port
  if [ ! -f "$ENV_FILE" ]; then
    fresh=1
    install -m 600 "$SERVER_DIR/.env.example" "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"

  # Domain: asked on the first run only; later changed with --domain.
  domain=$(env_get DOMAIN)
  if [ -n "$ARG_DOMAIN" ]; then
    domain=$ARG_DOMAIN
  elif [ "$fresh" = 1 ]; then
    say "Если у вас есть домен, направленный на этот сервер, сайт будет работать по HTTPS."
    domain=$(ask "Домен (Enter — без домена)" "")
  fi
  if [ -n "$domain" ]; then
    is_hostname "$domain" || die "«$domain» не похоже на доменное имя."
  fi
  env_set DOMAIN "$domain"

  # WireGuard endpoint: kept once set, because clients remember it.
  port=$(env_get WG_PORT)
  port=${port:-51820}
  if [ -z "$(env_get PUBLIC_ENDPOINT)" ] || [ -n "$ARG_HOST" ]; then
    host=$ARG_HOST
    if [ -z "$host" ]; then
      host=${domain:-$(detect_public_ip)}
      host=$(ask "Публичный адрес сервера" "$host")
    fi
    if ! is_hostname "$host" && ! is_ipv4 "$host"; then
      die "не удалось определить публичный адрес сервера. Укажите его: ./install.sh --host АДРЕС"
    fi
    env_set PUBLIC_ENDPOINT "$host:$port"
  fi

  if [ -z "$(env_get ADMIN_TOKEN)" ]; then
    env_set ADMIN_TOKEN "$(random_hex 24)"
  fi

  if [ "$fresh" = 1 ]; then
    if [ "$WITH_ENROLL_KEY" = 1 ] && [ -z "$(env_get ENROLL_KEY)" ]; then
      # Prefixes are spelled out: a bracket expression with Cyrillic letters
      # would match single bytes in a non-UTF-8 locale.
      case $(ask "Защитить регистрацию устройств ключом приглашения? (д/н)" "д") in
        н* | Н* | n* | N*) ;;
        *) env_set ENROLL_KEY "$(random_hex 16)" ;;
      esac
    fi
    if [ -z "$ARG_LOCATION" ]; then
      ARG_LOCATION=$(ask "Расположение сервера, например «Амстердам» (Enter — не указывать)" "")
    fi
  fi
  if [ -n "$ARG_LOCATION" ]; then
    # Free text: single quotes keep "#" and "$" literal in the .env file.
    ARG_LOCATION=${ARG_LOCATION//[$'\'\r\n']/}
    env_set SERVER_LOCATION "'$ARG_LOCATION'"
  fi
}

open_firewall() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw status 2>/dev/null | grep -q "^Status: active" || return 0
  say "Открываю порты в ufw…"
  local port rule
  port=$(env_get WG_PORT)
  for rule in 80/tcp 443/tcp 443/udp "${port:-51820}/udp"; do
    ufw allow "$rule" >/dev/null
  done
}

start() {
  mkdir -p "$SERVER_DIR/data" "$SERVER_DIR/downloads"
  chmod 700 "$SERVER_DIR/data"
  say "Собираю и запускаю сервер (первый раз это занимает пару минут)…"
  compose up -d --build --remove-orphans
  if ! wait_healthy; then
    compose logs --tail 40 vpn >&2 || true
    die "сервер не запустился, последние строки журнала выше."
  fi
}

check_system
install_docker
configure
open_firewall
start
ln -sf "$SERVER_DIR/scripts/strekozactl" /usr/local/bin/strekozactl

say ""
say "Готово. «Стрекоза VPN» работает."
say ""
"$SERVER_DIR/scripts/strekozactl" summary
say ""
say "Управление: strekozactl help"
say "Настройки:  $ENV_FILE (после правок запустите ./install.sh ещё раз)"
