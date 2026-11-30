const assert = require('chai').assert;
const fs = require('fs');
const src = fs.readFileSync(require.resolve('../index.js'), 'utf8');

// This plugin has no functional harness yet: it drives itself off a SignalK
// subscription and a 200 ms interval, and its simulate mode needs more of the
// server API than a stub provides. These are source-level guards against the
// three specific defects found in the 2026-10-03 Karukera log — narrow, but
// they fail if someone reintroduces the exact bug.

describe('tack-and-gybe regressions', () => {
  it('measures durations on a monotonic clock, not wall time', () => {
    // The Pi has no RTC. It boots on a stale clock and NTP steps it when a fix
    // arrives; on 2026-10-03 that step landed inside the first manoeuvre and
    // the summary recorded 2,242,658 s of recovery — 25.95 days, the exact
    // size of the jump.
    assert.include(src, 'process.hrtime.bigint()', 'a monotonic clock source must be present');
    const analysis = src.slice(src.indexOf('function runAnalysis()'));
    const body = analysis.slice(0, analysis.indexOf('\n  }\n'));
    assert.notInclude(body, 'Date.now()',
      'runAnalysis must not read wall time — durations break across an NTP step');
    assert.include(body, 'monoNow()');
  });

  it('takes the pre-manoeuvre baseline when the turn is confirmed', () => {
    // Pending fired 210 times for 10 real manoeuvres. Snapshotting there froze
    // the baseline at a random mid-leg moment whenever a stale Pending was
    // still open as a real turn began.
    assert.include(src, 'function beginManoeuvre(', 'baseline helper must exist');
    const pendingBlock = src.slice(src.indexOf("if (currentState === 'Straight') {"));
    const entry = pendingBlock.slice(0, pendingBlock.indexOf('Pending → InTurn'));
    assert.notInclude(entry, 'snapshotEntrySTW =',
      'the baseline must not be captured on entry to Pending');
    // Bounded by the block itself rather than by a character count: the
    // course gate was later added between the two, which pushed
    // beginManoeuvre past a fixed 600-character window without changing
    // anything this guard is about.
    const confirm = src.slice(src.indexOf('const confirmTack'));
    const block = confirm.slice(0, confirm.indexOf('timeInPending > 10.0'));
    assert.include(block, 'beginManoeuvre(now)',
      'the baseline must be captured when the manoeuvre is confirmed');
  });

  it('refuses to publish a summary with an impossible duration', () => {
    assert.include(src, 'MAX_MANOEUVRE_SEC', 'a duration backstop must exist');
    const guard = src.slice(src.indexOf('const durationSec'), src.indexOf('logManeuver({'));
    assert.include(guard, 'MAX_MANOEUVRE_SEC',
      'the backstop must run before the summary is logged');
  });

  it('keeps wall time for the human-readable timestamp', () => {
    assert.include(src, 'timestamp: new Date().toISOString()',
      'the logged timestamp should still be wall time — that is what a reader wants');
  });
});

describe('the dashboard canvases', () => {
  const page = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
  const fit = page.slice(page.indexOf('function fitCanvas('));
  const body = fit.slice(0, fit.indexOf('\n}\n'));

  it('never reads back a size it wrote itself', () => {
    // fitCanvas took the height from the attribute it then overwrote with
    // height * devicePixelRatio. At a ratio of 1 that is a no-op; Chrome's
    // page zoom makes it 0.8 or 1.25, and the canvas then shrank to a line
    // or grew to 4 383 px over ten frames.
    assert.notInclude(body, "getAttribute('height')");
    assert.notInclude(body, "getAttribute('width')");
    assert.notInclude(body, 'c.style.width');
    assert.notInclude(body, 'c.style.height');
    assert.include(body, 'getBoundingClientRect()',
      'the size must come from the layout, not from the canvas attributes');
  });

  it('gives both canvases a size in the stylesheet', () => {
    assert.match(page, /#strip\s*\{[^}]*height:\s*\d+px/);
    assert.match(page, /#vessel\s*\{[^}]*height:\s*\d+px/);
  });

  it('loads nothing over the network', () => {
    // Offshore there is no CDN.
    assert.notMatch(page, /<script[^>]+src=/i);
    assert.notMatch(page, /<link[^>]+href="https?:/i);
  });
});

describe('monotonic clock', () => {
  it('never goes backwards', () => {
    const mono = () => Number(process.hrtime.bigint() / 1000000n);
    let prev = mono();
    for (let i = 0; i < 20000; i++) {
      const t = mono();
      assert.isAtLeast(t, prev);
      prev = t;
    }
  });
});
