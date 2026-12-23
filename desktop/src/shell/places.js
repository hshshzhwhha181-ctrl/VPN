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

const placeOf = (server) => Model.place(server, Geo);

/** "Нидерланды, Амстердам"; "Сервер" for one that nobody has described. */
function serverLabel(server) {
  return placeOf(server).line;
}

/** The labels of a list, told apart the way the window does it. */
function serverLabels(servers) {
  return Model.describe(servers, placeOf).map(({ place, sub }) => (sub ? `${place.title}, ${sub}` : place.title));
}

module.exports = { serverLabel, serverLabels };
