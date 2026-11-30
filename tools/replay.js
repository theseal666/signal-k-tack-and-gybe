'use strict';
// Run the detector against recorded boat data.
//
// The plugin is written for a live Signal K server: a monotonic clock, a
// 200 ms interval, and inputs arriving through the subscription manager. All
// three are replaced here, so what runs is the shipped index.js, unmodified
// — only time and the feed are faked. That is the whole point: a detector
// that is only ever tested against its own simulation mode will pass against
// its own assumptions, which is how the bugs in CHANGELOG 0.4.0 survived a
// season.
//
// As a library:   replay({ pluginPath, events, options })
// As a CLI:       node tools/replay.js <plugin> <events.jsonl[.gz]> [truth.json]
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const TICK_MS = 200;

function readEvents(file) {
  const buf = fs.readFileSync(file);
  const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function replay({ pluginPath, events, options = {}, tickMs = TICK_MS }) {
  let fakeMs = 0;
  const realHrtime = process.hrtime.bigint;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;

  process.hrtime.bigint = () => BigInt(Math.round(fakeMs)) * 1000000n;
  let tickFn = null;
  global.setInterval = (fn) => { tickFn = fn; return { __fake: true }; };
  global.clearInterval = (h) => { if (!h || !h.__fake) return realClearInterval(h); tickFn = null; };

  const states = [];
  const summaries = [];
  const statuses = [];
  const log = [];
  let lastState = null;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-replay-'));

  const app = {
    debug: (m) => log.push(`[${(fakeMs / 1000).toFixed(1)}] ${m}`),
    error: (m) => log.push(`[${(fakeMs / 1000).toFixed(1)}] ERROR ${m}`),
    setPluginStatus: (m) => statuses.push({ tSec: fakeMs / 1000, message: m }),
    getDataDirPath: () => dataDir,
    handleMessage: (id, delta) => {
      for (const u of delta.updates || []) {
        for (const kv of u.values || []) {
          if (kv.path === 'performance.maneuver.state') {
            if (kv.value.state !== lastState) {
              states.push({ tSec: fakeMs / 1000, state: kv.value.state });
              lastState = kv.value.state;
            }
          } else if (kv.path === 'performance.maneuver.lastSummary') {
            summaries.push(Object.assign({ tSec: fakeMs / 1000 }, kv.value));
          }
        }
      }
    },
    subscriptionmanager: {
      subscribe: (sub, unsubs, errCb, deltaCb) => { app.__feed = deltaCb; }
    }
  };

  let plugin;
  try {
    delete require.cache[require.resolve(pluginPath)];
    plugin = require(pluginPath)(app);
    plugin.start(Object.assign({ recoveryThreshold: 95, entryRudderDeg: 5, simulate: false }, options));
    if (!tickFn) throw new Error('the plugin never started its analysis interval');
    if (!app.__feed) throw new Error('the plugin never subscribed to anything');

    let nextTick = 0;
    const runTicksUpTo = (ms) => {
      while (nextTick <= ms) {
        fakeMs = nextTick;
        tickFn();
        nextTick += tickMs;
      }
    };
    for (const e of events) {
      const ms = e.t * 1000;
      runTicksUpTo(ms);
      fakeMs = ms;
      app.__feed({ updates: [{ values: [{ path: e.p, value: e.v }] }] });
    }
    if (events.length) runTicksUpTo(events[events.length - 1].t * 1000);
    plugin.stop();
  } finally {
    process.hrtime.bigint = realHrtime;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const endSec = events.length ? events[events.length - 1].t : 0;
  const timeIn = {};
  let longest = { state: null, sec: 0 };
  for (let i = 0; i < states.length; i++) {
    const t1 = i + 1 < states.length ? states[i + 1].tSec : endSec;
    const d = t1 - states[i].tSec;
    timeIn[states[i].state] = (timeIn[states[i].state] || 0) + d;
    if (d > longest.sec) longest = { state: states[i].state, sec: Number(d.toFixed(0)) };
  }
  const total = Object.values(timeIn).reduce((a, b) => a + b, 0) || 1;
  const stateShare = Object.fromEntries(Object.entries(timeIn)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => [k, Number((100 * v / total).toFixed(1))]));

  return { endSec, states, summaries, statuses, log, timeIn, stateShare, longestSingleState: longest };
}

// Pair each detection with the nearest unclaimed reference manoeuvre. The
// detector reports at the END of recovery, which is well after the turn, so
// the window is generous.
function score(result, reference, windowSec = 90) {
  const refs = reference.map((m) => Object.assign({}, m, { matchedAtSec: null }));
  const claimed = new Set();
  for (const s of result.summaries) {
    let best = null, bestD = Infinity;
    for (const r of refs) {
      if (r.matchedAtSec !== null) continue;
      const d = Math.abs(s.tSec - r.endSec);
      if (d < bestD) { bestD = d; best = r; }
    }
    if (best && bestD <= windowSec) { best.matchedAtSec = Number(s.tSec.toFixed(1)); claimed.add(s); }
  }
  const matched = refs.filter((r) => r.matchedAtSec !== null);
  return {
    reference: refs.length,
    detected: result.summaries.length,
    matched: matched.length,
    missed: refs.filter((r) => r.matchedAtSec === null),
    spurious: result.summaries.filter((s) => !claimed.has(s)),
    recall: refs.length ? matched.length / refs.length : null,
    precision: result.summaries.length ? matched.length / result.summaries.length : null,
  };
}

module.exports = { replay, score, readEvents };

if (require.main === module) {
  const [pluginPath, eventsPath, truthPath] = process.argv.slice(2);
  if (!pluginPath || !eventsPath) {
    console.error('usage: node tools/replay.js <plugin.js> <events.jsonl[.gz]> [reference.json]');
    process.exit(2);
  }
  const result = replay({ pluginPath: path.resolve(pluginPath), events: readEvents(eventsPath) });
  const out = {
    spanHours: Number((result.endSec / 3600).toFixed(2)),
    detected: result.summaries.length,
    stateShare: result.stateShare,
    longestSingleState: result.longestSingleState,
    summaries: result.summaries,
    log: result.log.slice(-20),
  };
  if (truthPath) {
    const t = JSON.parse(fs.readFileSync(truthPath, 'utf8'));
    Object.assign(out, score(result, t.manoeuvres || t));
  }
  console.log(JSON.stringify(out, null, 1));
}
