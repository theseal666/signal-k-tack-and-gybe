'use strict';

// What the boat is actually publishing, and which of it can be believed.
//
// The plugin used to assume a full instrument suite: speed through the water,
// true wind angle, apparent wind angle, rudder. A boat without a paddle wheel
// got zeros; a boat without wind instruments got a true wind angle that never
// changed sign and so never produced a manoeuvre. The same code should run on
// Karukera with everything wired and on a J/70 with a GNSS puck and nothing
// else, measuring less on the second one and saying so.
//
// Two things are decided here, and they are not the same thing:
//
//   THE FRAME is the reference the cost is measured in. Speed through the
//   water if there is a log, speed over ground if there is only a GNSS.
//   These are different quantities: over the ground, a knot of current makes
//   the same manoeuvre cost different amounts on each board, so what gets
//   measured is the tide rather than the crew. A metre lost in one frame may
//   therefore never be compared with a metre lost in the other, which is why
//   the stored history is keyed by it.
//
//   THE FEATURES are what else can be said. Wind gives tack or gybe for
//   certain, VMG rather than distance, and time in the dead zone. Rudder
//   moves detection to before the boat has turned and gives helm overturn.
//   None of them changes the unit of the measurement.
//
// A path counts as present only if it has delivered a sample recently AND
// that sample survived the plausibility check. The rudder channel in this
// boat's archive carries 9 990 readings beyond plus or minus 90 degrees; a
// channel that is publishing nonsense is not a working sensor, however
// faithfully it publishes.

const STALE_MS = 6000;
// Below this many samples there is not enough to judge a channel by.
const MIN_SAMPLES_TO_JUDGE = 20;
// Above this share of rejects the channel is reporting noise, not readings.
const MAX_REJECT_RATE = 0.5;

const PATHS = {
  stw: 'navigation.speedThroughWater',
  sog: 'navigation.speedOverGround',
  cog: 'navigation.courseOverGroundTrue',
  twa: 'environment.wind.angleTrueWater',
  awa: 'environment.wind.angleApparent',
  tws: 'environment.wind.speedTrue',
  rudder: 'steering.rudderAngle',
  rateOfTurn: 'navigation.rateOfTurn',
  roll: 'navigation.attitude.roll',
};

const BY_PATH = Object.fromEntries(Object.entries(PATHS).map(([k, v]) => [v, k]));

function createCapability(opts) {
  const staleMs = (opts && opts.staleMs) || STALE_MS;
  const seen = Object.create(null);   // key -> { lastGoodAt, good, bad }

  function entry(key) {
    if (!seen[key]) seen[key] = { lastGoodAt: 0, good: 0, bad: 0 };
    return seen[key];
  }

  return {
    // Called for every sample that arrives, whether or not it was believable.
    saw(skPath, now, accepted) {
      const key = BY_PATH[skPath];
      if (!key) return;
      const e = entry(key);
      if (accepted) { e.good++; e.lastGoodAt = now; } else { e.bad++; }
    },

    has(key, now) {
      const e = seen[key];
      if (!e || !e.lastGoodAt) return false;
      if (now - e.lastGoodAt > staleMs) return false;
      const n = e.good + e.bad;
      if (n >= MIN_SAMPLES_TO_JUDGE && e.bad / n > MAX_REJECT_RATE) return false;
      return true;
    },

    // The reference the cost is measured in: 'water', 'ground', or null when
    // there is no speed at all and nothing can be measured.
    frame(now) {
      if (this.has('stw', now)) return 'water';
      if (this.has('sog', now)) return 'ground';
      return null;
    },

    features(now) {
      return {
        course: this.has('cog', now),
        wind: this.has('twa', now),
        apparentWind: this.has('awa', now),
        windSpeed: this.has('tws', now),
        rudder: this.has('rudder', now),
        rateOfTurn: this.has('rateOfTurn', now),
        heel: this.has('roll', now),
      };
    },

    // Everything the rest of the plugin needs, in one object, so the decision
    // is taken once per tick rather than scattered through the state machine.
    snapshot(now) {
      const frame = this.frame(now);
      const f = this.features(now);
      // A manoeuvre is a turn. Without a course there is nothing to detect,
      // unless the wind instrument can stand in for it — which it does badly,
      // and only for want of anything better.
      const detectBy = f.course ? 'course' : (f.wind ? 'wind' : null);
      // A boat with nothing connected used to describe itself as "no wind",
      // which is true and useless: it names the one thing that happens to be
      // missing out of everything that is. Say what is there, and when
      // nothing is there say that.
      const parts = [];
      if (frame) parts.push(frame === 'water' ? 'through the water' : 'over the ground');
      else if (f.course) parts.push('course but no speed');
      if (f.wind) parts.push('wind');
      else if (frame) parts.push('no wind');
      if (f.rudder) parts.push('rudder');
      if (f.heel) parts.push('heel');
      if (!parts.length) parts.push('no instruments');
      return {
        frame,
        detectBy,
        features: f,
        // What it can do, in the order it loses the ability to do it.
        can: {
          detect: detectBy !== null,
          measureCost: frame !== null && detectBy !== null,
          nameTheManoeuvre: f.wind,
          measureVmg: f.wind && frame !== null,
          measureDeadZone: f.wind,
          measureOverturn: f.wind,
          measureHelm: f.rudder,
        },
        describe: parts.join(', '),
      };
    },

    counts() {
      const out = {};
      for (const k of Object.keys(seen)) out[k] = { good: seen[k].good, bad: seen[k].bad };
      return out;
    },

    reset() { for (const k of Object.keys(seen)) delete seen[k]; },
  };
}

module.exports = { createCapability, PATHS, BY_PATH, STALE_MS };
