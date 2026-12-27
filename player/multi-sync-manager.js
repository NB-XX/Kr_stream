/**
 * KRStream Multi-Stream Sync & Unique-Mic Audio Bus Manager
 * - Hosts a single shared AudioContext across all StreamSlots (zero InvalidStateError, shared hardware clock)
 * - Captures pre-mute 8 kHz PCM ring buffers via AudioWorklet (with Analyser fallback)
 * - Aligns live & VOD streams using GCC-PHAT (coarse currentTime/pause-hold + fine playbackRate/DelayNode)
 * - Runs continuous phase-lock drift compensation and real-time sub-band Unique-Mic Gating
 */

import {
  estimateDelayGccPhat,
  computeSyncPlan,
  UniqueMicGateTracker
} from './multi-sync-dsp.js';

const SAMPLE_RATE = 8000;
const RING_SECONDS = 24;
const RING_CAPACITY = SAMPLE_RATE * RING_SECONDS;
const FRAME_SIZE = 256; // 32 ms @ 8 kHz
const MAX_AUDIO_DELAY_SEC = 1.8;
const COARSE_SEEK_THRESHOLD_SEC = 0.75;

function getContiguousBufferedRange(video, curTime) {
  if (!video?.buffered || video.buffered.length === 0) {
    return { start: curTime, end: curTime };
  }
  for (let i = 0; i < video.buffered.length; i += 1) {
    const start = video.buffered.start(i);
    const end = video.buffered.end(i);
    if (curTime >= start - 0.25 && curTime <= end + 0.25) {
      return { start, end };
    }
  }
  const last = video.buffered.length - 1;
  return { start: video.buffered.start(last), end: video.buffered.end(last) };
}

class FloatRingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.buf = new Float32Array(capacity);
    this.writePos = 0;
    this.filled = 0;
    this.lastFrame = new Float32Array(FRAME_SIZE);
    this.lastEndFrame = 0;
  }

  push(frame, endFrame = 0) {
    const n = frame.length;
    if (n === FRAME_SIZE) {
      this.lastFrame.set(frame);
    }
    if (endFrame > 0) {
      this.lastEndFrame = endFrame;
    }
    for (let i = 0; i < n; i += 1) {
      this.buf[this.writePos] = frame[i];
      this.writePos += 1;
      if (this.writePos >= this.capacity) this.writePos = 0;
    }
    this.filled = Math.min(this.capacity, this.filled + n);
  }

  readLatest(count) {
    const n = Math.min(this.filled, count);
    const out = new Float32Array(n);
    let start = this.writePos - n;
    if (start < 0) start += this.capacity;
    const firstPart = Math.min(n, this.capacity - start);
    out.set(this.buf.subarray(start, start + firstPart), 0);
    if (firstPart < n) {
      out.set(this.buf.subarray(0, n - firstPart), firstPart);
    }
    return out;
  }

  readFrameDelayed(delaySamples = 0) {
    const out = new Float32Array(FRAME_SIZE);
    const delay = Math.max(0, Math.floor(delaySamples));
    const needed = delay + FRAME_SIZE;
    if (this.filled < needed) {
      out.set(this.lastFrame);
      return out;
    }
    let start = this.writePos - needed;
    while (start < 0) start += this.capacity;
    const firstPart = Math.min(FRAME_SIZE, this.capacity - start);
    out.set(this.buf.subarray(start, start + firstPart), 0);
    if (firstPart < FRAME_SIZE) {
      out.set(this.buf.subarray(0, FRAME_SIZE - firstPart), firstPart);
    }
    return out;
  }

  clear() {
    this.writePos = 0;
    this.filled = 0;
    this.lastFrame.fill(0);
    this.lastEndFrame = 0;
  }
}

export class MultiSyncManager {
  constructor({ slotManager, onChange } = {}) {
    this.slotManager = slotManager;
    this.onChange = onChange || (() => {});

    this.audioCtx = null;
    this._silentSink = null;
    this._workletPromise = null;
    this._workletLoaded = false;

    // slotId -> channel state
    this.channels = new Map();

    // Global settings
    this.phaseLockEnabled = false;
    this.smartMicEnabled = false;
    this.sensitivity = 55;
    this.quietLevel = 0; // 0 (mute) | 0.1 | 0.2
    this.isAligning = false;
    this.hasSynced = false;

    this._phaseLockTimer = null;
    this._smartMicTimer = null;
    this._fallbackTapTimer = null;
    this._postVerifyTimer = null;
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioContextCtor();
      // Silent zero-gain sink connected to destination ensures Chromium always pulls AudioWorkletNode process()
      this._silentSink = this.audioCtx.createGain();
      this._silentSink.gain.value = 0;
      this._silentSink.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  async ensureWorkletLoaded() {
    const ctx = this.ensureAudioContext();
    if (this._workletLoaded) return true;
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      return false;
    }
    if (!this._workletPromise) {
      const moduleUrl = (typeof chrome !== 'undefined' && chrome.runtime?.getURL)
        ? chrome.runtime.getURL('player/audio-tap-worklet.js')
        : 'audio-tap-worklet.js';
      this._workletPromise = ctx.audioWorklet.addModule(moduleUrl)
        .then(() => {
          this._workletLoaded = true;
          return true;
        })
        .catch((err) => {
          console.warn('[KRStream MultiSync] AudioWorklet 加载失败，降级采样:', err);
          return false;
        });
    }
    return await this._workletPromise;
  }

  /**
   * Attach a StreamSlot to the shared AudioContext bus.
   * Safe to call repeatedly; `createMediaElementSource` is strictly invoked once per `<video>`.
   */
  attachSlot(slot) {
    if (!slot || !slot.video) return null;
    const existing = this.channels.get(slot.slotId);
    if (existing) return existing;

    const ctx = this.ensureAudioContext();
    let source;
    try {
      source = ctx.createMediaElementSource(slot.video);
    } catch (err) {
      console.warn(`[KRStream MultiSync] 窗口 #${slot.slotId} 接入共享音频总线失败:`, err);
      return null;
    }

    const delayNode = ctx.createDelay(2.0);
    delayNode.delayTime.value = 0;

    const gateGain = ctx.createGain();
    gateGain.gain.value = 1.0;

    const userGain = ctx.createGain();
    const initialVol = slot.video.muted ? 0 : (slot.volumePercent ?? Math.round((slot.video.volume ?? 1) * 100));
    userGain.gain.value = Math.max(0, Math.min(2, initialVol / 100));

    // Keep raw <video> unmuted at 1.0 so pre-gain analysis tap ALWAYS receives clean audio
    slot.video.muted = false;
    slot.video.volume = 1.0;

    source.connect(delayNode);
    delayNode.connect(gateGain);
    gateGain.connect(userGain);
    userGain.connect(ctx.destination);

    // Determine initial role: first attached active slot becomes master if none exists
    const hasMaster = Array.from(this.channels.values()).some((ch) => ch.role === 'master');
    const role = hasMaster ? 'unique' : 'master';

    const channel = {
      slotId: slot.slotId,
      slot,
      source,
      delayNode,
      gateGain,
      userGain,
      tapNode: null,
      analyser: null,
      ring: new FloatRingBuffer(RING_CAPACITY),
      tracker: new UniqueMicGateTracker({ sensitivity: this.sensitivity }),
      role, // 'master' | 'unique' | 'mute' | 'ignore'
      measuredOffsetSec: 0,
      audioDelaySec: 0,
      videoDelaySec: 0,
      appliedDelaySec: 0,
      manualNudgeSec: 0,
      locked: false,
      speaking: role === 'master',
      _holdTimer: null,
      _rateTimer: null
    };

    this.channels.set(slot.slotId, channel);
    slot._audioBus = channel;

    // Attach tap asynchronously (worklet if available, else analyser)
    this._attachTapNode(channel).catch(() => {});
    this._applyChannelGateImmediate(channel);
    this._notify();
    return channel;
  }

  async _attachTapNode(channel) {
    if (!channel || channel.tapNode || !this.channels.has(channel.slotId)) return;
    const ok = await this.ensureWorkletLoaded();
    if (!this.channels.has(channel.slotId)) return;

    if (ok) {
      try {
        const tap = new AudioWorkletNode(this.audioCtx, 'krstream-audio-tap', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 2
        });
        tap.port.onmessage = (e) => {
          if (e.data instanceof Float32Array) {
            channel.ring.push(e.data, 0);
          } else if (e.data && e.data.samples instanceof Float32Array) {
            channel.ring.push(e.data.samples, e.data.endFrame || 0);
          }
        };
        channel.source.connect(tap);
        if (this._silentSink) {
          tap.connect(this._silentSink);
        }
        channel.tapNode = tap;
        return;
      } catch (err) {
        console.warn('[KRStream MultiSync] 创建 AudioWorkletNode 失败:', err);
      }
    }

    // Fallback AnalyserNode tap
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    channel.source.connect(analyser);
    channel.analyser = analyser;
    this._ensureFallbackTapLoop();
  }

  _ensureFallbackTapLoop() {
    if (this._fallbackTapTimer) return;
    const buf = new Float32Array(2048);
    this._fallbackTapTimer = setInterval(() => {
      let hasAnalyser = false;
      for (const ch of this.channels.values()) {
        if (!ch.analyser) continue;
        hasAnalyser = true;
        ch.analyser.getFloatTimeDomainData(buf);
        const step = Math.max(1, (this.audioCtx?.sampleRate || 48000) / SAMPLE_RATE);
        const out = new Float32Array(FRAME_SIZE);
        for (let i = 0; i < FRAME_SIZE; i += 1) {
          const idx = Math.min(buf.length - 1, Math.floor(i * step));
          out[i] = buf[idx];
        }
        ch.ring.push(out);
      }
      if (!hasAnalyser) {
        clearInterval(this._fallbackTapTimer);
        this._fallbackTapTimer = null;
      }
    }, 32);
  }

  detachSlot(slotId) {
    const ch = this.channels.get(slotId);
    if (!ch) return;
    this._clearSlotTimers(ch);
    if (ch.tapNode?.port) ch.tapNode.port.onmessage = null;
    try { ch.tapNode?.disconnect(); } catch (_) {}
    try { ch.analyser?.disconnect(); } catch (_) {}
    try { ch.source?.disconnect(); } catch (_) {}
    try { ch.delayNode?.disconnect(); } catch (_) {}
    try { ch.gateGain?.disconnect(); } catch (_) {}
    try { ch.userGain?.disconnect(); } catch (_) {}
    if (ch.slot) {
      ch.slot._audioBus = null;
      ch.slot.isAudioSyncControllingRate = false;
      ch.slot.setAudioSyncProtection?.(false);
    }
    const wasMaster = ch.role === 'master';
    this.channels.delete(slotId);

    if (wasMaster) {
      this._ensureMasterExists();
    }
    this._notify();
  }

  onSlotStreamChanged(slot) {
    if (!slot) return;
    const ch = this.channels.get(slot.slotId);
    if (ch) {
      this._clearSlotTimers(ch);
      ch.slot?.setAudioSyncProtection?.(false);
      ch.ring.clear();
      ch.tracker.reset();
      ch.measuredOffsetSec = 0;
      ch.audioDelaySec = 0;
      ch.videoDelaySec = 0;
      ch.appliedDelaySec = 0;
      ch.manualNudgeSec = 0;
      ch.locked = false;
      this._setAudioDelay(ch, 0, 0.02);
      this._applyChannelGateImmediate(ch);
    } else if (this.isFeatureActive()) {
      this.attachSlot(slot);
    }
    this._notify();
  }

  _clearSlotTimers(ch) {
    if (ch._holdTimer) {
      clearTimeout(ch._holdTimer);
      ch._holdTimer = null;
      if (ch.slot?.video && ch.slot.video.paused && !ch.slot.isUserPaused) {
        ch.slot.video.play().catch(() => {});
      }
    }
    if (ch._rateTimer) {
      clearTimeout(ch._rateTimer);
      ch._rateTimer = null;
      if (ch.slot) {
        ch.slot.isAudioSyncControllingRate = false;
        if (ch.slot.video && !ch.slot.isCatchingUp) {
          ch.slot.video.playbackRate = ch.slot.isVodMode ? (ch.slot.vodPlaybackRate || 1.0) : 1.0;
        }
      }
    }
  }

  _ensureMasterExists() {
    const active = this.getActiveSlots();
    const currentMaster = active.find((s) => this.channels.get(s.slotId)?.role === 'master');
    if (currentMaster) return currentMaster;
    const candidate = active.find((s) => {
      const ch = this.channels.get(s.slotId);
      return ch && ch.role !== 'ignore';
    });
    if (candidate) {
      const ch = this.channels.get(candidate.slotId);
      if (ch) {
        ch.role = 'master';
        this._applyChannelGateImmediate(ch);
      }
      return candidate;
    }
    return null;
  }

  getActiveSlots() {
    if (!this.slotManager) return [];
    const list = [];
    for (const id of this.slotManager.slotOrder) {
      const slot = this.slotManager.slots.get(id);
      if (slot && slot.currentStreamData && slot.video) {
        list.push(slot);
      }
    }
    return list;
  }

  /**
   * Ensure all currently playing slots are connected to the shared bus so capture starts immediately.
   */
  attachAllActiveSlots() {
    this.ensureAudioContext();
    const active = this.getActiveSlots();
    for (const slot of active) {
      if (!this.channels.has(slot.slotId)) {
        this.attachSlot(slot);
      }
    }
    this._ensureMasterExists();
    this._notify();
  }

  setSlotUserVolume(slotId, percent) {
    const ch = this.channels.get(slotId);
    if (!ch || !this.audioCtx) return;
    const gainVal = Math.max(0, Math.min(2.0, Number(percent) / 100));
    ch.userGain.gain.setTargetAtTime(gainVal, this.audioCtx.currentTime, 0.015);
  }

  setSlotRole(slotId, nextRole) {
    this.attachAllActiveSlots();
    const ch = this.channels.get(slotId);
    if (!ch) return;

    if (nextRole === 'master') {
      for (const other of this.channels.values()) {
        if (other.slotId !== slotId && other.role === 'master') {
          other.role = 'unique';
          other.tracker.reset();
          this._applyChannelGateImmediate(other);
        }
      }
    }

    ch.role = nextRole;
    ch.tracker.reset();
    if (nextRole === 'ignore') {
      this._clearSlotTimers(ch);
      ch.slot?.setAudioSyncProtection?.(false);
      this._setAudioDelay(ch, 0, 0.02);
      ch.videoDelaySec = 0;
      ch.appliedDelaySec = 0;
      ch.manualNudgeSec = 0;
      ch.measuredOffsetSec = 0;
      ch.locked = false;
    }

    if (nextRole !== 'master') {
      this._ensureMasterExists();
    }
    this._applyChannelGateImmediate(ch);
    this._notify();
  }

  setPhaseLock(enabled) {
    this.phaseLockEnabled = Boolean(enabled);
    if (this.phaseLockEnabled) {
      this.attachAllActiveSlots();
      this._startPhaseLockLoop();
    } else {
      this._stopPhaseLockLoop();
    }
    this._notify();
  }

  setSmartMic(enabled) {
    this.smartMicEnabled = Boolean(enabled);
    if (this.smartMicEnabled) {
      this.attachAllActiveSlots();
      for (const ch of this.channels.values()) {
        ch.tracker.reset();
      }
      this._startSmartMicLoop();
    } else {
      this._stopSmartMicLoop();
      for (const ch of this.channels.values()) {
        this._applyChannelGateImmediate(ch);
      }
    }
    this._notify();
  }

  setSensitivity(val) {
    this.sensitivity = Math.max(0, Math.min(100, Number(val) || 0));
    for (const ch of this.channels.values()) {
      ch.tracker.setSensitivity(this.sensitivity);
    }
    this._notify();
  }

  setQuietLevel(level) {
    this.quietLevel = Math.max(0, Math.min(0.5, Number(level) || 0));
    if (this.smartMicEnabled) {
      for (const ch of this.channels.values()) {
        if (ch.role === 'unique' && !ch.speaking) {
          this._rampGate(ch, this.quietLevel, 0.05);
        }
      }
    }
    this._notify();
  }

  isFeatureActive() {
    return this.hasSynced || this.phaseLockEnabled || this.smartMicEnabled;
  }

  _rampGate(ch, targetGain, timeConst = 0.02) {
    if (!ch || !this.audioCtx) return;
    ch.gateGain.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, timeConst);
  }

  _applyChannelGateImmediate(ch) {
    if (!ch || !this.audioCtx) return;
    if (ch.role === 'mute') {
      ch.speaking = false;
      this._rampGate(ch, 0, 0.02);
    } else if (ch.role === 'master' || ch.role === 'ignore' || !this.smartMicEnabled) {
      ch.speaking = ch.role === 'master';
      this._rampGate(ch, 1.0, 0.02);
    } else {
      // unique role with smartMicEnabled
      ch.speaking = ch.tracker.isOpen;
      this._rampGate(ch, ch.speaking ? 1.0 : this.quietLevel, 0.03);
    }
  }

  _setAudioDelay(ch, targetSec, timeConst = 0.015) {
    if (!ch) return;
    const clamped = Math.max(0, Math.min(MAX_AUDIO_DELAY_SEC, Number(targetSec) || 0));
    ch.audioDelaySec = clamped;
    ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
    if (this.audioCtx && ch.delayNode) {
      const now = this.audioCtx.currentTime;
      try {
        ch.delayNode.delayTime.cancelScheduledValues(now);
      } catch (_) {}
      ch.delayNode.delayTime.setTargetAtTime(clamped, now, timeConst);
    }
  }

  _normalizeAudioDelays(channels) {
    const active = channels.filter((ch) => ch && ch.role !== 'ignore');
    if (active.length < 2) return;
    let minDelay = Infinity;
    for (const ch of active) {
      if (ch.audioDelaySec < minDelay) minDelay = ch.audioDelaySec;
    }
    if (minDelay > 0.005 && Number.isFinite(minDelay)) {
      for (const ch of active) {
        this._setAudioDelay(ch, ch.audioDelaySec - minDelay, 0.02);
      }
    }
  }

  _measurePairOffsetSec(chA, chB, options) {
    const pairSamples = Math.min(RING_CAPACITY, chA.ring.filled, chB.ring.filled);
    if (pairSamples < SAMPLE_RATE * 1.5) {
      return { offsetSec: 0, psr: 0, locked: false, reason: 'insufficient_audio' };
    }
    const bufA = chA.ring.readLatest(pairSamples);
    const bufB = chB.ring.readLatest(pairSamples);
    const res = estimateDelayGccPhat(bufA, bufB, SAMPLE_RATE, options);

    // Compensate for asynchronous AudioWorklet chunk framing via shared AudioContext currentFrame
    let clockDiffSec = 0;
    if (chA.ring.lastEndFrame > 0 && chB.ring.lastEndFrame > 0 && this.audioCtx?.sampleRate) {
      const diff = (chA.ring.lastEndFrame - chB.ring.lastEndFrame) / this.audioCtx.sampleRate;
      if (Math.abs(diff) < 0.25) clockDiffSec = diff;
    }

    // Compensate for existing post-tap DelayNode values so offsetSec reflects speaker output timing
    const effectiveOffset = res.offsetSec + clockDiffSec - (chB.audioDelaySec - chA.audioDelaySec);
    return { ...res, offsetSec: effectiveOffset };
  }

  _startPhaseLockLoop() {
    this._stopPhaseLockLoop();
    this._phaseLockTimer = setInterval(() => {
      if (!this.phaseLockEnabled || this.isAligning) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      this.alignAll({ isDriftCorrection: true }).catch(() => {});
    }, 12000);
  }

  _stopPhaseLockLoop() {
    if (this._phaseLockTimer) {
      clearInterval(this._phaseLockTimer);
      this._phaseLockTimer = null;
    }
  }

  _startSmartMicLoop() {
    this._stopSmartMicLoop();
    this._smartMicTimer = setInterval(() => {
      if (!this.smartMicEnabled) return;
      const master = this._getMasterChannel();
      if (!master) return;

      const masterDelaySamples = Math.round((master.audioDelaySec || 0) * SAMPLE_RATE);
      const refFrame = master.ring.readFrameDelayed(masterDelaySamples);
      let changed = false;

      for (const ch of this.channels.values()) {
        if (ch.role === 'mute') {
          if (ch.speaking) {
            ch.speaking = false;
            changed = true;
          }
          continue;
        }
        if (ch.role !== 'unique') continue;
        if (!ch.slot?.video || ch.slot.video.paused || ch.slot.video.readyState < 2) {
          if (ch.speaking) {
            ch.speaking = false;
            this._rampGate(ch, this.quietLevel, 0.12);
            changed = true;
          }
          continue;
        }

        const prevOpen = ch.speaking;
        const folDelaySamples = Math.round((ch.audioDelaySec || 0) * SAMPLE_RATE);
        const folFrame = ch.ring.readFrameDelayed(folDelaySamples);
        const { isOpen } = ch.tracker.processFrame(refFrame, folFrame);
        if (isOpen !== prevOpen) {
          ch.speaking = isOpen;
          // Fast attack (15ms) so first syllable is never clipped; smooth release (180ms)
          this._rampGate(ch, isOpen ? 1.0 : this.quietLevel, isOpen ? 0.015 : 0.18);
          changed = true;
        }
      }

      if (changed) {
        this._notify();
      }
    }, 32);
  }

  _stopSmartMicLoop() {
    if (this._smartMicTimer) {
      clearInterval(this._smartMicTimer);
      this._smartMicTimer = null;
    }
  }

  _getMasterChannel() {
    for (const ch of this.channels.values()) {
      if (ch.role === 'master') return ch;
    }
    return null;
  }

  /**
   * Run GCC-PHAT alignment across all participating (non-ignored) active slots.
   */
  async alignAll({ isDriftCorrection = false } = {}) {
    if (this.isAligning) return { alignedCount: 0, skipped: true };
    this.attachAllActiveSlots();

    const active = this.getActiveSlots();
    const participants = active
      .map((s) => this.channels.get(s.slotId))
      .filter((ch) => ch && ch.role !== 'ignore' && ch.slot.video && ch.slot.video.readyState >= 2 && !ch.slot.video.paused);

    if (participants.length < 2) {
      return { alignedCount: 0, error: '需至少打开 2 个播放中的窗口' };
    }

    const master = participants.find((ch) => ch.role === 'master') || participants[0];
    if (master.role !== 'master') {
      master.role = 'master';
    }

    this.isAligning = true;
    this._notify();

    try {
      // Wait briefly if channels were just attached so we have enough PCM for wide-lag GCC-PHAT
      const minSamples = isDriftCorrection ? SAMPLE_RATE * 4.0 : SAMPLE_RATE * 6.0;
      const waitDeadline = Date.now() + (isDriftCorrection ? 4500 : 6500);
      while (Date.now() < waitDeadline) {
        const minFilled = participants.reduce((m, ch) => Math.min(m, ch.ring.filled), Infinity);
        if (minFilled >= minSamples) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const maxFilledMaster = master.ring.filled;
      if (maxFilledMaster < SAMPLE_RATE * 1.5) {
        return { alignedCount: 0, error: '音频样本不足，请稍等片刻后重试' };
      }

      const measureOpts = {
        maxLagSec: isDriftCorrection ? 3.5 : 18.0,
        minPsr: isDriftCorrection ? 5.5 : 5.6
      };

      const rawEntries = [
        { slotId: master.slotId, offsetSec: 0, locked: true, psr: 99 }
      ];
      const lockedMap = new Map([[master.slotId, { ch: master, offsetSec: 0 }]]);
      const unlockedFollowers = [];

      for (const ch of participants) {
        if (ch.slotId === master.slotId) continue;
        await new Promise((r) => setTimeout(r, 0));
        const res = this._measurePairOffsetSec(master, ch, measureOpts);
        ch.locked = res.locked;
        if (res.locked) {
          ch.measuredOffsetSec = res.offsetSec;
          lockedMap.set(ch.slotId, { ch, offsetSec: res.offsetSec });
          rawEntries.push({
            slotId: ch.slotId,
            offsetSec: res.offsetSec,
            locked: true,
            psr: res.psr
          });
        } else {
          unlockedFollowers.push(ch);
        }
      }

      // Transitive fallback: if Master was talking loudly over a follower, bridge via another locked follower
      if (unlockedFollowers.length > 0 && lockedMap.size >= 2) {
        const bridges = Array.from(lockedMap.values()).filter((e) => e.ch.slotId !== master.slotId);
        for (const ch of unlockedFollowers) {
          for (const bridge of bridges) {
            await new Promise((r) => setTimeout(r, 0));
            const res = this._measurePairOffsetSec(bridge.ch, ch, measureOpts);
            if (res.locked) {
              const combinedOffset = bridge.offsetSec + res.offsetSec;
              ch.locked = true;
              ch.measuredOffsetSec = combinedOffset;
              lockedMap.set(ch.slotId, { ch, offsetSec: combinedOffset });
              rawEntries.push({
                slotId: ch.slotId,
                offsetSec: combinedOffset,
                locked: true,
                psr: res.psr
              });
              break;
            }
          }
        }
      }

      const lockedFollowers = lockedMap.size - 1;
      if (lockedFollowers === 0) {
        return { alignedCount: 0, error: '未检测到共同音源，请确认窗口正在播放相同内容' };
      }

      const allVod = participants.every((ch) => Boolean(ch.slot?.isVodMode));
      const plan = computeSyncPlan(rawEntries, { isVodGroup: allVod });

      // Enable live-edge snapback protection on ALL aligned slots BEFORE seeking/pausing
      let maxHoldMs = 0;
      let usedCoarseVideoSeek = false;
      for (const step of plan) {
        const ch = this.channels.get(step.slotId);
        if (!ch) continue;
        if (!allVod) {
          ch.slot?.setAudioSyncProtection?.(true);
        }
        const delta = step.delayToApplySec;
        if (isDriftCorrection) {
          if (Math.abs(delta) < 0.012) continue;
          const res = this._applyFineShift(ch, delta, { allowForward: allVod });
          if (res.usedVideoSeek) usedCoarseVideoSeek = true;
          if (res.holdMs > maxHoldMs) maxHoldMs = res.holdMs;
        } else {
          const res = this._applyShift(ch, delta, { allowForward: allVod });
          if (res.usedVideoSeek) usedCoarseVideoSeek = true;
          if (res.holdMs > maxHoldMs) maxHoldMs = res.holdMs;
        }
      }

      this._normalizeAudioDelays(participants);
      this.hasSynced = true;

      // After any coarse video seek/pause (which introduces 150-400ms Chrome MSE decode variance),
      // schedule an automatic silent DelayNode fine-lock pass so audio locks to <5ms with zero echo!
      if (!isDriftCorrection && usedCoarseVideoSeek) {
        if (this._postVerifyTimer) clearTimeout(this._postVerifyTimer);
        const verifyDelayMs = Math.min(18000, maxHoldMs + 4200);
        this._postVerifyTimer = setTimeout(() => {
          this._postVerifyTimer = null;
          if (!this.hasSynced || this.isAligning) return;
          this.alignAll({ isDriftCorrection: true }).catch(() => {});
        }, verifyDelayMs);
      }

      return {
        alignedCount: lockedFollowers + 1,
        lockedFollowers,
        totalParticipants: participants.length
      };
    } finally {
      this.isAligning = false;
      this._notify();
    }
  }

  _applyShift(ch, delaySec, { allowForward = false } = {}) {
    const video = ch.slot?.video;
    if (!video) return { holdMs: 0, usedVideoSeek: false };

    this._clearSlotTimers(ch);

    if (Math.abs(delaySec) < 0.006) return { holdMs: 0, usedVideoSeek: false };

    // Up to 750ms positive delay: apply directly on sample-accurate DelayNode (instant <2ms audio lock, zero seek jitter)
    if (delaySec > 0 && delaySec <= COARSE_SEEK_THRESHOLD_SEC && ch.audioDelaySec + delaySec <= MAX_AUDIO_DELAY_SEC) {
      this._setAudioDelay(ch, ch.audioDelaySec + delaySec, 0.02);
      return { holdMs: 0, usedVideoSeek: false };
    }

    // Forward shift (VOD or reducing existing audio delay)
    if (delaySec < 0) {
      const adv = Math.abs(delaySec);
      if (ch.audioDelaySec >= adv) {
        this._setAudioDelay(ch, ch.audioDelaySec - adv, 0.02);
        return { holdMs: 0, usedVideoSeek: false };
      }
      if (allowForward) {
        const rem = adv - ch.audioDelaySec;
        if (ch.audioDelaySec > 0) {
          this._setAudioDelay(ch, 0, 0.02);
        }
        const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
        video.currentTime = Math.min(dur - 0.5, video.currentTime + rem);
        ch.videoDelaySec -= rem;
        ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
        ch.ring.clear();
        return { holdMs: 0, usedVideoSeek: true };
      }
      return { holdMs: 0, usedVideoSeek: false };
    }

    // Larger delay (> 750ms or DelayNode overflow): seek video+audio back within contiguous local buffer
    const curTime = video.currentTime || 0;
    const { start: bufStart } = getContiguousBufferedRange(video, curTime);
    const availableBack = Math.max(0, curTime - bufStart);

    const curAudioDelay = ch.audioDelaySec || 0;
    const totalDelayNeeded = delaySec + curAudioDelay;
    if (curAudioDelay > 0) {
      this._setAudioDelay(ch, 0, 0.02);
    }

    ch.slot._syncSeekGraceUntil = Date.now() + Math.max(4500, Math.round(totalDelayNeeded * 1000) + 3000);
    if (ch.slot.hls?.config) {
      ch.slot.hls.config.maxBufferLength = Math.max(ch.slot.hls.config.maxBufferLength || 30, Math.ceil(totalDelayNeeded + 30));
    }

    if (availableBack >= totalDelayNeeded + 0.3) {
      video.addEventListener?.('seeked', () => ch.ring.clear(), { once: true });
      video.currentTime = Math.max(bufStart + 0.05, curTime - totalDelayNeeded);
      ch.videoDelaySec += totalDelayNeeded;
      ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
      ch.ring.clear();
      return { holdMs: 0, usedVideoSeek: true };
    }

    const seekPart = Math.max(0, availableBack - 0.25);
    if (seekPart > 0.15) {
      video.addEventListener?.('seeked', () => ch.ring.clear(), { once: true });
      video.currentTime = Math.max(bufStart + 0.05, curTime - seekPart);
    }
    const holdSec = Math.min(18, Math.max(0, totalDelayNeeded - seekPart));
    let holdMs = 0;
    if (holdSec > 0.08) {
      holdMs = Math.round(holdSec * 1000);
      video.pause();
      ch._holdTimer = setTimeout(() => {
        ch._holdTimer = null;
        if (!ch.slot?.isUserPaused) {
          video.play().catch(() => {});
        }
        ch.ring.clear();
      }, holdMs);
    }
    ch.videoDelaySec += totalDelayNeeded;
    ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
    ch.ring.clear();
    return { holdMs, usedVideoSeek: true };
  }

  _applyFineShift(ch, delaySec, { allowForward = false } = {}) {
    const video = ch.slot?.video;
    if (!video) return { holdMs: 0, usedVideoSeek: false };

    // Always prefer exact sample-accurate DelayNode for residuals up to 1.4s (zero echo, zero MSE slip)
    if (delaySec > 0 && ch.audioDelaySec + delaySec <= MAX_AUDIO_DELAY_SEC - 0.2) {
      this._setAudioDelay(ch, ch.audioDelaySec + delaySec, 0.025);
      return { holdMs: 0, usedVideoSeek: false };
    }
    if (delaySec < 0 && ch.audioDelaySec >= Math.abs(delaySec)) {
      this._setAudioDelay(ch, ch.audioDelaySec + delaySec, 0.025);
      return { holdMs: 0, usedVideoSeek: false };
    }
    return this._applyShift(ch, delaySec, { allowForward });
  }

  /**
   * Manual ±50ms nudge on a single slot.
   * deltaMs < 0 => delay this slot more (shift backward in time).
   * deltaMs > 0 => advance this slot earlier (shift forward in time).
   */
  nudgeSlot(slotId, deltaMs) {
    this.attachAllActiveSlots();
    const ch = this.channels.get(slotId);
    if (!ch || ch.role === 'ignore' || !ch.slot?.video) return;

    const deltaSec = deltaMs / 1000;
    ch.manualNudgeSec += deltaSec;
    if (!ch.slot.isVodMode) {
      ch.slot.setAudioSyncProtection?.(true);
    }

    if (deltaSec < 0) {
      // Delay this slot more
      const addDelay = Math.abs(deltaSec);
      if (ch.audioDelaySec + addDelay <= MAX_AUDIO_DELAY_SEC) {
        this._setAudioDelay(ch, ch.audioDelaySec + addDelay, 0.015);
      } else {
        const overflow = ch.audioDelaySec + addDelay;
        this._setAudioDelay(ch, 0, 0.015);
        ch.slot.video.currentTime = Math.max(0, ch.slot.video.currentTime - overflow);
        ch.videoDelaySec += overflow;
        ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
      }
    } else if (deltaSec > 0) {
      // Advance this slot earlier
      if (ch.audioDelaySec >= deltaSec) {
        this._setAudioDelay(ch, ch.audioDelaySec - deltaSec, 0.015);
      } else {
        const rem = deltaSec - ch.audioDelaySec;
        if (ch.audioDelaySec > 0) {
          this._setAudioDelay(ch, 0, 0.015);
        }
        // Delay all other participating slots on their DelayNode so even a live-edge slot advances glitch-free!
        const others = Array.from(this.channels.values()).filter(
          (other) => other.slotId !== ch.slotId && other.role !== 'ignore'
        );
        if (others.length > 0 && others.every((o) => o.audioDelaySec + rem <= MAX_AUDIO_DELAY_SEC)) {
          for (const other of others) {
            this._setAudioDelay(other, other.audioDelaySec + rem, 0.015);
          }
        } else {
          const video = ch.slot.video;
          if (video.buffered && video.buffered.length > 0) {
            const { end: bufEnd } = getContiguousBufferedRange(video, video.currentTime);
            const maxSeek = Math.max(video.currentTime, bufEnd - 0.15);
            video.currentTime = Math.min(maxSeek, video.currentTime + rem);
            ch.videoDelaySec -= rem;
            ch.appliedDelaySec = ch.videoDelaySec + ch.audioDelaySec;
          }
        }
      }
    }

    this._normalizeAudioDelays(Array.from(this.channels.values()));
    this.hasSynced = true;
    this._notify();
  }

  /**
   * Reset all sync offsets, timers, and gate attenuation back to independent default playback.
   */
  resetAll() {
    this.phaseLockEnabled = false;
    this.smartMicEnabled = false;
    this.hasSynced = false;
    this._stopPhaseLockLoop();
    this._stopSmartMicLoop();
    if (this._postVerifyTimer) {
      clearTimeout(this._postVerifyTimer);
      this._postVerifyTimer = null;
    }

    for (const ch of this.channels.values()) {
      this._clearSlotTimers(ch);
      ch.slot?.setAudioSyncProtection?.(false);
      this._setAudioDelay(ch, 0, 0.02);
      ch.gateGain.gain.setTargetAtTime(1.0, this.audioCtx?.currentTime || 0, 0.02);
      ch.measuredOffsetSec = 0;
      ch.videoDelaySec = 0;
      ch.appliedDelaySec = 0;
      ch.manualNudgeSec = 0;
      ch.locked = false;
      ch.tracker.reset();
      ch.speaking = ch.role === 'master';
      if (ch.role === 'mute') {
        ch.role = 'unique';
      }
    }
    this._notify();
  }

  getSnapshot() {
    const activeSlots = this.getActiveSlots();
    const rows = activeSlots.map((slot) => {
      const ch = this.channels.get(slot.slotId);
      const role = ch?.role || (activeSlots[0]?.slotId === slot.slotId ? 'master' : 'unique');
      return {
        slotId: slot.slotId,
        streamer: slot.currentStreamData?.streamer || slot.currentStreamData?.channelId || `窗口 #${slot.slotId}`,
        role,
        speaking: Boolean(ch?.speaking),
        appliedDelaySec: ch?.appliedDelaySec || 0,
        manualNudgeSec: ch?.manualNudgeSec || 0,
        locked: Boolean(ch?.locked)
      };
    });

    return {
      isAligning: this.isAligning,
      hasSynced: this.hasSynced,
      phaseLockEnabled: this.phaseLockEnabled,
      smartMicEnabled: this.smartMicEnabled,
      sensitivity: this.sensitivity,
      quietLevel: this.quietLevel,
      active: this.isFeatureActive(),
      rows
    };
  }

  _notify() {
    this.onChange(this.getSnapshot());
  }
}
