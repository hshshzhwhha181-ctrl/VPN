'use strict';

// Decides, from the traffic counters of a running tunnel, whether the path to
// the server still works. Quick enough for fail-over, and never fooled by an
// idle tunnel.
//
// What it relies on is the protocol, not any host on the internet. When a peer
// received data and has nothing to say, it sends an empty packet after 10 s.
// When a peer sent data and heard nothing for 15 s, its engine starts a new
// handshake and repeats it about every 5 s, and a living server answers that.
// Both kinds of answer count in the engine's received bytes. So received bytes
// that stay flat for a while AFTER data was sent prove a dead path, whether or
// not the addressed host exists.
//
// Not everything that is received is an answer, though. When only the way TO the
// server is cut, two things still come in during a trial:
//   - handshakes the server starts because it misses this device in turn, every
//     5 s for 90 s. The reply is never heard. knocking() recognises them.
//   - data that hosts on the internet send again and again for lack of an
//     acknowledgement. The counters cannot tell it from an answer. But if pokes
//     were answered earlier on this tunnel, that is expected again: such data
//     then calls for more pokes ('hearsay') instead of ending the trial.
//
//   silence   nothing received for 10 s: ask for proof ('suspect')
//   trial     one small packet is sent through the tunnel (the poke) and the
//             counters get 21 s to move; any movement ends it as healthy
//   verdict   'dead', or 'offline' when the engine could not send at all
//
// Pure bookkeeping: the caller (controller.js) reads the counters, sends the
// poke and acts on the verdict.

/** Received bytes flat for this long is worth a trial. */
const SILENCE_MS = 10000;
/**
 * How long a trial lasts. The engine's own attempts after the poke fall at
 * 15.0-15.3 s and, if that one is lost, 20.0-20.7 s; the last second is there
 * for the second attempt, so that a single lost packet is not taken for death.
 */
const TRIAL_MS = 21000;
/** An idle tunnel is asked for proof no more often than this. */
const IDLE_TRIAL_EVERY_MS = 60000;
/** For how long network changes may keep restarting a trial before one has to finish. */
const KICK_LIMIT_MS = 60000;
/** Wire size of an empty transport message without the obfuscation prefix (S4). */
const KEEPALIVE_BYTES = 32;
/** What the engine adds to its received bytes for a handshake that the server starts (no prefix there). */
const INITIATION_BYTES = 148;
/** More keepalives than this do not fit into a trial: one per 10 s, and one to confirm a handshake. */
const MAX_KEEPALIVES = 3;

/**
 * @typedef {object} Counters   the part of a driver's status() used here
 * @property {number} rx            bytes received / sent as the driver counts them; on Linux
 * @property {number} tx            these are the TUN device's, which see user traffic only
 * @property {number|null} peerRx   bytes exchanged with the server as the engine counts them,
 * @property {number|null} peerTx   keepalives and handshakes included; null when not readable
 * @property {number|null} lastHandshake  when a handshake was last completed, by either side
 */

/**
 * @param {object} [options]
 * @param {() => number} [options.now]
 */
function createPathWatch({ now = () => Date.now() } = {}) {
  /** Keepalives that a silent tunnel sends anyway: `bytes` every `everyMs` (0 = none). */
  let keepalive = { everyMs: 0, bytes: 0 };
  let last = { rx: 0, tx: 0, peerRx: null, peerTx: null, lastHandshake: null };
  /** When received bytes last moved, and the sent bytes at that moment. */
  let heardAt = 0;
  let sentBefore = 0;
  let pokedAt = -Infinity;
  /** The last trial ended badly: the next one does not wait for the idle interval. */
  let doubtful = false;
  /** The network changed: prove the path now. */
  let urgent = false;
  let kickedAt = null;
  /** A poke was answered since start(), so whoever is poked can be expected to answer. */
  let answers = false;
  /** Something arrived during the last trial. */
  let sending = false;
  /** @type {{base: Counters, openedAt: number, sent: boolean|null, answered: boolean}|null} */
  let trial = null;

  /** Did more leave than the keepalives of that much time? */
  const carriesData = (bytes, ms) => bytes > (keepalive.everyMs > 0 ? keepalive.bytes * (Math.floor(ms / keepalive.everyMs) + 1) : 0);

  function rebase(st) {
    heardAt = now();
    sentBefore = st.tx;
    trial = null;
  }

  /** Counters only go back when the tunnel was restarted or is read in another way. */
  function restarted(st) {
    return st.rx < last.rx || st.tx < last.tx || (last.peerRx !== null && st.peerRx !== null && st.peerRx < last.peerRx);
  }

  /**
   * Is all that arrived since `from` the server starting handshakes that never
   * complete? Had it heard the reply, it would have confirmed the new session
   * with a packet, which adds bytes and moves lastHandshake.
   */
  function knocking(from, to) {
    if (from.peerRx === null || to.peerRx === null || to.lastHandshake !== from.lastHandshake) return false;
    // User data came in as well. (Where rx is the engine's own counter it says nothing extra.)
    if (to.rx !== from.rx && to.rx !== to.peerRx) return false;
    const growth = to.peerRx - from.peerRx;
    return growth > 0 && growth % INITIATION_BYTES === 0;
  }

  /** Did user data arrive, i.e. more than what the engines exchange among themselves? */
  function carriedData(from, to) {
    if (to.rx === from.rx) return false;
    const keepalives = (to.rx - from.rx) / KEEPALIVE_BYTES;
    return to.rx !== to.peerRx || !Number.isInteger(keepalives) || keepalives > MAX_KEEPALIVES;
  }

  /** Is what arrived a sign that this device is heard? Returns null for "it might not be". */
  function heard(st) {
    // The engine's counter may have been read some time ago, so outside a trial
    // its growth has no date. Inside one it is measured from the poke.
    if (trial === null) return st.rx > last.rx && !knocking(last, st);
    const { base, sent, answered } = trial;
    const grown = st.rx > base.rx || (base.peerRx !== null && st.peerRx !== null && st.peerRx > base.peerRx);
    if (!grown) return false;
    sending = true;
    if (knocking(base, st)) return false;
    if (!answers || answered || sent === false || st.lastHandshake !== base.lastHandshake) return true;
    return carriedData(base, st) ? null : true;
  }

  function judge(st) {
    const { base, sent, openedAt } = trial;
    trial = null;
    const conclusive = (sent === true || carriesData(st.tx - base.tx, now() - openedAt))
      // The engine's counters went out of sight halfway: what is left cannot replace them.
      && (base.peerRx === null || st.peerRx !== null);
    if (!conclusive) {
      sentBefore = st.tx;
      return 'quiet';
    }
    doubtful = true;
    // The engine counts a packet as sent only when the system took it. Data went
    // into the tunnel and none came out: this machine has no way out right now.
    if (base.peerTx !== null && st.peerTx === base.peerTx) return 'offline';
    return 'dead';
  }

  return {
    /**
     * Start watching a tunnel that has just proved itself.
     * @param {Counters} st
     * @param {{keepaliveSeconds: number, padding: number}} tunnel  from the enrollment: PersistentKeepalive and S4
     */
    start(st, { keepaliveSeconds, padding }) {
      keepalive = { everyMs: keepaliveSeconds * 1000, bytes: KEEPALIVE_BYTES + padding };
      last = st;
      rebase(st);
      pokedAt = now();
      doubtful = false;
      urgent = false;
      kickedAt = null;
      answers = false;
      sending = false;
    },

    /** A poke was answered: proof that this device is heard. */
    answered() {
      answers = true;
      if (trial !== null) trial.answered = true;
    },

    /** Did the server still send anything during the last trial? Then it has not forgotten this device. */
    sending() {
      return sending;
    },

    /** Milliseconds since anything was received. */
    silence() {
      return now() - heardAt;
    },

    /** Is the trial over, so that the next reading has to be a fresh one? */
    due() {
      return trial !== null && now() - trial.openedAt >= TRIAL_MS;
    },

    /** Milliseconds until due(), or null without a trial. */
    dueIn() {
      return trial === null ? null : Math.max(0, trial.openedAt + TRIAL_MS - now());
    },

    /**
     * Take a reading.
     *
     *   'alive'    something arrived since the last reading (or since the poke)
     *   'quiet'    nothing to report
     *   'hearsay'  data arrived during the trial, but no answer to the poke: send another one
     *   'suspect'  time for a trial: read the counters afresh, open() it, send the poke
     *   'dead'     the trial is over and nothing came back
     *   'offline'  the trial is over and this machine could not even send
     *
     * @param {Counters} st
     * @param {boolean} fresh  was this reading requested after due() turned true
     */
    observe(st, fresh) {
      const back = restarted(st);
      const proof = back ? false : heard(st);
      const alive = proof === true;
      last = st;
      if (alive || back) rebase(st);
      if (alive) {
        doubtful = false;
        kickedAt = null;
      }
      if (trial !== null) {
        if (fresh) return judge(st);
        return proof === null ? 'hearsay' : 'quiet';
      }

      const sincePoke = now() - pokedAt;
      if (urgent && sincePoke >= SILENCE_MS) return 'suspect';
      const silence = now() - heardAt;
      const busy = carriesData(st.tx - sentBefore, silence);
      if (silence >= SILENCE_MS && (busy || doubtful || sincePoke >= IDLE_TRIAL_EVERY_MS)) return 'suspect';
      return alive ? 'alive' : 'quiet';
    },

    /**
     * Begin a trial with a fresh reading. Returns the trial, whose `sent` the
     * caller sets to whether the poke went into the tunnel (null while it is
     * not known), or null when the fresh reading already settled the question.
     */
    open(st) {
      const back = restarted(st);
      const alive = !back && heard(st);
      last = st;
      if (alive || back) rebase(st);
      if (alive && !urgent) return null;
      urgent = false;
      pokedAt = now();
      sending = false;
      trial = { base: st, openedAt: pokedAt, sent: null, answered: false };
      return trial;
    },

    /**
     * The network changed: what was observed on the old one proves nothing.
     * A running trial starts over, but not without end: a network that keeps
     * changing must not hide a dead server. Returns false when it was ignored.
     */
    kick() {
      kickedAt ??= now();
      if (now() - kickedAt > KICK_LIMIT_MS) return false;
      trial = null;
      urgent = true;
      return true;
    },

    /** The machine was asleep (or its clock was set): that time was not silence. */
    slept() {
      trial = null;
      heardAt = now();
      pokedAt = Math.min(pokedAt, heardAt);
      urgent = true;
      kickedAt = null;
    },
  };
}

module.exports = { createPathWatch, SILENCE_MS, TRIAL_MS, IDLE_TRIAL_EVERY_MS, KICK_LIMIT_MS };
