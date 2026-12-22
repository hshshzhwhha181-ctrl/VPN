#!/usr/bin/env bash
# Installs or updates a Strekoza VPN server on a fresh Ubuntu/Debian VPS:
#
#   sudo ./install.sh            # asks a few questions, every one has a default
#   sudo ./install.sh --yes      # unattended, all defaults
#
# A second, third, ... server joins the fleet of the first one with the same
# enroll key (the command is printed at the end of every installation):
#
#   sudo ./install.sh --enroll-key KEY --servers https://vpn1.example.com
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
ARG_ENROLL_KEY=""
ARG_SERVERS=""
WITH_ENROLL_KEY=1
WITH_KERNEL_MODULE=0

usage() {
  cat <<'USAGE'
Установка сервера «Стрекоза VPN».

  sudo ./install.sh [параметры]

  -y, --yes            не задавать вопросов, взять значения по умолчанию
      --domain ИМЯ     домен сайта (для него будет получен HTTPS-сертификат)
      --host АДРЕС     публичный IP-адрес или имя сервера (по умолчанию определяется сам)
      --location ТЕКСТ расположение сервера, которое увидят пользователи
      --no-enroll-key  не защищать регистрацию ключом приглашения
      --enroll-key КЛЮЧ
                       взять готовый ключ приглашения вместо нового — так к
                       первому серверу подключают второй и следующие
      --servers АДРЕС1,АДРЕС2,…
                       адреса остальных серверов группы, например
                       https://vpn1.example.com (этот сервер добавится сам)
      --kernel-module  установить на сервер модуль ядра AmneziaWG: туннель
                       работает быстрее; без него сервер тоже работает
  -h, --help           показать эту справку

Два сервера с автоматическим переключением:
  первый:  sudo ./install.sh --domain vpn1.example.com
  второй:  команду с --enroll-key и --servers покажет первый в конце установки
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y | --yes) ASSUME_YES=1 ;;
    --domain) ARG_DOMAIN=${2:?"--domain: укажите имя"} && shift ;;
    --host) ARG_HOST=${2:?"--host: укажите адрес"} && shift ;;
    --location) ARG_LOCATION=${2:?"--location: укажите текст"} && shift ;;
    --no-enroll-key) WITH_ENROLL_KEY=0 ;;
    --enroll-key) ARG_ENROLL_KEY=${2:?"--enroll-key: укажите ключ"} && shift ;;
    --servers) ARG_SERVERS=${2:?"--servers: укажите адреса"} && shift ;;
    --kernel-module) WITH_KERNEL_MODULE=1 ;;
    -h | --help) usage && exit 0 ;;
    *) usage >&2 && exit 2 ;;
  esac
  shift
done

# Without a terminal there is nobody to answer.
[ -t 0 ] || ASSUME_YES=1

if [ -n "$ARG_ENROLL_KEY" ]; then
  [ "$WITH_ENROLL_KEY" = 1 ] || die "--enroll-key и --no-enroll-key нельзя указывать вместе."
  # The key travels in the invite link and in CI variables: URL-safe characters only.
  [[ $ARG_ENROLL_KEY =~ ^[A-Za-z0-9._~-]{16,128}$ ]] ||
    die "--enroll-key: ключ должен состоять из 16–128 латинских букв, цифр и знаков . _ ~ -"
fi
if [ -n "$ARG_SERVERS" ]; then
  ARG_SERVERS=$(normalize_server_list "$ARG_SERVERS") || exit 1
  [ -n "$ARG_SERVERS" ] || die "--servers: укажите хотя бы один адрес, например https://vpn1.example.com"
fi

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

# Runs a step that depends on the network or on apt, up to three times.
retry() {
  local attempt
  for attempt in 1 2 3; do
    "$@" && return 0
    [ "$attempt" = 3 ] || { say "Не получилось, пробую ещё раз…" && sleep 15; }
  done
  return 1
}

# True while another process (automatic updates, as a rule) holds a lock of the
# package manager.
apt_busy() {
  local lock inode
  for lock in /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock; do
    inode=$(stat -c %i "$lock" 2>/dev/null) || continue
    ! grep -q ":$inode " /proc/locks || return 0
  done
  return 1
}

# A new VPS updates itself right after the first boot, often for several
# minutes. Not fatal when it takes too long: the next step reports the lock.
wait_for_apt() {
  local i
  for ((i = 0; i < 240; i++)); do
    apt_busy || break
    [ "$i" != 0 ] || say "Жду, пока система закончит обновляться…"
    sleep 5
  done
  # Finishes an installation that was cut off halfway; otherwise does nothing.
  dpkg --configure -a >/dev/null || true
}

# The apt settings of this run, also for the apt calls inside get.docker.com:
# wait for the dpkg lock when the automatic updates get to it first.
prepare_apt() {
  export DEBIAN_FRONTEND=noninteractive
  APT_CONFIG=$(mktemp)
  export APT_CONFIG
  trap 'rm -f "$APT_CONFIG"' EXIT
  printf 'DPkg::Lock::Timeout "600";\n' >"$APT_CONFIG"
}

install_packages() {
  wait_for_apt
  apt-get update -qq && apt-get install -y -qq "$@" >/dev/null
}

install_compose() {
  install_packages docker-compose-plugin 2>/dev/null || install_packages docker-compose-v2
}

install_engine() {
  local script status=0
  script=$(mktemp)
  wait_for_apt
  { curl -fsSL https://get.docker.com -o "$script" && sh "$script" >/dev/null; } || status=$?
  rm -f "$script"
  return "$status"
}

install_docker() {
  prepare_apt
  if ! command -v curl >/dev/null 2>&1; then
    say "Устанавливаю curl…"
    retry install_packages curl ca-certificates || die "не удалось установить curl."
  fi
  # The command alone may be what is left of an interrupted installation.
  if ! command -v docker >/dev/null 2>&1 || ! { docker info || command -v dockerd; } >/dev/null 2>&1; then
    say "Устанавливаю Docker…"
    retry install_engine || die "не удалось установить Docker."
  fi
  if ! docker compose version >/dev/null 2>&1; then
    say "Устанавливаю Docker Compose…"
    retry install_compose || die "не удалось установить Docker Compose."
  fi
  if ! docker info >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || true
    docker info >/dev/null 2>&1 || die "Docker установлен, но не запущен. Проверьте: systemctl status docker"
  fi
}

configure() {
  local fresh=0 env_file=$ENV_FILE domain host port servers
  if [ ! -f "$ENV_FILE" ]; then
    # Becomes .env only when complete. Otherwise the run after a refused answer
    # would take the half-filled file for the owner's settings and leave the
    # registration without an enroll key.
    fresh=1
    ENV_FILE=$env_file.new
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

  # A key given on the command line is the fleet's key: it replaces whatever
  # this server had, on the first run and on any later one.
  if [ -n "$ARG_ENROLL_KEY" ]; then
    env_set ENROLL_KEY "$ARG_ENROLL_KEY"
  fi

  # The other servers of the fleet, plus this one.
  if [ -n "$ARG_SERVERS" ]; then
    servers=$(normalize_server_list "$ARG_SERVERS,$(site_url)") || exit 1
    env_set SERVER_LIST "$servers"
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

  if [ "$fresh" = 1 ]; then
    mv "$ENV_FILE" "$env_file"
    ENV_FILE=$env_file
  fi
}

have_kernel_module() {
  [ -d /sys/module/amneziawg ] || modinfo amneziawg >/dev/null 2>&1
}

# Makes apt able to download source packages: the module is built by DKMS
# from the PPA package together with the kernel sources.
enable_source_repositories() {
  local file
  if grep -rqsE '^(deb-src |Types:.*deb-src)' /etc/apt/sources.list /etc/apt/sources.list.d; then
    return 0
  fi
  for file in /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/debian.sources; do
    [ -f "$file" ] && sed -i 's/^Types: deb$/Types: deb deb-src/' "$file"
  done
  [ -f /etc/apt/sources.list ] && sed -i -E 's/^# ?(deb-src .*)$/\1/' /etc/apt/sources.list
  return 0
}

# Follows the upstream instructions of the amneziawg kernel module. Runs in a
# subshell, so that whatever goes wrong only fails this step. The caller must
# not use it as a condition: bash ignores `set -e` inside one.
build_kernel_module() (
  set -e
  export DEBIAN_FRONTEND=noninteractive
  id=$(. /etc/os-release && printf '%s' "${ID:-}")
  enable_source_repositories
  apt-get update -qq
  apt-get install -y -qq software-properties-common gnupg2 "linux-headers-$(uname -r)"
  if [ "$id" = ubuntu ]; then
    apt-get install -y -qq python3-launchpadlib
    add-apt-repository -y ppa:amnezia/ppa
  else
    # Debian has no add-apt-repository for PPAs: the same repository by hand,
    # with its signing key kept in a keyring of its own.
    install -d -m 0755 /etc/apt/keyrings
    gpg --batch --no-default-keyring --keyring /etc/apt/keyrings/amnezia-ppa.gpg \
      --keyserver hkps://keyserver.ubuntu.com --recv-keys 57290828
    chmod 0644 /etc/apt/keyrings/amnezia-ppa.gpg
    for kind in deb deb-src; do
      printf '%s [signed-by=/etc/apt/keyrings/amnezia-ppa.gpg] https://ppa.launchpadcontent.net/amnezia/ppa/ubuntu focal main\n' "$kind"
    done >/etc/apt/sources.list.d/amnezia-ppa.list
  fi
  apt-get update -qq
  apt-get install -y -qq amneziawg
  modprobe amneziawg
  # Loaded again after a reboot, before Docker starts the container.
  mkdir -p /etc/modules-load.d
  printf 'amneziawg\n' >/etc/modules-load.d/amneziawg.conf
)

# Optional: the in-kernel AmneziaWG engine. Never fatal: without the module
# the container runs the userspace engine, which is slower but complete.
kernel_module() {
  if have_kernel_module; then
    say "Модуль ядра AmneziaWG уже установлен — сервер будет использовать его."
    return 0
  fi
  if [ "$WITH_KERNEL_MODULE" = 0 ]; then
    [ "$ASSUME_YES" = 0 ] || return 0
    say ""
    say "Необязательно: модуль ядра AmneziaWG. С ним туннель работает быстрее и меньше"
    say "нагружает процессор. Без него сервер работает полностью, просто медленнее"
    say "(встроенный движок amneziawg-go)."
    say "Установка добавит на сервер репозиторий ppa:amnezia/ppa, включит репозитории"
    say "исходных кодов, поставит заголовки ядра и соберёт модуль (несколько минут)."
    case $(ask "Установить модуль ядра? (д/н)" "н") in
      д* | Д* | y* | Y*) ;;
      *) return 0 ;;
    esac
  fi
  say "Устанавливаю модуль ядра AmneziaWG (это может занять несколько минут)…"
  local log status
  log=$(mktemp /tmp/strekoza-kernel-module.XXXXXX)
  set +e
  build_kernel_module >"$log" 2>&1
  status=$?
  set -e
  if [ "$status" = 0 ] && have_kernel_module; then
    rm -f "$log"
    say "Модуль ядра установлен."
    return 0
  fi
  say "Не получилось установить модуль ядра — это не страшно: сервер будет работать"
  say "через встроенный движок amneziawg-go, только медленнее. Подробности: $log"
  say "Попробовать ещё раз позже: sudo ./install.sh --kernel-module"
}

# Protects the server's own login, which every bot on the internet tries: an
# address that fails five times is locked out for an hour, a repeated offender
# for longer. Security updates of the system are installed by themselves.
# Never fatal: the VPN works without it.
protect_host() {
  [ -d /run/systemd/system ] || return 0
  say "Включаю защиту входа на сервер от подбора пароля…"
  if ! retry install_packages fail2ban python3-systemd nftables unattended-upgrades; then
    say "Не получилось — VPN будет работать и без этого. Повторить: sudo ./install.sh"
    return 0
  fi
  cat >/etc/fail2ban/jail.d/strekoza.local <<'JAIL'
# Written by the Strekoza VPN installer.
[DEFAULT]
bantime = 1h
bantime.increment = true
bantime.maxtime = 1w

[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
JAIL
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' \
    >/etc/apt/apt.conf.d/20auto-upgrades
  { systemctl enable fail2ban && systemctl restart fail2ban; } >/dev/null 2>&1 ||
    say "Защита входа установлена, но не запустилась. Проверьте: systemctl status fail2ban"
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
  local caddy
  mkdir -p "$SERVER_DIR/data" "$SERVER_DIR/downloads"
  chmod 700 "$SERVER_DIR/data"
  say "Собираю и запускаю сервер (первый раз это занимает пару минут)…"
  caddy=$(compose ps -q caddy) || true
  retry compose up -d --build --remove-orphans || die "не удалось собрать или запустить сервер, причина выше."
  # A container that was running before goes on with the Caddyfile it started
  # with, even when an update has replaced the file.
  if [ -n "$caddy" ] && [ "$caddy" = "$(compose ps -q caddy)" ]; then
    compose restart caddy || true
  fi
  if ! wait_healthy; then
    compose logs --tail 40 vpn >&2 || true
    die "сервер не запустился, последние строки журнала выше."
  fi
  if ! wait_site; then
    compose logs --tail 40 caddy >&2 || true
    die "сервер запущен, но сайт на порту 80 не отвечает, последние строки журнала выше."
  fi
  # Every update leaves the previous image behind; a small disk fills up.
  docker image prune -f --filter label=com.docker.compose.project=strekoza >/dev/null || true
}

# The way in from outside: the published port and Caddy in front of the server.
# With a domain Caddy answers with a redirect, which counts too.
wait_site() {
  local attempt
  for ((attempt = 0; attempt < 30; attempt++)); do
    ! curl -fsS --noproxy '*' --max-time 5 -o /dev/null http://127.0.0.1/ 2>/dev/null || return 0
    sleep 2
  done
  return 1
}

check_system
install_docker
configure
kernel_module
open_firewall
start
protect_host
ln -sf "$SERVER_DIR/scripts/strekozactl" /usr/local/bin/strekozactl

say ""
say "Готово. «Стрекоза VPN» работает."
say ""
"$SERVER_DIR/scripts/strekozactl" summary
say ""
say "Управление: strekozactl help"
say "Настройки:  $ENV_FILE (после правок запустите ./install.sh ещё раз)"
