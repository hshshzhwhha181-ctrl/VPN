'use strict';

// Tray icon: always-visible status plus the few actions worth having at hand.

const path = require('node:path');
const { Tray, Menu, nativeImage } = require('electron');

const PRODUCT = 'Стрекоза VPN';
const STATUS_TEXT = {
  setup: 'нужен адрес сервера',
  permission: 'нужно разрешение системы',
  disconnected: 'отключено',
  connecting: 'подключение…',
  connected: 'подключено',
  disconnecting: 'отключение…',
  error: 'ошибка',
};
// Errors that a few words explain better than "ошибка".
const ERROR_TEXT = {
  offline: 'нет интернета',
  whitelist: 'сеть пропускает только избранные сайты',
};
// Statuses in which the main action is "disconnect" (it also cancels pending retries).
const BUSY = new Set(['connecting', 'connected', 'disconnecting', 'error']);

/** What a server is called in the menu: its name (and location), else its host. */
function serverLabel(server) {
  if (server.name) return server.location ? `${server.name} — ${server.location}` : server.name;
  try {
    return new URL(server.url).host;
  } catch {
    return server.url;
  }
}

/** "Стрекоза VPN: подключено — Амстердам": the status, plus the server while one is in use. */
function statusLabel(state) {
  const reason = state.status === 'error' ? ERROR_TEXT[state.error?.code] : undefined;
  const base = `${PRODUCT}: ${reason ?? STATUS_TEXT[state.status]}`;
  const inUse = state.status === 'connected' || state.status === 'connecting';
  return inUse && state.server?.url ? `${base} — ${serverLabel(state.server)}` : base;
}

/**
 * The "Сервер" submenu: "Авто" plus one radio item per server. Null when there
 * is nothing to choose from.
 */
function serverMenu(state, selectServer) {
  const servers = state.servers ?? [];
  if (servers.length < 2) return null;
  const manual = state.serverMode === 'manual';
  return {
    label: 'Сервер',
    submenu: [
      { label: 'Авто', type: 'radio', checked: !manual, click: () => selectServer(null) },
      { type: 'separator' },
      ...servers.map((server) => ({
        label: server.status === 'down' ? `${serverLabel(server)} (недоступен)` : serverLabel(server),
        type: 'radio',
        checked: manual && server.url === state.server?.url,
        click: () => selectServer(server.url),
      })),
    ],
  };
}

/** Everything the menu shows; the menu is rebuilt only when this changes. */
function menuKey(state) {
  const servers = (state.servers ?? []).map((server) => `${server.url}|${serverLabel(server)}|${server.status === 'down'}`);
  return JSON.stringify([state.status, state.autoConnect, state.serverMode, statusLabel(state), state.server?.url ?? null, servers]);
}

/**
 * @param {object} options
 * @param {string} options.assetsDir
 * @param {{connect: Function, disconnect: Function, setAutoConnect: Function, selectServer: Function, open: Function, quit: Function}} options.actions
 * @returns {{ update(state: object): void }}
 */
function createTray({ assetsDir, actions }) {
  const icons = {
    on: nativeImage.createFromPath(path.join(assetsDir, 'tray-on.png')),
    off: nativeImage.createFromPath(path.join(assetsDir, 'tray-off.png')),
  };
  const tray = new Tray(icons.off);
  tray.on('click', actions.open);

  let shown = null;

  return {
    update(state) {
      // State arrives every couple of seconds while connected; replacing the
      // menu that often would close it under the user's pointer.
      const key = menuKey(state);
      if (key === shown) return;
      shown = key;
      const label = statusLabel(state);
      const active = BUSY.has(state.status);
      const servers = serverMenu(state, actions.selectServer);
      tray.setImage(state.status === 'connected' ? icons.on : icons.off);
      tray.setToolTip(label);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label, enabled: false },
        { type: 'separator' },
        {
          label: active ? 'Отключить' : 'Подключить',
          enabled: state.status !== 'setup' && state.status !== 'disconnecting',
          click: active ? actions.disconnect : actions.connect,
        },
        ...(servers ? [servers] : []),
        {
          label: 'Автозапуск',
          type: 'checkbox',
          checked: state.autoConnect,
          click: (item) => actions.setAutoConnect(item.checked),
        },
        { type: 'separator' },
        { label: 'Открыть', click: actions.open },
        { label: 'Выход', click: actions.quit },
      ]));
    },
  };
}

module.exports = { createTray, STATUS_TEXT, statusLabel, serverMenu, serverLabel, menuKey };
