'use strict';

// Plausibility limits for the instrument feeds, with the reason each one is
// here rather than a round number someone liked.
//
// Measured over 2026-07-09 to 2026-11-30 in the boat's own QuestDB archive
// (91.4 M rows), the five channels this plugin subscribes to contain:
//
//   navigation.speedThroughWater   10 samples outside 0..20 kn, the worst
//                                  5.9e28 m/s, and three at exactly
//                                  -22.6355 m/s (-44 kn)
//   environment.wind.angleApparent 215 samples outside +-pi
//   steering.rudderAngle           9 990 samples beyond +-90 deg, 1.3% of
//                                  the channel
//
// None of those is a number Number.isFinite() rejects, which is all the
// plugin used to check. Worse, the angle normaliser folded an out-of-range
// angle back into +-pi and handed the detector a plausible-looking value, so
// a garbage apparent wind angle could manufacture the sign change that
// confirms a manoeuvre. An implausible sample is therefore DISCARDED, not
// repaired: the previous good value stands until the instrument sends
// something believable again.
const LIMITS = {
  // 20 kn. The boat has surfed 13 kn; it has never sailed 20.
  'navigation.speedThroughWater': { min: 0, max: 10.3, unit: 'm/s' },
  'environment.wind.angleTrueWater': { min: -Math.PI, max: Math.PI, unit: 'rad' },
  'environment.wind.angleApparent': { min: -Math.PI, max: Math.PI, unit: 'rad' },
  // 45 deg. The rudder stops are mechanical and well inside this.
  'steering.rudderAngle': { min: -0.7854, max: 0.7854, unit: 'rad' },
  // 40 m/s = 78 kn. Above that the boat is not racing.
  'environment.wind.speedTrue': { min: 0, max: 40, unit: 'm/s' },
};

// A tolerance on the angle limits only, so a value that is pi + 1e-9 from
// floating-point arithmetic upstream is not called garbage.
const ANGLE_EPS = 1e-6;

function limitsFor(skPath) {
  return LIMITS[skPath] || null;
}

// Returns a finite number within the channel's limits, or null. null means
// "ignore this sample", never "use zero" — zero is a speed and a wind angle
// the detector would act on.
function accept(skPath, raw) {
  const v = Number(raw);
  if (!Number.isFinite(v)) return null;
  const lim = limitsFor(skPath);
  if (!lim) return v;
  const eps = lim.unit === 'rad' ? ANGLE_EPS : 0;
  if (v < lim.min - eps || v > lim.max + eps) return null;
  return v;
}

// Counts rejects per channel so the plugin can say which instrument is
// lying instead of silently sailing on the last good value.
function createSanityCounter() {
  const rejected = Object.create(null);
  let total = 0;
  return {
    accept(skPath, raw) {
      const v = accept(skPath, raw);
      if (v === null) {
        rejected[skPath] = (rejected[skPath] || 0) + 1;
        total++;
      }
      return v;
    },
    get rejectedTotal() { return total; },
    get rejected() { return Object.assign({}, rejected); },
    // The channel with the most rejects, for a one-line status.
    worst() {
      let name = null, n = 0;
      for (const k of Object.keys(rejected)) {
        if (rejected[k] > n) { n = rejected[k]; name = k; }
      }
      return name ? { path: name, count: n } : null;
    },
    reset() {
      for (const k of Object.keys(rejected)) delete rejected[k];
      total = 0;
    },
  };
}

module.exports = { LIMITS, limitsFor, accept, createSanityCounter };
