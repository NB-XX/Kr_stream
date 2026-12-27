/**
 * KRStream Multi-Stream Audio Sync & Unique-Mic DSP Core
 * - Radix-2 FFT / IFFT
 * - GCC-PHAT cross-correlation delay estimation (120Hz-3500Hz band-limited + PSR confidence)
 * - Live & VOD multi-slot alignment planning
 * - Sub-band adaptive excess-energy unique-mic gate detector (resistant to shared broadcast surges)
 * Pure ESM with zero DOM/browser globals (fully testable in Node.js).
 */

const FFT_PLAN_CACHE = new Map();

function getFftPlan(n) {
  let plan = FFT_PLAN_CACHE.get(n);
  if (plan) return plan;

  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    let x = i;
    let y = 0;
    for (let b = 0; b < bits; b += 1) {
      y = (y << 1) | (x & 1);
      x >>>= 1;
    }
    rev[i] = y;
  }

  const cos = new Float64Array(n >> 1);
  const sin = new Float64Array(n >> 1);
  for (let i = 0; i < (n >> 1); i += 1) {
    const angle = (-2 * Math.PI * i) / n;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }

  plan = { n, rev, cos, sin };
  if (FFT_PLAN_CACHE.size > 16) FFT_PLAN_CACHE.clear();
  FFT_PLAN_CACHE.set(n, plan);
  return plan;
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT / IFFT.
 * Length of re and im must be a power of 2.
 */
export function fftRadix2(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1 || (n & (n - 1)) !== 0) {
    throw new Error(`FFT length must be a power of 2, got ${n}`);
  }
  const { rev, cos, sin } = getFftPlan(n);

  for (let i = 0; i < n; i += 1) {
    const j = rev[i];
    if (j > i) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }

  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < half; j += 1) {
        const k = j * step;
        const wr = cos[k];
        const wi = sign * sin[k];
        const idx1 = i + j;
        const idx2 = idx1 + half;
        const tr = wr * re[idx2] - wi * im[idx2];
        const ti = wr * im[idx2] + wi * re[idx2];
        re[idx2] = re[idx1] - tr;
        im[idx2] = im[idx1] - ti;
        re[idx1] += tr;
        im[idx1] += ti;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

export function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Estimate relative time offset between `refSamples` (Master) and `targetSamples` (Follower)
 * recorded over the same wall-clock interval, using band-limited GCC-PHAT.
 *
 * Sign convention:
 *   offsetSec > 0  => target is AHEAD of ref (plays earlier / lower latency); target should be delayed by offsetSec.
 *   offsetSec < 0  => target is BEHIND ref (plays later / higher latency); ref should be delayed by |offsetSec|.
 */
export function estimateDelayGccPhat(refSamples, targetSamples, sampleRate = 8000, options = {}) {
  const len = Math.min(refSamples?.length || 0, targetSamples?.length || 0);
  if (len < sampleRate * 1.5) {
    return { offsetSec: 0, psr: 0, locked: false, reason: 'insufficient_audio' };
  }

  // Check RMS energy so pure silence never returns spurious correlation
  let refPow = 0;
  let tgtPow = 0;
  for (let i = 0; i < len; i += 1) {
    refPow += refSamples[i] * refSamples[i];
    tgtPow += targetSamples[i] * targetSamples[i];
  }
  const refRms = Math.sqrt(refPow / len);
  const tgtRms = Math.sqrt(tgtPow / len);
  if (refRms < 1e-4 || tgtRms < 1e-4) {
    return { offsetSec: 0, psr: 0, locked: false, reason: 'silence' };
  }

  const maxLagSec = Math.max(0.5, Number(options.maxLagSec) || 12);
  const maxLag = Math.min(Math.floor(maxLagSec * sampleRate), Math.floor(len * 0.72));
  const fftLen = nextPowerOfTwo(len + maxLag + 1);

  const xRe = new Float64Array(fftLen);
  const xIm = new Float64Array(fftLen);
  const yRe = new Float64Array(fftLen);
  const yIm = new Float64Array(fftLen);

  // Subtle Tukey taper on the outer 5% of edges to prevent wrap/step leakage without losing overlap at large lags
  const taper = Math.max(16, Math.floor(len * 0.05));
  for (let i = 0; i < len; i += 1) {
    let w = 1;
    if (i < taper) {
      w = 0.5 * (1 - Math.cos((Math.PI * i) / taper));
    } else if (i >= len - taper) {
      w = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / taper));
    }
    xRe[i] = refSamples[i] * w;
    yRe[i] = targetSamples[i] * w;
  }

  fftRadix2(xRe, xIm, false);
  fftRadix2(yRe, yIm, false);

  const minFreq = Number(options.minFreqHz) || 120;
  const maxFreq = Number(options.maxFreqHz) || Math.min(3500, sampleRate * 0.45);
  const binMin = Math.max(1, Math.floor((minFreq * fftLen) / sampleRate));
  const binMax = Math.min((fftLen >> 1) - 1, Math.ceil((maxFreq * fftLen) / sampleRate));

  // Compute average cross-power magnitude for regularized PHAT weighting
  let magSum = 0;
  let magCount = 0;
  for (let k = binMin; k <= binMax; k += 1) {
    const gr = xRe[k] * yRe[k] + xIm[k] * yIm[k];
    const gi = xIm[k] * yRe[k] - xRe[k] * yIm[k];
    magSum += Math.hypot(gr, gi);
    magCount += 1;
  }
  const eps = (magCount > 0 ? (magSum / magCount) * 0.04 : 1e-9) + 1e-12;

  const gRe = new Float64Array(fftLen);
  const gIm = new Float64Array(fftLen);
  for (let k = binMin; k <= binMax; k += 1) {
    // G(f) = X(f) * conj(Y(f))
    const gr = xRe[k] * yRe[k] + xIm[k] * yIm[k];
    const gi = xIm[k] * yRe[k] - xRe[k] * yIm[k];
    const denom = Math.hypot(gr, gi) + eps;
    const wr = gr / denom;
    const wi = gi / denom;
    gRe[k] = wr;
    gIm[k] = wi;
    gRe[fftLen - k] = wr;
    gIm[fftLen - k] = -wi;
  }

  fftRadix2(gRe, gIm, true);

  // Search lags in [-maxLag, +maxLag] with overlap compensation
  let bestLag = 0;
  let bestVal = -Infinity;
  const corrAt = (lag) => {
    const idx = lag >= 0 ? lag : fftLen + lag;
    const overlapScale = Math.sqrt(len / Math.max(1, len - Math.abs(lag)));
    return gRe[idx] * overlapScale;
  };

  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    const v = corrAt(lag);
    if (v > bestVal) {
      bestVal = v;
      bestLag = lag;
    }
  }

  // Compute Peak-to-Sidelobe Ratio excluding +/- 5 ms around peak
  const excludeRadius = Math.max(8, Math.round(sampleRate * 0.005));
  let sum = 0;
  let sumSq = 0;
  let cnt = 0;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    if (Math.abs(lag - bestLag) <= excludeRadius) continue;
    const v = corrAt(lag);
    sum += v;
    sumSq += v * v;
    cnt += 1;
  }
  const mean = cnt > 0 ? sum / cnt : 0;
  const variance = cnt > 0 ? Math.max(0, sumSq / cnt - mean * mean) : 1;
  const std = Math.sqrt(variance) + 1e-12;
  const psr = (bestVal - mean) / std;

  // Parabolic sub-sample refinement
  let refinedLag = bestLag;
  if (bestLag > -maxLag && bestLag < maxLag) {
    const vL = corrAt(bestLag - 1);
    const vC = bestVal;
    const vR = corrAt(bestLag + 1);
    const denom = vL - 2 * vC + vR;
    if (Math.abs(denom) > 1e-12) {
      const delta = 0.5 * (vL - vR) / denom;
      if (Math.abs(delta) <= 1) refinedLag += delta;
    }
  }

  const minPsr = Number(options.minPsr) || 6.5;
  return {
    offsetSec: refinedLag / sampleRate,
    psr,
    locked: psr >= minPsr,
    reason: psr >= minPsr ? 'ok' : 'low_confidence'
  };
}

/**
 * Given per-slot measured `offsetSec` relative to Master (where >0 means ahead / lower latency),
 * compute the actionable shift per slot:
 * - For LIVE mode: anchor on the slowest slot so every `delayToApplySec >= 0` (never seeks past live edge).
 * - For VOD mode: anchor on Master (`shiftSec = 0`), followers shift bidirectionally (`-offsetSec`).
 */
export function computeSyncPlan(entries = [], { isVodGroup = false } = {}) {
  const valid = entries.filter((e) => e && e.locked && Number.isFinite(e.offsetSec));
  if (valid.length === 0) return [];

  if (isVodGroup) {
    return valid.map((e) => ({
      slotId: e.slotId,
      // Positive delayToApplySec => seek backward / delay; Negative => seek forward
      delayToApplySec: e.offsetSec,
      offsetFromRefSec: e.offsetSec
    }));
  }

  let minOffset = Infinity;
  for (const e of valid) {
    if (e.offsetSec < minOffset) minOffset = e.offsetSec;
  }
  if (!Number.isFinite(minOffset)) minOffset = 0;

  return valid.map((e) => ({
    slotId: e.slotId,
    delayToApplySec: Math.max(0, e.offsetSec - minOffset),
    offsetFromRefSec: e.offsetSec
  }));
}

/**
 * Compute 16 logarithmic-ish speech sub-band powers (250 Hz - 3600 Hz) from a 256-sample frame @ 8 kHz.
 */
const FRAME_FFT_SIZE = 256;
const HANN_256 = (() => {
  const w = new Float64Array(FRAME_FFT_SIZE);
  for (let i = 0; i < FRAME_FFT_SIZE; i += 1) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME_FFT_SIZE - 1)));
  }
  return w;
})();

// Bin edges for 8 kHz / 256 = 31.25 Hz per bin, covering ~250 Hz (bin 8) to ~3600 Hz (bin 115)
const SPEECH_BAND_EDGES = [
  [8, 11], [11, 14], [14, 18], [18, 22],
  [22, 27], [27, 32], [32, 38], [38, 45],
  [45, 53], [53, 62], [62, 72], [72, 83],
  [83, 94], [94, 105], [105, 116]
];
const NUM_BANDS = SPEECH_BAND_EDGES.length;

const _scratchRe = new Float64Array(FRAME_FFT_SIZE);
const _scratchIm = new Float64Array(FRAME_FFT_SIZE);

export function computeSpeechBandPowers(frame256) {
  const out = new Float64Array(NUM_BANDS);
  const len = Math.min(FRAME_FFT_SIZE, frame256?.length || 0);
  if (len === 0) return out;

  for (let i = 0; i < FRAME_FFT_SIZE; i += 1) {
    _scratchRe[i] = i < len ? frame256[i] * HANN_256[i] : 0;
    _scratchIm[i] = 0;
  }
  fftRadix2(_scratchRe, _scratchIm, false);

  for (let b = 0; b < NUM_BANDS; b += 1) {
    const [lo, hi] = SPEECH_BAND_EDGES[b];
    let sum = 0;
    for (let k = lo; k < hi; k += 1) {
      sum += _scratchRe[k] * _scratchRe[k] + _scratchIm[k] * _scratchIm[k];
    }
    out[b] = sum / Math.max(1, hi - lo);
  }
  return out;
}

/**
 * Per-follower sub-band adaptive Unique-Mic Gate Tracker.
 * Compares each follower's speech-band power spectrum against a short max-smoothed reference
 * envelope so shared broadcast surges (music, cheers, loud MCs) do NOT false-trigger,
 * while the streamer's unique microphone voice immediately opens the gate.
 */
export class UniqueMicGateTracker {
  constructor(options = {}) {
    this.frameMs = Number(options.frameMs) || 32;
    this.sensitivity = Number(options.sensitivity ?? 55); // 0..100
    this.holdMs = Number(options.holdMs) || 420;
    this.bandGains = new Float64Array(NUM_BANDS).fill(1.0);
    this.refHistory = [];
    this.refHistoryLen = 3; // ~96ms tolerance envelope against tiny timing jitter
    this.isOpen = false;
    this.openStreak = 0;
    this.holdRemainingMs = 0;
    this.lastScore = 0;
  }

  setSensitivity(val) {
    this.sensitivity = Math.max(0, Math.min(100, Number(val) || 0));
  }

  reset() {
    this.bandGains.fill(1.0);
    this.refHistory = [];
    this.isOpen = false;
    this.openStreak = 0;
    this.holdRemainingMs = 0;
    this.lastScore = 0;
  }

  /**
   * Process one aligned 256-sample frame @ 8 kHz (32ms) for ref and follower.
   * Returns { isOpen, score }.
   */
  processFrame(refFrame, folFrame) {
    const refBands = computeSpeechBandPowers(refFrame);
    const folBands = computeSpeechBandPowers(folFrame);
    return this.processBandPowers(refBands, folBands);
  }

  processBandPowers(refBands, folBands) {
    this.refHistory.push(refBands);
    if (this.refHistory.length > this.refHistoryLen) {
      this.refHistory.shift();
    }

    // Build jitter-tolerant max envelope across recent reference frames
    const refEnv = new Float64Array(NUM_BANDS);
    for (let b = 0; b < NUM_BANDS; b += 1) {
      let mx = 0;
      for (let h = 0; h < this.refHistory.length; h += 1) {
        if (this.refHistory[h][b] > mx) mx = this.refHistory[h][b];
      }
      refEnv[b] = mx;
    }

    let refTotal = 0;
    let folTotal = 0;
    for (let b = 0; b < NUM_BANDS; b += 1) {
      refTotal += refEnv[b];
      folTotal += folBands[b];
    }

    // Sensitivity 0..100 maps to margin/threshold:
    // sens=55 => excessMargin ~ 2.0, ratioThreshold ~ 0.42, activeBandsMin = 3
    // sens=100 => more sensitive (margin ~ 1.35, ratioThreshold ~ 0.18, activeBandsMin = 2)
    // sens=0 => stricter (margin ~ 3.2, ratioThreshold ~ 0.85, activeBandsMin = 5)
    const s = this.sensitivity / 100;
    const excessMargin = 3.1 - s * 1.75;
    const openThreshold = 0.85 - s * 0.65;
    const closeThreshold = openThreshold * 0.6;
    const minActiveBands = s >= 0.7 ? 2 : (s >= 0.35 ? 3 : 4);
    const absVoiceFloor = 1e-4 * (2.6 - s * 2.0);
    const refSilenceFloor = 3e-5;

    let score = 0;
    let activeBands = 0;

    if (folTotal < absVoiceFloor) {
      score = 0;
    } else if (refTotal < refSilenceFloor) {
      // Reference broadcast is silent, follower has clear speech energy => unique mic!
      for (let b = 0; b < NUM_BANDS; b += 1) {
        if (folBands[b] > absVoiceFloor * 0.18) activeBands += 1;
      }
      score = activeBands >= minActiveBands ? 2.0 : 0;
    } else {
      let excessSum = 0;
      let expectedSum = 0;
      for (let b = 0; b < NUM_BANDS; b += 1) {
        const expectedBg = this.bandGains[b] * refEnv[b];
        expectedSum += expectedBg;
        const thresholdBg = expectedBg * excessMargin + absVoiceFloor * 0.08;
        if (folBands[b] > thresholdBg) {
          excessSum += folBands[b] - expectedBg;
          activeBands += 1;
        }
      }
      score = activeBands >= minActiveBands ? excessSum / (expectedSum + absVoiceFloor) : 0;

      // Adapt per-band background gain ratio when follower is NOT speaking strongly
      const isLikelyBackgroundOnly = !this.isOpen && score < openThreshold * 0.75;
      for (let b = 0; b < NUM_BANDS; b += 1) {
        if (refBands[b] > refSilenceFloor * 0.5 && folBands[b] > 1e-8) {
          const instRatio = Math.max(0.02, Math.min(16.0, folBands[b] / refBands[b]));
          // Asymmetric adaptation: fast downward (true floor), slow upward only when background-only
          if (instRatio < this.bandGains[b]) {
            this.bandGains[b] = this.bandGains[b] * 0.88 + instRatio * 0.12;
          } else if (isLikelyBackgroundOnly) {
            this.bandGains[b] = this.bandGains[b] * 0.985 + instRatio * 0.015;
          }
        }
      }
    }

    this.lastScore = score;

    if (!this.isOpen) {
      if (score >= openThreshold) {
        this.openStreak += 1;
        if (this.openStreak >= 2) {
          this.isOpen = true;
          this.holdRemainingMs = this.holdMs;
          this.openStreak = 0;
        }
      } else {
        this.openStreak = 0;
      }
    } else {
      if (score >= closeThreshold) {
        this.holdRemainingMs = this.holdMs;
      } else {
        this.holdRemainingMs -= this.frameMs;
        if (this.holdRemainingMs <= 0) {
          this.isOpen = false;
          this.holdRemainingMs = 0;
        }
      }
    }

    return { isOpen: this.isOpen, score };
  }
}
