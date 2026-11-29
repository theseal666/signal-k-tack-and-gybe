const assert = require('chai').assert;
const fs = require('fs');
const { createLossIntegrator, classifyLoss } = require('../lib/loss');

const KNOTS_TO_MS = 0.514444;
const kn = (k) => k * KNOTS_TO_MS;

// Drive the integrator the way runAnalysis() does: a fixed 200 ms tick with a
// baseline in m/s and a live speed in m/s.
function integrate(baselineMS, speedAt, seconds, dt = 0.2) {
  const loss = createLossIntegrator();
  for (let t = 0; t < seconds - 1e-9; t += dt) loss.add(baselineMS, speedAt(t), dt);
  return loss;
}

describe('loss integrator', () => {
  it('reports nothing lost when a noisy instrument watches a boat holding its baseline', () => {
    // The defect this file exists for. The boat sails at exactly its
    // pre-manoeuvre baseline for ten seconds and the paddle wheel adds
    // +-0.3 kn of zero-mean noise, which is ordinary for this instrument in a
    // sea. The honest answer is zero metres lost. The rectified sum cannot
    // give that answer, because it discards every sample where the boat is
    // above baseline and keeps every sample below.
    const base = kn(7.5);
    const amp = kn(0.3);
    const loss = integrate(base, (t) => base + amp * Math.sin(2 * Math.PI * t / 2.0), 10);

    assert.closeTo(loss.metersLost, 0, 0.02,
      'the signed integral must let zero-mean noise cancel');

    // And the old estimator is biased by very close to a/pi per unit time.
    assert.closeTo(loss.metersLostRectified, (amp / Math.PI) * 10, 0.05);
    assert.isAbove(loss.metersLostRectified, 0.4,
      'the rectified sum invents roughly half a metre of loss out of noise alone');
  });

  it('still measures a real deficit exactly', () => {
    // Fixing the bias must not cost the measurement. The boat sits 2 kn below
    // its baseline for five seconds: 2 kn x 5 s = 5.14 m, and nothing about
    // the signed form changes that, because the deficit never changes sign.
    const base = kn(7.5);
    const loss = integrate(base, () => kn(5.5), 5);
    assert.closeTo(loss.metersLost, kn(2) * 5, 1e-9);
    assert.closeTo(loss.metersLostRectified, loss.metersLost, 1e-9,
      'with a one-sided deficit the two forms agree — the bias is a noise effect');
  });

  it('is the same number as theoretical minus actual distance', () => {
    const base = kn(7.5);
    const loss = integrate(base, (t) => kn(3 + t), 6);
    assert.closeTo(loss.metersLost,
      loss.theoreticalDistanceMeters - loss.actualDistanceMeters, 1e-9);
  });

  it('can never be the larger of the two, which is why max() could not pick it', () => {
    // max(0, x) >= x pointwise, so the rectified sum is greater than or equal
    // to the signed integral for every manoeuvre that has ever been recorded.
    // The old code reported max(rectified, signed); this is the proof that the
    // second argument was unreachable.
    const base = kn(7.5);
    for (let run = 0; run < 500; run++) {
      const loss = integrate(base, () => base + (Math.random() - 0.5) * 2 * kn(0.5), 8);
      assert.isAtLeast(loss.metersLostRectified, loss.metersLost - 1e-12);
    }
  });

  it('ignores samples that cannot be integrated', () => {
    const loss = createLossIntegrator();
    loss.add(kn(7.5), NaN, 0.2);
    loss.add(kn(7.5), undefined, 0.2);
    loss.add(NaN, kn(5), 0.2);
    loss.add(kn(7.5), kn(5), 0);
    loss.add(kn(7.5), kn(5), -0.2);
    assert.strictEqual(loss.metersLost, 0);
    assert.strictEqual(loss.actualDistanceMeters, 0);
  });

  it('resets between manoeuvres', () => {
    const loss = integrate(kn(7.5), () => kn(5), 5);
    assert.isAbove(loss.metersLost, 0);
    loss.reset();
    assert.strictEqual(loss.metersLost, 0);
    assert.strictEqual(loss.metersLostRectified, 0);
    assert.strictEqual(loss.theoreticalDistanceMeters, 0);
  });
});

describe('loss classification', () => {
  it('accepts an ordinary manoeuvre', () => {
    assert.deepEqual(classifyLoss(14.2), { comparable: true, reason: null });
    assert.isTrue(classifyLoss(0).comparable);
  });

  it('rejects a negative cost instead of letting it win the leaderboard', () => {
    // Switching to the signed integral makes a negative total possible: a lull
    // before the turn and more wind after it. A tack is never free, so this is
    // a bad baseline rather than a good tack, and it must not sort to the top
    // of a list ordered by fewest metres lost.
    const verdict = classifyLoss(-3.1);
    assert.isFalse(verdict.comparable);
    assert.match(verdict.reason, /baseline/);
  });

  it('rejects a loss that did not evaluate to a number', () => {
    assert.isFalse(classifyLoss(NaN).comparable);
    assert.isFalse(classifyLoss(undefined).comparable);
  });
});

describe('loss estimator wiring', () => {
  const src = fs.readFileSync(require.resolve('../index.js'), 'utf8');

  it('does not reintroduce the unreachable max()', () => {
    assert.notInclude(src.replace(/\s+/g, ' '), 'Math.max(metersLostAccum',
      'the rectified sum must not be compared against the signed integral again');
    assert.notInclude(src, 'metersLostAccum +=',
      'the loss integral belongs in lib/loss.js, where it is tested');
  });

  it('reports both forms in every summary', () => {
    assert.include(src, 'metersLost,');
    assert.include(src, 'metersLostRectified:');
    assert.include(src, 'comparable:');
  });

  it('keeps an incomparable manoeuvre out of the averages and the leaderboard', () => {
    const guard = src.slice(src.indexOf('function logManeuver('));
    const head = guard.slice(0, guard.indexOf('cat.count++'));
    assert.include(head, '!summary.comparable',
      'logManeuver must return before touching averages or topTen');
    assert.include(head, 'cat.excluded');
  });

  it('sets an old history file aside instead of merging or deleting it', () => {
    assert.include(src, 'DATABASE_SCHEMA_VERSION');
    assert.include(src, 'function archiveHistoryDatabase(');
    assert.include(src, 'fs.renameSync',
      'the previous leaderboard must survive the schema change on disk');
  });
});
