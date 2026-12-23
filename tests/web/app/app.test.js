// Tests of the whole app screen: what is drawn and what a tap does, on the real page (see
// screen.js). Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { openScreen } = require('./screen.js');

const WHITELIST = { status: 'error', error: { code: 'whitelist', message: 'Наши серверы недоступны.', retrying: true } };
const OFFLINE = { status: 'error', error: { code: 'offline', message: 'Нет интернета.', retrying: true } };
const SILENT = { status: 'error', error: { code: 'no_handshake', message: 'Сервер не отвечает.', retrying: true } };
const GIVEN_UP = { status: 'error', error: { code: 'tunnel', message: 'Не удалось запустить VPN-туннель.', retrying: false } };
const STOP = { word: 'Стоп', picture: '#sz-power', on: true };
const CANCEL = { word: 'Отмена', picture: '#sz-power', on: true };
const START = { word: 'Старт', picture: '#sz-power', on: false };
const RETRY = { word: 'Повтор', picture: '#sz-refresh', on: false };

// Everything on the screen that should stay calm while the app tries again by itself. While the
// tunnel of an attempt is up, the other apps are not on their way without the VPN: that has to be said
const calmPart = (screen) => ({
  button: screen.button(),
  headline: screen.headline(),
  subline: screen.text('subline').replace('Пока интернет на паузе, жду.', 'Пока интернет идёт без VPN.'),
  look: screen.document.body.getAttribute('data-status'),
  shown: ['act', 'act-line', 'advice-btn', 'check-btn', 'open-whitelist', 'tele', 'picks', 'dial'].filter(screen.isShown)
});

/* ---- The button says what a tap does --------------------------------------------------- */

test('an error behind which the app goes on: "Стоп" switches off with one tap, also while it is trying', async () => {
  for (const error of [WHITELIST, OFFLINE, SILENT]) {
    for (const trying of [false, true]) {
      const screen = await openScreen({ status: 'connected' });
      screen.push(error);
      if (trying) {
        screen.push({ status: 'connecting', step: 'servers' });
      }
      await screen.wait(1000);
      assert.deepEqual(screen.button(), STOP);
      assert.deepEqual(await screen.tap('power-btn'), ['disconnect'], error.error.code);
      assert.equal(screen.button().word, 'Секунду');
    }
  }
});

test('the button stands still from the loss of a connection to its return', async () => {
  const screen = await openScreen({ status: 'connected' });
  const drawn = [];
  const course = [
    { status: 'connected', weak: 'servers' }, { status: 'connecting' }, { status: 'connecting', step: 'servers' }, { status: 'connecting', step: 'handshake' },
    SILENT, { status: 'connecting', step: 'handshake' }, SILENT, { status: 'connecting', step: 'handshake', tunnelUp: true }, { status: 'connected' }
  ];
  for (const next of course) {
    screen.push(next);
    drawn.push(screen.button());
    await screen.wait(3000);
    drawn.push(screen.button());
  }
  for (const button of drawn) assert.deepEqual(button, STOP);
});

test('an error with which the app has given up keeps "Повтор", which connects', async () => {
  const screen = await openScreen({ status: 'connected' });
  screen.push(GIVEN_UP);
  await screen.wait(1000);
  assert.deepEqual(screen.button(), RETRY);
  assert.equal(screen.isShown('check-btn'), false);
  assert.deepEqual(await screen.tap('power-btn'), ['connect']);
  assert.deepEqual(screen.button(), CANCEL);
});

test('"Проверить сейчас" starts an attempt that looks like a connection', async () => {
  for (const error of [WHITELIST, OFFLINE, SILENT]) {
    const screen = await openScreen({ status: 'connected' });
    screen.push(error);
    await screen.wait(1000);
    const before = calmPart(screen);
    assert.equal(screen.text('check-btn'), 'Проверить сейчас');
    assert.deepEqual(await screen.tap('check-btn'), ['connect']);
    assert.deepEqual([screen.button(), screen.headline(), screen.isShown('check-btn')], [CANCEL, 'Взлетаю. Секунду.', false]);
    screen.push({ status: 'connecting', step: 'servers' });
    assert.deepEqual([screen.button(), screen.headline(), screen.text('subline')], [CANCEL, 'Взлетаю. Секунду.', 'Проверяю серверы.']);
    // In vain: the same explanation again, and the next attempts are the app's own
    screen.push(error);
    assert.deepEqual(calmPart(screen), before);
    screen.push({ status: 'connecting', step: 'servers' });
    assert.deepEqual(calmPart(screen), before);
  }
});

test('the white list keeps its line and its advice next to the new button', async () => {
  const screen = await openScreen(WHITELIST);
  assert.equal(screen.text('act-text'), 'Проверяю сам. Подключусь, когда откроют.');
  assert.deepEqual(['act-line', 'advice-btn', 'check-btn', 'bypass-btn', 'update-btn', 'tele'].map(screen.isShown), [true, true, true, false, false, false]);
  screen.push(Object.assign({}, WHITELIST, { error: Object.assign({}, WHITELIST.error, { retrying: false }) }));
  assert.deepEqual(['act-line', 'advice-btn', 'check-btn'].map(screen.isShown), [false, true, false]);
  assert.deepEqual(screen.button(), RETRY);
});

test('the sheet of the pause promises nothing that Android does not allow', async () => {
  const screen = await openScreen({ status: 'connected', features: ['pause', 'direct'], direct: { enabled: true, blocked: false } });
  assert.match(screen.text('pause-text'), /^Банк или Госуслуги/);
  assert.equal(screen.document.getElementById('pause-direct-row').hidden, false);
  screen.push({ status: 'connected', features: ['pause', 'direct'], direct: { enabled: true, blocked: true } });
  assert.match(screen.text('pause-text'), /^Сейчас пауза не поможет/);
  assert.equal(screen.document.getElementById('pause-direct-row').hidden, true);
});

/* ---- Impatient taps ---------------------------------------------------------------------- */

test('a second tap within a second and a half after "Старт" does not cancel, a later one does', async () => {
  for (const [after, asked] of [[300, []], [800, []], [1300, []], [1600, ['disconnect']]]) {
    const screen = await openScreen({ status: 'disconnected' });
    screen.answer = () => screen.push({ status: 'connecting', step: 'servers' });
    assert.deepEqual(await screen.tap('power-btn'), ['connect']);
    await screen.wait(after);
    assert.deepEqual(screen.button(), CANCEL);
    assert.deepEqual(await screen.tap('power-btn'), asked, 'after ' + after + ' ms');
    assert.deepEqual(screen.felt, ['tap', 'tap'], 'the finger feels every tap');
  }
});

test('the app connects by itself while it opens: the first tap does not cancel, "Отмена" works after that', async () => {
  for (const after of [0, 800, 2900]) {
    const screen = await openScreen({ status: 'connecting', step: 'servers' });
    await screen.wait(after);
    assert.deepEqual(await screen.tap('power-btn'), [], 'after ' + after + ' ms');
    assert.deepEqual([screen.button(), screen.felt], [CANCEL, ['tap']]);
    await screen.wait(1600);
    assert.deepEqual(await screen.tap('power-btn'), ['disconnect']);
  }
  const patient = await openScreen({ status: 'connecting', step: 'servers' });
  await patient.wait(3100);
  assert.deepEqual(await patient.tap('power-btn'), ['disconnect']);
});

test('the app was connected before the page could be seen: a tap meant for "Старт" does not switch it off', async () => {
  // Straight to the last server it takes a third of a second, and the page of a phone a second
  const screen = await openScreen({ status: 'connected', connectedSince: 1.8e12 - 700 });
  await screen.wait(1200);
  assert.deepEqual(await screen.tap('power-btn'), []);
  assert.deepEqual([screen.button(), screen.felt], [STOP, ['tap']]);
  await screen.wait(1600);
  assert.deepEqual(await screen.tap('power-btn'), ['disconnect']);
  // Who opens the app to switch off what has been on for a while is not kept waiting
  const later = await openScreen({ status: 'connected', connectedSince: 1.8e12 - 60000 });
  assert.deepEqual(await later.tap('power-btn'), ['disconnect']);
});

test('two impatient taps on "Стоп" switch off, also on a phone that takes two seconds for it', async () => {
  for (const takes of [200, 1000, 2000]) {
    for (const again of [300, 800, 1300, 1900]) {
      const screen = await openScreen({ status: 'connected' });
      screen.answer = (name) => {
        screen.push({ status: name === 'disconnect' ? 'disconnecting' : 'connecting' });
        screen.clock.setTimeout(() => screen.push({ status: name === 'disconnect' ? 'disconnected' : 'connected' }), takes);
      };
      assert.deepEqual(await screen.tap('power-btn'), ['disconnect']);
      await screen.wait(again);
      const { word } = screen.button();
      const asked = await screen.tap('power-btn');
      await screen.wait(5000);
      // The second one counts only where the button has been offering "Старт" for a moment
      const meant = word === 'Старт' && again - takes >= 700;
      assert.deepEqual([asked, screen.button()], meant ? [['connect'], STOP] : [[], START], takes + ' ms, again after ' + again);
    }
  }
});

/* ---- Automatic attempts --------------------------------------------------------------------- */

test('automatic attempts change nothing but the chip and the line below, and the phone does not buzz', async () => {
  for (const error of [WHITELIST, OFFLINE, SILENT]) {
    const screen = await openScreen({ status: 'connected' });
    screen.push(error);
    const before = calmPart(screen);
    const waiting = screen.text('act-text');
    for (let round = 0; round < 4; round++) {
      await screen.wait(5000);
      assert.deepEqual([screen.text('status-chip-text'), screen.text('act-text')], ['Нет связи', waiting]);
      for (const [step, line] of [['servers', 'Проверяю серверы.'], ['key', 'Получаю ключ.'], ['handshake', 'Жду ответа сервера.']]) {
        screen.push({ status: 'connecting', step, tunnelUp: step === 'handshake' });
        await screen.wait(1500);
        assert.deepEqual(calmPart(screen), before, error.error.code + ' ' + step);
        assert.deepEqual([screen.text('status-chip-text'), screen.text('act-text')], ['Проверяю', line]);
        assert.equal(/без VPN/.test(screen.text('subline')), error !== OFFLINE && step !== 'handshake');
      }
      screen.push(error);
      assert.deepEqual(calmPart(screen), before);
    }
    assert.deepEqual(screen.felt, ['error'], 'one knock for one piece of news');
    screen.push({ status: 'connected' });
    assert.deepEqual([screen.felt, screen.button(), screen.isShown('act')], [['error', 'on'], STOP, false]);
  }
});

/* ---- A tunnel that is only held, and the time of a session ------------------------------------- */

test('a weak connection changes the line under the headline, not the button, the headline or the timer', async () => {
  const since = 1.8e12 - 60000;
  const screen = await openScreen({ status: 'connected', connectedSince: since });
  const view = () => [screen.button(), screen.headline(), screen.text('status-chip-text'), screen.isShown('session')];
  const calm = view();
  assert.equal(screen.text('subline'), 'Маршрут: Швеция, Стокгольм.');
  const CIPHER = 'только шифр';
  for (const [weak, line, wire] of [['offline', 'Нет сети. Держу туннель.', 'ничего: сети нет'], ['servers', 'Нет ответа. Держу туннель.', CIPHER], [null, 'Маршрут: Швеция, Стокгольм.', CIPHER], ['nonsense', 'Маршрут: Швеция, Стокгольм.', CIPHER]]) {
    await screen.wait(5000);
    screen.push({ status: 'connected', connectedSince: since, weak });
    assert.equal(screen.text('subline'), line);
    assert.equal(screen.text('wire-words'), wire);
    assert.deepEqual(view(), calm);
  }
  assert.equal(screen.text('timer'), '00:01:20');
});

test('the timer goes on while the session is the same one', async () => {
  const since = 1.8e12;
  const screen = await openScreen({ status: 'connected', connectedSince: since });
  const same = (more) => Object.assign({ status: 'connected', connectedSince: since }, more);
  await screen.wait(600000);
  assert.equal(screen.text('timer'), '00:10:00');
  // The tunnel was silent for a moment and is the same one still
  screen.push({ status: 'connecting', connectedSince: since });
  assert.equal(screen.isShown('session'), false);
  await screen.wait(5000);
  screen.push(same());
  assert.equal(screen.text('timer'), '00:10:05');
  // The phone does not follow a tap on "Стоп": back to what was there
  await screen.wait(1000);
  await screen.tap('power-btn');
  await screen.wait(2000);
  screen.push(same());
  assert.deepEqual([screen.button(), screen.text('timer')], [STOP, '00:10:08']);
  // The network tells the phone the time, and that is an hour earlier
  screen.clock.set -= 3600000;
  await screen.wait(2000);
  screen.push(same({ weak: 'offline' }));
  assert.equal(screen.text('timer'), '00:10:10');
  // Another session
  screen.push({ status: 'connected', connectedSince: screen.clock.now() });
  assert.equal(screen.text('timer'), '00:00:00');
});

/* ---- Long random walks ---------------------------------------------------------------------------- */

// The same walk for the same seed
function dice(seed) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (part) => next() < part, upTo: (most) => Math.floor(next() * (most + 1)), oneOf: (list) => list[Math.floor(next() * list.length)] };
}

const MEANS = { 'Старт': 'connect', 'Повтор': 'connect', 'Секунду': 'connect', 'Стоп': 'disconnect', 'Отмена': 'disconnect' };
const LONGEST_GUARD = 3000;
const LONGEST_LEAVE = 5000;

// Follows a screen, and checks after every step that word, picture and switch agree, and at
// every tap that the phone is asked for what the button says, or, right after the button has
// changed, for nothing
function watch(screen) {
  let meaning = null;
  let changedAt = 0;
  let lookedAt = 0;
  let changedAfter = 0;          // the look before, which still saw the other word
  let clockThen = 0;
  let ignoredAt = -Infinity;
  const seen = { words: {}, asked: 0, ignored: 0 };
  const look = () => {
    const button = screen.button();
    assert.ok(MEANS[button.word], 'an unknown word: ' + button.word);
    assert.equal(button.on, MEANS[button.word] === 'disconnect', JSON.stringify(button));
    assert.equal(button.picture, button.word === 'Повтор' ? '#sz-refresh' : '#sz-power');
    assert.equal(screen.isShown('check-btn'), button.word === 'Стоп' && screen.document.body.getAttribute('data-status') === 'error');
    // "Секунду" asks to wait, whatever comes then
    const now = button.word === 'Секунду' ? 'wait' : MEANS[button.word];
    if (now !== meaning) {
      meaning = now;
      changedAt = screen.clock.steady;
      changedAfter = lookedAt;
      clockThen = screen.clock.set;
    }
    lookedAt = screen.clock.steady;
    seen.words[button.word] = (seen.words[button.word] || 0) + 1;
    return button;
  };
  return {
    seen,
    look,
    async tap() {
      const { word } = look();
      const now = screen.clock.steady;
      const felt = screen.felt.length;
      const asked = await screen.tap('power-btn');
      if (asked.length) {
        assert.deepEqual(asked, [MEANS[word]], 'a tap on "' + word + '"');
        // A clock that was set in between ends the wait early: better than a button that is dead for an hour
        assert.ok(word !== 'Секунду' || now - changedAfter >= LONGEST_LEAVE || screen.clock.set !== clockThen, '"Секунду" is no offer to start');
        assert.equal(look().on, asked[0] === 'connect', 'the tap is answered at once');
        seen.asked += 1;
      } else {
        assert.ok(now - changedAt < (word === 'Секунду' ? LONGEST_LEAVE : LONGEST_GUARD) || now - ignoredAt < 1500, '"' + word + '" does nothing after ' + (now - changedAt) + ' ms');
        assert.equal(look().word, word);
        ignoredAt = now;
        seen.ignored += 1;
      }
      assert.equal(screen.felt[felt], 'tap', 'the finger feels every tap');
      return asked[0] || null;
    }
  };
}

test('whatever the phone says and whenever the finger comes, a tap does what the button shows', async () => {
  const CODES = ['whitelist', 'offline', 'no_handshake', 'all_servers_down', 'rate_limited', 'update_required', 'tunnel', 'nonsense'];
  const words = {};
  let asked = 0;
  let ignored = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { chance, upTo, oneOf } = dice(seed);
    const anything = () => {
      const status = oneOf(['disconnected', 'connecting', 'connecting', 'connected', 'disconnecting', 'error', 'error', 'error']);
      return {
        status,
        error: status === 'error' ? { code: oneOf(CODES), message: 'Текст.', retrying: chance(0.7) } : null,
        step: oneOf([null, 'servers', 'key', 'handshake']), weak: oneOf([null, 'offline', 'servers']), tunnelUp: oneOf([true, false, null]),
        networkType: chance(0.8) ? 'cellular' : oneOf(['wifi', null]), connectedSince: 1.8e12
      };
    };
    const screen = await openScreen(anything());
    const eye = watch(screen);
    for (let step = 0; step < 500; step++) {
      if (chance(0.02)) {
        screen.clock.set += oneOf([-3600000, 3600000]);      // somebody sets the clock of the phone
      }
      if (chance(0.5)) {
        screen.push(anything());
      } else if (chance(0.7)) {
        await eye.tap();
      } else if (screen.isShown('check-btn')) {
        const calls = await screen.tap('check-btn');
        assert.ok(calls.length === 0 || calls[0] === 'connect');
      }
      eye.look();
      await screen.wait(chance(0.6) ? upTo(900) : upTo(5000));
      eye.look();
    }
    asked += eye.seen.asked;
    ignored += eye.seen.ignored;
    Object.keys(eye.seen.words).forEach((word) => { words[word] = (words[word] || 0) + eye.seen.words[word]; });
  }
  // A walk that never gets anywhere would prove nothing
  assert.ok(Object.keys(MEANS).every((word) => words[word] > 100), JSON.stringify(words));
  assert.ok(asked > 500 && ignored > 200, asked + ' ' + ignored);
});

test('with a phone that does as it is told, one tap on "Стоп" always ends in "Старт", and failures stay calm', async () => {
  const REASONS = { whitelist: WHITELIST, offline: OFFLINE, silent: SILENT };
  let stopped = 0;
  let attempts = 0;
  for (let seed = 101; seed <= 110; seed++) {
    const { chance, upTo, oneOf } = dice(seed);
    const screen = await openScreen({ status: 'disconnected' });
    const eye = watch(screen);
    let path = 'open';           // what is wrong with the way to the servers, if anything
    let timer = 0;
    const later = (ms, fn) => {
      screen.clock.clear(timer);
      timer = screen.clock.setTimeout(fn, ms);
    };
    const attempt = () => {
      attempts += 1;
      screen.push({ status: 'connecting', step: 'servers' });
      later(200 + upTo(6000), () => {
        if (path === 'open') {
          screen.push({ status: 'connected', connectedSince: screen.clock.now() });
        } else {
          screen.push(REASONS[path]);
          later(1000 + upTo(12000), attempt);
        }
      });
    };
    screen.answer = (name) => {
      if (name === 'connect' && screen.state.status !== 'connecting' && screen.state.status !== 'connected') {
        later(upTo(300), attempt);
      } else if (name === 'disconnect') {
        later(upTo(50), () => {
          screen.push({ status: 'disconnecting' });
          later(100 + upTo(800), () => screen.push({ status: 'disconnected' }));
        });
      }
    };
    for (let round = 0; round < 100; round++) {
      path = oneOf(['open', 'whitelist', 'offline', 'silent']);
      if (screen.state.status === 'connected' && path !== 'open') {
        attempt();               // the tunnel has gone silent
      }
      // Nobody touches anything: once a failure is explained, the picture stays as it is
      let explained = null;
      for (let moment = 0; moment < 12; moment++) {
        await screen.wait(upTo(2500));
        eye.look();
        if (path !== 'open' && screen.document.body.getAttribute('data-error')) {
          const reason = JSON.stringify([screen.document.body.getAttribute('data-error'), calmPart(screen)]);
          explained = REASONS[path].error.code === screen.document.body.getAttribute('data-error') ? explained || reason : null;
          assert.equal(reason, explained || reason);
        }
      }
      if (chance(0.4) && screen.button().on) {
        // Not in the first moments of a start, where a tap is held to be an impatient one
        await screen.wait(LONGEST_GUARD);
        assert.equal(await eye.tap(), 'disconnect');
        await screen.wait(1500);
        assert.deepEqual(screen.button(), START);
        await screen.wait(30000);
        assert.deepEqual(screen.button(), START, 'and it stays off');
        stopped += 1;
      }
      if (!screen.button().on) {
        assert.equal(await eye.tap(), 'connect');
      }
    }
  }
  assert.ok(stopped > 200 && attempts > 1000, stopped + ' ' + attempts);
});
