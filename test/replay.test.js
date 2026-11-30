const assert = require('chai').assert;
const fs = require('fs');
const path = require('path');
const { replay, score, readEvents } = require('../tools/replay.js');

const PLUGIN = path.resolve(__dirname, '..', 'index.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'karukera-2026-10-03.events.jsonl.gz');
const REFERENCE = path.join(__dirname, 'fixtures', 'karukera-2026-10-03.manoeuvres.json');

// Everything here runs the shipped index.js against three manoeuvres cut from
// Karukera's own log. Before this suite existed the detector had only ever
// been exercised by its own simulation mode, which is why it could spend
// 16.6 h of 2026-08-17 reporting a manoeuvre in progress and measure every
// gybe of 2026-10-03 as one second long.

describe('replayed against the boat', () => {
  let result, ref, scored;

  before(() => {
    ref = JSON.parse(fs.readFileSync(REFERENCE, 'utf8')).manoeuvres;
    result = replay({ pluginPath: PLUGIN, events: readEvents(FIXTURE) });
    scored = score(result, ref);
  });

  it('finds the three manoeuvres the GNSS course shows, and no others', () => {
    assert.strictEqual(scored.reference, 3, 'the fixture holds three manoeuvres');
    assert.strictEqual(scored.matched, 3,
      'every manoeuvre in the reference must be detected — missed: ' +
      JSON.stringify(scored.missed.map((m) => m.kind + ' at ' + m.startSec + ' s')));
    assert.strictEqual(scored.spurious.length, 0,
      'nothing else may be reported — spurious: ' +
      JSON.stringify(scored.spurious.map((s) => s.type + ' at ' + s.tSec + ' s')));
  });

  it('calls each manoeuvre by its right name', () => {
    const kinds = result.summaries.map((s) => s.type);
    assert.deepStrictEqual(kinds, ['Tack', 'Gybe', 'Gybe']);
  });

  it('never leaves a manoeuvre open', () => {
    // The defect: MAX_MANOEUVRE_SEC was only checked on the way out through
    // the speed threshold, so a manoeuvre whose speed never came back never
    // ended. Replayed over whole days the detector sat in Recovery for
    // 16.6 h (2026-08-17), 12.2 h (2026-08-27) and 6.1 h (2026-08-16).
    for (let i = 0; i < result.states.length; i++) {
      const s = result.states[i];
      if (s.state !== 'Recovery' && s.state !== 'InTurn') continue;
      const until = i + 1 < result.states.length ? result.states[i + 1].tSec : result.endSec;
      assert.isBelow(until - s.tSec, 301,
        `${s.state} ran ${Math.round(until - s.tSec)} s from ${s.tSec} s — a manoeuvre must time out`);
    }
  });

  it('measures a gybe as a manoeuvre, not as an instant', () => {
    // With recovery defined as a fraction of a fixed downwind target, a boat
    // already sailing faster than that target had recovered before the gybe
    // finished: all five gybes of 2026-10-03 closed in 1 to 8.6 s with -0.3
    // to 1.2 m lost. Recovery is now a fraction of the speed the boat itself
    // held going in.
    const gybes = result.summaries.filter((s) => s.type === 'Gybe');
    assert.isNotEmpty(gybes);
    for (const g of gybes) {
      assert.isAbove(g.recoveryDurationSec, 5,
        `a gybe measured as ${g.recoveryDurationSec} s is the fixed-target bug`);
    }
  });

  it('keeps a recovery too long to attribute out of the leaderboard', () => {
    // One of the two gybes takes 85 s. That is as consistent with the breeze
    // easing afterwards as with a bad gybe, so it is published and excluded.
    const long = result.summaries.filter((s) => s.recoveryDurationSec > 60);
    assert.isNotEmpty(long, 'the fixture contains one 85 s recovery');
    for (const s of long) {
      assert.isFalse(s.comparable);
      assert.match(s.excludedReason, /no longer a safe reference/);
    }
  });

  it('reports a cost for the manoeuvres it does keep', () => {
    const kept = result.summaries.filter((s) => s.comparable);
    assert.isNotEmpty(kept);
    for (const s of kept) {
      assert.isAbove(s.metersLost, 0, 'a kept manoeuvre costs something');
      assert.isBelow(s.metersLost, 100, 'and not more than a boat length per second');
      assert.isAbove(s.minSpeedKnots, 0);
      assert.isBelow(s.minSpeedKnots, s.maxSpeedKnots);
    }
  });
});

describe('implausible instrument samples', () => {
  it('change nothing, however large', () => {
    // The boat's archive holds 10 speed-through-water samples outside
    // 0..20 kn, the worst 5.9e28 m/s, and 215 apparent wind angles outside
    // +-pi. None of them is caught by Number.isFinite, which was the only
    // check. Injecting the real worst offenders must leave the result
    // identical.
    const clean = readEvents(FIXTURE);
    const dirty = clean.slice();
    const at = (t) => clean.find((e) => e.t >= t).t;
    dirty.push(
      { t: at(100), p: 'navigation.speedThroughWater', v: 5.8779e28 },
      { t: at(300), p: 'navigation.speedThroughWater', v: -22.6355 },
      { t: at(995), p: 'environment.wind.angleApparent', v: 22.2184 },
      { t: at(1000), p: 'environment.wind.angleApparent', v: -15.747 },
      { t: at(1900), p: 'steering.rudderAngle', v: -7.52294 }
    );
    dirty.sort((a, b) => a.t - b.t);

    const a = replay({ pluginPath: PLUGIN, events: clean });
    const b = replay({ pluginPath: PLUGIN, events: dirty });
    assert.deepStrictEqual(
      b.summaries.map((s) => [s.type, s.metersLost, s.recoveryDurationSec]),
      a.summaries.map((s) => [s.type, s.metersLost, s.recoveryDurationSec]),
      'garbage samples must not reach the measurement'
    );
  });

  it('are counted and named in the plugin status', () => {
    const events = readEvents(FIXTURE).slice();
    events.push({ t: events[10].t, p: 'navigation.speedThroughWater', v: 5.8779e28 });
    events.sort((a, b) => a.t - b.t);
    const r = replay({ pluginPath: PLUGIN, events });
    const said = r.statuses.map((s) => s.message).join(' | ');
    assert.match(said, /implausible samples/,
      'the crew should be told an instrument is being ignored, not have to read a logfile');
    assert.match(said, /speedThroughWater/);
  });
});

describe('a wobble on a dead run', () => {
  it('is not a gybe', () => {
    // Running square, the true wind angle sits near 180 degrees and its sign
    // flips on every wave. Each flip satisfied "sign change and |TWA| > 150",
    // and 2026-09-06 came out with 34 manoeuvres where the GNSS course shows
    // 2 — 33 of the 34 matching nothing. The course has to move as well.
    const events = [];
    const push = (t, p, v) => events.push({ t: Number(t.toFixed(2)), p, v });
    for (let t = 0; t <= 600; t += 0.5) {
      // Dead downwind at 8 kn on a steady course, rolling in the swell: the
      // helm works, the wind angle crosses 180 every 12 s, the boat does not
      // turn.
      const phase = Math.sin(2 * Math.PI * t / 12);
      const twaDeg = 178 + 6 * phase;                       // crosses 180
      const twa = ((twaDeg + 180) % 360 - 180) * Math.PI / 180;
      push(t, 'navigation.speedThroughWater', 4.1 + 0.2 * phase);
      push(t, 'environment.wind.angleTrueWater', twa);
      push(t, 'environment.wind.angleApparent', twa * 0.95);
      push(t, 'steering.rudderAngle', 0.14 * phase);        // +-8 deg of helm
      push(t, 'environment.wind.speedTrue', 7.0);
      push(t, 'navigation.courseOverGroundTrue', (210 + 4 * phase) * Math.PI / 180);
      push(t, 'navigation.speedOverGround', 4.2);
    }
    const r = replay({ pluginPath: PLUGIN, events });
    assert.isEmpty(r.summaries,
      'reported ' + JSON.stringify(r.summaries.map((s) => s.type + ' ' + s.metersLost + ' m')) +
      ' for a boat that never changed course');
  });
});

describe('a boat with nothing but a GNSS', () => {
  // A J/70 with a RaceBox taped to the deck: position, speed and an IMU, no
  // wind, no log, no rudder. The same index.js runs; it measures less and
  // says so.
  const FIXTURE = path.join(__dirname, 'fixtures', 'j70-2026-10-24.events.jsonl.gz');
  const REFERENCE = path.join(__dirname, 'fixtures', 'j70-2026-10-24.manoeuvres.json');
  let result, scored;

  before(() => {
    const ref = JSON.parse(fs.readFileSync(REFERENCE, 'utf8')).manoeuvres;
    result = replay({ pluginPath: PLUGIN, events: readEvents(FIXTURE) });
    scored = score(result, ref);
  });

  it('still finds the manoeuvres', () => {
    assert.strictEqual(scored.matched, 3,
      'missed: ' + JSON.stringify(scored.missed.map((m) => m.startSec + ' s')));
    assert.strictEqual(scored.spurious.length, 0);
  });

  it('measures over the ground and says so', () => {
    for (const s of result.summaries) {
      assert.strictEqual(s.frame, 'ground');
      assert.strictEqual(s.measuredIn, 'speed over the ground');
      assert.match(s.mode, /over the ground/);
      assert.match(s.mode, /no wind/);
      assert.isAbove(s.metersLost, 0);
    }
  });

  it('leaves out what it cannot measure rather than reporting zero', () => {
    // No wind instrument, so there is no VMG, no dead zone and no overturn.
    // Publishing those as 0 would be a measurement of something that was
    // never measured.
    for (const s of result.summaries) {
      assert.notProperty(s, 'actualVmgDistanceMeters');
      assert.notProperty(s, 'theoreticalVmgDistanceMeters');
      assert.notProperty(s, 'timeInDeadZoneSec');
      assert.notProperty(s, 'maxOverturnTWA');
    }
  });

  it('names a manoeuvre from the session, or not at all', () => {
    for (const s of result.summaries) {
      if (s.type === 'Turn') {
        assert.isNull(s.namedBy, 'an unnamed turn must not claim to have been named');
      } else {
        assert.oneOf(s.type, ['Tack', 'Gybe']);
        assert.strictEqual(s.namedBy, 'session speed',
          'with no wind instrument the only thing that can name it is the session');
      }
    }
  });
});

describe('what the plugin says it can do', () => {
  const { createCapability } = require('../lib/capability.js');

  it('measures through the water when there is a log, over the ground otherwise', () => {
    const c = createCapability();
    c.saw('navigation.speedOverGround', 1000, true);
    assert.strictEqual(c.frame(1000), 'ground');
    c.saw('navigation.speedThroughWater', 1000, true);
    assert.strictEqual(c.frame(1000), 'water');
  });

  it('does not count a channel that publishes nonsense as a sensor', () => {
    // The rudder channel in this boat's archive carries 9 990 readings
    // beyond plus or minus 90 degrees. A channel can be faithful and wrong.
    const c = createCapability();
    for (let i = 0; i < 40; i++) c.saw('steering.rudderAngle', 1000, false);
    assert.isFalse(c.has('rudder', 1000));
    const d = createCapability();
    for (let i = 0; i < 40; i++) d.saw('steering.rudderAngle', 1000, i % 10 !== 0);
    assert.isTrue(d.has('rudder', 1000), 'the odd bad sample is not a broken instrument');
  });

  it('forgets a sensor that has stopped talking', () => {
    const c = createCapability();
    c.saw('navigation.speedThroughWater', 1000, true);
    assert.strictEqual(c.frame(2000), 'water');
    assert.isNull(c.frame(20000));
  });
});

describe('what the plugin calls its own state', () => {
  const { createCapability } = require('../lib/capability.js');
  const describe_ = (...paths) => {
    const c = createCapability();
    for (const p of paths) c.saw(p, 1000, true);
    return c.snapshot(1100).describe;
  };

  it('says there is nothing rather than naming one missing thing', () => {
    // A boat with nothing connected used to describe itself as "no wind",
    // which is true and useless.
    assert.strictEqual(describe_(), 'no instruments');
  });

  it('names what it has', () => {
    assert.strictEqual(
      describe_('navigation.courseOverGroundTrue', 'navigation.speedOverGround'),
      'over the ground, no wind');
    assert.strictEqual(
      describe_('navigation.courseOverGroundTrue', 'navigation.speedOverGround',
                'navigation.speedThroughWater', 'environment.wind.angleTrueWater',
                'steering.rudderAngle'),
      'through the water, wind, rudder');
  });

  it('does not claim a frame it has no speed for', () => {
    assert.strictEqual(describe_('navigation.courseOverGroundTrue'), 'course but no speed');
  });
});
