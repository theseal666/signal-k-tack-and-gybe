# signalk-tack-and-gybe

A Signal K server plugin that detects, measures, and archives every tack and gybe while sailing.

**Answers:**
- How many metres did this manoeuvre cost?
- How long was recovery?
- Is the crew getting better over time?

## Features

- State machine: `Straight → Pending → InTurn → Recovery → Straight`
- Separate tack and gybe leaderboards (Top 10 by fewest metres lost each)
- Separate running averages for tacks and gybes
- dt-aware distance/VMG integration for accurate metre-loss calculation
- Helm overturn angle and dead-zone time tracked per manoeuvre
- Built-in simulation mode for testing without live instruments
- Persistent history across restarts (`tack-history.json` in SK data dir)
- Live dashboard served at `http://<signalk-host>/plugins/signalk-tack-and-gybe/`

## Install

**From the Signal K AppStore / admin UI (recommended):**
Search for `signalk-tack-and-gybe` and click Install.

**Or directly from GitHub (Pi install):**
```bash
cd ~/.signalk
npm install https://github.com/theseal666/signal-k-tack-and-gybe.git
# then restart Signal K
```

## Configuration

| Option | Default | Description |
|---|---|---|
| `recoveryThreshold` | 95 | % of the speed the boat held **before** the manoeuvre that counts as recovered, sustained for 2 s. |
| `entryRudderDeg` | 5 | Rudder deflection that opens the candidate state. Deliberately loose. |
| `simulate` | false | Play back a synthetic 46 s tack+gybe loop. Disable before sailing. |

`upwindTargetKnots` and `downwindTargetKnots` are gone. Recovery is measured
against the boat's own pre-manoeuvre speed, not against a number typed into
the settings — see [Recovery](#recovery) for why. Old settings files are
harmless; the keys are simply ignored.

## What it needs, and what it does without it

The plugin uses the sensors the boat has. It discovers which paths are
actually publishing — not which are configured — and runs at the best level
those support, saying in its status line and on the dashboard which level that
is.

Two things are decided, and they are not the same.

**The frame** is the reference the cost is measured in: speed through the
water where there is a log, speed over the ground where there is only a GNSS.
These are different quantities. Over the ground, a knot of current makes the
same manoeuvre cost differently on each board, so what gets measured is the
tide rather than the crew. A metre lost in one frame is therefore never
compared with a metre lost in the other, and the stored history is keyed by
it.

**The features** are what else can be said:

| Sensor | What it adds | Without it |
|---|---|---|
| GNSS course and speed | finds the manoeuvre, times it, measures the distance lost over the ground | nothing is detected at all |
| speed through the water | measures the cost through the water, which takes the tide out of the number | the cost is measured over the ground |
| true wind angle | names the manoeuvre at the instant the sails cross; VMG lost, time in the dead zone, overturn | named from the session's own speeds, or published as an unnamed `Turn` |
| rudder angle | sees the manoeuvre start a second or two before the course moves | detection starts when the course starts to swing |

A channel counts as present only if it has delivered a plausible sample
recently. A channel that publishes faithfully and wrongly is not a working
sensor: the rudder on the boat this was written for carries 9 990 readings
beyond ±90°, and above half rejects a channel is ignored entirely.

### Naming a manoeuvre with no wind instrument

The obvious idea — look at how deep the speed dip is — does not work. Measured
against 2026-10-03, tacks dipped to 0.59–0.66 of the speed they went in with
and gybes to 0.62–0.75. The two overlap completely.

The speed going *in* separates them cleanly, 6.1–7.3 kn on the beats against
9.2–10.0 on the runs, but those are numbers about one boat in one breeze. So
it is learned from the session: a manoeuvre entered below the session's median
settled speed was a beat. When the session has only one mode — a delivery, a
single long leg — the median means nothing and the manoeuvre is published as
an unnamed `Turn`. The cost is still measured; only the label is withheld.

On a J/70 with nothing but a RaceBox this named 22 of 26 manoeuvres, and the
split is clean: the tacks were entered at 4.8–6.0 kn and the gybes at
6.0–8.1 kn.

### Telling a manoeuvre from an alteration of course

With a wind instrument, the sign change proves the sails crossed, and that is
the physical event. Without one, a sustained course change is all there is, and
a boat bearing away round a mark or dodging a ship looks exactly like a gybe:
replayed over 2026-10-03 with the wind stripped out, the detector reported 49
manoeuvres where the GNSS course shows 12.

What separates them is that a tack or a gybe stops the boat. Over those same
detections the real manoeuvres fell to a median 0.66 of the speed they went in
with, and the false ones to 0.95 — they barely slowed. The test is the mean
speed over the slowest five seconds, not the single lowest reading: over the
ground a boat surfing downwind falls into a wave trough several times a
minute, and one trough inside a hundred-second recovery was enough to make an
alteration of course look like a gybe.

## Signal K paths subscribed (input)

| Path | Unit |
|---|---|
| `navigation.speedThroughWater` | m/s |
| `environment.wind.angleTrueWater` | rad |
| `environment.wind.angleApparent` | rad |
| `steering.rudderAngle` | rad |
| `environment.wind.speedTrue` | m/s |
| `navigation.courseOverGroundTrue` | rad |
| `navigation.speedOverGround` | m/s |

None of them is required. Every sample is checked against what the channel can
physically report before it is used; see [Instrument sanity](#instrument-sanity).

## Signal K paths emitted (output)

| Path | Type | Description |
|---|---|---|
| `performance.maneuver.state` | object | Live telemetry at 5 Hz — state, STW, SOG, TWA, AWA, VMG, rudder angle, COG, course change over the last 14 s, metres lost so far |
| `performance.maneuver.lastSummary` | object | Full summary when a manoeuvre closes |
| `performance.maneuver.database` | object | Persistent tack + gybe averages and leaderboards |

### `performance.maneuver.state` object

```json
{
  "state": "Recovery",
  "stwKnots": 6.12,
  "twaDeg": 41.2,
  "awaDeg": 34.8,
  "rudderDeg": -12.5,
  "cogDeg": 221.2,
  "tack": "port",
  "vmgKnots": 4.61,
  "metersLostAccum": 18.4
}
```

`cogDeg` is only populated in simulation mode (derived from TWA assuming wind from south). In real mode the COG chart line stays blank until a heading/COG instrument source (e.g. H5000 via WebSocket) is wired into SignalK.

### `performance.maneuver.lastSummary` object

```json
{
  "type": "Tack",
  "timestamp": "2026-07-11T07:14:33.000Z",
  "metersLost": 14.2,
  "metersLostRectified": 14.8,
  "comparable": true,
  "excludedReason": null,
  "recoveryDurationSec": 11.4,
  "minStwKnots": 2.84,
  "maxStwKnots": 7.51,
  "maxOverturnTWA": 3.1,
  "timeInDeadZoneSec": 1.24,
  "actualDistanceMeters": 41.2,
  "theoreticalDistanceMeters": 55.4,
  "actualVmgDistanceMeters": 30.1,
  "theoreticalVmgDistanceMeters": 38.8
}
```

### `performance.maneuver.database` object

```json
{
  "schemaVersion": 2,
  "tacks": {
    "count": 12,
    "excluded": 1,
    "averages": { "metersLost": 16.3, "recoveryDurationSec": 10.8, "minStwKnots": 2.91 },
    "topTen": [ ... ]
  },
  "gybes": {
    "count": 7,
    "averages": { "metersLost": 22.1, "recoveryDurationSec": 13.2, "minStwKnots": 1.87 },
    "topTen": [ ... ]
  }
}
```

## How metres lost is measured

Two integrals run over every manoeuvre, from the same samples and the same
timestep:

```
metersLost          = ∫ (baseline − STW) dt
metersLostRectified = ∫ max(0, baseline − STW) dt
```

`metersLost` is the reported figure. `metersLostRectified` is what this plugin
reported up to and including 0.2.0, and it is biased: throwing away every
sample where the boat is above its baseline means zero-mean noise on the speed
input no longer cancels, so only its positive excursions are counted. For
sinusoidal noise of amplitude *a* the mean of the positive part is *a*/π, which
for a paddle wheel doing an ordinary ±0.3 kn in a sea adds about 0.3 m over a
six-second recovery tail, and ±0.5 kn about 0.5 m. Small against a 14 m
manoeuvre, but always in the same direction and proportional to how noisy the
instrument was rather than to how the boat was steered. It bites hardest in the
recovery tail, where the real deficit is near zero and the noise is all that is
left — which is the part of the manoeuvre the recovery metric is reading.

The bias could not be escaped by taking the larger of the two, which is what
the code did. Since `max(0, x) ≥ x` pointwise, the rectified sum is greater
than or equal to the signed integral for every manoeuvre ever recorded, so
`max(metersLostRectified, metersLost)` always returned the biased one and the
unbiased value was unreachable. Both are now reported, so the difference stays
visible.

### Negative costs and the leaderboard

The signed integral can come out negative: a lull before the turn and more wind
after it leaves the recovery faster than the baseline it is measured against. A
tack is never free, so that means the baseline did not describe the conditions,
not that the manoeuvre was good. Those manoeuvres are published as usual with
`comparable: false` and a reason, and they are counted in the category's
`excluded` tally — but they are kept out of the averages and the Top-10, where
a negative cost would otherwise take first place for having found more wind.

### Your existing history

`metersLost` changed meaning, so old and new entries are not comparable, and
mixing them would show a steady improvement that is purely an artefact of this
change. That is the one thing a "is the crew getting better" leaderboard must
not do. On first start with an older file the plugin renames it to
`tack-history.archived-<timestamp>.json` beside the original and starts a fresh
database at `schemaVersion: 2`. Nothing is deleted; the old season is still on
disk if you want to look at it.

## Dashboard

The plugin serves a live dashboard at:

```
http://<signalk-host>/plugins/signalk-tack-and-gybe/
```

**Left panel** — the apparent wind needle, and the live numbers: speed through
the water, VMG, speed over ground, true and apparent wind angle, rudder,
course, how far the boat has turned in the last 14 s, which tack, metres lost
so far.

**Centre panel** — two minutes of history on a real time axis, in three panes:
speed, wind angle and helm, and course. Each pane scales itself to its data, so
a 75° tack is a step across the pane rather than a two-pixel wiggle. The course
pane is drawn relative to where the boat points now and unwrapped, so a
manoeuvre is a clean step instead of a line falling off one edge; the tick
labels are still real bearings. Manoeuvres are shaded.

**Right panel** — the last manoeuvre, with a banner when it has been kept out of
the leaderboard and why; the unbiased cost alongside the old rectified one;
counts of kept and set-aside manoeuvres; and the two leaderboards.

The page loads no external scripts. It used to pull Chart.js and an annotation
plugin from a CDN, which meant that offshore — where this is wanted most — it
drew an empty box. The strip chart is about ninety lines of canvas.

It also reconnects. Signal K on this boat restarted 22 times in one day in
October, every one an out-of-memory abort; the old page printed `WS: closed`
and stayed dead for the rest of the race.

## Detection logic

### Tack

| Phase | Trigger |
|---|---|
| Pending | `\|TWA\| < 40°` AND rudder > `entryRudderDeg` |
| InTurn | TWA sign-changes AND `\|TWA\| < 20°` at crossing **AND the course gate is open** |
| Recovery | `\|TWA\| > 15°` AND `< 90°` after 500 ms gate |
| Done | STW back at `recoveryThreshold` % of the pre-manoeuvre speed for 2 s, **and** the course has changed by ≥ 40° |

### Gybe

| Phase | Trigger |
|---|---|
| Pending | `\|TWA\| > 110°` AND rudder > `entryRudderDeg` |
| InTurn | TWA sign-changes AND `\|TWA\| > 150°` at crossing **AND the course gate is open** |
| Recovery | `\|TWA\| < 170°` after 500 ms gate |
| Done | as for a tack |

A manoeuvre that has not completed within 300 s is abandoned and published as
nothing. It used to run forever: the duration backstop was only checked on the
way out through the speed threshold, so a manoeuvre whose speed never came
back never ended.

### The course gate

A tack or a gybe turns the boat. That is the one part of a manoeuvre that is
not a matter of opinion, and the GNSS course is the only channel on this boat
that reports it with neither the compass nor the wind instrument in the path.

So the detector asks two things of the course, in addition to the wind angle:

* **at confirmation** — the course must already have swung ≥ 25° inside the
  last 14 s, so the boat is demonstrably turning;
* **at completion** — the course the boat holds afterwards must differ by
  ≥ 40° from the course it held *before* the manoeuvre. Not from the course at
  confirmation: confirmation happens at the wind-angle crossing, which is the
  middle of the turn.

Without it, running square the true wind angle sits near 180° and its sign
flips on every wave; each flip satisfied "sign change and `|TWA| > 150`". On
2026-09-06 that produced 34 manoeuvres where the GNSS course shows 2.

If no course is being published the gate opens and the old wind-only behaviour
stands.

### Recovery

Recovered means back at the speed the boat actually had before the manoeuvre,
for two seconds — not back at a number in the settings.

A fixed target cannot be right in both 6 and 16 knots of wind, and whenever the
boat sails faster than it, every manoeuvre measures as free. Against
2026-10-03, with a 9.0 kn downwind target at 90%, all five gybes of the day
closed in 1 to 8.6 s having lost −0.3 to 1.2 m, because the boat was already
doing 8 to 12 kn when the gybe began. The same five, measured against the speed
they started from, take 10 to 19 s and cost 7 to 17 m.

The limitation this introduces is stated rather than hidden: a long recovery is
as consistent with the breeze easing afterwards as with a bad manoeuvre.
Anything over 60 s is published and kept out of the averages and the
leaderboard.

## Instrument sanity

Over 2026-07-09 to 2026-11-30 the boat's own archive — 91.4 M rows — holds, in
the five channels this plugin reads:

| Channel | Implausible samples | Worst |
|---|---|---|
| `navigation.speedThroughWater` | 10 outside 0–20 kn | 5.9 × 10²⁸ m/s, and three at −44 kn |
| `environment.wind.angleApparent` | 215 outside ±π | 22.2 rad |
| `steering.rudderAngle` | 9 990 beyond ±90° | −7.5 rad |

Not one of those is caught by `Number.isFinite`, which was the only check.
Worse, the angle normaliser ran first and folded an out-of-range apparent wind
angle back into ±π, handing the detector a believable value — and a believable
one can manufacture the sign change that confirms a manoeuvre.

A sample outside what its channel can physically report is now **discarded**,
not repaired: the previous good value stands. The counts are reported in the
plugin status line, so the crew learns an instrument is lying without reading a
logfile.

## Testing against the boats

`tools/replay.js` runs the shipped `index.js` against recorded data. The
monotonic clock, the 200 ms interval and the subscription manager are replaced;
nothing else is. A detector tested only against its own simulation mode passes
against its own assumptions, which is how the defects above survived a season.

```bash
npm test                                            # includes the replay suite
node tools/replay.js index.js <events.jsonl[.gz]> [reference.json]
```

`test/fixtures/` holds two sets of three manoeuvres. The first is from
Karukera's log of 2026-10-03, a boat with a log, wind instruments and a rudder
sensor, with the reference times taken from the GNSS course — independent of
both instruments the detector runs on. The second is from a J/70 carrying
nothing but a RaceBox: no wind, no log, no rudder, and the course derived from
the positions by `tools/racebox-to-events.js`. The same `index.js` runs on
both.

Over a 2.5-hour J/70 session with that sensor set: 26 manoeuvres reported, 21
matching the reference and 5 not, a median 9 m lost, and 22 of the 26 named.

Measured over six sailing days from Karukera's archive, against that
reference:

| | before | after |
|---|---|---|
| manoeuvres found | 16 | 24 |
| matching the reference | 12 | 13 |
| longest single unbroken `Recovery` | 16.6 h | 2 min |
| share of 2026-10-03 spent in `Recovery` | 50.7% | 2.0% |
| median measured gybe, 2026-10-03 | 1.0 s / 1.0 m | 16.0 s / 12.6 m |

On 2026-10-03, the one day of the six where the compass and the GNSS course
agree to within 19°, it finds 10 of 12 manoeuvres and reports one that is not
there. On the days where that spread is 40° to 300° it does much worse, and
that is a statement about the instruments rather than about the detector.

The same day, with sensors removed one at a time:

| What the boat has | Found | Matching the reference | Wrong |
|---|---|---|---|
| everything | 10 | 9 | 1 |
| no rudder | 11 | 10 | 1 |
| no wind | 9 | 8 | 1 |
| GNSS only | 10 | 6 | 4 |

Ignoring the rudder channel finds one more manoeuvre than using it. That is
not an argument for removing rudder support — the helm genuinely moves before
the course does — but it is what this boat's rudder channel is worth as it
stands.

## Simulation mode

Enable `simulate: true` in the plugin settings to play back a synthetic 46-second cycle:

```
upwind-steady (4 s) →
tack-entry (0.5 s) → tack-turn (2.5 s) → tack-recovery (9 s) →
bear-away (2 s) → downwind-steady (5 s) →
gybe-entry (0.5 s) → gybe-turn (2.5 s) → gybe-recovery (9 s) →
head-up (2 s) → repeat
```

Useful for validating the dashboard and tuning thresholds without going sailing.

## Updating

Re-install from the AppStore/admin UI, or from the Pi command line:

```bash
cd ~/.signalk
npm install https://github.com/theseal666/signal-k-tack-and-gybe.git
sudo systemctl restart signalk
```

## Roadmap

- [ ] Publish to npm / Signal K AppStore
- [ ] `GET /history` HTTP endpoint for loading history on dashboard open
- [ ] ORC polar integration (optional override for target speeds, native fetch)
- [ ] Session segmentation by `navigation.logTrip`
