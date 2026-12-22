'use strict';

// The judge of the running tunnel, with a clock turned by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPathWatch } = require('../src/core/liveness');

const KEEPALIVE = 32 + 20;

/** A watch over a tunnel as the Linux driver reports it: device counters plus the engine's own. */
function setup({ engine = true, keepaliveSeconds = 25 } = {}) {
  const world = {
    time: 1_000_000,
    // Large numbers: only differences may matter.
    st: { rx: 50000, tx: 9000, peerRx: engine ? 70000 : null, peerTx: engine ? 12000 : null, lastHandshake: engine ? 900_000 : null },
    move(changes) {
      const st = { ...world.st };
      for (const [key, bytes] of Object.entries(changes)) if (st[key] !== null) st[key] += bytes;
      world.st = st;
    },
    /** The server starts a handshake; `heard`: it gets the reply and confirms the session. */
    serverHandshake({ heard }) {
      world.move({ peerRx: 148, peerTx: 184 });
      if (!heard) return;
      world.move({ peerRx: 32 });
      world.st = { ...world.st, lastHandshake: world.time };
    },
    /** One look, `ms` later, exactly as the controller takes it. */
    look(ms = 0) {
      world.time += ms;
      const due = world.watch.due();
      return world.watch.observe(world.st, due);
    },
    /** Look every 2 s for `ms`; returns the first verdict other than "quiet", with its time offset. */
    run(ms, onLook = () => {}) {
      const from = world.time;
      while (world.time - from < ms) {
        const step = Math.min(2000, world.watch.dueIn() ?? 2000, ms - (world.time - from));
        onLook(world.time + step - from);
        const verdict = world.look(step);
        if (verdict !== 'quiet') return [verdict, world.time - from];
      }
      return ['quiet', ms];
    },
    /** Begin a trial whose poke went into the tunnel. */
    poke({ sent = true } = {}) {
      const trial = world.watch.open(world.st);
      if (trial === null) return null;
      trial.sent = sent;
      if (sent) world.move({ tx: 45, peerTx: 92 });
      return trial;
    },
  };
  world.watch = createPathWatch({ now: () => world.time });
  world.watch.start(world.st, { keepaliveSeconds, padding: 20 });
  return world;
}

test('traffic that is answered never raises a question', () => {
  const w = setup();
  for (let i = 0; i < 1000; i += 1) {
    w.move({ rx: 1, tx: 5000, peerRx: 60, peerTx: 5400 });
    assert.equal(w.look(2000), 'alive');
  }
});

test('data without an answer for 10 s: suspect; silence without data: only a minute after the last check', () => {
  const busy = setup();
  assert.deepEqual(busy.run(60000, () => busy.move({ tx: 60, peerTx: 124 })), ['suspect', 10000]);
  const idle = setup();
  assert.deepEqual(idle.run(120000), ['suspect', 60000]);
});

test('bare keepalives are not data, also where the counters include them (Windows)', () => {
  const w = setup();
  let sent = 0;
  assert.deepEqual(w.run(58000, (elapsed) => {
    if (elapsed / 25000 < sent + 1) return;
    sent += 1;
    w.move({ tx: KEEPALIVE, peerTx: KEEPALIVE });
  }), ['quiet', 58000]);
  assert.equal(sent, 2);
  w.move({ tx: KEEPALIVE + 16, peerTx: KEEPALIVE + 16 });
  assert.equal(w.look(1000), 'suspect', 'one packet of real data on top is noticed');

  const none = setup({ keepaliveSeconds: 0 });
  none.move({ tx: 1 });
  assert.equal(none.look(10000), 'suspect', 'without keepalives every byte is data');
});

test('trial: flat counters for 21 s mean dead, not a moment earlier', () => {
  const w = setup();
  w.look(60000);
  assert.ok(w.poke());
  assert.deepEqual(w.run(20999), ['quiet', 20999]);
  assert.equal(w.watch.due(), false, 'not over yet');
  assert.equal(w.look(1), 'dead');
});

test('trial: any received byte ends it as healthy - an answer, a keepalive, a handshake', () => {
  for (const [name, answer, at] of [
    ['the DNS answer', { rx: 100, peerRx: 152 }, 100],
    ['the passive keepalive of a living server', { peerRx: KEEPALIVE }, 10050],
    ['the response to the engine\'s first new handshake', { peerRx: 92 + 40 }, 15200],
    ['the response to its second one', { peerRx: 92 + 40 }, 20700],
  ]) {
    const w = setup();
    w.look(60000);
    w.poke();
    const [verdict, elapsed] = w.run(21000, (time) => {
      if (time >= at) w.move(answer);
    });
    assert.equal(verdict, 'alive', name);
    assert.ok(elapsed >= at && elapsed <= at + 2000, name);
    assert.equal(w.watch.due(), false);
    assert.deepEqual(w.run(9000), ['quiet', 9000], `${name}: and the silence starts from zero`);
  }
});

test('trial: a server that is only heard, but does not hear us, is not reachable', () => {
  // Its engine misses us like ours misses it, and knocks every 5 s.
  const w = setup();
  w.look(60000);
  w.poke();
  let knocks = 0;
  assert.deepEqual(w.run(30000, (time) => {
    if (time < 15000 + knocks * 5000) return;
    knocks += 1;
    w.serverHandshake({ heard: false });
  }), ['dead', 21000]);
  assert.equal(knocks, 2);

  // The same handshake is proof when it completes, and so is user data next to it.
  const healthy = setup();
  healthy.look(60000);
  healthy.poke();
  healthy.serverHandshake({ heard: true });
  assert.equal(healthy.look(2000), 'alive');
  const data = setup();
  data.look(60000);
  data.poke();
  data.serverHandshake({ heard: false });
  data.move({ rx: 84, peerRx: 128 });
  assert.equal(data.look(2000), 'alive');
});

test('a knocking server is no sign of life outside a trial either, where the counters include it (Windows)', () => {
  const w = setup();
  w.st = { ...w.st, rx: w.st.peerRx, tx: w.st.peerTx };
  w.look(0);
  w.move({ tx: 5000, peerTx: 5000 });
  assert.equal(w.look(2000), 'quiet');
  for (let i = 0; i < 3; i += 1) {
    w.move({ rx: 148, peerRx: 148, tx: 184, peerTx: 184 });
    assert.equal(w.look(2000), 'quiet');
  }
  assert.equal(w.look(2000), 'suspect');
  // Only half of a healthy handshake may have been seen; the rest is there at the next look.
  w.move({ rx: 32, peerRx: 32 });
  assert.equal(w.look(2000), 'alive');
});

test('trial: user data is proof only while no better witness is known', () => {
  const data = { rx: 1380, peerRx: 1412 };
  // The DNS server has never answered here: whatever arrives has to do.
  const lenient = setup();
  lenient.look(60000);
  lenient.poke();
  lenient.move(data);
  assert.equal(lenient.look(2000), 'alive');

  // It did answer before, so the server passing on data while the poke stays unanswered looks one-way.
  const strict = setup();
  strict.watch.answered();
  strict.look(60000);
  strict.poke();
  assert.equal(strict.look(2000), 'quiet');
  strict.move(data);
  assert.equal(strict.look(2000), 'hearsay');
  assert.equal(strict.look(2000), 'hearsay', 'as long as no answer comes');
  strict.watch.answered();
  assert.equal(strict.look(2000), 'alive');

  // No answer until the end.
  strict.look(60000);
  strict.poke();
  strict.move(data);
  assert.equal(strict.look(20000), 'hearsay');
  assert.equal(strict.look(1000), 'dead');
  assert.equal(strict.watch.sending(), true, 'the server still sends, so it has not forgotten this device');
});

test('trial, with a witness known: keepalives and handshakes stay proof, a poke that went elsewhere asks for none', () => {
  const start = (options) => {
    const w = setup();
    w.watch.answered();
    if (options?.windows) w.st = { ...w.st, rx: w.st.peerRx, tx: w.st.peerTx };
    w.look(1000);
    w.look(60000);
    w.poke({ sent: options?.sent ?? true });
    return w;
  };
  const keepalive = start();
  keepalive.move({ peerRx: 32 });
  assert.equal(keepalive.look(11000), 'alive');
  const handshake = start();
  handshake.serverHandshake({ heard: true });
  handshake.move({ rx: 1380, peerRx: 1412 });
  assert.equal(handshake.look(11000), 'alive');
  const elsewhere = start({ sent: false });
  elsewhere.move({ rx: 1380, peerRx: 1412 });
  assert.equal(elsewhere.look(11000), 'alive');
  // One counter for everything: the size tells a keepalive from data.
  const windows = start({ windows: true });
  windows.move({ rx: 32, peerRx: 32 });
  assert.equal(windows.look(11000), 'alive');
  const windowsData = start({ windows: true });
  windowsData.move({ rx: 1412, peerRx: 1412 });
  assert.equal(windowsData.look(11000), 'hearsay');
});

test('trial: flat counters mean that the server sends nothing; the next tunnel starts without a witness', () => {
  const w = setup();
  w.watch.answered();
  w.look(60000);
  w.poke();
  assert.equal(w.look(21000), 'dead');
  assert.equal(w.watch.sending(), false);
  w.watch.start(w.st, { keepaliveSeconds: 25, padding: 20 });
  w.look(60000);
  w.poke();
  w.move({ rx: 1380, peerRx: 1412 });
  assert.equal(w.look(2000), 'alive');
});

test('trial: a reading that was not asked for as a fresh one does not decide', () => {
  const w = setup();
  w.look(60000);
  w.poke();
  // The engine's counter is a cached one here; it has moved in reality.
  assert.equal(w.watch.observe(w.st, false), 'quiet');
  w.time += 21000;
  assert.equal(w.watch.observe(w.st, false), 'quiet');
  assert.equal(w.watch.due(), true, 'the next reading is requested fresh');
  w.move({ peerRx: KEEPALIVE });
  assert.equal(w.watch.observe(w.st, true), 'alive');
});

test('outside a trial the growth of the engine\'s counter is no sign of life: it may be old', () => {
  const w = setup();
  w.move({ tx: 5000, peerTx: 5400 });
  w.look(4000);
  w.move({ peerRx: 4000 }); // a cached reading was renewed; the bytes may date from before the silence
  assert.equal(w.look(4000), 'quiet');
  assert.equal(w.look(2000), 'suspect', '10 s after the last thing that is known to have arrived');
  // On Windows both counters are the same number, so growth is always seen.
  w.move({ rx: 10, peerRx: 10 });
  assert.equal(w.look(1000), 'alive');
});

test('trial: nothing left through the tunnel - no conclusion, and no hurry', () => {
  const w = setup();
  w.look(60000);
  w.poke({ sent: false });
  assert.deepEqual(w.run(21000), ['quiet', 21000]);
  assert.deepEqual(w.run(60000), ['suspect', 40000], 'the next check comes a minute after this one');
  // The poke went elsewhere, but the user's own packets did go in.
  w.poke({ sent: false });
  assert.deepEqual(w.run(21000, () => w.move({ tx: 60, peerTx: 124 })), ['dead', 21000]);
});

test('trial: the poke went in but the engine could not send anything: offline, and asked again soon', () => {
  const w = setup();
  w.look(60000);
  const trial = w.watch.open(w.st);
  trial.sent = true;
  w.move({ tx: 45 });
  assert.deepEqual(w.run(21000), ['offline', 21000]);
  assert.deepEqual(w.run(21000), ['suspect', 2000], 'not a healthy idle tunnel: no need to wait a minute');
  w.poke();
  w.move({ rx: 100, peerRx: 200 });
  assert.equal(w.look(2000), 'alive');
  assert.deepEqual(w.run(57000), ['quiet', 57000], 'healthy again: back to once a minute');
});

test('trial: the engine\'s counters went out of sight halfway - no conclusion; next time it is judged without them', () => {
  const w = setup();
  w.look(60000);
  w.poke();
  w.st = { ...w.st, peerRx: null, peerTx: null };
  assert.deepEqual(w.run(21000), ['quiet', 21000]);
  assert.deepEqual(w.run(60000), ['suspect', 40000]);
  w.poke();
  assert.deepEqual(w.run(21000), ['dead', 21000]);
});

test('opening a trial: a fresh reading that has moved makes it unnecessary', () => {
  const w = setup();
  w.look(60000);
  w.move({ rx: 10, peerRx: 62 });
  assert.equal(w.poke(), null);
  assert.equal(w.watch.dueIn(), null);
});

test('counters that go back are a restart, neither silence nor an answer', () => {
  const w = setup();
  w.move({ tx: 5000, peerTx: 5400 });
  w.look(8000);
  w.st = { rx: 0, tx: 100, peerRx: 148, peerTx: 400 };
  assert.equal(w.look(2000), 'quiet');
  assert.deepEqual(w.run(9000), ['quiet', 9000]);

  const during = setup();
  during.look(60000);
  during.poke();
  during.st = { rx: 0, tx: 0, peerRx: 0, peerTx: 0 };
  assert.deepEqual(during.run(30000), ['quiet', 30000], 'a running trial is dropped with its baseline');
});

test('network change: the path is checked at once, a running trial starts over, but not without end', () => {
  const w = setup();
  w.look(30000);
  assert.equal(w.watch.kick(), true);
  assert.equal(w.look(1000), 'suspect');
  w.poke();
  assert.deepEqual(w.run(18000), ['quiet', 18000]);
  assert.equal(w.watch.kick(), true);
  assert.equal(w.look(500), 'suspect');
  w.poke();
  assert.deepEqual(w.run(20000), ['quiet', 20000]);
  // More changes, ever since the first one 39.5 s ago without a sign of life.
  w.time += 500;
  assert.equal(w.watch.kick(), true);
  w.look(500);
  w.poke();
  w.time += 20000;
  assert.equal(w.watch.kick(), false, 'enough: this trial is seen through');
  assert.equal(w.look(1000), 'dead');

  // After a sign of life network changes count again.
  w.move({ rx: 1 });
  w.look(1000);
  assert.equal(w.watch.kick(), true);
});

test('network change right after a poke: the next one keeps a distance of 10 s', () => {
  const w = setup();
  w.look(60000);
  w.poke();
  w.move({ rx: 100, peerRx: 200 });
  assert.equal(w.look(2000), 'alive');
  w.watch.kick();
  assert.deepEqual(w.run(20000), ['suspect', 8000]);
});

test('sleep: starts over in every respect, whatever the clock says', () => {
  for (const jump of [8 * 3600000, -8 * 3600000]) {
    const w = setup();
    w.look(60000);
    w.poke();
    w.time += jump;
    w.watch.slept();
    assert.equal(w.watch.due(), false);
    const [verdict, elapsed] = w.run(20000);
    assert.equal(verdict, 'suspect', 'the path is checked soon');
    assert.ok(elapsed <= 10000);
    w.poke();
    assert.equal(w.look(20000), 'quiet');
  }
});
