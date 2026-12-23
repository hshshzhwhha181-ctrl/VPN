// Unit tests for the geometry of web/shared/instrument.js and for the land map.
// Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const LandMap = require('../../../web/shared/landmap.js');
const { bearing, project, planView, tracePath } = require('../../../web/shared/instrument.js');
const { placeOfZone, ZONES, CITIES } = require('../../../web/shared/geo.js');

const MOSCOW = { lat: 55.76, lon: 37.62 };
const STOCKHOLM = { lat: 59.33, lon: 18.07 };
const HELSINKI = { lat: 60.17, lon: 24.94 };
const NEW_YORK = { lat: 40.71, lon: -74.01 };
// Radii of the main screen: a dial of 335 px with a button of 104 px
const RING = { inner: 82, outer: 120, edge: 143 };

const degrees = (radians) => radians * 180 / Math.PI;
const radius = (point) => Math.hypot(point.x, point.y);
const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message || ''} ${actual} is not ${expected} +- ${tolerance}`);

test('bearing: known initial great-circle courses, clockwise from north', () => {
  near(degrees(bearing({ lat: 0, lon: 0 }, { lat: 10, lon: 0 })), 0, 1e-9);
  near(degrees(bearing({ lat: 0, lon: 0 }, { lat: 0, lon: 10 })), 90, 1e-9);
  near(degrees(bearing({ lat: 0, lon: 0 }, { lat: -10, lon: 0 })), 180, 1e-9);
  near(degrees(bearing({ lat: 0, lon: 0 }, { lat: 0, lon: -10 })), 270, 1e-9);
  near(degrees(bearing(MOSCOW, STOCKHOLM)), 297.3, 0.5);
  near(degrees(bearing(MOSCOW, NEW_YORK)), 310.6, 0.5);
  // Across the antimeridian: the short way
  near(degrees(bearing({ lat: 0, lon: 175 }, { lat: 0, lon: -175 })), 90, 1e-9);
});

test('project: distances and directions from the centre are true, north is up unless the map is turned', () => {
  const view = { lat: MOSCOW.lat, lon: MOSCOW.lon, scale: 6371 };   // 1 px = 1 km
  near(radius(project(view, STOCKHOLM)), 1229, 6);
  near(radius(project(view, NEW_YORK)), 7510, 30);
  const p = project(view, STOCKHOLM);
  near(degrees(Math.atan2(p.x, -p.y)) + 360, degrees(bearing(MOSCOW, STOCKHOLM)), 1e-6);
  assert.ok(project(view, { lat: 60, lon: MOSCOW.lon }).y < 0);
  near(radius(project(view, MOSCOW)), 0, 1e-6);
  // a quarter turn clockwise: what was above is on the right
  const turned = project(Object.assign({ turn: Math.PI / 2 }, view), STOCKHOLM);
  near(turned.x, -p.y, 1e-6);
  near(turned.y, p.x, 1e-6);
});

test('planView: from every time zone to every city the route runs around the button', () => {
  for (const zone of Object.keys(ZONES)) {
    const from = placeOfZone(zone);
    for (const [, name, lat, lon] of CITIES) {
      const to = { lat, lon };
      const label = from.city + ' - ' + name;
      const view = planView(from, to, RING);
      assert.ok(Number.isFinite(view.lat) && Number.isFinite(view.lon) && view.scale > 0, label);
      const path = tracePath(view, from, to, 40);
      for (const point of path) {
        assert.ok(radius(point) > RING.inner - 0.5, label + ' comes too close to the button: ' + radius(point));
        assert.ok(radius(point) < RING.outer + 0.5, label + ' leaves the ring: ' + radius(point));
      }
    }
  }
});

test('planView: long routes fill the ring, short ones are not blown up', () => {
  const long = tracePath(planView(MOSCOW, NEW_YORK, RING), MOSCOW, NEW_YORK, 40);
  assert.ok(long[40].s > 170, String(long[40].s));
  const short = planView(MOSCOW, HELSINKI, RING);
  near(RING.edge / short.scale, 0.155, 1e-9);
  // the drone is about 42 px wide: a usual flight is several times as long
  for (const [to, length] of [[HELSINKI, 120], [STOCKHOLM, 150]]) {
    const path = tracePath(planView(MOSCOW, to, RING), MOSCOW, to, 40);
    assert.ok(path[40].s > length, String(path[40].s));
  }
});

test('planView: north is up at the start, so the line leaves it where the notch points', () => {
  const angle = (from, to) => degrees(Math.atan2(to.x - from.x, from.y - to.y));
  const apart = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);
  for (const zone of Object.keys(ZONES)) {
    const from = placeOfZone(zone);
    for (const [, name, lat, lon] of CITIES) {
      const to = { lat, lon };
      if (Math.hypot(lat - from.lat, lon - from.lon) < 0.5) {
        continue;
      }
      const view = planView(from, to, RING);
      const north = angle(project(view, from), project(view, { lat: from.lat + 0.1, lon: from.lon }));
      assert.ok(apart(north, 0) < 0.5, `${from.city} - ${name}: north at ${north}`);
    }
  }
  const home = { moscow: MOSCOW, kaliningrad: { lat: 54.71, lon: 20.51 }, novosibirsk: { lat: 55.03, lon: 82.92 }, vladivostok: { lat: 43.12, lon: 131.89 } };
  for (const [name, from] of Object.entries(home)) {
    for (const to of [STOCKHOLM, NEW_YORK, { lat: 50.11, lon: 8.68 }]) {
      const path = tracePath(planView(from, to, RING), from, to, 72);
      assert.ok(apart(angle(path[0], path[1]), degrees(bearing(from, to))) < 5, name);
    }
  }
});

test('planView: one end, the same city twice, nothing at all', () => {
  const middle = (RING.inner + RING.outer) / 2;
  for (const view of [planView(null, STOCKHOLM, RING), planView(STOCKHOLM, null, RING), planView(STOCKHOLM, STOCKHOLM, RING)]) {
    const point = project(view, STOCKHOLM);
    near(point.x, 0, 1e-6);
    near(point.y, -middle, 1e-6);
  }
  assert.ok(planView(null, null, RING).scale > 0);
});

test('land map: continents, seas and the edges of the grid', () => {
  for (const [lat, lon] of [[55.76, 37.62], [48.86, 2.35], [39, -98], [-25, 134], [66, 179.9], [66, -179.9], [67, 181], [72, 100], [-34, 20], [64.9, -18]]) {
    assert.equal(LandMap.isLand(lat, lon), true, `${lat}, ${lon} is land`);
  }
  for (const [lat, lon] of [[40, -40], [70, 0], [58, 20], [43, 34], [42, 51], [35, 18], [0, -150], [89, 0], [-60, 0], [90, 0], [-90, 0]]) {
    assert.equal(LandMap.isLand(lat, lon), false, `${lat}, ${lon} is water or outside`);
  }
});

test('land map: the share of land is that of the Earth without Antarctica', () => {
  let land = 0;
  let all = 0;
  for (let lat = -89.5; lat < 90; lat++) {
    for (let lon = -179.5; lon < 180; lon++) {
      const weight = Math.cos(lat * Math.PI / 180);
      all += weight;
      land += LandMap.isLand(lat, lon) ? weight : 0;
    }
  }
  near(land / all, 0.264, 0.01);
});

test('server cities lie on the coast or inland, not in the open sea', () => {
  for (const [, name, lat, lon] of CITIES) {
    let close = false;
    for (let dy = -0.75; dy <= 0.75; dy += 0.25) {
      for (let dx = -1; dx <= 1; dx += 0.25) {
        close = close || LandMap.isLand(lat + dy, lon + dx);
      }
    }
    assert.ok(close, name);
  }
});
