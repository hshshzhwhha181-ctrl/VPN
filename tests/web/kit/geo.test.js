// Unit tests for web/shared/geo.js. Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Geo, placeOfZone, ZONES, CITIES } = require('../../../web/shared/geo.js');

const where = (location, name) => {
  const place = Geo.locate(location, name);
  return place && place.cc + ' ' + place.country + ', ' + place.city;
};

test('locate: city names, English and Russian, with or without the country', () => {
  for (const label of ['Stockholm', 'Стокгольм', 'stockholm', ' Stockholm, Sweden ', 'Sweden / Stockholm', 'Швеция, Стокгольм', 'Stockholm-2']) {
    assert.equal(where(label), 'SE Швеция, Стокгольм', label);
  }
  assert.equal(where('Frankfurt am Main'), 'DE Германия, Франкфурт');
  assert.equal(where('Франкфурт-на-Майне'), 'DE Германия, Франкфурт');
  assert.equal(where('Zürich'), 'CH Швейцария, Цюрих');
  assert.equal(where('São Paulo'), 'BR Бразилия, Сан-Паулу');
  assert.equal(where('Кишинев'), 'MD Молдова, Кишинёв');
  assert.equal(where('Алма-Ата'), 'KZ Казахстан, Алматы');
  assert.equal(where('Hetzner Helsinki #2'), 'FI Финляндия, Хельсинки');
});

test('locate: the city decides when a state code looks like a country', () => {
  assert.equal(where('Los Angeles, CA'), 'US США, Лос-Анджелес');
  assert.equal(where('Atlanta, Georgia'), 'US США, Атланта');
});

test('locate: countries alone keep the city unknown but still have a point', () => {
  for (const label of ['SE', 'se', 'Sweden', 'Швеция', 'Server SE', '\u{1F1F8}\u{1F1EA} Main']) {
    assert.equal(where(label), 'SE Швеция, null', label);
  }
  assert.equal(where('UK'), 'GB Великобритания, null');
  assert.equal(where('Нидерланды'), 'NL Нидерланды, null');
  const place = Geo.locate('DE');
  assert.ok(place.lat > 47 && place.lat < 55 && place.lon > 6 && place.lon < 15);
});

test('locate: data centre codes', () => {
  assert.equal(where('de-fra-1'), 'DE Германия, Франкфурт');
  assert.equal(where('hel1'), 'FI Финляндия, Хельсинки');
  assert.equal(where('AMS'), 'NL Нидерланды, Амстердам');
});

test('locate: the name helps, but never contradicts the location', () => {
  assert.equal(where('', 'Sirius Германия'), 'DE Германия, null');
  assert.equal(where(null, 'Amsterdam 1'), 'NL Нидерланды, Амстердам');
  assert.equal(where('Germany', 'fra-1'), 'DE Германия, Франкфурт');
  assert.equal(where('Germany', 'Stockholm'), 'DE Германия, null');
  assert.equal(where('Stockholm', 'Frankfurt'), 'SE Швеция, Стокгольм');
});

test('locate: unknown labels give null, ordinary words are not codes', () => {
  for (const label of ['', '   ', null, undefined, 42, {}, 'Мой сервер', 'server', 'I am a man in it', 'constructor', '__proto__', 'Atlantis']) {
    assert.equal(Geo.locate(label), null, String(label));
    assert.equal(Geo.locate(undefined, label), null, String(label));
  }
});

test('tables: every city belongs to a known country, has a real point and is found by its own names', () => {
  const seen = new Set();
  for (const [cc, name, lat, lon, aliases, codes] of CITIES) {
    assert.ok(Geo.countries[cc], cc);
    assert.match(name, /^[А-ЯЁ][А-Яа-яё-]+(-[А-ЯЁа-яё]+)*$/);
    assert.ok(Math.abs(lat) < 72 && Math.abs(lon) <= 180, name);
    for (const key of [name, ...aliases.split('|')]) {
      assert.equal(Geo.locate(key).city, name, key);
      assert.ok(!seen.has(key.toLowerCase()) || key === name, 'twice: ' + key);
      seen.add(key.toLowerCase());
    }
    for (const code of codes.split('|').filter(Boolean)) {
      assert.equal(Geo.locate(code.toUpperCase()).city, name, code);
    }
  }
  for (const cc of Object.keys(Geo.countries)) {
    assert.ok(CITIES.some((city) => city[0] === cc), 'no city for ' + cc);
    assert.equal(Geo.locate(cc).cc, cc);
    assert.equal(Geo.locate(Geo.countries[cc]).cc, cc);
  }
});

test('here: every time zone of the table is one this engine knows and has a point', () => {
  for (const zone of Object.keys(ZONES)) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat('ru', { timeZone: zone }), zone);
    const place = placeOfZone(zone);
    assert.match(place.city, /^[А-ЯЁ]/, zone);
    assert.ok(Number.isFinite(place.lat) && Number.isFinite(place.lon), zone);
  }
  assert.deepEqual(placeOfZone('Europe/Moscow'), { city: 'Москва', lat: 55.76, lon: 37.62 });
  for (const zone of ['UTC', 'Etc/GMT-3', '', undefined, 'toString']) {
    assert.equal(placeOfZone(zone), null);
  }
});

test('here: all zones of Russia are covered', () => {
  const russian = ['Kaliningrad', 'Moscow', 'Simferopol', 'Kirov', 'Volgograd', 'Astrakhan', 'Saratov', 'Ulyanovsk', 'Samara'].map((city) => 'Europe/' + city)
    .concat(['Yekaterinburg', 'Omsk', 'Novosibirsk', 'Barnaul', 'Tomsk', 'Novokuznetsk', 'Krasnoyarsk', 'Irkutsk', 'Chita', 'Yakutsk', 'Khandyga',
      'Vladivostok', 'Ust-Nera', 'Magadan', 'Sakhalin', 'Srednekolymsk', 'Kamchatka', 'Anadyr'].map((city) => 'Asia/' + city));
  assert.deepEqual(russian.filter((zone) => !placeOfZone(zone)), []);
});
