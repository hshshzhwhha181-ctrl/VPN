'use strict';

// Renders the icon files from build/icon.svg and build/tray.svg.
// Run with Electron (it is the rasteriser):  npm run icons
// On a headless Linux machine: xvfb-run npm run icons   (add --no-sandbox when root)
//
// Outputs (committed, the packaging step needs them):
//   build/icon.png            512 px, source for Linux icons
//   build/icon.ico            16..256 px, Windows executable and installer icon
//   src/assets/icon.png       256 px, window icon
//   src/assets/tray-on.png    24 px (+ @2x), tunnel up
//   src/assets/tray-off.png   24 px (+ @2x), tunnel down

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const root = path.resolve(__dirname, '..');
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const MASTER_SIZE = 512;
const TRAY_OFF_COLOUR = '#98a1b3';

async function rasterise(svg) {
  const win = new BrowserWindow({
    width: MASTER_SIZE,
    height: MASTER_SIZE,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true },
  });
  const page = `<body style="margin:0;background:transparent;overflow:hidden">${svg.replace('<svg ', `<svg width="${MASTER_SIZE}" height="${MASTER_SIZE}" `)}</body>`;
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  // Give the offscreen compositor a frame to paint.
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  const image = await win.webContents.capturePage();
  win.destroy();
  if (image.getSize().width !== MASTER_SIZE) throw new Error(`unexpected capture size ${JSON.stringify(image.getSize())}`);
  return image;
}

function png(image, size) {
  return image.resize({ width: size, height: size, quality: 'best' }).toPNG();
}

/** ICO container with PNG-compressed entries (supported since Windows Vista). */
function ico(image) {
  const images = ICO_SIZES.map((size) => ({ size, data: png(image, size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length + 16 * images.length;
  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size === 256 ? 0 : size, 0); // width, 0 means 256
    entry.writeUInt8(size === 256 ? 0 : size, 1); // height
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map(({ data }) => data)]);
}

async function main() {
  // Windows come and go below; the default handler would quit after the first one.
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);

  const icon = await rasterise(fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8'));
  write('build/icon.png', png(icon, 512));
  write('build/icon.ico', ico(icon));
  write('src/assets/icon.png', png(icon, 256));

  const traySvg = fs.readFileSync(path.join(root, 'build', 'tray.svg'), 'utf8');
  const variants = { on: traySvg, off: traySvg.replace(/#[0-9a-f]{6}/gi, TRAY_OFF_COLOUR) };
  for (const [name, svg] of Object.entries(variants)) {
    const image = await rasterise(svg);
    write(`src/assets/tray-${name}.png`, png(image, 24));
    write(`src/assets/tray-${name}@2x.png`, png(image, 48));
  }
}

main().then(() => app.quit(), (err) => {
  console.error(err);
  app.exit(1);
});
