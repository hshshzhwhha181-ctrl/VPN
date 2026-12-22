'use strict';

// Errors raised by tunnel drivers. `code` drives the controller's behaviour,
// `message` is shown to the user as is.

const MESSAGES = {
  // Privileged setup is needed but this operation may not show an OS prompt.
  permission_required: 'Нужно разрешение системы, чтобы настроить VPN.',
  // The user dismissed the OS prompt.
  permission_denied: 'Без разрешения системы подключиться не получится.',
  no_polkit: 'В системе нет polkit (pkexec) — настроить VPN автоматически нельзя.',
  unsupported: 'Эта система не использует systemd — автоматическая настройка недоступна. Воспользуйтесь ручной настройкой через приложение AmneziaWG.',
  engine_missing: 'Не удалось установить компоненты VPN. Переустановите приложение и попробуйте снова.',
  tools_missing: 'В системе не хватает программ для работы VPN (bash, iproute2, nftables или iptables). Установите их и попробуйте снова.',
  dns_unavailable: 'Не удалось настроить DNS: в системе нет resolvconf. Установите пакет openresolv или systemd-resolved.',
  setup_failed: 'Не удалось настроить VPN в системе.',
  tunnel_failed: 'Не удалось запустить туннель.',
};

class DriverError extends Error {
  constructor(code, { cause, detail } = {}) {
    super(MESSAGES[code], { cause });
    this.name = 'DriverError';
    this.code = code;
    // Only a failed start is worth retrying unattended; the rest needs the user.
    this.retryable = code === 'tunnel_failed';
    this.detail = detail ?? null;
  }
}

module.exports = { DriverError };
