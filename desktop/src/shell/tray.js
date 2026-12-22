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
// Statuses in which the main action is "disconnect" (it also cancels pending retries).
const BUSY = new Set(['connecting', 'connected', 'disconnecting', 'error']);

/**
 * @param {object} options
 * @param {string} options.assetsDir
 * @param {{connect: Function, disconnect: Function, setAutoConnect: Function, open: Function, quit: Function}} options.actions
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
      const key = `${state.status}/${state.autoConnect}`;
      if (key === shown) return;
      shown = key;
      const label = `${PRODUCT}: ${STATUS_TEXT[state.status]}`;
      const active = BUSY.has(state.status);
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

module.exports = { createTray, STATUS_TEXT };
