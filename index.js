const fs = require('fs');
const path = require('path');
const { createLossIntegrator, classifyLoss } = require('./lib/loss');
const { createSanityCounter } = require('./lib/sanity');
const { createCapability } = require('./lib/capability');

module.exports = function (app) {
  const plugin = {};
  let unsubscribes = [];
  let analysisInterval = null;
  let historyFilePath = '';

  plugin.id = 'signalk-tack-and-gybe';
  plugin.name = 'Tack and Gybe Analyzer';
  plugin.description = 'Detects and measures tacks and gybes, tracking metres lost, recovery time, and a persistent Top-10 leaderboard.';

  // Every duration in this plugin is measured against a MONOTONIC clock, not
  // Date.now(). The boat's Pi has no RTC: it boots on a stale clock and NTP
  // steps it once a fix arrives. On 2026-10-03 that step landed inside the
  // first manoeuvre of the day and the summary recorded a recovery of
  // 2,242,658 s — 25.95 days, exactly the size of the clock jump — along with
  // a dead-zone time to match. Wall time is kept only for the ISO timestamp
  // written into the log, where it is what the reader actually wants.
  const monoNow = () => Number(process.hrtime.bigint() / 1000000n);

  // No tack or gybe takes five minutes. Anything longer is a bug, not a manoeuvre.
  const MAX_MANOEUVRE_SEC = 300;

  // And almost none is over in five seconds. A boat back up to speed that
  // fast never left it. Eight was tried first and cost a real manoeuvre on
  // 2026-10-03, so the floor sits where it only removes the detections that
  // are over before the boat could have slowed.
  const MIN_MANOEUVRE_SEC = 5;

  // 150 ticks at 200 ms = 30 s, enough to reach back past the start of a turn
  // when picking the pre-manoeuvre baseline (see the Pending -> InTurn block).
  const BUFFER_SIZE = 150;
  let rollingHistory = [];

  let currentState = 'Straight';
  let maneuverType = 'Straight';
  let startTime = 0;
  let inTurnStartTime = 0; // gate to prevent instant InTurn→Recovery at sign-crossing
  let pendingStartTime = 0;

  // The speed the cost is measured against, in the frame the boat can
  // actually report: through the water where there is a log, over the ground
  // where there is only a GNSS. See lib/capability.js for why the two may
  // never be mixed.
  let baselineSpeedKn = 0;
  let snapshotEntryVMG = 0; // knots, only meaningful with a wind instrument
  let snapshotEntryTWA = 0; // degrees

  let minSpeedKn = 99; let maxSpeedKn = 0;
  // Every speed sample taken during the manoeuvre, with its time.
  //
  // The dip test does not use the single lowest reading: over the ground, a
  // boat surfing downwind falls into a wave trough several times a minute,
  // and one trough inside a hundred-second recovery was enough to make an
  // ordinary alteration of course look like a gybe. Nor does it use the
  // median over the turn, which includes the fast approach and is barely
  // below the entry speed. It uses the slowest five seconds: a trough lasts
  // one or two, the slow part of a tack lasts five to fifteen.
  const DIP_WINDOW_MS = 5000;
  let turnSpeeds = [];
  let minVMG = 99; let maxVMG = 0;
  let maxOverturnTWA = 0;
  let timeInDeadZone = 0;

  // What the boat is publishing, and what that lets the plugin say.
  const capability = createCapability();
  let mode = null;

  // Settled-leg speeds, for telling a tack from a gybe with no wind
  // instrument aboard.
  //
  // The obvious idea — look at how deep the speed dip is — does not work.
  // Measured against 2026-10-03, tacks dipped to 0.59 to 0.66 of the speed
  // they went in with and gybes to 0.62 to 0.75: the two overlap completely.
  // The speed going IN separates them cleanly on that day, 6.1 to 7.3 kn on
  // the beats against 9.2 to 10.0 on the runs, but those are numbers about
  // one boat in one breeze, so they are learned from the session rather than
  // configured. A manoeuvre entered below the session's median settled speed
  // was a beat.
  //
  // When the session has only one mode — a delivery, a single long leg — the
  // median means nothing and the manoeuvre is published as an unnamed Turn.
  // The cost of it is still measured; only the label is withheld.
  const SESSION_SPEED_MS = 30 * 60 * 1000;
  const SESSION_SAMPLE_MS = 5000;
  const SESSION_MIN_SAMPLES = 24;
  const SESSION_MIN_SPREAD = 0.12;   // (p75 - p25) / median
  let sessionSpeeds = [];
  let lastSessionSampleAt = 0;

  // Distance and loss integrals live in lib/loss.js — see the comment there
  // for why the reported loss is the signed deficit and not the rectified sum.
  const loss = createLossIntegrator();
  let actualVmgDistanceMeters = 0; let theoreticalVmgDistanceMeters = 0;

  // Implausible instrument samples are discarded rather than used — see
  // lib/sanity.js for what the boat's own archive contains.
  const sanity = createSanityCounter();

  // Recovery has to hold, not merely be touched. Measured against
  // 2026-10-03, the old absolute threshold closed all five gybes of the day
  // within 1 to 8.6 s, because downwind the boat was already sailing faster
  // than the configured 9 kn target before the gybe even finished. One
  // sample above the line is noise; two seconds above it is the boat.
  const RECOVERY_HOLD_MS = 2000;
  let recoveryHeldSince = 0;

  // Below this there is no manoeuvre to measure: the loss integral would be
  // referenced to a boat that was already stopped.
  //
  // 2.5 kn was tried and put back: against 2026-10-03 it removed one real
  // tack and kept the one false detection, so it cost a true positive and
  // bought nothing. The turn that should not have been published there got
  // through on its baseline and was caught by the course gate instead.
  const MIN_BASELINE_KNOTS = 1.5;

  // ── COURSE GATE ──────────────────────────────────────────────────────────
  // A tack or a gybe turns the boat. That is the one thing about a manoeuvre
  // that is not a matter of opinion, and the GNSS course is the only channel
  // on this boat that reports it without the compass or the wind instrument
  // in the path.
  //
  // Confirming on a true-wind-angle sign change alone does not work downwind.
  // On a dead run the true wind angle sits near 180 degrees and its sign
  // flips on every wave, and every flip satisfied "sign change and |TWA| >
  // 150", so the detector called it a gybe. Replayed against 2026-09-06 that
  // produced 34 manoeuvres where the GNSS course shows 11, and 33 of the 34
  // did not line up with any of them.
  //
  // So: the course must already be swinging when the manoeuvre is confirmed,
  // and the boat must have ended up somewhere else when it completes. If the
  // GNSS is not publishing, the gate opens and the old wind-only behaviour
  // stands — degraded, and said out loud in the status line.
  const COURSE_WINDOW_MS = 14000;
  const ENTRY_WINDOW_MS = 6000;    // the swing that makes a turn a candidate
  const ENTRY_COURSE_DEG = 15;
  const SETTLE_WINDOW_MS = 4000;   // the swing that says the turn is over
  const SETTLE_COURSE_DEG = 12;

  // A tack or a gybe stops the boat; an alteration of course does not.
  //
  // With a wind instrument the sign change proves the sails crossed, and
  // that is the physical event. Without one, a sustained course change is
  // all there is to go on, and a boat bearing away round a mark or dodging a
  // ship looks exactly like a gybe: replayed over 2026-10-03 with the wind
  // stripped out, the detector reported 49 manoeuvres where the GNSS course
  // shows 12.
  //
  // What separates them is the speed. Over those same detections the real
  // manoeuvres dipped to a median 0.66 of the speed they went in with, and
  // the false ones to 0.95 — they barely slowed at all. At this threshold
  // the day goes from 10 right and 39 wrong to 7 right and 4 wrong.
  const MAX_MANOEUVRE_DIP = 0.75;
  const CONFIRM_COURSE_DEG = 25;   // already turning, at confirmation
  const NET_COURSE_DEG = 40;       // actually turned, at completion
  const MIN_SOG_KNOTS = 2.5;       // GNSS course is noise below this
  const REFRACTORY_MS = 15000;     // a second manoeuvre cannot start inside this
  let lastManoeuvreEndedAt = 0;
  let courseAtStart = null;
  let baselineSOG = null;

  const wrapDeg = (d) => ((d + 180) % 360 + 360) % 360 - 180;

  function pushCourse(now, cogRad) {
    if (cogRad === null) return;
    cogHistory.push({ ts: now, deg: cogRad * 180 / Math.PI });
    const cut = now - 2 * COURSE_WINDOW_MS;
    while (cogHistory.length && cogHistory[0].ts < cut) cogHistory.shift();
  }

  // Net course change over the last `ms`, in degrees, or null without data.
  function courseChangeOver(now, ms) {
    if (cogHistory.length < 2) return null;
    const oldest = cogHistory.find((h) => now - h.ts <= ms);
    if (!oldest) return null;
    const newest = cogHistory[cogHistory.length - 1];
    if (newest.ts - oldest.ts < ms * 0.4) return null;
    return wrapDeg(newest.deg - oldest.deg);
  }

  function courseSince(from) {
    if (from === null || !cogHistory.length) return null;
    return wrapDeg(cogHistory[cogHistory.length - 1].deg - from);
  }

  // Mean direction of a set of bearings. A plain average cannot be used on a
  // compass — 359 and 1 average to 180, the opposite way.
  function meanCourse(degs) {
    let x = 0, y = 0, k = 0;
    for (const d of degs) {
      if (d === null || !Number.isFinite(d)) continue;
      x += Math.cos(d * Math.PI / 180); y += Math.sin(d * Math.PI / 180); k++;
    }
    if (!k || (x === 0 && y === 0)) return null;
    return Math.atan2(y, x) * 180 / Math.PI;
  }

  // The course the boat was holding BEFORE the manoeuvre. Confirmation
  // happens at the true-wind-angle crossing, which is the middle of the
  // turn, so measuring the net course change from there sees only the second
  // half of it: replayed against 2026-10-03 the five real gybes came out as
  // 30 to 38 degrees against a 40-degree gate and were all thrown away,
  // while the GNSS reference puts them at 61 to 70 degrees.
  function courseBefore(now) {
    const pre = cogHistory.filter(
      (h) => now - h.ts >= BASELINE_TO_MS && now - h.ts <= BASELINE_FROM_MS
    );
    return pre.length >= 3 ? meanCourse(pre.map((h) => h.deg)) : null;
  }

  // Live inputs — m/s or radians as per SignalK spec
  let currentSTW = 0;
  let currentTWA = 0;
  let currentAWA = 0;
  let currentRudder = 0;
  let currentTWS = 0;
  // Course and speed over ground, from the GNSS. The detector used to confirm
  // a manoeuvre from the wind instrument alone, and the wind instrument is
  // the least trustworthy thing on the boat. See the COURSE GATE below.
  let currentCOG = null;   // radians
  let currentSOG = null;   // m/s
  let cogHistory = [];     // { ts, deg }

  let cfg = {};

  let lastAnalysisTime = monoNow();
  let lastDataTimestamp = 0;

  // Bumped when a stored metersLost stops meaning what it used to. Version 2
  // is the signed deficit integral; version 1 and earlier reported the
  // rectified sum, which is biased high by instrument noise (lib/loss.js).
  // Mixing the two would show the crew a steady improvement that is entirely
  // an artefact of the change, which is the one thing a "are we getting
  // better" leaderboard must not do — so an older file is set aside rather
  // than merged or silently reused.
  // Version 3 keys the history by the frame the cost was measured in. A
  // metre lost through the water and a metre lost over the ground are not
  // the same quantity — over the ground a knot of current makes the same
  // manoeuvre cost differently on each board — so pooling them would turn a
  // change of instruments into an apparent change of crew.
  const DATABASE_SCHEMA_VERSION = 3;

  function defaultCategory() {
    return {
      count: 0,
      excluded: 0,
      averages: { metersLost: 0, recoveryDurationSec: 0, minSpeedKnots: 0 },
      topTen: []
    };
  }

  function defaultFrame() {
    return {
      tacks: defaultCategory(),
      gybes: defaultCategory(),
      // Manoeuvres the plugin could measure but not name, for want of a wind
      // instrument and a session with two modes in it.
      turns: defaultCategory()
    };
  }

  function defaultDatabase() {
    return {
      schemaVersion: DATABASE_SCHEMA_VERSION,
      frames: { water: defaultFrame(), ground: defaultFrame() }
    };
  }
  let performanceDatabase = defaultDatabase();

  const knotsToMS = k => Number(k) * 0.514444;
  const msToKnots = m => Number(m) * 1.943844492;
  const lerp = (a, b, t) => a + (b - a) * t;

  function safeNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeRadians(a) {
    let v = Number(a);
    if (!Number.isFinite(v)) return null;
    while (v <= -Math.PI) v += 2 * Math.PI;
    while (v > Math.PI) v -= 2 * Math.PI;
    return v;
  }

  function loadHistoryDatabase() {
    try {
      if (historyFilePath && fs.existsSync(historyFilePath)) {
        const loaded = JSON.parse(fs.readFileSync(historyFilePath, 'utf8'));
        const usable = loaded && (loaded.frames || (loaded.tacks && loaded.gybes));
        const sameSchema = usable && loaded.schemaVersion === DATABASE_SCHEMA_VERSION;

        if (sameSchema) {
          performanceDatabase = loaded;
          for (const f of Object.keys(performanceDatabase.frames)) {
            const fr = performanceDatabase.frames[f];
            if (!fr.turns) fr.turns = defaultCategory();
            for (const k of Object.keys(fr)) if (!fr[k].excluded) fr[k].excluded = 0;
          }
        } else {
          // Keep the old numbers — they are real manoeuvres, just measured
          // with the biased estimator — but out of the way, so nothing
          // compares them against the new ones.
          const archived = archiveHistoryDatabase();
          app.debug(
            `The history is kept per measurement frame now, and the old file does not say which frame its numbers were in. Previous history ${archived ? 'moved to ' + path.basename(archived) : 'left in place'}; starting fresh.`
          );
        }
      }
    } catch (e) {
      app.error('Failed to parse history database: ' + e.message);
    }
  }

  // Rename the existing history out of the way and return where it went, so a
  // schema change never silently destroys a season of manoeuvres.
  function archiveHistoryDatabase() {
    try {
      if (!historyFilePath || !fs.existsSync(historyFilePath)) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = historyFilePath.replace(/\.json$/, '') + `.archived-${stamp}.json`;
      fs.renameSync(historyFilePath, target);
      return target;
    } catch (e) {
      app.error('Failed to archive the old history database: ' + e.message);
      return null;
    }
  }

  function saveHistoryDatabase() {
    try {
      if (!historyFilePath) return;
      fs.writeFileSync(historyFilePath, JSON.stringify(performanceDatabase, null, 2), 'utf8');
    } catch (e) {
      app.error('Failed to write history database: ' + e.message);
    }
  }

  function emitDelta(skPath, value) {
    try {
      app.handleMessage(plugin.id, {
        updates: [{ values: [{ path: skPath, value: value }] }]
      });
    } catch (e) { /* non-fatal */ }
  }

  // The crew should not have to read a logfile to find out that an
  // instrument is feeding the detector values it refuses to use.
  function sanitySuffix() {
    const worst = sanity.worst();
    if (!worst) return '';
    const name = worst.path.split('.').pop();
    return ` — ignoring ${sanity.rejectedTotal} implausible samples (worst: ${name}, ${worst.count})`;
  }

  // How many of each, in the frame the boat is currently measuring in.
  function tally(frameDb) {
    const bits = [`${frameDb.tacks.count} tacks`, `${frameDb.gybes.count} gybes`];
    if (frameDb.turns.count) bits.push(`${frameDb.turns.count} unnamed turns`);
    return bits.join(', ');
  }

  function logManeuver(summary) {
    const db = performanceDatabase;
    const frameDb = db.frames[summary.frame];
    // Nothing to file it under: no speed source, so no cost was measured.
    if (!frameDb) {
      emitDelta('performance.maneuver.lastSummary', summary);
      return;
    }
    const cat = summary.type === 'Gybe' ? frameDb.gybes
              : summary.type === 'Tack' ? frameDb.tacks
              : frameDb.turns;

    // A manoeuvre measured against an unrepresentative baseline is still
    // published — the crew saw it happen — but it does not enter the averages
    // or the leaderboard, where a negative cost would take first place for
    // having found more wind rather than for being well sailed.
    if (!summary.comparable) {
      cat.excluded = (cat.excluded || 0) + 1;
      saveHistoryDatabase();
      emitDelta('performance.maneuver.lastSummary', summary);
      emitDelta('performance.maneuver.database', db);
      app.setPluginStatus(
        `${tally(frameDb)} ${summary.frame === 'water' ? 'through the water' : 'over the ground'} — last: ${summary.type} not comparable (${summary.excludedReason})${sanitySuffix()}`
      );
      return;
    }

    cat.count++;
    const n = cat.count;
    if (n === 1) {
      cat.averages = {
        metersLost: summary.metersLost,
        recoveryDurationSec: summary.recoveryDurationSec,
        minSpeedKnots: summary.minSpeedKnots
      };
    } else {
      cat.averages.metersLost =
        Number(((cat.averages.metersLost * (n - 1) + summary.metersLost) / n).toFixed(1));
      cat.averages.recoveryDurationSec =
        Number(((cat.averages.recoveryDurationSec * (n - 1) + summary.recoveryDurationSec) / n).toFixed(1));
      cat.averages.minSpeedKnots =
        Number(((cat.averages.minSpeedKnots * (n - 1) + summary.minSpeedKnots) / n).toFixed(2));
    }
    cat.topTen.push(summary);
    cat.topTen.sort((a, b) => a.metersLost - b.metersLost);
    if (cat.topTen.length > 10) cat.topTen.pop();
    saveHistoryDatabase();
    emitDelta('performance.maneuver.lastSummary', summary);
    emitDelta('performance.maneuver.database', db);
    app.setPluginStatus(
      `${tally(frameDb)} ${summary.frame === 'water' ? 'through the water' : 'over the ground'} — last: ${summary.type} ${summary.metersLost} m lost, ${summary.recoveryDurationSec} s${sanitySuffix()}`
    );
  }

  // ── Simulation ─────────────────────────────────────────────────────────────
  // When cfg.simulate is true, this replaces the SK subscription.
  // Phases drive the same currentXxx variables that runAnalysis() reads.
  //
  // Full cycle (~46s):
  //   upwind-steady (4s) → tack-entry (0.5s) → tack-turn (2.5s) →
  //   tack-recovery (9s) → bear-away (2s) → downwind-steady (5s) →
  //   gybe-entry (0.5s) → gybe-turn (2.5s) → gybe-recovery (9s) →
  //   head-up (2s) → loop
  let simPhase = 'upwind-steady';
  let simPhaseStart = 0;

  function stepSimulation(now) {
    const ms = now - simPhaseStart;
    function next(p) { simPhase = p; simPhaseStart = now; }

    switch (simPhase) {
      case 'upwind-steady':
        // Starboard tack close-hauled: TWA ≈ −38° (port side)
        currentSTW = 3.86; currentTWA = -0.663; currentAWA = -0.576; currentRudder = 0;
        if (ms > 4000) next('tack-entry');
        break;

      case 'tack-entry':
        // Helm goes hard over
        currentRudder = -0.349;
        if (ms > 500) next('tack-turn');
        break;

      case 'tack-turn': {
        // TWA sweeps −38° → +38° through irons; speed drops to ≈2.5 kn
        const t = Math.min(1, ms / 2500);
        currentTWA = lerp(-0.663, 0.663, t);
        currentAWA = lerp(-0.576, 0.576, t);
        currentSTW = lerp(3.86, 1.29, t);
        currentRudder = -0.349;
        if (ms > 2500) next('tack-recovery');
        break;
      }

      case 'tack-recovery': {
        // Boat settled on new tack, rebuilding speed to 7.5 kn
        const t = Math.min(1, ms / 9000);
        currentSTW = lerp(1.29, 3.86, t);
        currentTWA = 0.663; currentAWA = 0.576; currentRudder = 0;
        if (ms > 9000) next('bear-away');
        break;
      }

      case 'bear-away': {
        // Head down from close-hauled to running (TWA +38° → +150°)
        const t = Math.min(1, ms / 2000);
        currentTWA = lerp(0.663, 2.618, t);
        currentAWA = lerp(0.576, 2.531, t);
        currentSTW = lerp(3.86, 4.63, t);
        currentRudder = 0;
        if (ms > 2000) next('downwind-steady');
        break;
      }

      case 'downwind-steady':
        // Port gybe run: TWA ≈ +150°
        currentSTW = 4.63; currentTWA = 2.618; currentAWA = 2.531; currentRudder = 0;
        if (ms > 5000) next('gybe-entry');
        break;

      case 'gybe-entry':
        // Helm over for gybe
        currentRudder = 0.349;
        if (ms > 500) next('gybe-turn');
        break;

      case 'gybe-turn': {
        // TWA sweeps +150° → +210° (wraps to −150° at the dead run crossing)
        const t = Math.min(1, ms / 2500);
        const twaDeg = lerp(150, 210, t);
        currentTWA = normalizeRadians(twaDeg * Math.PI / 180); // handles ±180° wrap
        currentAWA = normalizeRadians(twaDeg * 0.966 * Math.PI / 180);
        currentSTW = lerp(4.63, 1.54, t);
        currentRudder = 0.349;
        if (ms > 2500) next('gybe-recovery');
        break;
      }

      case 'gybe-recovery': {
        // Settled on new gybe, rebuilding to 9 kn
        const t = Math.min(1, ms / 9000);
        currentSTW = lerp(1.54, 4.63, t);
        currentTWA = -2.618; currentAWA = -2.531; currentRudder = 0;
        if (ms > 9000) next('head-up');
        break;
      }

      case 'head-up': {
        // Head up from run back to close-hauled on starboard tack
        const t = Math.min(1, ms / 2000);
        currentTWA = lerp(-2.618, -0.663, t);
        currentAWA = lerp(-2.531, -0.576, t);
        currentSTW = lerp(4.63, 3.86, t);
        currentRudder = 0;
        if (ms > 2000) next('upwind-steady');
        break;
      }
    }
    lastDataTimestamp = now;
  }

  // Pre-manoeuvre baseline, taken when the turn is CONFIRMED rather than when
  // the rudder first moves.
  //
  // The old code snapshotted at Straight -> Pending. Pending is a cheap
  // candidate state that cancels itself after 10 s, and on 2026-10-03 it fired
  // 210 times for 10 real manoeuvres — rudder past 5 deg happens on 13% of
  // normal upwind samples. Any of those still pending when a real turn began
  // froze the baseline at a random mid-leg moment, so metersLost was measured
  // against the wrong reference. (Raising the rudder threshold is NOT the fix:
  // checked against the same log, 10 deg would have missed 4 of the 10 real
  // manoeuvres, and one tack never exceeded 3.6 deg.)
  //
  // Instead the baseline is the median of the samples from BASELINE_FROM_MS to
  // BASELINE_TO_MS before confirmation — settled water, before the turn, and a
  // median so one outlier cannot set the reference.
  const BASELINE_FROM_MS = 12000;
  const BASELINE_TO_MS = 3000;
  const median = (xs) => {
    if (!xs.length) return null;
    const v = xs.slice().sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };

  function beginManoeuvre(now) {
    let pre = rollingHistory.filter(
      (h) => now - h.ts >= BASELINE_TO_MS && now - h.ts <= BASELINE_FROM_MS
    );
    // Prefer samples where the helm was settled — but only if most of the
    // window was. Five samples out of forty-five is not "the settled part of
    // the approach", it is whatever five moments the rudder channel happened
    // to report quietly, and on a boat whose rudder channel carries 9 990
    // impossible readings that is not the same thing.
    const settled = pre.filter((h) => (h.rud === undefined ? true : h.rud < 5));
    if (settled.length >= Math.max(5, pre.length * 0.5)) pre = settled;

    if (pre.length >= 3) {
      baselineSpeedKn = median(pre.map((h) => h.spd).filter(Number.isFinite));
      snapshotEntryVMG = median(pre.map((h) => h.vmg).filter(Number.isFinite));
      snapshotEntryTWA = Math.abs(median(pre.map((h) => Math.abs(h.twa))));
    } else {
      const base = rollingHistory[0];
      if (base) {
        baselineSpeedKn = base.spd;
        snapshotEntryVMG = base.vmg;
        snapshotEntryTWA = Math.abs(base.twa);
      }
    }
    maxOverturnTWA = 0;
    timeInDeadZone = 0;
    turnSpeeds = [];
    loss.reset();
    actualVmgDistanceMeters = 0; theoreticalVmgDistanceMeters = 0;
    recoveryHeldSince = 0;

    // Was the boat sailing BEFORE the manoeuvre? Not at the moment of
    // confirmation — confirmation happens at the true-wind-angle crossing,
    // which is the slowest instant of a tack, so testing speed there threw
    // away the real manoeuvres and cut recall on 2026-10-03 from 10 of 12
    // to 4 of 12. The baseline window is the right place to ask.
    //
    // A baseline this low is a boat that was not sailing, and measuring a
    // manoeuvre against it produces a number, which is worse than producing
    // none.
    const sogs = pre.map((h) => h.sog).filter((v) => v !== null && v !== undefined);
    baselineSOG = sogs.length >= 3 ? median(sogs) : null;
    if (!Number.isFinite(baselineSpeedKn) || baselineSpeedKn < MIN_BASELINE_KNOTS) return false;
    if (baselineSOG !== null && baselineSOG < MIN_SOG_KNOTS) return false;
    return true;
  }

  // The mean speed over the slowest `ms` of a manoeuvre.
  function slowestWindow(samples, ms) {
    if (!samples.length) return 0;
    let best = Infinity;
    for (let i = 0; i < samples.length; i++) {
      let sum = 0, n = 0;
      for (let j = i; j < samples.length && samples[j].t - samples[i].t <= ms; j++) {
        sum += samples[j].kn; n++;
      }
      // Only windows that actually span the period, so the tail of the
      // manoeuvre does not win by being short.
      if (n && (samples[Math.min(samples.length - 1, i + n - 1)].t - samples[i].t >= ms * 0.6
                || samples.length < 4)) {
        best = Math.min(best, sum / n);
      }
    }
    return Number.isFinite(best) ? best : samples[0].kn;
  }

  // Tack or gybe with no wind instrument: was this manoeuvre entered slower
  // or faster than the rest of the session? See the SESSION_* constants.
  function nameFromSession(entryKn) {
    if (sessionSpeeds.length < SESSION_MIN_SAMPLES) return null;
    const v = sessionSpeeds.map((x) => x.kn).sort((a, b) => a - b);
    const at = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
    const med = at(0.5), p25 = at(0.25), p75 = at(0.75);
    if (!med || (p75 - p25) / med < SESSION_MIN_SPREAD) return null;
    return entryKn < med ? 'Tack' : 'Gybe';
  }

  // ── Analysis pipeline ───────────────────────────────────────────────────────
  function runAnalysis() {
    const now = monoNow();
    let dt = (now - lastAnalysisTime) / 1000.0;
    if (!Number.isFinite(dt) || dt <= 0) dt = 0.2;
    lastAnalysisTime = now;

    if (cfg.simulate) {
      stepSimulation(now);
      // The simulation writes the live variables directly, so the capability
      // tracker would otherwise see a boat with no instruments at all.
      for (const p of ['navigation.speedThroughWater', 'environment.wind.angleTrueWater',
                       'environment.wind.angleApparent', 'steering.rudderAngle',
                       'environment.wind.speedTrue', 'navigation.courseOverGroundTrue',
                       'navigation.speedOverGround']) {
        capability.saw(p, now, true);
      }
      currentCOG = ((currentTWA * 180 / Math.PI + 360) % 360) * Math.PI / 180;
      currentSOG = currentSTW;
    }

    pushCourse(now, currentCOG);
    mode = capability.snapshot(now);

    const sogKnots = currentSOG === null ? null : msToKnots(currentSOG);
    const stwKnots = msToKnots(currentSTW);

    // The speed the cost is measured against. Where there is a log it is the
    // speed through the water, which takes the tide out of the number; where
    // there is only a GNSS it is the speed over the ground, which does not.
    const speedMS = mode.frame === 'water' ? currentSTW
                  : mode.frame === 'ground' ? currentSOG : null;
    const speedKn = speedMS === null ? null : msToKnots(speedMS);

    const twaDeg = currentTWA * 180.0 / Math.PI;
    const awaDeg = currentAWA * 180.0 / Math.PI;
    const rudderDeg = currentRudder * 180.0 / Math.PI;
    // VMG needs a wind angle. Without one it is not zero, it is unknown.
    const liveVmgMS = mode.features.wind && speedMS !== null
      ? speedMS * Math.cos(currentTWA) : null;
    const vmgKnots = liveVmgMS === null ? null : msToKnots(liveVmgMS);
    const tack = mode.features.apparentWind ? (awaDeg < 0 ? 'port' : 'starboard') : null;

    // Emit a stale heartbeat when instruments have been quiet for > 2 s.
    //
    // And throw away what was being carried, because none of it survives the
    // gap. The rolling buffer is the pre-manoeuvre baseline: after a silence
    // it still holds readings from before it, and a manoeuvre begun on the
    // first sample back then gets measured against a boat that was sailing
    // ten minutes ago. In the test fixture that produced a manoeuvre needing
    // 95% of 11.34 kn to finish, which never came, and it ran the full
    // 300 s to the backstop. A manoeuvre interrupted by an instrument
    // dropout cannot be measured either, so it is abandoned rather than
    // published across the hole.
    if (!lastDataTimestamp || (now - lastDataTimestamp) > 2000) {
      if (currentState === 'InTurn' || currentState === 'Recovery') {
        app.debug(`abandoning ${maneuverType}: the instruments went quiet mid-manoeuvre`);
      }
      currentState = 'Straight';
      maneuverType = 'Straight';
      recoveryHeldSince = 0;
      courseAtStart = null;
      rollingHistory = [];
      cogHistory = [];
      emitDelta('performance.maneuver.state', {
        state: currentState, stale: true,
        frame: mode.frame, mode: mode.describe, can: mode.can
      });
      return;
    }

    // Maintain rolling pre-manoeuvre snapshot buffer
    if (currentState === 'Straight' || currentState === 'Pending') {
      rollingHistory.push({
        spd: speedKn === null ? null : Number(speedKn.toFixed(3)),
        stw: Number(stwKnots.toFixed(3)),
        vmg: vmgKnots === null ? null : Number(vmgKnots.toFixed(3)),
        twa: Number(twaDeg.toFixed(2)),
        rud: Math.abs(rudderDeg),
        sog: sogKnots === null ? null : Number(sogKnots.toFixed(3)),
        ts: now
      });
      if (rollingHistory.length > BUFFER_SIZE) rollingHistory.shift();
    }

    // The session's own settled speeds, sampled while the boat is going
    // straight. This is what names a manoeuvre when there is no wind
    // instrument to name it with.
    if (currentState === 'Straight' && speedKn !== null && speedKn >= MIN_BASELINE_KNOTS
        && (now - lastSessionSampleAt) >= SESSION_SAMPLE_MS) {
      lastSessionSampleAt = now;
      sessionSpeeds.push({ t: now, kn: speedKn });
      const cut = now - SESSION_SPEED_MS;
      while (sessionSpeeds.length && sessionSpeeds[0].t < cut) sessionSpeeds.shift();
    }

    // ── Entry detection ──────────────────────────────────────────────────────
    // Something is happening: either the helm has moved, where there is a
    // rudder sensor to say so, or the course has begun to swing. The rudder
    // sees it a second or two earlier, which is why it is still used where
    // it exists; the course is what every boat has.
    if (currentState === 'Straight' && mode.can.detect) {
      const helmOver = mode.features.rudder && Math.abs(rudderDeg) > cfg.entryRudderDeg;
      const swing = courseChangeOver(now, ENTRY_WINDOW_MS);
      const swinging = swing !== null && Math.abs(swing) >= ENTRY_COURSE_DEG;
      // With a wind instrument, only from a point of sail you can tack or
      // gybe from. Without one, any sustained turn is a candidate.
      const plausiblePointOfSail = !mode.features.wind
        || Math.abs(twaDeg) < 40 || Math.abs(twaDeg) > 110;
      if ((helmOver || swinging) && plausiblePointOfSail) {
        currentState = 'Pending';
        pendingStartTime = now;
      }
    }

    // ── Pending → InTurn: confirm the manoeuvre by a TWA sign change ─────────
    if (currentState === 'Pending') {
      const timeInPending = (now - pendingStartTime) / 1000.0;
      const prev = rollingHistory.length >= 2
        ? rollingHistory[rollingHistory.length - 2]
        : (rollingHistory[0] || { twa: twaDeg });
      const signChange = (prev.twa < 0 && twaDeg > 0) || (prev.twa > 0 && twaDeg < 0);

      const confirmTack = signChange && Math.abs(twaDeg) < 20;
      const confirmGybe = signChange && Math.abs(twaDeg) > 150;
      const windConfirms = confirmTack || confirmGybe;

      const turning = courseChangeOver(now, COURSE_WINDOW_MS);
      const courseConfirms = turning !== null && Math.abs(turning) >= CONFIRM_COURSE_DEG;
      const outOfRefractory = !lastManoeuvreEndedAt
        || (now - lastManoeuvreEndedAt) >= REFRACTORY_MS;

      // With both, the wind angle says WHEN — the sign change is the instant
      // the sails cross — and the course says WHETHER. With only one of them,
      // that one decides alone, and the plugin says which in its mode.
      const confirmed = (mode.features.course && mode.features.wind)
        ? (windConfirms && courseConfirms)
        : mode.features.course ? courseConfirms
        : windConfirms;

      if (confirmed && outOfRefractory) {
        const type = windConfirms
          ? (confirmTack ? 'Tack' : 'Gybe')
          : null;   // named at completion, from the session, if it can be
        if (beginManoeuvre(now)) {
          courseAtStart = courseBefore(now);
          currentState = 'InTurn';
          maneuverType = type || 'Turn';
          startTime = now;
          inTurnStartTime = now;
          minSpeedKn = speedKn === null ? 0 : speedKn;
          maxSpeedKn = speedKn === null ? 0 : speedKn;
          minVMG = vmgKnots === null ? 99 : vmgKnots;
          maxVMG = vmgKnots === null ? 0 : vmgKnots;
        } else {
          app.debug(`ignoring a turn: before it the boat was doing ${baselineSpeedKn.toFixed(2)} kn ${mode.frame === 'water' ? 'through the water' : 'over the ground'} — nothing to measure against`);
          currentState = 'Straight';
        }
      } else if (timeInPending > 10.0 && !courseConfirms) {
        // Cancel a stale candidate — but not while the boat is still
        // turning. The helm moves before the course does, so with a rudder
        // sensor Pending opens a few seconds earlier, and a fixed ten-second
        // window could then close again before the sails crossed. Measured
        // against 2026-10-03 that cost one manoeuvre of twelve: the same day
        // with the rudder channel ignored found eleven.
        currentState = 'Straight';
      }
    }

    // ── InTurn / Recovery: integrate distances, track extremes ───────────────
    if (currentState === 'InTurn' || currentState === 'Recovery') {
      // A manoeuvre that has not finished by now is not going to. Until this
      // check ran on every tick it only ran on the way out through the speed
      // threshold, so a manoeuvre whose speed never came back never ended:
      // replayed against the boat's own logs the detector sat in Recovery for
      // 16.6 h on 2026-08-17 and 12.2 h on 2026-08-27, publishing
      // "manoeuvre in progress" to the dashboard the whole time, and on
      // 2026-08-16 it reported 0 of the 7 manoeuvres the GNSS course shows.
      const elapsedSec = (now - startTime) / 1000.0;
      if (elapsedSec > MAX_MANOEUVRE_SEC) {
        app.debug(`abandoning ${maneuverType} after ${elapsedSec.toFixed(0)} s without recovering to ${(cfg.recoveryFraction * 100).toFixed(0)}% of ${baselineSpeedKn.toFixed(2)} kn`);
        currentState = 'Straight';
        maneuverType = 'Straight';
        recoveryHeldSince = 0;
        courseAtStart = null;
        lastManoeuvreEndedAt = now;
        emitDelta('performance.maneuver.state', {
          state: currentState, abandoned: true,
          frame: mode.frame, mode: mode.describe,
          speedKnots: speedKn === null ? null : Number(speedKn.toFixed(2))
        });
        return;
      }

      if (speedKn !== null) {
        minSpeedKn = Math.min(minSpeedKn, speedKn);
        maxSpeedKn = Math.max(maxSpeedKn, speedKn);
        turnSpeeds.push({ t: now, kn: speedKn });
      }

      // Everything below the line needs a wind instrument. Without one these
      // stay at zero and are left out of the summary rather than published
      // as measurements of nothing.
      if (mode.features.wind) {
        const overturn = Math.max(0, Math.abs(twaDeg) - snapshotEntryTWA);
        if (overturn > maxOverturnTWA) maxOverturnTWA = overturn;
        if (Math.abs(twaDeg) < 20) timeInDeadZone += dt;
        if (vmgKnots !== null) {
          minVMG = Math.min(minVMG, vmgKnots);
          maxVMG = Math.max(maxVMG, vmgKnots);
          actualVmgDistanceMeters += liveVmgMS * dt;
          theoreticalVmgDistanceMeters +=
            knotsToMS(snapshotEntryVMG) * Math.cos(snapshotEntryTWA * Math.PI / 180.0) * dt;
        }
      }

      if (speedMS !== null) loss.add(knotsToMS(baselineSpeedKn), speedMS, dt);

      // InTurn → Recovery: boat has passed the apex and sails are filling.
      // Gate of 500 ms prevents a false transition at the exact sign-crossing tick
      // (where |TWA| would satisfy the condition immediately).
      if (currentState === 'InTurn' && (now - inTurnStartTime) > 500) {
        if (mode.features.wind) {
          if (maneuverType === 'Tack' && Math.abs(twaDeg) > 15 && Math.abs(twaDeg) < 90) {
            // Sails filling on the new close-hauled course (past through-irons zone)
            currentState = 'Recovery';
          }
          if (maneuverType === 'Gybe' && Math.abs(twaDeg) < 170) {
            // Sails filling on the new gybe heading (past the dead-run zone)
            currentState = 'Recovery';
          }
        } else {
          // No wind instrument, so nothing can say when the sails filled.
          // The turn is over when the boat has stopped turning.
          const settling = courseChangeOver(now, SETTLE_WINDOW_MS);
          if (settling !== null && Math.abs(settling) < SETTLE_COURSE_DEG) {
            currentState = 'Recovery';
          }
        }
      }

      // Recovery → Straight: boat is back up to target speed
      if (currentState === 'Recovery') {
        // Recovered means back to the speed the boat actually had before the
        // manoeuvre, not back to a number typed into the settings. An
        // absolute target cannot be right in both 6 and 16 knots of wind, and
        // when the boat sails faster than it, every manoeuvre measures as
        // free: all five gybes on 2026-10-03 closed at 1 to 8.6 s with
        // -0.3 to 1.2 m lost, which is not what a gybe costs.
        const targetKnots = baselineSpeedKn * cfg.recoveryFraction;
        if (speedKn !== null && speedKn >= targetKnots) {
          if (!recoveryHeldSince) recoveryHeldSince = now;
        } else {
          recoveryHeldSince = 0;
        }
        if (recoveryHeldSince && (now - recoveryHeldSince) >= RECOVERY_HOLD_MS) {
          // The course gate, closing side. Without it a wobble across the
          // dead run reaches this point looking exactly like a gybe.
          const netCourse = courseSince(courseAtStart);
          if (netCourse !== null && Math.abs(netCourse) < NET_COURSE_DEG) {
            app.debug(`discarding ${maneuverType}: course changed ${netCourse.toFixed(0)} deg, less than ${NET_COURSE_DEG} — the boat did not turn`);
            currentState = 'Straight';
            maneuverType = 'Straight';
            recoveryHeldSince = 0;
            courseAtStart = null;
            return;
          }
          // The speed test, for a boat with no wind instrument to prove the
          // sails crossed.
          const turnSpeed = slowestWindow(turnSpeeds, DIP_WINDOW_MS);
          const dip = baselineSpeedKn > 0 ? turnSpeed / baselineSpeedKn : null;
          if (!mode.features.wind && dip !== null && dip > MAX_MANOEUVRE_DIP) {
            app.debug(`discarding a turn: speed only fell to ${(100 * dip).toFixed(0)}% of ${baselineSpeedKn.toFixed(2)} kn, so the boat altered course rather than tacked or gybed`);
            currentState = 'Straight';
            maneuverType = 'Straight';
            recoveryHeldSince = 0;
            courseAtStart = null;
            lastManoeuvreEndedAt = now;
            return;
          }

          const metersLost = Number(loss.metersLost.toFixed(1));
          // Backstop. A manoeuvre lasting more than MAX_MANOEUVRE_SEC is not a
          // manoeuvre; publishing it poisons the averages and the leaderboard.
          const durationSec = Number(((now - startTime) / 1000.0).toFixed(1));
          const verdict = classifyLoss(metersLost, durationSec);
          if (!Number.isFinite(durationSec) || durationSec < MIN_MANOEUVRE_SEC || durationSec > MAX_MANOEUVRE_SEC) {
            app.debug(`discarding ${maneuverType}: ${durationSec} s is not a manoeuvre`);
            currentState = 'Straight';
            maneuverType = 'Straight';
            return;
          }
          // Name it, if it has not been named already. With a wind
          // instrument it was named the moment the sails crossed; without
          // one the session's own speeds decide, and if they cannot, it is
          // published as a Turn rather than guessed at.
          let namedBy = mode.features.wind ? 'wind' : null;
          if (maneuverType === 'Turn') {
            const guess = nameFromSession(baselineSpeedKn);
            if (guess) { maneuverType = guess; namedBy = 'session speed'; }
          }

          const summary = {
            type: maneuverType,
            timestamp: new Date().toISOString(),
            frame: mode.frame,
            measuredIn: mode.frame === 'water' ? 'speed through the water' : 'speed over the ground',
            namedBy,
            mode: mode.describe,
            metersLost,
            metersLostRectified: Number(loss.metersLostRectified.toFixed(1)),
            comparable: verdict.comparable,
            excludedReason: verdict.reason,
            recoveryDurationSec: durationSec,
            entrySpeedKnots: Number(baselineSpeedKn.toFixed(2)),
            turnSpeedKnots: Number(turnSpeed.toFixed(2)),
            minSpeedKnots: Number(minSpeedKn.toFixed(2)),
            maxSpeedKnots: Number(maxSpeedKn.toFixed(2)),
            courseChangeDeg: netCourse === null ? null : Number(netCourse.toFixed(0)),
            actualDistanceMeters: Number(loss.actualDistanceMeters.toFixed(2)),
            theoreticalDistanceMeters: Number(loss.theoreticalDistanceMeters.toFixed(2))
          };
          // Only what the instruments aboard can actually support.
          if (mode.features.wind) {
            summary.maxOverturnTWA = Number(maxOverturnTWA.toFixed(1));
            summary.timeInDeadZoneSec = Number(timeInDeadZone.toFixed(2));
            summary.actualVmgDistanceMeters = Number(actualVmgDistanceMeters.toFixed(2));
            summary.theoreticalVmgDistanceMeters = Number(theoreticalVmgDistanceMeters.toFixed(2));
          }
          logManeuver(summary);
          currentState = 'Straight';
          maneuverType = 'Straight';
          recoveryHeldSince = 0;
          courseAtStart = null;
          lastManoeuvreEndedAt = now;
        }
      }
    }

    // COG: in sim assume wind FROM 180° (south), so COG = (TWA_deg + 360) % 360.
    // In real mode, COG comes from instruments via navigation.courseOverGroundTrue.
    const cogDeg = cfg.simulate
      ? ((twaDeg + 360) % 360)
      : (currentCOG === null ? null : (currentCOG * 180 / Math.PI + 360) % 360);

    emitDelta('performance.maneuver.state', {
      state: currentState,
      // What the boat can measure right now, and what it therefore cannot.
      // A dashboard that does not say this shows a dash where a number
      // should be and leaves the reader to guess whether the instrument is
      // broken or simply absent.
      frame: mode.frame,
      mode: mode.describe,
      can: mode.can,
      stwKnots: mode.features.course || currentSTW ? Number(stwKnots.toFixed(3)) : null,
      speedKnots: speedKn === null ? null : Number(speedKn.toFixed(2)),
      twaDeg: mode.features.wind ? Number(twaDeg.toFixed(2)) : null,
      awaDeg: mode.features.apparentWind ? Number(awaDeg.toFixed(2)) : null,
      rudderDeg: mode.features.rudder ? Number(rudderDeg.toFixed(1)) : null,
      cogDeg: cogDeg !== null ? Number(cogDeg.toFixed(1)) : null,
      sogKnots: sogKnots === null ? null : Number(sogKnots.toFixed(2)),
      courseChangeDeg: (() => {
        const c = courseChangeOver(now, COURSE_WINDOW_MS);
        return c === null ? null : Number(c.toFixed(0));
      })(),
      tack,
      vmgKnots: vmgKnots === null ? null : Number(vmgKnots.toFixed(3)),
      // Same key the dashboard has always read, now carrying the unbiased
      // integral; the rectified sum rides alongside so the two stay visible.
      metersLostAccum: Number(loss.metersLost.toFixed(2)),
      metersLostRectifiedAccum: Number(loss.metersLostRectified.toFixed(2))
    });
  }

  // ── Plugin lifecycle ────────────────────────────────────────────────────────
  plugin.start = function (startOptions) {
    const options = startOptions || {};
    const configDir = (app.getDataDirPath && app.getDataDirPath()) || '.';
    historyFilePath = path.join(configDir, 'tack-history.json');
    loadHistoryDatabase();

    cfg = {
      recoveryFraction: (options.recoveryThreshold || 95) / 100,
      entryRudderDeg: options.entryRudderDeg || 5,
      simulate: options.simulate === true,
    };

    if (cfg.simulate) {
      simPhase = 'upwind-steady';
      simPhaseStart = monoNow();
      app.setPluginStatus('SIMULATION mode — watch the dashboard for tacks and gybes');
    } else {
      app.setPluginStatus('Running — listening for instruments');
      const localSub = {
        context: 'vessels.self',
        subscribe: [
          { path: 'navigation.speedThroughWater', period: 100 },
          { path: 'environment.wind.angleTrueWater', period: 100 },
          { path: 'environment.wind.angleApparent', period: 100 },
          { path: 'steering.rudderAngle', period: 100 },
          { path: 'environment.wind.speedTrue', period: 500 },
          { path: 'navigation.courseOverGroundTrue', period: 200 },
          { path: 'navigation.speedOverGround', period: 200 }
        ]
      };
      try {
        app.subscriptionmanager.subscribe(
          localSub,
          unsubscribes,
          err => app.error('Instrumentation binding error: ' + err),
          delta => {
            if (!delta || !delta.updates) return;
            delta.updates.forEach(update => {
              if (!update.values) return;
              update.values.forEach(kv => {
                // sanity.accept returns null for a sample outside what the
                // channel can physically report, and the sample is then
                // dropped: the previous good value stands. The angle
                // normaliser used to be applied first, which quietly turned
                // an out-of-range apparent wind angle into a believable one
                // — and a believable one can manufacture the sign change
                // that confirms a manoeuvre.
                const v = sanity.accept(kv.path, kv.value);
                // Every sample is reported to the capability tracker,
                // believable or not: a channel that publishes faithfully and
                // wrongly is not a working sensor.
                capability.saw(kv.path, monoNow(), v !== null);
                if (v === null) return;
                switch (kv.path) {
                  case 'navigation.speedThroughWater':
                    currentSTW = v; lastDataTimestamp = monoNow(); break;
                  case 'environment.wind.angleTrueWater':
                    currentTWA = v; lastDataTimestamp = monoNow(); break;
                  case 'environment.wind.angleApparent':
                    currentAWA = v; lastDataTimestamp = monoNow(); break;
                  case 'steering.rudderAngle':
                    currentRudder = v; lastDataTimestamp = monoNow(); break;
                  case 'environment.wind.speedTrue':
                    currentTWS = v; lastDataTimestamp = monoNow(); break;
                  case 'navigation.courseOverGroundTrue':
                    currentCOG = v; lastDataTimestamp = monoNow(); break;
                  case 'navigation.speedOverGround':
                    currentSOG = v; lastDataTimestamp = monoNow(); break;
                }
              });
            });
          }
        );
      } catch (e) {
        app.error('Failed to subscribe to instrument feeds: ' + e.message);
      }
    }

    cogHistory = [];
    currentCOG = null; currentSOG = null;
    courseAtStart = null; lastManoeuvreEndedAt = 0;
    capability.reset(); mode = null;
    sessionSpeeds = []; lastSessionSampleAt = 0;

    if (analysisInterval) clearInterval(analysisInterval);
    lastAnalysisTime = monoNow();
    analysisInterval = setInterval(() => {
      try { runAnalysis(); } catch (e) { app.error('Analysis loop error: ' + e.message); }
    }, 200);
  };

  plugin.stop = function () {
    try {
      unsubscribes.forEach(u => { try { u(); } catch (e) {} });
      unsubscribes = [];
      if (analysisInterval) { clearInterval(analysisInterval); analysisInterval = null; }
      saveHistoryDatabase();
      app.setPluginStatus('Stopped');
    } catch (e) {
      app.error('Error while stopping plugin: ' + e.message);
    }
  };

  plugin.schema = {
    type: 'object',
    properties: {
      entryRudderDeg: {
        type: 'number',
        title: 'Manoeuvre candidate rudder angle (degrees)',
        description: 'Rudder deflection that puts the detector into its Pending candidate state. Pending is cheap and cancels itself after 10 s, and the manoeuvre is only confirmed by a TWA sign change, so this is deliberately loose — measured against a real sail, raising it to 10 deg would have missed 4 of 10 genuine manoeuvres while one tack never exceeded 3.6 deg. Lower it only if the state channel is too noisy for you.',
        default: 5
      },
      recoveryThreshold: {
        type: 'number',
        title: 'Recovered at (% of pre-manoeuvre speed)',
        description: 'The manoeuvre is complete when boatspeed has been back at this fraction of the speed the boat held before the manoeuvre for two seconds. It is a fraction of the boat\'s own speed, not of a fixed target: a fixed target cannot be right in both 6 and 16 knots, and whenever the boat sails faster than it every manoeuvre measures as free. Default 95.',
        default: 95
      },
      simulate: {
        type: 'boolean',
        title: 'Simulation mode',
        description: 'Play back a synthetic tack + gybe sequence (~46 s loop) for testing the dashboard without real instruments. Disable before sailing.',
        default: false
      }
    }
  };

  return plugin;
};
