// Unit tests for web/app/js/model.js. Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Model = require(path.join(__dirname, '../../../web/app/js/model.js'));
const { normalizeState } = require(path.join(__dirname, '../../../web/app/js/bridge.js'));

// A small stand-in for Strekoza.Geo: tests of the real one live next to web/shared
const PLACES = {
  Stockholm: ['SE', 'Швеция', 'Стокгольм', 59.3, 18.1],
  Frankfurt: ['DE', 'Германия', 'Франкфурт', 50.1, 8.7],
  Berlin: ['DE', 'Германия', 'Берлин', 52.5, 13.4],
  Amsterdam: ['NL', 'Нидерланды', 'Амстердам', 52.4, 4.9],
  Singapore: ['SG', 'Сингапур', 'Сингапур', 1.3, 103.8],
  SE: ['SE', 'Швеция', null, 59.3, 18.1]
};
const GEO = {
  locate(location, name) {
    const row = PLACES[location] || PLACES[name];
    return row ? { cc: row[0], country: row[1], city: row[2], lat: row[3], lon: row[4] } : null;
  }
};
const placeOf = (server) => Model.place(server, GEO);
const server = (location, latencyMs, more) => Object.assign({ url: 'https://' + location + '.example.com', name: null, location, latencyMs, status: 'available' }, more);
const state = (raw) => normalizeState(raw, 'android');
const say = (raw, options) => Model.say(state(raw), Object.assign({ editing: false, switching: false, restoring: false, mouse: false, line: '' }, options));

test('figures: duration, time ago', () => {
  assert.equal(Model.formatDuration(27 * 60000 + 14999), '00:27:14');
  assert.equal(Model.formatDuration(100 * 3600000), '100:00:00');
  assert.equal(Model.formatDuration(-5), '00:00:00');
  assert.equal(Model.formatAgo(4000), 'только что');
  assert.equal(Model.formatAgo(43000), '43 с назад');
  assert.equal(Model.formatAgo(5 * 60000), '5 мин назад');
});

test('session clock: goes on from where it was while the session is the same one', () => {
  const clock = Model.createSessionClock();
  const since = 1e12;
  assert.equal(clock(since, since + 60000, 5000), 60000);
  assert.equal(clock(since, since + 61000, 6000), 61000);
  // The network tells the time, and the clock of the phone is set back by an hour
  assert.equal(clock(since, since - 3540000, 7000), 62000);
  assert.equal(clock(since, since - 3535000, 12000), 67000);
  // The phone slept for ten minutes: the steady clock stood still meanwhile
  assert.equal(clock(since, since + 700000, 12500), 700000);
  // Another session begins at zero
  assert.equal(clock(since + 800000, since + 800000, 90000), 0);
});

test('place: Russian names, a city state once, unknown places in the words of their owner', () => {
  assert.deepEqual(placeOf(server('Stockholm')), { cc: 'SE', title: 'Швеция', sub: 'Стокгольм', line: 'Швеция, Стокгольм', lat: 59.3, lon: 18.1 });
  assert.equal(placeOf(server('Singapore')).line, 'Сингапур');
  assert.equal(placeOf(server('SE')).line, 'Швеция');
  assert.deepEqual(placeOf({ url: 'https://a.example.com', name: 'Домашний', location: 'Гараж' }), { cc: null, title: 'Гараж', sub: 'Домашний', line: 'Гараж', lat: null, lon: null });
  assert.equal(placeOf({ url: 'https://a.example.com', name: null, location: null }).title, 'Сервер');
  assert.equal(placeOf({ url: null, name: null, location: null }).title, '—');
  // without the dictionary the label stays as it is
  assert.equal(Model.place(server('Stockholm'), undefined).title, 'Stockholm');
});

test('place: an address is never shown, whoever wrote it', () => {
  for (const address of ['103.0.113.7', '103.0.113.7:51820', 'http://103.0.113.7', 'vpn.example.com', '[2001:db8::1]:443', '2001:db8::1', 'node 103.0.113.7']) {
    const place = placeOf({ url: 'http://103.0.113.7', name: address, location: address });
    assert.deepEqual([place.title, place.sub, place.line], ['Сервер', '', 'Сервер'], address);
  }
  assert.equal(placeOf({ url: 'https://a.example.com', name: 'vpn.example.ru', location: 'Дача' }).cc, null, 'the ending of a domain is no country');
  for (const name of ['Домашний', 'strekoza-1', 'St. Petersburg', 'Мой сервер.']) {
    assert.equal(placeOf({ url: 'http://103.0.113.7', name, location: null }).title, name);
  }
});

test('label: an address inside a phrase is one too, ordinary dots are not', () => {
  for (const words of ['vpn1.example.com (резерв)', 'Узел 2a01:4f8::1', 'main 2001:db8::7', 'сервер 192.0.2.1:443', 'порт :8443', 'ip-203-0-113-10', 'Узел 203-0-113-10', 'узел vpn.x.ru', 'Дом x.io']) assert.equal(Model.label(words), null, words);
  for (const words of ['St. Gallen', 'Frankfurt a.M.', 'г. Москва', 'Стрекоза 2.0', 'Зал: север', 'fra-1', 'Дача 12-14']) assert.equal(Model.label(words), words);
});

test('hasSite: only a server with a domain has one', () => {
  assert.deepEqual(['https://vpn.example.com', 'http://1.example.com:8080', 'http://192.0.2.1', 'http://192.0.2.1:8080/', 'https://[2001:db8::1]', '', null].map(Model.hasSite), [true, true, false, false, false, false, false]);
  const old = (url) => Model.say(state({ status: 'error', error: { code: 'update_required', message: 'Обновите приложение.' }, server: { url } }), {}).sub;
  assert.equal(old('https://vpn.example.com'), 'Обновите приложение.');
  assert.match(old('http://192.0.2.1'), /попросите/);
});

test('describe: numbers stay with their servers, names count only when they differ', () => {
  const rows = (list) => Model.describe(list, placeOf).map((row) => [row.place.title, row.sub]);
  const bare = (status, more) => Object.assign({ url: 'https://a.example.com', name: null, location: null, latencyMs: 9, status }, more);
  assert.deepEqual(rows([bare('down'), bare('active'), bare('available')]), [['Сервер 1', ''], ['Сервер 2', ''], ['Сервер 3', '']]);
  const sheet = Model.arrange([bare('down'), bare('active'), bare('available')], placeOf);
  assert.deepEqual(sheet.map((block) => block.items[0].place.title), ['Сервер 2', 'Сервер 3', 'Сервер 1']);
  const same = { name: 'Стрекоза' };
  assert.deepEqual(rows([server('Stockholm', 34, same), server('Stockholm', 36, same)]), [['Швеция', 'Стокгольм · 1'], ['Швеция', 'Стокгольм · 2']]);
  assert.deepEqual(rows([bare('active', same), bare('available', same)]), [['Стрекоза 1', ''], ['Стрекоза 2', '']]);
  assert.deepEqual(rows([bare('active', { location: 'Дача' }), bare('available', { location: 'Дача', name: '192.0.2.1' })]), [['Дача 1', ''], ['Дача 2', '']]);
  assert.deepEqual(Model.describe([server('Stockholm', 34, same), bare('active'), bare('active')], placeOf).map((row) => row.line), ['Швеция, Стокгольм', 'Сервер 1', 'Сервер 2']);
  assert.deepEqual(rows([bare('active', { location: 'Дача', name: 'А' }), bare('available', { location: 'Дача', name: 'Б' })]), [['Дача', 'А'], ['Дача', 'Б']]);
});

test('arrange: servers without a name or alike get numbers', () => {
  const bare = (url, more) => Object.assign({ url, name: null, location: null, latencyMs: 9, status: 'available' }, more);
  const titles = (list) => Model.arrange(list, placeOf).map((block) => block.items[0].place.title);
  assert.deepEqual(titles([bare('http://192.0.2.1')]), ['Сервер']);
  assert.deepEqual(titles([bare('http://192.0.2.1'), server('Stockholm', 34), bare('http://192.0.2.2')]), ['Сервер 1', 'Швеция', 'Сервер 2']);
  const twins = Model.arrange([server('Stockholm', 34, { name: '192.0.2.1' }), server('Stockholm', 36)], placeOf);
  assert.deepEqual(twins.map((block) => block.items[0].sub), ['Стокгольм · 1', 'Стокгольм · 2']);
});

test('seen: plain words without a tunnel, cipher step by step, nothing uncertain after a failure', () => {
  const seen = (raw) => Model.seen(state(raw));
  assert.deepEqual(seen({ status: 'disconnected' }), { label: 'Сеть видит', plain: 'какие сайты вы открываете', share: 0 });
  const steps = [null, 'servers', 'key', 'handshake'].map((step) => seen({ status: 'connecting', step }).share);
  assert.ok(steps[0] === steps[1] && steps[1] > 0 && steps[1] < steps[2] && steps[2] < steps[3] && steps[3] < 1, steps.join());
  assert.equal(seen({ status: 'connected' }).share, 1);
  // What goes past the VPN is read as ever: the line must not speak for the network
  const past = (direct) => seen({ status: 'connected', direct: { enabled: true, apps: 0, sites: 0, ...direct } }).label;
  assert.deepEqual([{ apps: 3 }, { sites: 3 }, {}, { apps: 3, enabled: false }, { sites: 3, blocked: true }].map(past),
    ['В туннеле', 'В туннеле', 'Сеть видит', 'Сеть видит', 'Сеть видит']);
  assert.equal(seen({ status: 'error', error: { code: 'offline', message: '' } }).plain, 'ничего: интернета нет');
  assert.equal(seen({ status: 'error', error: { code: 'all_servers_down', message: '' } }), null);
  assert.equal(seen({ status: 'error', error: { code: 'all_servers_down', message: '' }, tunnelUp: true }), null);
  assert.equal(seen({ status: 'error', error: { code: 'all_servers_down', message: '' }, tunnelUp: false }).plain, 'какие сайты вы открываете');
  assert.equal(seen({ status: 'connected', weak: 'servers' }).share, 1);
  // Without a network nobody is there to see anything, not even cipher
  assert.deepEqual(seen({ status: 'connected', weak: 'offline' }), { label: 'Сеть видит', plain: 'ничего: сети нет', share: 0 });
});

test('arrange: a country is a group only when it has several cities', () => {
  const blocks = Model.arrange([server('Frankfurt', 41), server('Stockholm', 34), server('Berlin', 58)], placeOf);
  assert.deepEqual(blocks.map((block) => [block.country, block.items.map((item) => item.sub)]), [
    ['Германия', ['Франкфурт', 'Берлин']],
    [null, ['Стокгольм']]
  ]);
  const flat = Model.arrange([server('Frankfurt', 41), server('Stockholm', 34)], placeOf);
  assert.deepEqual(flat.map((block) => block.country), [null, null]);
  // One of the group does not say in which city it is: it goes by the country
  const vague = Model.arrange([server('SE', 31), server('Stockholm', 34), server('SE', 40, { url: 'https://b.example.com' })], placeOf);
  assert.deepEqual(vague.map((block) => [block.country, block.items.map((item) => item.sub)]), [['Швеция', ['Швеция · 1', 'Стокгольм', 'Швеция · 2']]]);
});

test('arrange: silent servers go last, the rest keep their order', () => {
  const list = [server('Stockholm', null, { status: 'down' }), server('Amsterdam', 47), server('Frankfurt', 41, { status: 'active' })];
  assert.deepEqual(Model.arrange(list, placeOf).map((block) => block.items[0].place.sub), ['Амстердам', 'Франкфурт', 'Стокгольм']);
  assert.deepEqual(list.map((item) => item.location), ['Stockholm', 'Amsterdam', 'Frankfurt']);   // the state is not touched
  assert.deepEqual(Model.arrange([], placeOf), []);
});

test('arrange: two servers in one city are told apart by name', () => {
  const twins = [server('Frankfurt', 41, { url: 'https://1.example.com', name: 'fra-1' }), server('Frankfurt', 44, { url: 'https://2.example.com', name: 'fra-2' })];
  assert.deepEqual(Model.arrange(twins, placeOf).map((block) => [block.country, block.items[0].sub]), [[null, 'Франкфурт · fra-1'], [null, 'Франкфурт · fra-2']]);
});

test('fastest: measured, answering and not alone', () => {
  assert.equal(Model.fastest([server('Stockholm', 34), server('Amsterdam', 47)]), 'https://Stockholm.example.com');
  assert.equal(Model.fastest([server('Stockholm', 34, { status: 'down' }), server('Amsterdam', 47), server('Berlin', 58)]), 'https://Amsterdam.example.com');
  assert.equal(Model.fastest([server('Stockholm', 34)]), null);
  assert.equal(Model.fastest([server('Stockholm', 34), server('Amsterdam', null)]), null);
  assert.equal(Model.fastest([]), null);
});

test('ages: a figure from another round is old and takes no part in "fastest"', () => {
  const now = 1.8e12;
  const own = server('Stockholm', 34, { latencyAt: now });
  const other = server('Amsterdam', 20, { latencyAt: now - 5 * 60000 });
  const silent = server('Berlin', null, { latencyAt: null, status: 'down' });
  const list = [own, other, silent];
  // measured minutes apart, and nobody has asked for a test: comparable
  let from = Model.freshFrom(list, 0);
  assert.deepEqual(list.map((item) => Model.isOld(item, from)), [false, false, false]);
  assert.equal(Model.fastest(list, from), other.url);
  // the user has just tested, and only one of them could be measured
  from = Model.freshFrom(list, now - 1000);
  assert.deepEqual(list.map((item) => Model.isOld(item, from)), [false, true, false]);
  assert.equal(Model.fastest(list, from), null);
  // hours apart: old even without a test
  other.latencyAt = now - 3 * 3600000;
  assert.equal(Model.isOld(other, Model.freshFrom(list, 0)), true);
  // a native that does not report the time: nothing is called old
  const plain = [server('Stockholm', 34, { latencyAt: null }), server('Amsterdam', 47, { latencyAt: null })];
  assert.equal(Model.freshFrom(plain, now), null);
  assert.equal(Model.fastest(plain, null), plain[0].url);
});

test('testOutcome: "checked" only when something was measured', () => {
  const since = 1.8e12;
  const before = (list) => Object.fromEntries(list.map((item) => [item.url, Model.reading(item)]));
  const old = [server('Stockholm', 34, { latencyAt: since - 60000 }), server('Amsterdam', 47, { latencyAt: since - 60000 })];
  assert.equal(Model.testOutcome(old, before(old), since), 'failed');
  // the same figure again, but measured now
  const again = [Object.assign({}, old[0], { latencyAt: since + 300 }), old[1]];
  assert.equal(Model.testOutcome(again, before(old), since), 'done');
  assert.deepEqual(again.map((item) => Model.answered(item, before(old), since)), [true, false]);
  const down = old.map((item) => Object.assign({}, item, { latencyMs: null, status: 'down' }));
  assert.equal(Model.testOutcome(down, before(down), since), 'silent');
  // without times only a change proves anything, and nothing is claimed otherwise
  const plain = [server('Stockholm', 34, { latencyAt: null }), server('Amsterdam', 47, { latencyAt: null })];
  assert.equal(Model.testOutcome(plain, before(plain), since), '');
  assert.equal(Model.testOutcome([Object.assign({}, plain[0], { latencyMs: 36 }), plain[1]], before(plain), since), 'done');
  assert.equal(Model.testOutcome([], {}, since), '');
});

test('signalLevel: four bars', () => {
  assert.deepEqual([null, 0, 60, 61, 120, 121, 200, 201, 4000].map(Model.signalLevel), [0, 4, 4, 3, 3, 2, 2, 1, 1]);
});

test('say: every status has its words', () => {
  for (const status of ['setup', 'permission', 'disconnected', 'connecting', 'connected', 'disconnecting', 'error']) {
    const words = say({ status });
    assert.ok(words.a && words.b && words.chip, status);
  }
  assert.equal(say({ status: 'disconnected' }).b, 'Один тап.');
  assert.equal(say({ status: 'disconnected' }, { mouse: true }).b, 'Один клик.');
  assert.equal(say({ status: 'connected' }, { editing: true }).a, 'Новый сервер.');
  assert.equal(say({ status: 'setup' }, { editing: true }).a, 'Укажите сервер.');
});

test('say: the route when it is known, the step only when the native reports one', () => {
  const paused = say({ status: 'disconnected', pausedUntil: new Date(2026, 0, 2, 9, 5).getTime() }, { mouse: true });
  assert.deepEqual([paused.chip, paused.a, paused.b, paused.sub], ['Пауза', 'Пауза.', 'Вернусь сам.', 'VPN включится в 9:05.']);
  assert.equal(say({ status: 'connected' }, { line: 'Швеция, Стокгольм' }).sub, 'Маршрут: Швеция, Стокгольм.');
  assert.equal(say({ status: 'connected' }).sub, 'Туннель работает.');
  assert.equal(say({ status: 'connecting' }).sub, 'Соединяюсь с сервером.');
  assert.equal(say({ status: 'connecting' }, { switching: true }).sub, 'Меняю сервер.');
  assert.equal(say({ status: 'connecting' }, { restoring: true }).sub, 'Восстанавливаю связь.');
  assert.equal(say({ status: 'connecting', step: 'servers' }).sub, 'Проверяю серверы.');
});

test('say: errors promise a retry only when there is one', () => {
  const error = (code, more) => say(Object.assign({ status: 'error', error: Object.assign({ code, message: 'Текст.' }, more) }, more));
  assert.equal(error('no_handshake').b, 'Повторите.');
  assert.equal(error('no_handshake', { retrying: true }).b, 'Пробую снова.');
  assert.equal(error('all_servers_down', { retrying: true }).a, 'Серверы молчат.');
  assert.equal(error('no_handshake').look, 'error');
  assert.equal(error('no_handshake', { retrying: true, tunnelUp: false }).sub, 'Текст. Пока интернет идёт без VPN.');
  assert.equal(error('no_handshake', { retrying: true, tunnelUp: true, holdOnBreak: true }).sub, 'Текст. Интернет на паузе: включена защита при обрыве.');
  // Held although the switch of the app is off: that is the doing of another switch
  assert.equal(error('no_handshake', { retrying: true, tunnelUp: true }).sub, 'Текст. Интернет на паузе: в Android включена «Постоянная VPN».');
  assert.equal(Model.say(Object.assign(state({ status: 'error', error: { code: 'dns', message: 'Текст.', retrying: true }, tunnelUp: true }), { platform: 'win32' }), {}).sub, 'Текст. Интернет на паузе: включена защита при обрыве.');
  assert.equal(error('no_handshake', { retrying: true }).sub, 'Текст.');
  assert.equal(error('offline', { retrying: true, tunnelUp: false }).sub, 'Проверьте Wi-Fi или мобильную сеть.');
  assert.equal(error('offline', { retrying: true }).b, 'Жду сеть.');
  assert.equal(error('offline').b, 'Повторите.');
  // the headline has said "Нет интернета" already
  assert.equal(error('offline').sub, 'Проверьте Wi-Fi или мобильную сеть.');
});

test('say: a client that tries again by itself is switched on, one that has given up is not', () => {
  const codes = ['whitelist', 'offline', 'no_handshake', 'all_servers_down', 'rate_limited', 'update_required', 'toString'];
  for (const code of codes) {
    const error = (retrying) => state({ status: 'error', error: { code, retrying } });
    const words = (retrying) => Model.say(error(retrying), {});
    assert.deepEqual([Model.isOn(error(true)), words(true).label], [true, 'Стоп'], code);
    assert.match(words(true).wait, code === 'update_required' ? /^$/ : /^(Проверяю|Подключусь) сам[.,]/, code);
    assert.equal(Model.isOn(error(false)), false, code);
    assert.equal(words(false).label, code === 'update_required' ? 'Старт' : 'Повтор');
    assert.equal(words(false).wait, '', code);
  }
  assert.deepEqual(['connecting', 'connected', 'disconnecting', 'disconnected', 'setup', 'permission'].map((status) => Model.isOn(state({ status }))), [true, true, false, false, false, false]);
  assert.equal(say({ status: 'connected' }).wait, '');
});

test('say: a tunnel that is only held says so in the place of the route, and nothing else changes', () => {
  const route = { line: 'Швеция, Стокгольм' };
  const calm = say({ status: 'connected' }, route);
  for (const [weak, sub] of [['offline', 'Нет сети. Держу туннель.'], ['servers', 'Нет ответа. Держу туннель.']]) {
    assert.deepEqual(say({ status: 'connected', weak }, route), Object.assign({}, calm, { sub }));
    assert.equal(say({ status: 'connected', weak }).sub, sub);
    assert.equal(say({ status: 'connecting', weak }, route).sub, 'Соединяюсь с сервером.');
  }
});

test('say: an old version offers the way to a new one, not a repeat', () => {
  const words = say({ status: 'error', error: { code: 'update_required', retrying: false } });
  assert.deepEqual([words.b, words.label, words.look, words.tone, words.update], ['Обновите.', 'Старт', 'disconnected', '', true]);
  assert.equal(say({ status: 'error', error: { code: 'whitelist' } }).update, false);
});

test('say: going around the white list has its own words', () => {
  const words = Model.say(Object.assign(state({ status: 'connecting' }), { viaBypass: true }), { line: '' });
  assert.deepEqual([words.a, words.sub], ['Иду в обход.', 'Пробую другой путь к серверу.']);
  const step = Model.say(Object.assign(state({ status: 'connecting', step: 'handshake' }), { viaBypass: true }), { line: '' });
  assert.equal(step.sub, 'Жду ответа сервера.');
});

test('directHint: names the sets that are on and promises nothing the phone does not do', () => {
  const hint = (groups, more) => Model.directHint({ enabled: true, groups, apps: 0, sites: 0, own: [], blocked: false, ...more });
  assert.equal(hint({ banks: true, markets: true, max: true }), 'Банки, маркетплейсы и Max открываются напрямую.');
  assert.equal(hint({ banks: true, max: true }), 'Банки и Max открываются напрямую.');
  assert.equal(hint({ max: true }), 'Max открывается напрямую.');
  assert.match(hint({}, { apps: 2 }), /вы добавили/);
  assert.match(hint({}), /ничего нет/);
  assert.match(hint({ banks: true }, { blocked: true }), /^Не действует/);
  for (const off of [null, { enabled: false }]) assert.doesNotMatch(Model.directHint(off), /напрямую/);
});

test('whitelistAdvice: as the headline, the operator on mobile only; no Wi-Fi to those who are on it', () => {
  assert.match(Model.whitelistAdvice('cellular').who[0], /оператор/);
  for (const networkType of ['wifi', 'other', null]) {
    assert.match(Model.whitelistAdvice(networkType).who[0], /сеть/, String(networkType));
  }
  assert.match(Model.whitelistAdvice('wifi').way[1], /другой Wi-Fi/);
});

test('attempts: automatic ones leave the explanation of a white list on screen', () => {
  const attempts = Model.createAttempts();
  const error = state({ status: 'error', error: { code: 'whitelist', retrying: true }, networkType: 'cellular' });
  const connecting = state({ status: 'connecting', networkType: 'cellular' });
  const words = (shown) => Model.say(shown, { line: '' });
  assert.equal(attempts.show(connecting), connecting);           // the first attempt of all
  assert.equal(attempts.show(error), error);
  for (let round = 0; round < 3; round++) {
    const shown = attempts.show(connecting);
    assert.deepEqual([shown.status, shown.error, shown.checking], ['error', error.error, true]);
    assert.deepEqual([words(shown).a, words(shown).chip, words(shown).label, words(shown).help], ['Белый список.', 'Проверяю', 'Стоп', true]);
    assert.equal(attempts.show(error).checking, undefined);
    assert.equal(words(attempts.show(error)).chip, 'Нет связи');
  }
  // the way is open, and later the tunnel is restored: an ordinary attempt again
  attempts.show(state({ status: 'connected' }));
  assert.deepEqual(attempts.show(connecting), Object.assign({}, connecting, { again: true }));
});

test('attempts: "Стоп" stays on the button while the client restores what was there, "Отмена" is for a start', () => {
  const connected = state({ status: 'connected' });
  const connecting = state({ status: 'connecting' });
  const error = state({ status: 'error', error: { code: 'no_handshake', retrying: true }, networkType: 'wifi' });
  const labels = (...states) => {
    const attempts = Model.createAttempts();
    return states.map((next) => (next === 'ask' ? attempts.ask() : Model.say(attempts.show(next), {}).label)).filter(Boolean).join(' ');
  };
  assert.equal(labels(connecting, connecting, connected, connecting, connecting, connected), 'Отмена Отмена Стоп Стоп Стоп Стоп');
  // On another network the explanation goes, and the button stays
  assert.equal(labels(error, connecting, connecting), 'Стоп Стоп Стоп');
  assert.equal(Model.say(connecting, {}).a, 'Взлетаю.');
  // Another server chosen, "Проверить сейчас", off and on again
  assert.equal(labels(connected, 'ask', connecting, connecting, connected, connecting), 'Стоп Отмена Отмена Стоп Стоп');
  assert.equal(labels(error, 'ask', connecting, error, connecting), 'Стоп Отмена Стоп Стоп');
  assert.equal(labels(connected, state({ status: 'disconnected' }), connecting), 'Стоп Старт Отмена');
  assert.equal(labels(state({ status: 'error', error: { code: 'tunnel', retrying: false } }), connecting), 'Повтор Отмена');
});

test('attempts: one that the user asked for looks like one', () => {
  const attempts = Model.createAttempts();
  const error = state({ status: 'error', error: { code: 'whitelist', retrying: true }, networkType: 'cellular' });
  const connecting = state({ status: 'connecting', networkType: 'cellular' });
  attempts.show(error);
  attempts.ask();
  attempts.show(error);                                           // a push that was on its way
  assert.equal(attempts.show(connecting), connecting);
  assert.equal(attempts.show(connecting), connecting);
  attempts.show(error);
  assert.equal(attempts.show(connecting).checking, true);         // that attempt is over
  // a tap in the middle of an automatic attempt
  attempts.ask(true);
  assert.equal(attempts.show(connecting).viaBypass, true);
  assert.equal(attempts.show(connecting).status, 'connecting');
  attempts.show(error);
  assert.equal(attempts.show(connecting).viaBypass, undefined);
});

test('attempts: behind any error only the chip and the line below change', () => {
  const words = (shown) => Model.say(shown, { line: '' });
  for (const code of ['whitelist', 'offline', 'no_handshake', 'all_servers_down', 'rate_limited', 'dns']) {
    const attempts = Model.createAttempts();
    const before = words(attempts.show(state({ status: 'error', error: { code, message: 'Текст.', retrying: true }, tunnelUp: false })));
    for (const [step, line] of [[null, before.wait], ['servers', 'Проверяю серверы.'], ['key', 'Получаю ключ.'], ['handshake', 'Жду ответа сервера.']]) {
      const during = words(attempts.show(state({ status: 'connecting', step, tunnelUp: false })));
      assert.deepEqual(during, Object.assign({}, before, { chip: 'Проверяю', tone: 'busy', wait: line }), code + ' ' + step);
    }
  }
});

test('attempts: "Пока интернет идёт без VPN" is not said while the tunnel of an attempt is up', () => {
  const sub = (shown) => Model.say(shown, { line: '' }).sub;
  const error = (code, tunnelUp) => state({ status: 'error', error: { code, message: 'Текст.', retrying: true }, tunnelUp, holdOnBreak: tunnelUp === true });
  const trying = (tunnelUp) => state({ status: 'connecting', step: 'handshake', tunnelUp, holdOnBreak: tunnelUp === true });
  for (const code of ['whitelist', 'no_handshake', 'all_servers_down']) {
    const attempts = Model.createAttempts();
    const said = [error(code, false), trying(false), trying(true), trying(false), error(code, false)].map((next) => sub(attempts.show(next)));
    const direct = 'Текст. Пока интернет идёт без VPN.';
    assert.deepEqual(said, [direct, direct, 'Текст. Пока интернет на паузе, жду.', direct, direct], code);
    // Under the protection during a break that is no news: it has been said, and why
    const held = Model.createAttempts();
    assert.equal(sub(held.show(error(code, true))), 'Текст. Интернет на паузе: включена защита при обрыве.');
    assert.equal(sub(held.show(trying(true))), 'Текст. Интернет на паузе: включена защита при обрыве.');
    // A client that does not tell gets no claim made in its name
    const silent = Model.createAttempts();
    assert.deepEqual([error(code, null), trying(null)].map((next) => sub(silent.show(next))), ['Текст.', 'Текст.']);
  }
});

test('"Block connections without VPN" of Android: nowhere is it said that the internet goes on without one', () => {
  const direct = { enabled: true, groups: { banks: true }, apps: 0, sites: 0, own: [], blocked: true };
  const off = say({ status: 'disconnected', direct });
  assert.deepEqual([off.a, off.sub], ['Не защищён.', 'Android не пускает в интернет без VPN.']);
  // The system does that also to those who have switched off the white list of the app
  assert.equal(say({ status: 'disconnected', direct: { ...direct, enabled: false } }).sub, off.sub);
  assert.match(say({ status: 'disconnected', pausedUntil: Date.now() + 60000, direct }).sub, /^VPN включится в \d+:\d\d\. До этого Android не пускает в интернет\.$/);
  for (const free of [null, { ...direct, blocked: false }]) {
    assert.equal(say({ status: 'disconnected', direct: free }).sub, 'Трафик идёт напрямую.');
    assert.match(say({ status: 'disconnected', pausedUntil: Date.now() + 60000, direct: free }).sub, /^VPN включится в \d+:\d\d\.$/);
  }

  // An attempt with a tunnel of its own changes nothing for the other apps: one sentence for all of it
  const attempts = Model.createAttempts();
  const error = { code: 'all_servers_down', message: 'Текст.', retrying: true };
  const subs = [['error', false], ['connecting', false], ['connecting', true], ['error', true], ['connecting', true]].map(([status, tunnelUp]) => (
    Model.say(attempts.show(state({ status, error: status === 'error' ? error : null, tunnelUp, direct })), {}).sub));
  assert.deepEqual([...new Set(subs)], ['Текст. Android не пускает в интернет без VPN.']);

  const seen = (raw) => Model.seen(state({ ...raw, direct }));
  for (const raw of [{ status: 'disconnected' }, { status: 'disconnected', pausedUntil: Date.now() + 60000 }, { status: 'error', error, tunnelUp: false }]) {
    assert.deepEqual(seen(raw), { label: 'Сеть видит', plain: 'ничего: интернета нет', share: 0 });
  }
  assert.deepEqual([seen({ status: 'connected' }).share, seen({ status: 'connected' }).plain], [1, 'какие сайты вы открываете']);

  assert.match(Model.pauseText(state({ status: 'connected', direct })), /не поможет/);
  assert.doesNotMatch(Model.pauseText(state({ status: 'connected' })), /не поможет/);
});

test('attempts: only what the client goes on with is kept, and only on the same network', () => {
  const connecting = (networkType) => state({ status: 'connecting', networkType });
  const after = (error, networkType, then) => {
    const attempts = Model.createAttempts();
    attempts.show(state({ status: 'error', error, networkType }));
    return attempts.show(connecting(then)).status;
  };
  assert.equal(after({ code: 'offline', retrying: true }, null, null), 'error');
  assert.equal(after({ code: 'offline', retrying: true }, null, 'wifi'), 'connecting');
  assert.equal(after({ code: 'whitelist', retrying: true }, 'cellular', 'wifi'), 'connecting');
  assert.equal(after({ code: 'whitelist', retrying: false }, 'cellular', 'cellular'), 'connecting');
  assert.equal(after({ code: 'all_servers_down', retrying: true }, 'wifi', 'wifi'), 'error');
  assert.equal(after({ code: 'all_servers_down', retrying: true }, 'wifi', 'cellular'), 'connecting');
  assert.equal(after({ code: 'all_servers_down', retrying: false }, 'wifi', 'wifi'), 'connecting');
});

test('a tap on the button is answered at once, a trembling finger is not a second one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const wish = Model.createWish();
  const off = state({ status: 'disconnected' });
  const connecting = state({ status: 'connecting' });
  const connected = state({ status: 'connected', connectedSince: 1 });
  assert.equal(wish.ask(), null);                       // nothing on screen yet
  assert.equal(wish.show(off), off);
  assert.equal(wish.ask(), true);
  assert.equal(wish.show(off).status, 'connecting');    // the native has not heard of it yet
  t.mock.timers.tick(300);
  assert.equal(wish.ask(), null);
  assert.equal(wish.show(connecting), connecting);
  t.mock.timers.tick(1100);
  assert.equal(wish.show(connected), connected);
  assert.equal(wish.ask(), null);                       // 1.4 s after "Старт" a tap is still an impatient one
  t.mock.timers.tick(200);
  assert.equal(wish.ask(), false);                      // connecting -> connected is no change of meaning
  assert.deepEqual([wish.show(connected).status, wish.show(connected).connectedSince], ['disconnecting', null]);
});

test('a second tap on "Стоп" does not switch the VPN on again, however slow the phone is', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const connected = state({ status: 'connected', connectedSince: 1 });
  const leaving = state({ status: 'disconnecting' });
  const off = state({ status: 'disconnected' });
  const stopped = () => {
    const wish = Model.createWish();
    wish.show(connected);
    assert.equal(wish.ask(), false);
    assert.equal(wish.show(connected).status, 'disconnecting');
    return wish;
  };
  for (const downAfter of [300, 1500, 4000]) {
    const wish = stopped();
    for (let ms = 100; ms < downAfter; ms += 100) {
      t.mock.timers.tick(100);
      wish.show(leaving);
      assert.equal(wish.ask(), null, ms + ' of ' + downAfter);
    }
    t.mock.timers.tick(100);
    assert.equal(wish.show(off), off);
    t.mock.timers.tick(600);
    assert.equal(wish.ask(), null);                     // it was on its way to "Секунду"
    t.mock.timers.tick(100);
    assert.equal(wish.ask(), true);                     // "Старт" means what it says
  }
  // A phone that never gets done must not leave a dead button behind
  const hangs = stopped();
  hangs.show(leaving);
  t.mock.timers.tick(5000);
  assert.equal(hangs.show(leaving), leaving);
  assert.equal(hangs.ask(), true);
});

test('a wish that nobody follows gives way to the truth', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const wish = Model.createWish();
  const error = state({ status: 'error', error: { code: 'no_handshake', retrying: false } });
  wish.show(error);
  assert.equal(wish.ask(), true);
  assert.deepEqual([wish.show(error).status, wish.show(error).error], ['connecting', null]);
  t.mock.timers.tick(wish.LASTS_MS + 1);
  assert.equal(wish.show(error), error);
  // the button is another one now: it changed under the finger
  assert.equal(wish.ask(), null);
  t.mock.timers.tick(800);
  assert.equal(wish.ask(), true);
  const permission = state({ status: 'permission' });
  assert.equal(wish.show(permission), permission);
});

test('a client that tries again by itself is switched off with one tap', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const wish = Model.createWish();
  const error = state({ status: 'error', error: { code: 'whitelist', retrying: true } });
  const connecting = state({ status: 'connecting' });
  wish.show(error);
  // error, connecting, error: the button means the same all the time, so no tap gets lost
  for (const next of [connecting, error, connecting, error]) {
    t.mock.timers.tick(100);
    wish.show(next);
  }
  assert.equal(wish.ask(), false);
  assert.equal(wish.show(error).status, 'disconnecting');       // not followed yet
  t.mock.timers.tick(800);
  // An attempt asked for with the other button looks like one until the client begins it
  wish.on();
  assert.equal(wish.show(error).status, 'connecting');
  assert.equal(wish.show(connecting), connecting);
  assert.equal(wish.show(error), error);
});

test('a start that came by itself: the first tap was meant for "Старт", "Отмена" works after it', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const connecting = state({ status: 'connecting' });
  const connected = state({ status: 'connected' });
  const open = (first) => {
    const wish = Model.createWish();
    first.forEach((next) => wish.show(state(next)));
    return { wish, tapAfter: (ms) => { t.mock.timers.tick(ms); return wish.ask(); } };
  };
  // The app connects while it opens, seen from the start or a moment after "Старт"
  for (const first of [[{ status: 'connecting' }], [{ status: 'disconnected' }, { status: 'connecting' }]]) {
    assert.equal(open(first).tapAfter(2900), null);
    assert.equal(open(first).tapAfter(3000), false);
    const impatient = open(first);
    assert.equal(impatient.tapAfter(800), null);
    assert.equal(impatient.tapAfter(1400), null);       // as after a start of one's own
    assert.equal(impatient.tapAfter(200), false);
    const quick = open(first);
    quick.wish.show(connected);
    assert.equal(quick.tapAfter(500), null);
    assert.equal(quick.wish.show(connecting), connecting);
  }
  // On a good network it is connected before the page can be seen
  const quickly = [{ status: 'connected', connectedSince: Date.now() - 900 }];
  assert.equal(open(quickly).tapAfter(1000), null);
  assert.equal(open([{ status: 'connected', connectedSince: Date.now() - 900 }]).tapAfter(3000), false);
  // The network sets the clock of the phone back by an hour: no dead button for an hour
  assert.equal(open([{ status: 'disconnected' }, { status: 'connecting' }]).tapAfter(0), null);
  const early = open([{ status: 'disconnected' }, { status: 'connecting' }]);
  t.mock.timers.setTime(1e12 - 3600000);
  assert.equal(early.wish.ask(), false);
  // Whoever finds the VPN on, or a failure, and taps at once means what the button says
  assert.equal(open([{ status: 'connected' }]).tapAfter(0), false);
  assert.equal(open([{ status: 'connected', connectedSince: Date.now() - 60000 }]).tapAfter(0), false);
  assert.equal(open([{ status: 'error', error: { code: 'offline', retrying: true } }]).tapAfter(0), false);
  assert.equal(open([{ status: 'error', error: { code: 'tunnel', retrying: false } }]).tapAfter(0), true);
  assert.equal(open([{ status: 'disconnected' }]).tapAfter(0), true);
});

test('say: the white list names the operator on mobile only, the network everywhere else', () => {
  const mobile = say({ status: 'error', error: { code: 'whitelist', retrying: true }, networkType: 'cellular' });
  assert.deepEqual([mobile.a, mobile.b, mobile.help], ['Белый список.', 'Оператор закрыл путь.', true]);
  for (const networkType of ['wifi', 'other', null]) {
    assert.equal(say({ status: 'error', error: { code: 'whitelist', retrying: true }, networkType }).b, 'Сеть закрыла путь.', String(networkType));
  }
  assert.equal(say({ status: 'error', error: { code: 'offline' } }).help, false);
});

test('ping log: one entry per sample, gaps included, empty again on another server', () => {
  const log = Model.createPingLog(3);
  const push = (pingMs, pingAt, more) => log.push(state(Object.assign({ status: 'connected', server: { url: 'https://a.example.com' }, pingMs, pingAt }, more)));
  assert.equal(push(null, null), false);
  assert.equal(push(34, 1), true);
  assert.equal(push(34, 1), false);        // the same sample in the next state
  assert.equal(push(34, 2), true);         // the same figure, a new sample
  assert.equal(push(null, 3), true);
  assert.equal(push(36, 4), true);
  assert.deepEqual(log.values, [34, null, 36]);
  assert.equal(push(50, 5, { server: { url: 'https://b.example.com' } }), true);
  assert.deepEqual(log.values, [50]);
  assert.equal(push(50, 6, { status: 'connecting' }), false);
  assert.deepEqual(log.values, []);
});

test('sparkline: a dot on a plain line first, then the newest at the right edge', () => {
  assert.deepEqual(Model.sparkline([], 64, 18, 30), { path: '', base: 'M0 9H64', x: null, y: null });
  assert.deepEqual(Model.sparkline([34, 90, 34, 34, 30], 64, 18, 30), { path: '', base: 'M0 9H64', x: 62, y: 9 });
  assert.equal(Model.sparkline([34, null], 64, 18, 30).x, null);
  // six samples of 30: the plain line goes on to the left of them
  const six = Model.sparkline([34, 34, 34, 34, 34, 34], 64, 18, 30);
  assert.deepEqual([six.x, six.y, six.base], [62, 9, 'M0 9H48']);
  assert.match(six.path, /^M51\.7 9h0L/);
  assert.equal(Model.sparkline(new Array(30).fill(34), 64, 18, 30).base, '');
});

test('sparkline: gaps for lost samples, small changes stay small', () => {
  const nothing = new Array(6).fill(null);
  assert.equal(Model.sparkline(nothing, 64, 18, 6).path, '');
  const gap = Model.sparkline([30, 32, null, 34, 34, 34], 64, 18, 6);
  assert.equal((gap.path.match(/M/g) || []).length, 2);
  assert.equal(Model.sparkline([30, 30, 30, 30, 30, null], 64, 18, 6).x, null);
  // 2 ms of difference use an eighth of the height, not all of it
  const flat = Model.sparkline([34, 34, 34, 34, 34, 36], 64, 18, 6);
  assert.match(flat.path, /^M2 9\.9h0L.*L62 8\.1$/);
  // a real jump uses the full height and stays inside
  const jump = Model.sparkline([30, 30, 30, 30, 30, 300], 64, 18, 6);
  assert.match(jump.path, /^M2 16h0L.*L62 2$/);
});
