#!/usr/bin/env node
// Turn a RaceBox track export into a replay stream.
//
// A RaceBox gives position, speed and an IMU, and nothing else: no wind, no
// speed through the water, no rudder. It is the thinnest sensor set the
// plugin is meant to run on, and a J/70 with one taped to the deck is the
// case the capability tiers exist for.
//
// There is no course column either, so course over ground is derived from
// the positions over a one-second window. Differencing consecutive fixes at
// 21 Hz gives a course that is almost pure noise; a second of travel at
// racing speed is three or four metres, which is long enough against the
// metre-level scatter of the fix.
//
// usage: node tools/racebox-to-events.js <track.csv> [outputHz] > events.jsonl
'use strict';
const fs = require('fs');

const R = 6371000;
const toRad = (d) => d * Math.PI / 180;

function bearing(a, b) {
  const φ1 = toRad(a.lat), φ2 = toRad(b.lat), Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return Math.atan2(y, x);                       // radians, -pi..pi
}

function distance(a, b) {
  const φ1 = toRad(a.lat), φ2 = toRad(b.lat);
  const dφ = φ2 - φ1, dλ = toRad(b.lon - a.lon);
  const h = Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function read(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const head = lines[0].split(',').map((h) => h.trim());
  const col = Object.fromEntries(head.map((h, i) => [h, i]));
  const need = ['Time', 'Latitude', 'Longitude'];
  for (const n of need) if (col[n] === undefined) throw new Error(`missing column ${n}`);
  const speedCol = col.speed_kn !== undefined ? 'speed_kn' : 'Speed';
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(',');
    if (f.length < head.length) continue;
    const t = Date.parse(f[col.Time]);
    const lat = Number(f[col.Latitude]), lon = Number(f[col.Longitude]);
    let kn = Number(f[col[speedCol]]);
    // RaceBox exports speed in km/h unless a speed_kn column was added.
    if (speedCol === 'Speed') kn /= 1.852;
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({ t, lat, lon, kn: Number.isFinite(kn) ? kn : null });
  }
  return out;
}

function main() {
  const file = process.argv[2];
  const hz = Number(process.argv[3] || 5);
  if (!file) { console.error('usage: node tools/racebox-to-events.js <track.csv> [hz]'); process.exit(2); }
  const rows = read(file);
  if (rows.length < 10) { console.error('not enough rows'); process.exit(1); }

  const t0 = rows[0].t;
  const stepMs = 1000 / hz;
  const COURSE_MS = 1000;
  let next = t0;
  let j = 0;
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].t < next) continue;
    next = rows[i].t + stepMs;
    // the fix roughly COURSE_MS before this one
    while (j < i && rows[i].t - rows[j].t > COURSE_MS) j++;
    const from = rows[Math.max(0, j - 1)];
    const to = rows[i];
    if (distance(from, to) < 1.0) continue;      // too little travel to bear
    const t = Number(((to.t - t0) / 1000).toFixed(3));
    out.push({ t, p: 'navigation.courseOverGroundTrue', v: Number(bearing(from, to).toFixed(6)) });
    if (to.kn !== null) {
      out.push({ t, p: 'navigation.speedOverGround', v: Number((to.kn / 1.943844492).toFixed(4)) });
    }
  }
  for (const e of out) process.stdout.write(JSON.stringify(e) + '\n');
  console.error(`${rows.length} fixes over ${((rows[rows.length-1].t - t0)/3600000).toFixed(2)} h → ${out.length} events at ${hz} Hz`);
}

main();
