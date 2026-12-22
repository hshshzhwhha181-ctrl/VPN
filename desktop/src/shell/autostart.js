'use strict';

// Start at login. Windows uses the login-item API; Linux gets an XDG autostart
// entry. Either way the app is started with --hidden, i.e. straight to the tray.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HIDDEN_FLAG = '--hidden';
const DESKTOP_FILE = 'strekoza-vpn.desktop';

/** Quote one argument for the Exec key of a desktop entry. */
function quoteExecArg(value) {
  return `"${value.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`;
}

function desktopEntry(execPath) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Strekoza VPN',
    'Name[ru]=Стрекоза VPN',
    'Comment[ru]=Запуск VPN при входе в систему',
    `Exec=${quoteExecArg(execPath)} ${HIDDEN_FLAG}`,
    'Icon=strekoza-vpn',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/**
 * @param {object} options
 * @param {import('electron').App} options.app
 * @param {boolean} options.enabled
 * @param {NodeJS.ProcessEnv} [options.env]
 */
function setStartAtLogin({ app, enabled, env = process.env }) {
  // A development run must not register the bare Electron binary.
  if (!app.isPackaged) return;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: enabled, args: [HIDDEN_FLAG] });
    return;
  }
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
  const file = path.join(dir, DESKTOP_FILE);
  if (!enabled) {
    fs.rmSync(file, { force: true });
    return;
  }
  // An AppImage runs from a temporary mount; the stable path is in APPIMAGE.
  const entry = desktopEntry(env.APPIMAGE || process.execPath);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== entry) fs.writeFileSync(file, entry);
}

module.exports = { setStartAtLogin, desktopEntry, HIDDEN_FLAG };
