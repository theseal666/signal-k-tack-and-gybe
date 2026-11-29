'use strict';

// Distance and loss integrals for a single manoeuvre, kept pure and in their
// own file so they can be driven directly from a test instead of through a
// SignalK subscription and a 200 ms interval.
//
// Two integrals over the same samples and the same dt:
//
//     signed    = integral of (baseline - stw) dt
//     rectified = integral of max(0, baseline - stw) dt
//
// The rectified form is what this plugin used to report, and it is biased.
// Discarding every sample where the boat is above its baseline means zero-mean
// noise on the speed input no longer cancels — only its positive excursions
// are counted. For sinusoidal noise of amplitude a the mean of the positive
// part is a/pi, so the paddle wheel's ordinary +-0.3 kn in a sea adds about
// 0.3 m over a six-second recovery tail, and +-0.5 kn about 0.5 m. Small
// against a 14 m manoeuvre, but always in the same direction and proportional
// to how noisy the instrument was rather than to how the boat was steered.
// It bites hardest in the recovery tail, where the real deficit is near zero
// and the noise is all that is left.
//
// The bias could not be escaped by taking the larger of the two, which is what
// the code did: max(0, x) >= x pointwise, so rectified >= signed for every
// manoeuvre ever recorded and the unbiased value could never win.
//
// The signed value is reported as-is, including when it comes out negative. A
// tack always costs something, so a negative total does not mean a free
// manoeuvre — it means the pre-manoeuvre baseline was not representative of
// the conditions during the recovery, typically a lull before the turn and
// more wind after it. That is worth seeing rather than clamping away, but it
// is not a good manoeuvre, so the caller keeps those out of the leaderboard
// and the averages instead of letting them win both.

function createLossIntegrator() {
  let actual = 0;
  let theoretical = 0;
  let rectified = 0;

  return {
    // baselineMS and stwMS in m/s, dt in seconds.
    add(baselineMS, stwMS, dt) {
      if (!Number.isFinite(baselineMS) || !Number.isFinite(stwMS)) return;
      if (!Number.isFinite(dt) || dt <= 0) return;
      actual += stwMS * dt;
      theoretical += baselineMS * dt;
      rectified += Math.max(0, baselineMS - stwMS) * dt;
    },

    reset() {
      actual = 0;
      theoretical = 0;
      rectified = 0;
    },

    get actualDistanceMeters() { return actual; },
    get theoreticalDistanceMeters() { return theoretical; },

    // The reported figure: the signed deficit integral. Identical to
    // theoretical - actual by construction, since both come from the same
    // samples with the same dt.
    get metersLost() { return theoretical - actual; },

    // Kept so the difference stays visible in every summary, and so the old
    // numbers in anyone's history remain interpretable.
    get metersLostRectified() { return rectified; }
  };
}

// A manoeuvre whose signed loss is negative was measured against a baseline
// that did not describe the recovery, so its cost is not comparable with the
// others. It is still recorded and still published; it just does not enter the
// averages or the leaderboard, where it would otherwise take first place for
// having found more wind rather than for being well sailed.
function classifyLoss(metersLost) {
  if (!Number.isFinite(metersLost)) {
    return { comparable: false, reason: 'loss did not evaluate to a number' };
  }
  if (metersLost < 0) {
    return {
      comparable: false,
      reason: 'recovery was faster than the pre-manoeuvre baseline, so the ' +
              'baseline does not describe these conditions'
    };
  }
  return { comparable: true, reason: null };
}

module.exports = { createLossIntegrator, classifyLoss };
