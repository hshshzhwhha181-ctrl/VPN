// Command-line administration over the local admin API.
// Reads PORT and ADMIN_TOKEN from the environment of the running server
// (inside the container: `docker compose exec vpn node src/ctl.js peers`).

const USAGE = `Использование: strekozactl <команда>

  peers            список устройств
  revoke <ключ>    отключить устройство по публичному ключу
  info             сведения о сервере
`;

const port = process.env.PORT || '8080';
const base = `http://127.0.0.1:${port}`;

class CliError extends Error {}

async function api(method, path) {
  const token = process.env.ADMIN_TOKEN;
  if (path.startsWith('/api/v1/admin') && !token) {
    throw new CliError('ADMIN_TOKEN не задан: административный доступ на сервере выключен.');
  }
  let res;
  try {
    res = await fetch(base + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  } catch {
    throw new CliError(`Сервер не отвечает на ${base}. Проверьте, что он запущен.`);
  }
  if (res.status === 204) return null;
  const body = await res.json();
  if (!res.ok) throw new CliError(body.error.message);
  return body;
}

function formatBytes(bytes) {
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function formatTime(epochMs) {
  return epochMs === null ? 'никогда' : new Date(epochMs).toISOString().slice(0, 16).replace('T', ' ');
}

function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => Array.from(row[column]).length)));
  return rows
    .map((row) => row.map((cell, column) => cell + ' '.repeat(widths[column] - Array.from(cell).length)).join('  ').trimEnd())
    .join('\n');
}

const commands = {
  async peers() {
    const { peers, limits } = await api('GET', '/api/v1/admin/peers');
    console.log(`Устройств: ${limits.used} из ${limits.maxPeers}. Время — UTC.`);
    if (peers.length === 0) return;
    const header = ['АДРЕС', 'УСТРОЙСТВО', 'ПЛАТФОРМА', 'РУКОПОЖАТИЕ', 'ПРИНЯТО', 'ОТПРАВЛЕНО', 'ПУБЛИЧНЫЙ КЛЮЧ'];
    const rows = peers.map((peer) => [
      peer.address.replace(/\/32$/, ''),
      peer.deviceName ?? '—',
      peer.platform,
      formatTime(peer.latestHandshake),
      formatBytes(peer.rxBytes),
      formatBytes(peer.txBytes),
      peer.publicKey,
    ]);
    console.log(table([header, ...rows]));
  },

  async revoke(publicKey) {
    if (!publicKey) throw new CliError('Укажите публичный ключ устройства: strekozactl revoke <ключ>');
    await api('DELETE', `/api/v1/admin/peers/${encodeURIComponent(publicKey)}`);
    console.log('Устройство отключено.');
  },

  async info() {
    const info = await api('GET', '/api/v1/info');
    console.log(
      table([
        ['Сервер:', info.location ? `${info.name}, ${info.location}` : info.name],
        ['Версия:', info.version],
        ['Протокол:', info.protocol === 'amneziawg' ? `AmneziaWG (параметры v${info.awg})` : String(info.protocol)],
        ['Адрес туннеля:', info.endpoint],
        ['Публичный ключ:', info.publicKey],
        ['Ключ приглашения:', info.enrollKeyRequired ? 'требуется' : 'не требуется'],
        ['Серверы группы:', info.servers.length > 0 ? info.servers.join(', ') : 'не заданы (SERVER_LIST)'],
      ]),
    );
  },
};

const [command, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, command ?? '')) {
  process.stderr.write(USAGE);
  process.exit(command === undefined || command === 'help' ? 0 : 2);
}
try {
  await commands[command](...args);
} catch (err) {
  if (!(err instanceof CliError)) throw err;
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
