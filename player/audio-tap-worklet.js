/**
 * KRStream AudioTapWorkletProcessor
 * Captures clean pre-mute mono PCM from a MediaElementAudioSourceNode,
 * downsamples to 8 kHz, and posts 256-sample frames (32 ms) stamped with the shared
 * AudioContext `currentFrame` clock for sub-millisecond cross-slot alignment.
 */

const TARGET_RATE = 8000;
const FRAME_SIZE = 256;

class AudioTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._out = new Float32Array(FRAME_SIZE);
    this._outIdx = 0;
    this._acc = 0;
    this._accCount = 0;
    this._step = Math.max(1, sampleRate / TARGET_RATE);
    this._phase = 0;
    this._active = true;

    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.active === 'boolean') {
        this._active = e.data.active;
      }
    };
  }

  process(inputs) {
    if (!this._active) return true;
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    if (!ch0 || ch0.length === 0) return true;

    const len = ch0.length;
    const baseFrame = typeof currentFrame === 'number' ? currentFrame : 0;

    for (let i = 0; i < len; i += 1) {
      const s = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
      this._acc += s;
      this._accCount += 1;
      this._phase += 1;
      if (this._phase >= this._step) {
        this._phase -= this._step;
        this._out[this._outIdx] = this._acc / this._accCount;
        this._outIdx += 1;
        this._acc = 0;
        this._accCount = 0;

        if (this._outIdx >= FRAME_SIZE) {
          const payload = this._out;
          const endFrame = baseFrame + i + 1;
          this.port.postMessage({ samples: payload, endFrame }, [payload.buffer]);
          this._out = new Float32Array(FRAME_SIZE);
          this._outIdx = 0;
        }
      }
    }

    return true;
  }
}

registerProcessor('krstream-audio-tap', AudioTapProcessor);
