'use strict';

// The one place that knows where the UI and the driver resources live.
//
//   development   <repo>/web/app/index.html          <repo>/desktop/resources/
//   packaged      <resources>/web/app/index.html     <resources>/   (see electron-builder.yml)

const path = require('node:path');
const { fileURLToPath } = require('node:url');

function resolvePaths({ packaged, resourcesPath, env = process.env }) {
  const desktopDir = path.resolve(__dirname, '..', '..');
  // STREKOZA_UI_ROOT lets a development run load a UI checkout from elsewhere.
  const uiRoot = packaged
    ? path.join(resourcesPath, 'web')
    : path.resolve(env.STREKOZA_UI_ROOT || path.join(desktopDir, '..', 'web'));
  return {
    uiRoot,
    uiIndex: path.join(uiRoot, 'app', 'index.html'),
    driverResources: packaged ? resourcesPath : path.join(desktopDir, 'resources'),
  };
}

/** Is `url` a file: URL of something inside `root`? Compared as paths, so encoding and (on Windows) case do not matter. */
function isFileUrlInside(root, url) {
  let file;
  try {
    file = fileURLToPath(url);
  } catch {
    return false;
  }
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

module.exports = { resolvePaths, isFileUrlInside };
