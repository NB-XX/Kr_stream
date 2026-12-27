/**
 * KRStream SOOP VOD Playback Controller
 * Coordinates per-slot VOD replay capabilities:
 * - Chat XML danmaku replay (5-min chunks via ChatLoadSplit.php -> DanmakuEngine)
 * - Real-time bilingual video subtitle overlay (30-min chunks -> SubtitleEngine)
 * - Full-VOD subtitle extraction, search, auto-sync tracking & SRT export
 * - Stat activity heatmap graph (Chat / Viewer / UP curves above progress bar)
 * - Clip/Catch distribution markers along the progress bar
 */

import { getSubtitleLangObj } from './subtitle-engine.js';
import {
  parseSoopVodChatXml,
  parseChzzkVodChats,
  buildSrtFromSubtitles,
  formatVodTime,
  computeVodWallClockMs,
  formatWallClockTime,
  mapGlobalSecondsToPart
} from './soop-vod-utils.js';

const SUB_CHUNK_SEC = 1800;

export class VodPlaybackController {
  constructor(slot) {
    this.slot = slot;
    this._sessionToken = 0;
    this._tickTimer = null;

    // Danmaku replay state (SOOP XML chunks + Chzzk sliding chat stream)
    this._chatChunks = new Map(); // `${partIdx}:${chunkStart}` -> items[]
    this._chatInFlight = new Set();
    this._chzzkChat = { partIdx: -1, items: [], coveredFromMs: Infinity, coveredToMs: -1, nextMs: null, inFlight: false, exhausted: false };
    this._lastChatSec = -1;
    this._lastChatPartIdx = -1;

    // Overlay subtitle state
    this._subChunks = new Map(); // `${partIdx}:${lang}:${chunkStart}` -> list[]
    this._subInFlight = new Set();
    this._lastRenderedSubKey = '';

    // Full-VOD subtitle extraction state (for panel search & SRT export)
    this.fullSubsLang = 'zh_CN';
    this.fullSubsByLang = new Map(); // langCode -> [{ msg, pos, absolutePos, partIndex }]
    this._fullSubsByLangPart = new Map(); // `${langCode}:${partIndex}` -> items[]
    this.isFetchingFullSubs = false;
    this.fullSubsProgressText = '';
    this.fullSubsAutoSync = true;

    // Stat graph state ('off' | 'chat' | 'viewer' | 'up')
    this.statMode = 'off';
    this._statCache = new Map(); // mode -> { cnt, text }
    this._statResizeObserver = null;

    // Clip map state
    this.clipMapItems = [];
    this.clipMapLoaded = false;
    this.isScanningClips = false;
  }

  resetForNewVod() {
    this._sessionToken += 1;
    this.stop();
    this._chatChunks.clear();
    this._chatInFlight.clear();
    this._resetChzzkChatBuffer();
    this._lastChatSec = -1;
    this._lastChatPartIdx = -1;

    this._subChunks.clear();
    this._subInFlight.clear();
    this._lastRenderedSubKey = '';

    this.fullSubsByLang.clear();
    this._fullSubsByLangPart.clear();
    this.isFetchingFullSubs = false;
    this.fullSubsProgressText = '';

    this.statMode = 'off';
    this._statCache.clear();
    this.hideStatGraphUI();

    this.clipMapItems = [];
    this.clipMapLoaded = false;
    this.isScanningClips = false;
    this.renderClipMarkers();
  }

  start() {
    this.stop();
    if (!this.slot?.isVodMode) return;
    this._lastChatSec = -1;
    this._lastChatPartIdx = this.slot.currentVodPartIndex;
    this._lastRenderedSubKey = '';
    this.slot.danmakuEngine?.initSoopManifest?.();

    this._tickTimer = setInterval(() => this.tick(), 250);
    this.tick();
  }

  stop() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    this._lastRenderedSubKey = '';
  }

  _resetChzzkChatBuffer(partIdx = -1) {
    this._chzzkChat = {
      partIdx,
      items: [],
      coveredFromMs: Infinity,
      coveredToMs: -1,
      nextMs: null,
      inFlight: false,
      exhausted: false
    };
  }

  onPartChanged() {
    this._lastChatSec = -1;
    this._lastChatPartIdx = this.slot.currentVodPartIndex;
    this._resetChzzkChatBuffer(this.slot.currentVodPartIndex);
    this._lastRenderedSubKey = '';
    this.slot.subtitleEngine?.clearSubtitle?.();
    this.renderStatGraphCanvas();
    this.renderClipMarkers();
    this.tick();
  }

  onSubtitleSettingsChanged() {
    this._lastRenderedSubKey = '';
    this.syncSubtitleOverlay(true);
  }

  getActiveWallClockMs() {
    if (!this.slot?.isVodMode) return NaN;
    const curSec = this.slot.video?.currentTime || 0;
    return computeVodWallClockMs(this.slot.vodParts, this.slot.currentVodPartIndex, curSec);
  }

  tick() {
    if (!this.slot?.isVodMode || !this.slot.video) return;
    const partIdx = this.slot.currentVodPartIndex;
    const part = this.slot.vodParts?.[partIdx];
    const curSec = Math.max(0, this.slot.video.currentTime || 0);

    // 1. Update real wall-clock display on unified bottom bar
    if (this.slot.vodWallTimeText) {
      const epochMs = computeVodWallClockMs(this.slot.vodParts, partIdx, curSec);
      const formatted = Number.isFinite(epochMs) ? formatWallClockTime(epochMs) : '';
      if (this.slot.vodWallTimeText.textContent !== formatted) {
        this.slot.vodWallTimeText.textContent = formatted;
        this.slot.vodWallTimeText.style.display = formatted ? 'inline-block' : 'none';
      }
    }

    // 2. Danmaku replay (SOOP XML or Chzzk JSON chats)
    const platform = this.slot.currentStreamData?.platform || 'soop';
    if (this.slot.danmakuEngine?.enabled) {
      if (platform === 'chzzk' && part?.videoChatEnabled && part?.videoNo) {
        this._tickChzzkDanmaku(partIdx, part, curSec);
      } else if (part?.chatUrl) {
        this._tickDanmaku(partIdx, part, curSec);
      } else {
        this._lastChatSec = curSec;
      }
    } else {
      this._lastChatSec = curSec;
    }

    // 3. Video subtitle overlay
    if ((part?.fileInfoKey || part?.fileKey) && this.slot.subtitleEngine?.enabled) {
      this.syncSubtitleOverlay(false);
    }

    // 4. Sync panel full-subtitle highlight & current wall-clock display
    window.__KRSTREAM_APP__?.onVodPlaybackTick?.(this.slot, this.slot.getGlobalVodTime());
  }

  /* ================= Danmaku XML Replay ================= */

  _tickDanmaku(partIdx, part, curSec) {
    const chatDur = Math.max(60, Number(this.slot.currentStreamData?.chatDuration) || 300);
    const chunkStart = Math.floor(curSec / chatDur) * chatDur;
    this._ensureChatChunk(partIdx, part, chunkStart);

    // Prefetch next chunk 45s before boundary
    const partDur = Number(part.durationSec) || 0;
    if ((curSec - chunkStart) > chatDur - 45 && (partDur === 0 || chunkStart + chatDur < partDur)) {
      this._ensureChatChunk(partIdx, part, chunkStart + chatDur);
    }

    if (this.slot.video.paused) {
      this._lastChatSec = curSec;
      return;
    }

    if (this._lastChatPartIdx !== partIdx || this._lastChatSec < 0 || Math.abs(curSec - this._lastChatSec) > 2.5) {
      this._lastChatPartIdx = partIdx;
      this._lastChatSec = Math.max(0, curSec - 0.35);
      return;
    }

    const fromSec = this._lastChatSec;
    this._lastChatSec = curSec;
    if (curSec <= fromSec) return;

    const key = `${partIdx}:${chunkStart}`;
    const list = this._chatChunks.get(key);
    if (!list || list.length === 0) return;

    // Binary search first index with timeSec > fromSec
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].timeSec <= fromSec) lo = mid + 1;
      else hi = mid;
    }

    let emitted = 0;
    for (let i = lo; i < list.length && emitted < 14; i += 1) {
      const item = list[i];
      if (item.timeSec > curSec) break;
      if (item.isOgq && item.ogqImageUrl) {
        const safeUrl = item.ogqImageUrl.replace(/"/g, '&quot;');
        const safeMsg = item.msg
          ? ` ${item.msg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`
          : '';
        this.slot.danmakuEngine.addDanmaku(
          `<img class="danmaku-emoji" src="${safeUrl}" alt="" />${safeMsg}`,
          item.userNick,
          { isRawHtml: true, isMember: item.isMember, platform: 'soop' }
        );
      } else if (item.msg) {
        this.slot.danmakuEngine.addDanmaku(item.msg, item.userNick, {
          isMember: item.isMember,
          platform: 'soop'
        });
      }
      emitted += 1;
    }
  }

  _ensureChatChunk(partIdx, part, chunkStart) {
    const key = `${partIdx}:${chunkStart}`;
    if (this._chatChunks.has(key) || this._chatInFlight.has(key)) return;
    this._chatInFlight.add(key);
    const token = this._sessionToken;

    chrome.runtime.sendMessage({
      action: 'GET_SOOP_VOD_CHAT_CHUNK',
      payload: { chatUrl: part.chatUrl, startTime: chunkStart }
    }).then((res) => {
      if (this._sessionToken !== token) return;
      const xml = res?.success ? (res.data?.xml || '') : '';
      const parsed = parseSoopVodChatXml(xml, Number(part.cumulativeStartSec) || 0);
      this._chatChunks.set(key, parsed);
    }).catch(() => {
      if (this._sessionToken === token) this._chatChunks.set(key, []);
    }).finally(() => {
      this._chatInFlight.delete(key);
    });
  }

  /* ================= Chzzk VOD Danmaku Replay ================= */

  _tickChzzkDanmaku(partIdx, part, curSec) {
    const curMs = Math.max(0, Math.floor(curSec * 1000));
    const st = this._chzzkChat;

    // Reset sliding window if part changed or user jumped outside buffered coverage
    const jumpedOutside = st.partIdx !== partIdx ||
      (st.coveredToMs >= 0 && (curMs < st.coveredFromMs - 2000 || curMs > st.coveredToMs + 15000));
    if (jumpedOutside) {
      this._resetChzzkChatBuffer(partIdx);
    }

    const activeSt = this._chzzkChat;
    if (!activeSt.inFlight && !activeSt.exhausted) {
      if (activeSt.coveredToMs < 0) {
        this._fetchChzzkChatBatch(partIdx, part, curMs, true);
      } else if (curMs >= activeSt.coveredToMs - 25000 && Number.isFinite(activeSt.nextMs) && activeSt.nextMs > activeSt.coveredToMs) {
        this._fetchChzzkChatBatch(partIdx, part, activeSt.nextMs, false);
      }
    }

    if (this.slot.video.paused) {
      this._lastChatSec = curSec;
      return;
    }

    if (this._lastChatPartIdx !== partIdx || this._lastChatSec < 0 || Math.abs(curSec - this._lastChatSec) > 2.5) {
      this._lastChatPartIdx = partIdx;
      this._lastChatSec = Math.max(0, curSec - 0.35);
      return;
    }

    const fromSec = this._lastChatSec;
    this._lastChatSec = curSec;
    if (curSec <= fromSec) return;

    const list = activeSt.items;
    if (!list || list.length === 0) return;

    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].timeSec <= fromSec) lo = mid + 1;
      else hi = mid;
    }

    let emitted = 0;
    for (let i = lo; i < list.length && emitted < 14; i += 1) {
      const item = list[i];
      if (item.timeSec > curSec) break;
      if (item.msg) {
        this.slot.danmakuEngine.addDanmaku(item.msg, item.userNick, {
          emojis: item.emojis,
          isMember: item.isMember,
          platform: 'chzzk'
        });
      }
      emitted += 1;
    }
  }

  _fetchChzzkChatBatch(partIdx, part, reqMs, isInitial) {
    const st = this._chzzkChat;
    if (st.inFlight) return;
    st.inFlight = true;
    const token = this._sessionToken;

    chrome.runtime.sendMessage({
      action: 'GET_CHZZK_VOD_CHAT_CHUNK',
      payload: { videoNo: part.videoNo, playerMessageTime: reqMs }
    }).then((res) => {
      if (this._sessionToken !== token || this._chzzkChat !== st || st.partIdx !== partIdx) return;
      const raw = res?.success && Array.isArray(res.data?.videoChats) ? res.data.videoChats : [];
      const nextMs = res?.success && Number.isFinite(Number(res.data?.nextPlayerMessageTime))
        ? Number(res.data.nextPlayerMessageTime)
        : null;
      const parsed = parseChzzkVodChats(raw, Number(part.cumulativeStartSec) || 0);

      if (isInitial) {
        st.coveredFromMs = reqMs;
      }
      const lastItemMs = parsed.length > 0 ? Math.round(parsed[parsed.length - 1].timeSec * 1000) : reqMs;
      st.coveredToMs = Math.max(st.coveredToMs, lastItemMs, nextMs ?? reqMs + 30000);
      st.nextMs = nextMs;
      if (nextMs === null || nextMs <= reqMs) {
        st.exhausted = true;
      }

      if (parsed.length > 0) {
        if (st.items.length === 0) {
          st.items = parsed;
        } else {
          const prevMax = st.items[st.items.length - 1].timeSec;
          for (const it of parsed) {
            if (it.timeSec >= prevMax) st.items.push(it);
          }
          // Cap memory on very long 10h+ replays while preserving upcoming chats
          if (st.items.length > 8000) {
            st.items = st.items.slice(st.items.length - 5000);
            st.coveredFromMs = Math.round(st.items[0].timeSec * 1000);
          }
        }
      }
    }).catch(() => {
      if (this._sessionToken === token && this._chzzkChat === st) {
        const retryMs = reqMs + 15000;
        st.coveredToMs = Math.max(st.coveredToMs, retryMs);
        if (!Number.isFinite(st.nextMs) || st.nextMs <= st.coveredToMs) {
          st.nextMs = retryMs + 1;
        }
      }
    }).finally(() => {
      st.inFlight = false;
    });
  }

  /* ================= Real-time Video Subtitle Overlay ================= */

  syncSubtitleOverlay(force = false) {
    const subEngine = this.slot?.subtitleEngine;
    if (!this.slot?.isVodMode || !subEngine || !subEngine.enabled) return;

    const partIdx = this.slot.currentVodPartIndex;
    const part = this.slot.vodParts?.[partIdx];
    const titleNo = part?.titleNo || this.slot.currentStreamData?.titleNo || '';
    const fileInfoKey = part?.fileInfoKey || part?.fileKey || '';
    if (!titleNo || !fileInfoKey) return;

    const curSec = Math.max(0, this.slot.video?.currentTime || 0);
    const chunkStart = Math.floor(curSec / SUB_CHUNK_SEC) * SUB_CHUNK_SEC;

    const primaryLang = getSubtitleLangObj(subEngine.primaryLang)?.soopCode || 'zh_CN';
    const secondaryLang = subEngine.isBilingual
      ? (getSubtitleLangObj(subEngine.secondaryLang)?.soopCode || 'ko_KR')
      : '';

    this._ensureSubChunk(partIdx, titleNo, fileInfoKey, primaryLang, chunkStart);
    if (secondaryLang && secondaryLang !== primaryLang) {
      this._ensureSubChunk(partIdx, titleNo, fileInfoKey, secondaryLang, chunkStart);
    }

    const partDur = Number(part.durationSec) || 0;
    if ((curSec - chunkStart) > SUB_CHUNK_SEC - 90 && (partDur === 0 || chunkStart + SUB_CHUNK_SEC < partDur)) {
      this._ensureSubChunk(partIdx, titleNo, fileInfoKey, primaryLang, chunkStart + SUB_CHUNK_SEC);
      if (secondaryLang && secondaryLang !== primaryLang) {
        this._ensureSubChunk(partIdx, titleNo, fileInfoKey, secondaryLang, chunkStart + SUB_CHUNK_SEC);
      }
    }

    const primaryList = this._getSubListForPart(partIdx, primaryLang, chunkStart);
    const secondaryList = secondaryLang && secondaryLang !== primaryLang
      ? this._getSubListForPart(partIdx, secondaryLang, chunkStart)
      : [];

    const primaryCue = this._findActiveCue(primaryList, curSec);
    const secondaryCue = secondaryList.length > 0 ? this._findActiveCue(secondaryList, curSec) : '';

    const renderKey = `${primaryCue}|${secondaryCue}`;
    if (!force && renderKey === this._lastRenderedSubKey) return;
    this._lastRenderedSubKey = renderKey;

    if (primaryCue || secondaryCue) {
      subEngine.renderSubtitle('', {
        primary: primaryCue || secondaryCue,
        secondary: primaryCue ? secondaryCue : ''
      });
    } else {
      subEngine.clearSubtitle();
    }
  }

  _getSubListForPart(partIdx, langCode, chunkStart) {
    // Prefer full-VOD cache if already fetched for this language (O(1) per-part bucket lookup)
    if (this.fullSubsByLang.has(langCode)) {
      return this._fullSubsByLangPart.get(`${langCode}:${partIdx}`) || [];
    }
    return this._subChunks.get(`${partIdx}:${langCode}:${chunkStart}`) || [];
  }

  _findActiveCue(list, curSec) {
    if (!Array.isArray(list) || list.length === 0) return '';
    // Binary search last cue with pos <= curSec
    let lo = 0;
    let hi = list.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].pos <= curSec) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return '';
    const cue = list[idx];
    const nextPos = idx + 1 < list.length ? list[idx + 1].pos : cue.pos + 5;
    const endPos = Math.min(nextPos, cue.pos + 6.5);
    return curSec <= endPos ? (cue.msg || '') : '';
  }

  _ensureSubChunk(partIdx, titleNo, fileInfoKey, langCode, chunkStart) {
    if (this.fullSubsByLang.has(langCode)) return;
    const key = `${partIdx}:${langCode}:${chunkStart}`;
    if (this._subChunks.has(key) || this._subInFlight.has(key)) return;
    this._subInFlight.add(key);
    const token = this._sessionToken;

    chrome.runtime.sendMessage({
      action: 'GET_SOOP_VOD_SUBS_CHUNK',
      payload: { titleNo, fileInfoKey, lang: langCode, startTime: chunkStart }
    }).then((res) => {
      if (this._sessionToken !== token) return;
      const list = (res?.success && Array.isArray(res.data?.list)) ? res.data.list : [];
      list.sort((a, b) => a.pos - b.pos);
      this._subChunks.set(key, list);
      this.syncSubtitleOverlay(true);
    }).catch(() => {
      if (this._sessionToken === token) this._subChunks.set(key, []);
    }).finally(() => {
      this._subInFlight.delete(key);
    });
  }

  /* ================= Full-VOD Subtitle Extractor ================= */

  async fetchFullSubtitles(langCode = 'zh_CN', onUpdate = () => {}) {
    if (!this.slot?.isVodMode || this.isFetchingFullSubs) return [];
    const parts = this.slot.vodParts || [];
    const defaultTitleNo = this.slot.currentStreamData?.titleNo || '';
    if (!parts.length || !defaultTitleNo) return [];

    const token = this._sessionToken;
    this.fullSubsLang = langCode;
    this.isFetchingFullSubs = true;
    this.fullSubsProgressText = '拉取中...';
    onUpdate();

    const collected = [];
    const seen = new Set();

    try {
      for (let i = 0; i < parts.length; i += 1) {
        if (this._sessionToken !== token) return [];
        const p = parts[i];
        const fKey = p.fileInfoKey || p.fileKey || '';
        const tNo = p.titleNo || defaultTitleNo;
        if (!fKey) continue;
        const dur = Math.max(1, Math.ceil(Number(p.durationSec) || 0));
        const cumSec = Number(p.cumulativeStartSec) || 0;

        for (let st = 0; st < dur; st += SUB_CHUNK_SEC) {
          if (this._sessionToken !== token) return [];
          this.fullSubsProgressText = parts.length > 1
            ? `拉取中 P${i + 1}/${parts.length} · ${formatVodTime(st)}`
            : `拉取中 · ${formatVodTime(st)}`;
          onUpdate();

          try {
            const res = await chrome.runtime.sendMessage({
              action: 'GET_SOOP_VOD_SUBS_CHUNK',
              payload: { titleNo: tNo, fileInfoKey: fKey, lang: langCode, startTime: st }
            });
            if (this._sessionToken !== token) return [];
            const list = (res?.success && Array.isArray(res.data?.list)) ? res.data.list : [];
            for (const item of list) {
              const absPos = Math.max(0, Math.round(item.pos + cumSec));
              const dedupKey = `${absPos}|${item.msg}`;
              if (seen.has(dedupKey)) continue;
              seen.add(dedupKey);
              collected.push({
                msg: item.msg,
                pos: item.pos,
                absolutePos: absPos,
                partIndex: i
              });
            }
          } catch (_) {}

          await new Promise((r) => setTimeout(r, 120));
        }
      }

      if (this._sessionToken !== token) return [];
      collected.sort((a, b) => a.absolutePos - b.absolutePos);
      this.fullSubsByLang.set(langCode, collected);
      const prefix = `${langCode}:`;
      for (const key of Array.from(this._fullSubsByLangPart.keys())) {
        if (key.startsWith(prefix)) this._fullSubsByLangPart.delete(key);
      }
      for (const item of collected) {
        const bucketKey = `${langCode}:${item.partIndex}`;
        let bucket = this._fullSubsByLangPart.get(bucketKey);
        if (!bucket) {
          bucket = [];
          this._fullSubsByLangPart.set(bucketKey, bucket);
        }
        bucket.push(item);
      }
      this.fullSubsProgressText = collected.length > 0 ? `共 ${collected.length} 条` : '暂无字幕';
      this.syncSubtitleOverlay(true);
      return collected;
    } finally {
      if (this._sessionToken === token) {
        this.isFetchingFullSubs = false;
        onUpdate();
      }
    }
  }

  downloadFullSubtitlesSrt(langCode = this.fullSubsLang) {
    const subs = this.fullSubsByLang.get(langCode) || [];
    if (!subs.length) return false;
    const srt = buildSrtFromSubtitles(subs);
    const titleNo = this.slot.currentStreamData?.titleNo || 'vod';
    const blob = new Blob([srt], { type: 'text/srt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `SOOP_${titleNo}_${langCode}.srt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  /* ================= Stat Heatmap Graph (VOD Master) ================= */

  async setStatMode(mode) {
    const cleanMode = ['chat', 'viewer', 'up'].includes(mode) ? mode : 'off';
    this.statMode = cleanMode;
    this.slot.updateVodStatButtonUI?.(cleanMode);

    if (cleanMode === 'off') {
      this.hideStatGraphUI();
      return;
    }

    const data = this.slot.currentStreamData || {};
    if (!data.stationNo || !data.bbsNo || !data.titleNo) {
      this.statMode = 'off';
      this.slot.updateVodStatButtonUI?.('off');
      this.hideStatGraphUI();
      this.slot.showToast?.('该视频暂无热度曲线');
      return;
    }

    if (!this._statCache.has(cleanMode)) {
      const token = this._sessionToken;
      try {
        const res = await chrome.runtime.sendMessage({
          action: 'GET_SOOP_VOD_STATS',
          payload: {
            titleNo: data.titleNo,
            stationNo: data.stationNo,
            bbsNo: data.bbsNo,
            mode: cleanMode
          }
        });
        if (this._sessionToken !== token || this.statMode !== cleanMode) return;
        if (!res?.success || !res.data?.cnt?.length) {
          throw new Error(res?.error || '暂无热度统计数据');
        }
        this._statCache.set(cleanMode, res.data);
      } catch (err) {
        if (this._sessionToken !== token) return;
        this.statMode = 'off';
        this.slot.updateVodStatButtonUI?.('off');
        this.hideStatGraphUI();
        this.slot.showToast?.(err?.message || '暂无热度曲线');
        return;
      }
    }

    if (this.slot.vodStatWrap) {
      this.slot.vodStatWrap.classList.add('active');
      this.slot.slotControls?.classList.add('vod-pinned');
    }
    this.renderStatGraphCanvas();
  }

  hideStatGraphUI() {
    this.slot.vodStatWrap?.classList.remove('active');
    if (this.slot.vodStatTip) this.slot.vodStatTip.style.display = 'none';
    if (this.slot.vodStatLine) this.slot.vodStatLine.style.display = 'none';
    if (!this.slot.isClipBarOpen) {
      this.slot.slotControls?.classList.remove('vod-pinned');
    }
  }

  getActiveStatSlice() {
    const stat = this._statCache.get(this.statMode);
    if (!stat || !Array.isArray(stat.cnt) || stat.cnt.length === 0) return null;
    const totalDurSec = Math.max(
      60,
      Number(this.slot.getTotalVodDuration?.()) || (stat.cnt.length * 60)
    );
    return {
      points: stat.cnt,
      text: stat.text || '%s',
      totalDurSec
    };
  }

  renderStatGraphCanvas() {
    const wrap = this.slot.vodStatWrap;
    const canvas = this.slot.vodStatCanvas;
    if (!wrap || !canvas || this.statMode === 'off') return;
    const slice = this.getActiveStatSlice();
    if (!slice) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(120, wrap.clientWidth || 320);
    const h = Math.max(36, wrap.clientHeight || 48);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const pts = slice.points;
    const totalDurSec = slice.totalDurSec;
    const maxVal = Math.max(1, ...pts.map((p) => Number(p[1]) || 0));
    const maxMin = Math.max(1, totalDurSec / 60);
    const xOf = (pt, i) => {
      const minVal = Number.isFinite(Number(pt[0])) ? Number(pt[0]) : i;
      return Math.max(0, Math.min(w, (minVal / maxMin) * w));
    };
    const yOf = (v) => h - (v / maxVal) * (h - 6) - 2;

    const colorMap = {
      chat: { stroke: '#38bdf8', fill: 'rgba(56, 189, 248, 0.24)' },
      viewer: { stroke: '#22c55e', fill: 'rgba(34, 197, 94, 0.22)' },
      up: { stroke: '#f59e0b', fill: 'rgba(245, 158, 11, 0.22)' }
    };
    const pal = colorMap[this.statMode] || colorMap.chat;

    // Draw subtle vertical chapter dividers on the heatmap matching the unified seek bar below
    const parts = this.slot.vodParts || [];
    if (parts.length > 1) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = 1;
      for (let p = 1; p < parts.length; p += 1) {
        const cx = Math.round(((Number(parts[p].cumulativeStartSec) || 0) / totalDurSec) * w) + 0.5;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, h);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.beginPath();
    ctx.moveTo(xOf(pts[0], 0), h);
    for (let i = 0; i < pts.length; i += 1) {
      ctx.lineTo(xOf(pts[i], i), yOf(Number(pts[i][1]) || 0));
    }
    ctx.lineTo(xOf(pts[pts.length - 1], pts.length - 1), h);
    ctx.closePath();
    ctx.fillStyle = pal.fill;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 1) {
      const x = xOf(pts[i], i);
      const y = yOf(Number(pts[i][1]) || 0);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = pal.stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    if (!this._statResizeObserver && typeof ResizeObserver !== 'undefined') {
      this._statResizeObserver = new ResizeObserver(() => {
        if (this.statMode !== 'off') this.renderStatGraphCanvas();
      });
      this._statResizeObserver.observe(wrap);
    }
  }

  handleStatGraphPointer(clientX, isClick = false) {
    const wrap = this.slot.vodStatWrap;
    const slice = this.getActiveStatSlice();
    if (!wrap || !slice) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const globalSec = Math.floor(ratio * slice.totalDurSec);

    if (isClick) {
      this.slot.seekToGlobalVodTime?.(globalSec);
      return;
    }

    // Find closest minute entry matching globalSec
    const targetMin = globalSec / 60;
    let bestVal = 0;
    let bestDist = Infinity;
    for (let i = 0; i < slice.points.length; i += 1) {
      const minIdx = Number.isFinite(Number(slice.points[i][0])) ? Number(slice.points[i][0]) : i;
      const dist = Math.abs(minIdx - targetMin);
      if (dist < bestDist) {
        bestDist = dist;
        bestVal = Number(slice.points[i][1]) || 0;
      }
    }

    const modeLabels = { chat: '聊天', viewer: '观众', up: 'UP' };
    const parts = this.slot.vodParts || [];
    const chapSuffix = parts.length > 1
      ? ` · P${mapGlobalSecondsToPart(globalSec, parts).partIndex + 1}`
      : '';

    if (this.slot.vodStatLine) {
      this.slot.vodStatLine.style.display = 'block';
      this.slot.vodStatLine.style.left = `${ratio * 100}%`;
    }
    if (this.slot.vodStatTip) {
      const tipText = `${formatVodTime(globalSec)}${chapSuffix} · ${modeLabels[this.statMode] || ''} ${bestVal.toLocaleString()}`;
      this.slot.vodStatTip.textContent = tipText;
      this.slot.vodStatTip.style.display = 'block';
      const tipW = this.slot.vodStatTip.offsetWidth || 130;
      const tipLeft = Math.max(4, Math.min(rect.width - tipW - 4, (clientX - rect.left) - tipW / 2));
      this.slot.vodStatTip.style.left = `${tipLeft}px`;
    }
  }

  /* ================= Clip / Catch Distribution Map ================= */

  async scanClipMap(onUpdate = () => {}) {
    if (!this.slot?.isVodMode || this.isScanningClips) return this.clipMapItems;
    const data = this.slot.currentStreamData || {};
    if (!data.channelId || !data.titleNo) return [];

    const token = this._sessionToken;
    this.isScanningClips = true;
    onUpdate();

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'GET_VOD_CLIP_MAP',
        payload: {
          platform: data.platform || 'soop',
          bjId: data.channelId,
          channelId: data.channelId,
          titleNo: data.titleNo,
          broadStart: data.broadStart || this.slot.vodParts?.[0]?.fileStart || '',
          vodParts: this.slot.vodParts || []
        }
      });
      if (this._sessionToken !== token) return [];
      this.clipMapItems = (res?.success && Array.isArray(res.data?.items)) ? res.data.items : [];
      this.clipMapLoaded = true;
      this.renderClipMarkers();
      return this.clipMapItems;
    } catch (_) {
      if (this._sessionToken === token) {
        this.clipMapLoaded = true;
      }
      return [];
    } finally {
      if (this._sessionToken === token) {
        this.isScanningClips = false;
        onUpdate();
      }
    }
  }

  renderClipMarkers() {
    const container = this.slot.vodClipMarkers;
    if (!container) return;
    if (!this.slot.isVodMode || !this.clipMapItems.length) {
      container.innerHTML = '';
      return;
    }
    const totalDurSec = Number(this.slot.getTotalVodDuration?.()) || 0;
    if (totalDurSec <= 0) {
      container.innerHTML = '';
      return;
    }

    container.innerHTML = this.clipMapItems.map((it) => {
      const pct = Math.max(0.5, Math.min(99.5, (it.seconds / totalDurSec) * 100));
      const safeTitle = String(it.title || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      const kindCls = it.kind === 'CATCH' ? ' is-catch' : '';
      return `<button type="button" class="vod-clip-marker${kindCls}" style="left:${pct.toFixed(2)}%" data-sec="${it.seconds}" title="${formatVodTime(it.seconds)} ${safeTitle}"></button>`;
    }).join('');
  }

  destroy() {
    this._sessionToken += 1;
    this.stop();
    if (this._statResizeObserver) {
      this._statResizeObserver.disconnect();
      this._statResizeObserver = null;
    }
  }
}
