'use strict';

// What the menus call the servers: the words of the app's own screen, countries and
// cities in Russian and never an address. The two files belong to the UI; packaged
// builds carry a copy inside the archive (see electron-builder.yml), because only
// code from there may run in the main process.

const fs = require('node:fs');
const path = require('node:path');

const packed = path.join(__dirname, '..', 'web');
const web = fs.existsSync(packed) ? packed : path.resolve(__dirname, '..', '..', '..', 'web');
const { Geo } = require(path.join(web, 'shared', 'geo.js'));
const Model = require(path.join(web, 'app', 'js', 'model.js'));

/** "Нидерланды, Амстердам"; "Сервер" for one that nobody has described. */
function serverLabel(server) {
  return Model.place(server, Geo).line;
}

/** The labels of a list; servers that would look the same get numbers. */
function serverLabels(servers) {
  const labels = servers.map(serverLabel);
  return labels.map((label, index) => {
    const same = labels.filter((other) => other === label).length;
    return same > 1 ? `${label} ${labels.slice(0, index + 1).filter((other) => other === label).length}` : label;
  });
}

module.exports = { serverLabel, serverLabels };
