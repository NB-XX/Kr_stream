/**
 * KRStream Hub - Standalone Workspace Player Logic
 * Features:
 * 1. Dynamic Multi-Screen Grid (1, 2, 3, 4, 6+ Windows, Add & Delete)
 * 2. Independent Per-Slot CDN Switcher (SOOP / Chzzk / CI.ME)
 * 3. Real-Time Live Subtitles & AI Translation (CI.ME & SOOP)
 * 4. MP4 Stream Recording (MediaRecorder with MP4 container & auto-download)
 * 5. SOOP Catch Archive Replay (实时回放 / 伪时光机)
 * 6. One-click Live Catch-up (一键追帧) & Real-world Stream Clock Auto-Sync
 * 7. Local Caching & Account Auto-Pull
 */

import { StreamResolver, PLATFORM_CDNS } from '../core/stream-resolver.js';
import { SOOP_CATEGORY_MAP } from '../core/soop-categories.js';
import { SubtitleEngine, SUBTITLE_LANGS } from './subtitle-engine.js';
import { DanmakuEngine } from './danmaku-engine.js';
import { SuperChatEngine } from './superchat-engine.js';
import {
  SoopArchiveDownloadManager,
  parseSoopTarget,
  buildArchiveFilename,
  buildVodClipFilename,
  formatArchiveDuration,
  formatArchiveBytes
} from './soop-archive-downloader.js';
import {
  extractTimestampsFromComments,
  formatVodTime,
  formatWallClockTime,
  formatShortWallClockTime,
  computeVodWallClockMs,
  findVodPositionForEpochMs,
  appendAuthQueryIfMissing,
  getVodStoryboardFrame,
  parseTimeInput,
  mapGlobalSecondsToPart
} from './soop-vod-utils.js';
import { MultiSyncManager } from './multi-sync-manager.js';
import { VodPlaybackController } from './vod-playback-controller.js';

const DEFAULT_USER_PREFS = {
  autoSc: true,
  autoDanmaku: true,
  autoSubs: true,
  subBilingual: true,
  subPrimaryLang: 'zh-CN',
  subSecondaryLang: 'ko',
  preferredQuality: 'highest',
  cdnSoop: 'global',
  cdnChzzk: 'default',
  cdnCime: 'default'
};

function getUserPrefs() {
  try {
    const raw = localStorage.getItem('krstream_user_prefs');
    if (!raw) return { ...DEFAULT_USER_PREFS };
    return { ...DEFAULT_USER_PREFS, ...JSON.parse(raw) };
  } catch (e) {
    return { ...DEFAULT_USER_PREFS };
  }
}

function saveUserPrefs(prefs) {
  const merged = { ...DEFAULT_USER_PREFS, ...prefs };
  try {
    localStorage.setItem('krstream_user_prefs', JSON.stringify(merged));
    localStorage.setItem('krstream_sc_enabled', String(merged.autoSc));
  } catch (e) {}
  return merged;
}

let nextSlotId = 1;

class StreamSlot {
  constructor(slotId, manager, initialData = null) {
    this.slotId = slotId;
    this.manager = manager;
    this.currentStreamData = initialData ? { ...initialData } : null;
    const prefs = getUserPrefs();
    const fallbackCdn = initialData?.platform === 'soop' ? 'global' : 'default';
    this.selectedCdn = initialData?.selectedCdn || this.getPreferredCdn(initialData?.platform, prefs) || fallbackCdn;

    this.hls = null;
    this.audioCtx = null;
    this.gainNode = null;
    this._audioBus = null;
    this.volumePercent = 100;
    this._lastNonZeroVolume = 100;
    this.isAudioSyncControllingRate = false;
    this.isAudioSynced = false;
    this._syncSeekGraceUntil = 0;
    this._origSynchronizeToLiveEdge = null;
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.recordingTimer = null;
    this.recordingSeconds = 0;

    // 时钟、时光机与 2.0x 追帧设置
    this.syncTimer = null;
    this.streamStartTime = 0;
    this.isCatchReplayMode = false;
    this.replayManifestUrl = null;
    this.replayTotalDuration = 0;
    this.isUserPaused = false;
    this.wasPausedResume = false;
    this.isCatchingUp = false;
    this.catchupCheckerTimer = null;
    const savedSafeLatency = parseFloat(localStorage.getItem('krstream_safe_catchup_latency') || '2.0');
    this.safeCatchupDistance = initialData?.safeCatchupDistance !== undefined 
      ? parseFloat(initialData.safeCatchupDistance) 
      : (!isNaN(savedSafeLatency) && savedSafeLatency > 0 ? savedSafeLatency : 2.0);
    this.catchupMenu = null;
    this._onDocClickCatchup = null;
    this._onDocKeydownDebug = null;
    this.toastTimer = null;
    this.hasInitialLiveSynced = false;
    this.networkRetryCount = 0;
    this.maxNetworkRetries = 4;
    this.networkRetryTimer = null;

    // 画质自适应与最高画质默认锁定
    this.isForcedHighestQuality = true;
    this.highestStallCount = 0;
    this.selectedSoopQuality = initialData?.selectedQuality || 'original';

    // CI.ME 4K UHD 状态与签名 Cookie 自动续期
    this.isCimeUhdMode = false;
    this.cimeStandardLevels = [];
    this.pendingCimeStandardHeight = null;
    this.cimeUhdRefreshTimer = null;
    this.cimeUhdResignAttempted = false;

    // 视频专业调试统计面板 (Stats for Nerds / Debug Info)
    this.debugCard = null;
    this.debugTimer = null;
    this.isDebugOpen = false;
    this.lastTotalFrames = 0;
    this.lastFrameCheckTime = 0;
    this.sessionId = Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);

    // SOOP 录像 / 切片 / Catch 播放与剪辑状态
    this.isVodMode = false;
    this.vodParts = [];
    this.currentVodPartIndex = 0;
    this.pendingVodSeekSec = 0;
    this.vodComments = [];
    this.vodTimestamps = [];
    this.vodCommentsLoaded = false;
    this.isClipBarOpen = false;
    this._vodLoadToken = 0;
    this._vodSeekingSlider = false;
    this._fineScrubActive = false;
    this._suppressSliderChangeUntil = 0;
    this.vodPlaybackRate = 1.0;
    this._vodKeyHudTimer = null;

    this.renderDom();
    this.subtitleEngine = new SubtitleEngine(this);
    this.danmakuEngine = new DanmakuEngine(this);
    this.superChatEngine = new SuperChatEngine(this);
    this.vodCtrl = new VodPlaybackController(this);
    this.applyInitialPrefs(prefs);
    this.bindEvents();

    if (initialData) {
      this.loadStream(initialData);
    }
  }

  getPreferredCdn(platform, prefs = getUserPrefs()) {
    if (platform === 'soop') return prefs.cdnSoop || 'global';
    if (platform === 'chzzk') return prefs.cdnChzzk || 'default';
    if (platform === 'cime') return prefs.cdnCime || 'default';
    return 'default';
  }

  applyInitialPrefs(prefs = getUserPrefs()) {
    if (this.superChatEngine) {
      this.superChatEngine.enabled = Boolean(prefs.autoSc);
      this.superChatEngine.updateButtonState();
    }
    if (this.danmakuEngine) {
      this.danmakuEngine.enabled = Boolean(prefs.autoDanmaku);
      this.danmakuEngine.updateButtonState();
      if (this.danmakuEngine.containerEl) {
        this.danmakuEngine.containerEl.style.display = this.danmakuEngine.enabled ? 'block' : 'none';
      }
    }
    if (this.subtitleEngine) {
      this.subtitleEngine.primaryLang = prefs.subPrimaryLang || 'zh-CN';
      this.subtitleEngine.secondaryLang = prefs.subSecondaryLang || 'ko';
      this.subtitleEngine.isBilingual = Boolean(prefs.subBilingual);
      this.subtitleEngine.mode = this.subtitleEngine.isBilingual ? 'bilingual' : this.subtitleEngine.primaryLang;
      this.subtitleEngine.enabled = Boolean(prefs.autoSubs);
      this.subtitleEngine.updateButtonState();
      this.subtitleEngine.updateMenuUI();
    }
  }

  renderDom() {
    const slotEl = document.createElement('div');
    slotEl.className = 'stream-slot';
    slotEl.id = `slot-${this.slotId}`;

    slotEl.innerHTML = `
      <!-- 窗口顶部状态栏 -->
      <div class="slot-header">
        <div class="slot-header-left">
          <div class="slot-drag-handle" id="drag-handle-${this.slotId}" title="按住拖拽以调整多屏窗口布局顺序" draggable="true">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
              <circle cx="5" cy="3.5" r="1.2"/>
              <circle cx="11" cy="3.5" r="1.2"/>
              <circle cx="5" cy="8" r="1.2"/>
              <circle cx="11" cy="8" r="1.2"/>
              <circle cx="5" cy="12.5" r="1.2"/>
              <circle cx="11" cy="12.5" r="1.2"/>
            </svg>
          </div>
          <span class="slot-index-pill">#${this.slotId}</span>
          <span class="slot-streamer-label" id="label-streamer-${this.slotId}"></span>
          <div class="slot-sync-clock" id="clock-${this.slotId}">
            <span id="txt-duration-${this.slotId}">--:--:--</span>
            <span class="latency-tag good" id="tag-latency-${this.slotId}">延迟 --s</span>
          </div>
        </div>

        <div class="slot-header-right">
          <!-- 关闭此窗口 -->
          <button class="btn-close-slot" id="btn-close-${this.slotId}" title="关闭该窗口">&times;</button>
        </div>
      </div>

      <!-- 实时回看进度条 (时光机模式下显示) -->
      <div class="catch-replay-bar" id="replay-bar-${this.slotId}">
        <span class="replay-badge">时光机回看</span>
        <input type="range" class="replay-slider" id="replay-slider-${this.slotId}" min="0" max="100" value="100" />
        <span class="replay-time-text" id="replay-time-${this.slotId}">-00:00</span>
        <button class="btn-return-live" id="btn-return-live-${this.slotId}"><span class="live-dot-inline"></span>返回实时</button>
      </div>

      <!-- 视频播放容器 -->
      <div class="video-container">
        <video id="video-${this.slotId}" playsinline autoplay></video>
        <!-- 连线加载中遮罩 (仅在发起连接时激活转圈) -->
        <div class="loading-mask" id="loading-${this.slotId}">
          <div class="spinner"></div>
          <div class="loading-msg" id="loading-msg-${this.slotId}">正在连接直播源...</div>
        </div>

        <!-- 初始空闲引导卡 (漫画式三步使用指引，无转圈，体验舒适) -->
        <div class="slot-guide-comic ${this.currentStreamData ? 'hidden' : ''}" id="guide-comic-${this.slotId}">
          <div class="comic-header">
            <span class="comic-title">多屏工作台快速指南</span>
          </div>
          <div class="comic-panels">
            <!-- 漫画第 1 格 -->
            <div class="comic-panel">
              <div class="panel-step">01. 选台</div>
              <div class="panel-art">
                <svg viewBox="0 0 48 36" width="48" height="36" fill="none" stroke="currentColor" stroke-width="1.5">
                  <rect x="2" y="2" width="44" height="32" rx="2" stroke="#3f3f46"/>
                  <line x1="14" y1="2" x2="14" y2="34" stroke="#3f3f46" stroke-dasharray="2 2"/>
                  <rect x="4" y="6" width="7" height="4" fill="#00aeec"/>
                  <rect x="4" y="13" width="7" height="4" fill="#3f3f46"/>
                  <rect x="4" y="20" width="7" height="4" fill="#3f3f46"/>
                  <path d="M22 18l12-7v14z" fill="#00aeec"/>
                </svg>
              </div>
              <div class="panel-caption">点击左侧关注主播<br>或输入直播链接直连</div>
            </div>
            <!-- 漫画第 2 格 -->
            <div class="comic-panel">
              <div class="panel-step">02. 布局</div>
              <div class="panel-art">
                <svg viewBox="0 0 48 36" width="48" height="36" fill="none" stroke="currentColor" stroke-width="1.5">
                  <rect x="2" y="2" width="20" height="14" rx="2" stroke="#00aeec"/>
                  <rect x="26" y="2" width="20" height="14" rx="2" stroke="#3f3f46"/>
                  <rect x="2" y="20" width="20" height="14" rx="2" stroke="#3f3f46"/>
                  <rect x="26" y="20" width="20" height="14" rx="2" stroke="#3f3f46"/>
                  <path d="M12 9h4M14 7v4" stroke="#00aeec"/>
                </svg>
              </div>
              <div class="panel-caption">自由增加多窗口同播<br>支持保存为布局模板</div>
            </div>
            <!-- 漫画第 3 格 -->
            <div class="comic-panel">
              <div class="panel-step">03. 互动</div>
              <div class="panel-art">
                <svg viewBox="0 0 48 36" width="48" height="36" fill="none" stroke="currentColor" stroke-width="1.5">
                  <rect x="2" y="2" width="44" height="32" rx="2" stroke="#3f3f46"/>
                  <path d="M6 10h18M6 16h12" stroke="#a1a1aa"/>
                  <rect x="6" y="22" width="26" height="7" rx="1" fill="rgba(0,174,236,0.15)" stroke="#00aeec"/>
                  <polygon points="38 7 32 17 38 17 36 27 44 14 38 14" fill="#10b981"/>
                </svg>
              </div>
              <div class="panel-caption">右键字幕双语翻译<br>右键追帧设安全延迟</div>
            </div>
          </div>
          <div class="comic-action">
            <button class="btn-comic-pick" id="btn-comic-pick-${this.slotId}">
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 8h12M8 2l6 6-6 6"/></svg>
              <span>从左侧选择开播主播</span>
            </button>
          </div>
        </div>
        <!-- 视频画面内居中按键 / 倍速轻提示 -->
        <div class="vod-key-hud" id="vod-key-hud-${this.slotId}" style="display:none;"></div>
      </div>

      <!-- 统一底部控制栏（直播单行 / 录播合并热度图、剪辑条、进度条与操作按钮） -->
      <div class="slot-controls" id="slot-controls-${this.slotId}">
        <div class="vod-bar" id="vod-bar-${this.slotId}">
          <div class="vod-stat-wrap" id="vod-stat-wrap-${this.slotId}">
            <canvas class="vod-stat-canvas" id="vod-stat-canvas-${this.slotId}"></canvas>
            <div class="vod-stat-line" id="vod-stat-line-${this.slotId}" style="display:none;"></div>
            <div class="vod-stat-tip" id="vod-stat-tip-${this.slotId}" style="display:none;"></div>
          </div>
          <div class="vod-clip-bar" id="vod-clip-bar-${this.slotId}">
            <div class="vod-clip-inputs">
              <span class="vod-clip-field">
                <span>起点</span>
                <input type="text" id="vod-clip-start-${this.slotId}" placeholder="00:00:00" spellcheck="false" autocomplete="off" />
                <button type="button" class="vod-clip-btn-sm" id="btn-vod-clip-start-now-${this.slotId}">当前</button>
              </span>
              <span class="vod-clip-field">
                <span>终点</span>
                <input type="text" id="vod-clip-end-${this.slotId}" placeholder="00:00:00" spellcheck="false" autocomplete="off" />
                <button type="button" class="vod-clip-btn-sm" id="btn-vod-clip-end-now-${this.slotId}">当前</button>
              </span>
            </div>
            <div class="vod-clip-actions">
              <button type="button" class="btn-primary" id="btn-vod-clip-download-${this.slotId}">剪辑下载</button>
              <button type="button" class="btn-secondary" id="btn-vod-clip-cancel-${this.slotId}">取消</button>
            </div>
          </div>
          <div class="vod-seek-row">
            <div class="vod-filmstrip-panel" id="vod-filmstrip-${this.slotId}" style="display:none;">
              <div class="vod-filmstrip-viewport">
                <div class="vod-filmstrip-track" id="vod-filmstrip-track-${this.slotId}"></div>
                <div class="vod-filmstrip-needle"></div>
              </div>
              <div class="vod-filmstrip-meta" id="vod-filmstrip-meta-${this.slotId}">00:00:00</div>
            </div>
            <div class="vod-seek-track-wrap" id="vod-seek-wrap-${this.slotId}">
              <input type="range" class="vod-seek-slider" id="vod-seek-${this.slotId}" min="0" max="100" step="1" value="0" />
              <div class="vod-chapter-splits" id="vod-chapter-splits-${this.slotId}"></div>
              <div class="vod-clip-markers" id="vod-clip-markers-${this.slotId}"></div>
              <div class="vod-seek-tip" id="vod-seek-tip-${this.slotId}" style="display:none;">
                <div class="vod-preview-thumb" id="vod-preview-thumb-${this.slotId}" style="display:none;"></div>
                <div class="vod-preview-label" id="vod-preview-label-${this.slotId}"></div>
              </div>
            </div>
          </div>
        </div>

        <div class="slot-controls-main">
          <div class="controls-left">
            <button class="ctrl-icon-btn" id="btn-playpause-${this.slotId}" title="播放/暂停">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
            </button>
            <button class="ctrl-icon-btn" id="btn-reload-${this.slotId}" title="刷新重连">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
            </button>

            <!-- 一键追帧 -->
            <button class="ctrl-icon-btn btn-ctrl-catchup" id="btn-ctrl-catchup-${this.slotId}" title="追帧 (右键设置)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
              <span class="ctrl-btn-tag" id="ctrl-catchup-tag-${this.slotId}">追帧</span>
            </button>

            <!-- 实时回看 (时光机) -->
            <button class="ctrl-icon-btn btn-ctrl-replay" id="btn-ctrl-replay-${this.slotId}" title="时光机">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 8 14"/></svg>
              <span class="ctrl-replay-tag" id="ctrl-replay-tag-${this.slotId}">时光机</span>
            </button>

            <!-- 音量 & 200% 增益 -->
            <div class="volume-box">
              <button class="ctrl-icon-btn" id="btn-mute-${this.slotId}" title="静音">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
              </button>
              <input type="range" class="vol-slider" id="vol-slider-${this.slotId}" min="0" max="200" value="100" />
              <span class="vol-text" id="vol-text-${this.slotId}">100%</span>
            </div>

            <!-- 录播全局时长（点击原地输入跳转）、章节与真实时间 -->
            <span class="vod-time-text" id="vod-time-${this.slotId}" title="点击输入时间戳跳转" style="display:none;">00:00:00 / 00:00:00</span>
            <input type="text" class="vod-time-input" id="vod-time-input-${this.slotId}" placeholder="00:00:00" spellcheck="false" autocomplete="off" style="display:none;" />
            <div class="vod-parts-wrap" id="vod-parts-${this.slotId}"></div>
            <span class="vod-wall-time" id="vod-wall-time-${this.slotId}" style="display:none;"></span>
            <button type="button" class="btn-vod-origin" id="btn-vod-origin-${this.slotId}" style="display:none;"></button>
          </div>

          <div class="controls-right">
            <!-- 录播倍速 -->
            <button type="button" class="ctrl-icon-btn btn-vod-speed" id="btn-vod-speed-${this.slotId}" title="播放倍速" style="display:none;">1.0x</button>
            <!-- 画质选择 -->
            <select class="quality-dropdown" id="quality-${this.slotId}" title="画质">
              <option value="-1">原画</option>
            </select>
            <!-- 独立加速 CDN 选择 -->
            <select class="cdn-dropdown" id="cdn-${this.slotId}" title="切换 CDN">
              <option value="default">CDN: 自动</option>
            </select>
            <!-- 实时字幕开关 -->
            <button class="ctrl-icon-btn btn-subs" id="btn-subs-${this.slotId}" title="字幕 (右键设置)">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
              <span class="btn-subs-tag" id="btn-subs-tag-${this.slotId}">字幕</span>
            </button>
            <!-- 历史字幕入口 -->
            <button class="ctrl-icon-btn btn-ctrl-sub-history" id="btn-sub-history-${this.slotId}" title="历史字幕">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10l6 6v10a2 2 0 01-2 2z"/><path d="M14 2v4a2 2 0 002 2h4M10 12h4M10 16h4"/></svg>
              <span class="btn-sub-history-tag">历史字幕</span>
            </button>
            <!-- 录制 MP4 -->
            <button class="ctrl-icon-btn" id="btn-record-${this.slotId}" title="录制 MP4">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><circle cx="12" cy="12" r="8"/></svg>
              <span id="record-txt-${this.slotId}" style="margin-left:3px;font-size:10px;">MP4</span>
            </button>
            <!-- SOOP 从头全量下载 -->
            <button class="ctrl-icon-btn btn-ctrl-archive-dl" id="btn-archive-dl-${this.slotId}" title="从头下载" style="display:none;">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12M7 10l5 5 5-5M4 20h16"/></svg>
              <span class="ctrl-archive-dl-tag">下载</span>
            </button>
            <!-- SOOP 录播热度曲线 -->
            <button class="ctrl-icon-btn btn-ctrl-vod-stat" id="btn-vod-stat-${this.slotId}" title="热度曲线" style="display:none;">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
              <span class="ctrl-vod-stat-tag" id="ctrl-vod-stat-tag-${this.slotId}">热度</span>
            </button>
            <!-- SOOP 录播导览面板 -->
            <button class="ctrl-icon-btn btn-ctrl-vod-tl" id="btn-vod-tl-${this.slotId}" title="导览" style="display:none;">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
              <span class="ctrl-vod-tl-tag">导览</span>
            </button>
            <!-- SOOP 录像区间剪辑 -->
            <button class="ctrl-icon-btn btn-ctrl-vod-clip" id="btn-vod-clip-${this.slotId}" title="剪辑" style="display:none;">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>
              <span class="ctrl-vod-clip-tag">剪辑</span>
            </button>
            <!-- 截图 -->
            <button class="ctrl-icon-btn" id="btn-snap-${this.slotId}" title="截图">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            </button>
            <!-- 悬浮小窗 (画中画) -->
            <button class="ctrl-icon-btn" id="btn-pip-${this.slotId}" title="画中画 (右键独立窗口)">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><path d="M12 9h8v8h-8z"/></svg>
            </button>
            <!-- 全屏 -->
            <button class="ctrl-icon-btn" id="btn-fullscreen-${this.slotId}" title="全屏">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
            </button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('viewport-grid').appendChild(slotEl);
    this.dom = slotEl;
    this.video = slotEl.querySelector(`#video-${this.slotId}`);
    this.loading = slotEl.querySelector(`#loading-${this.slotId}`);
    this.loadingMsg = slotEl.querySelector(`#loading-msg-${this.slotId}`);
    this.selectQuality = slotEl.querySelector(`#quality-${this.slotId}`);
    this.selectCdn = slotEl.querySelector(`#cdn-${this.slotId}`);
    this.btnSubs = slotEl.querySelector(`#btn-subs-${this.slotId}`);
    this.labelStreamer = slotEl.querySelector(`#label-streamer-${this.slotId}`);
    this.txtDuration = slotEl.querySelector(`#txt-duration-${this.slotId}`);
    this.tagLatency = slotEl.querySelector(`#tag-latency-${this.slotId}`);
    this.replayBar = slotEl.querySelector(`#replay-bar-${this.slotId}`);
    this.replaySlider = slotEl.querySelector(`#replay-slider-${this.slotId}`);
    this.replayTime = slotEl.querySelector(`#replay-time-${this.slotId}`);
    this.btnCtrlCatchup = slotEl.querySelector(`#btn-ctrl-catchup-${this.slotId}`);
    this.ctrlCatchupTag = slotEl.querySelector(`#ctrl-catchup-tag-${this.slotId}`);
    this.btnCtrlReplay = slotEl.querySelector(`#btn-ctrl-replay-${this.slotId}`);
    this.ctrlReplayTag = slotEl.querySelector(`#ctrl-replay-tag-${this.slotId}`);
    this.btnSubHistory = slotEl.querySelector(`#btn-sub-history-${this.slotId}`);
    this.btnRecord = slotEl.querySelector(`#btn-record-${this.slotId}`);
    this.recordTxt = slotEl.querySelector(`#record-txt-${this.slotId}`);
    this.btnArchiveDl = slotEl.querySelector(`#btn-archive-dl-${this.slotId}`);
    this.slotControls = slotEl.querySelector(`#slot-controls-${this.slotId}`);
    this.btnVodStat = slotEl.querySelector(`#btn-vod-stat-${this.slotId}`);
    this.ctrlVodStatTag = slotEl.querySelector(`#ctrl-vod-stat-tag-${this.slotId}`);
    this.btnVodTl = slotEl.querySelector(`#btn-vod-tl-${this.slotId}`);
    this.btnVodClip = slotEl.querySelector(`#btn-vod-clip-${this.slotId}`);
    this.btnVodSpeed = slotEl.querySelector(`#btn-vod-speed-${this.slotId}`);
    this.vodKeyHud = slotEl.querySelector(`#vod-key-hud-${this.slotId}`);
    this.vodBar = slotEl.querySelector(`#vod-bar-${this.slotId}`);
    this.vodStatWrap = slotEl.querySelector(`#vod-stat-wrap-${this.slotId}`);
    this.vodStatCanvas = slotEl.querySelector(`#vod-stat-canvas-${this.slotId}`);
    this.vodStatLine = slotEl.querySelector(`#vod-stat-line-${this.slotId}`);
    this.vodStatTip = slotEl.querySelector(`#vod-stat-tip-${this.slotId}`);
    this.vodClipBar = slotEl.querySelector(`#vod-clip-bar-${this.slotId}`);
    this.vodClipStartInput = slotEl.querySelector(`#vod-clip-start-${this.slotId}`);
    this.vodClipEndInput = slotEl.querySelector(`#vod-clip-end-${this.slotId}`);
    this.btnVodClipStartNow = slotEl.querySelector(`#btn-vod-clip-start-now-${this.slotId}`);
    this.btnVodClipEndNow = slotEl.querySelector(`#btn-vod-clip-end-now-${this.slotId}`);
    this.btnVodClipDownload = slotEl.querySelector(`#btn-vod-clip-download-${this.slotId}`);
    this.btnVodClipCancel = slotEl.querySelector(`#btn-vod-clip-cancel-${this.slotId}`);
    this.vodFilmstrip = slotEl.querySelector(`#vod-filmstrip-${this.slotId}`);
    this.vodFilmstripTrack = slotEl.querySelector(`#vod-filmstrip-track-${this.slotId}`);
    this.vodFilmstripMeta = slotEl.querySelector(`#vod-filmstrip-meta-${this.slotId}`);
    this.vodSeekWrap = slotEl.querySelector(`#vod-seek-wrap-${this.slotId}`);
    this.vodSeekSlider = slotEl.querySelector(`#vod-seek-${this.slotId}`);
    this.vodChapterSplits = slotEl.querySelector(`#vod-chapter-splits-${this.slotId}`);
    this.vodClipMarkers = slotEl.querySelector(`#vod-clip-markers-${this.slotId}`);
    this.vodSeekTip = slotEl.querySelector(`#vod-seek-tip-${this.slotId}`);
    this.vodPreviewThumb = slotEl.querySelector(`#vod-preview-thumb-${this.slotId}`);
    this.vodPreviewLabel = slotEl.querySelector(`#vod-preview-label-${this.slotId}`);
    this.vodTimeText = slotEl.querySelector(`#vod-time-${this.slotId}`);
    this.vodTimeInput = slotEl.querySelector(`#vod-time-input-${this.slotId}`);
    this.vodPartsWrap = slotEl.querySelector(`#vod-parts-${this.slotId}`);
    this.vodWallTimeText = slotEl.querySelector(`#vod-wall-time-${this.slotId}`);
    this.btnVodOrigin = slotEl.querySelector(`#btn-vod-origin-${this.slotId}`);
    this.videoContainer = slotEl.querySelector('.video-container');
    this.btnPip = slotEl.querySelector(`#btn-pip-${this.slotId}`);
    this.guideComic = slotEl.querySelector(`#guide-comic-${this.slotId}`);
    const btnComicPick = slotEl.querySelector(`#btn-comic-pick-${this.slotId}`);
    if (btnComicPick) {
      btnComicPick.addEventListener('click', () => {
        document.getElementById('sidebar')?.classList.remove('collapsed');
      });
    }
  }

  bindEvents() {
    // 关闭窗口
    this.dom.querySelector(`#btn-close-${this.slotId}`).addEventListener('click', () => {
      this.manager.removeSlot(this.slotId);
    });

    // 播放 / 暂停 (支持本地缓存最大10分钟，暂停时不丢弃画面，复播平滑无缝且更新延迟时间)
    const btnPlayPause = this.dom.querySelector(`#btn-playpause-${this.slotId}`);
    btnPlayPause.addEventListener('click', () => {
      if (this.video.paused) {
        this.video.play().catch(() => {});
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`;
        this.isUserPaused = false;
        this.wasPausedResume = true;
      } else {
        this.video.pause();
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
        this.isUserPaused = true;
        if (this.hls && !this.isVodMode) {
          this.hls.config.maxBufferLength = 600;
          this.hls.config.maxMaxBufferLength = 600;
          this.hls.config.liveMaxLatencyDuration = 600;
          this.hls.config.maxBufferSize = 500 * 1000 * 1000;
        }
      }
    });

    // 专属加速 CDN 切换与右键复制直链
    if (this.selectCdn) {
      this.selectCdn.setAttribute('title', '为此窗口切换专属加速 CDN (右键复制当前所选 CDN 直链)');
      this.selectCdn.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.currentStreamData?.streamUrl) {
          await navigator.clipboard.writeText(this.currentStreamData.streamUrl);
          this.showToast(`已复制当前 CDN 直链 (${this.selectCdn.options[this.selectCdn.selectedIndex]?.text || ''})`);
        }
      });
    }

    // 刷新
    this.dom.querySelector(`#btn-reload-${this.slotId}`).addEventListener('click', () => {
      if (this.currentStreamData) {
        if (this.isVodMode) {
          this.loadStream({
            ...this.currentStreamData,
            streamUrl: '',
            seekSeconds: Math.floor(this.getGlobalVodTime())
          });
        } else {
          this.loadStream(this.currentStreamData);
        }
      }
    });

    // 同步播放/暂停按钮状态
    const syncPlayPauseIcon = () => {
      if (this.video.paused) {
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
      } else {
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`;
      }
    };
    this.video.addEventListener('play', syncPlayPauseIcon);
    this.video.addEventListener('pause', syncPlayPauseIcon);

    // 音量与静音
    const volSlider = this.dom.querySelector(`#vol-slider-${this.slotId}`);
    const volText = this.dom.querySelector(`#vol-text-${this.slotId}`);
    const btnMute = this.dom.querySelector(`#btn-mute-${this.slotId}`);
    const volumeBox = this.dom.querySelector('.volume-box');

    volSlider.addEventListener('input', (e) => {
      this.setVolume(e.target.value);
    });

    // 支持鼠标滚轮在音量条及音量区域快速细致微调 (0~200%，默认步长 5%，按住 Shift 步长 1%)
    const handleVolWheel = (e) => {
      e.preventDefault();
      const current = parseInt(volSlider.value, 10) || 100;
      const step = e.shiftKey ? 1 : 5;
      const next = Math.max(0, Math.min(200, current + (e.deltaY < 0 ? step : -step)));
      this.setVolume(next);
    };
    volSlider.addEventListener('wheel', handleVolWheel, { passive: false });
    if (volumeBox) {
      volumeBox.addEventListener('wheel', handleVolWheel, { passive: false });
    }

    btnMute.addEventListener('click', () => {
      this.toggleMute();
    });

    // 点击延迟标签开启 2.0x 追帧，右键设置安全延迟距离
    if (this.tagLatency) {
      this.tagLatency.style.cursor = 'pointer';
      this.tagLatency.setAttribute('title', '点击开启 2.0x 追帧 / 右键设置安全延迟距离');
      this.tagLatency.addEventListener('click', () => {
        this.toggleCatchUpLiveEdge();
      });
      this.tagLatency.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showCatchupSettingsMenu(e.clientX, e.clientY);
      });
    }

    // 一键追帧 (底部工具栏：点击开启/停止 2.0x 追帧，右键呼出安全延迟距离菜单)
    if (this.btnCtrlCatchup) {
      this.btnCtrlCatchup.addEventListener('click', () => {
        this.toggleCatchUpLiveEdge();
      });
      this.btnCtrlCatchup.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showCatchupSettingsMenu(e.clientX, e.clientY);
      });
    }

    // 全局点击自动关闭追帧设置菜单
    this._onDocClickCatchup = (e) => {
      if (this.catchupMenu && !this.catchupMenu.contains(e.target) && e.target !== this.btnCtrlCatchup) {
        this.hideCatchupSettingsMenu();
      }
    };
    document.addEventListener('click', this._onDocClickCatchup);

    // 实时回看 (时光机) (底部工具栏)
    if (this.btnCtrlReplay) {
      this.btnCtrlReplay.addEventListener('click', () => {
        this.toggleCatchReplay();
      });
    }

    // 历史字幕抽屉入口 (底部工具栏)
    if (this.btnSubHistory) {
      this.btnSubHistory.addEventListener('click', () => {
        window.__KRSTREAM_APP__?.rightDrawer?.toggleForSlot(this.slotId);
      });
    }

    // 返回实时直播
    this.dom.querySelector(`#btn-return-live-${this.slotId}`).addEventListener('click', () => {
      this.returnToLive();
    });

    // 时光机滑动条交互 (防频繁 seek 导致卡顿，拖拽中仅显示时间，松开或变化时才执行精确跳转)
    let isDraggingSlider = false;
    let dragReleaseTimer = null;

    const startSliderDrag = () => {
      isDraggingSlider = true;
      if (dragReleaseTimer) {
        clearTimeout(dragReleaseTimer);
        dragReleaseTimer = null;
      }
    };

    this.replaySlider.addEventListener('mousedown', startSliderDrag);
    this.replaySlider.addEventListener('touchstart', startSliderDrag, { passive: true });

    this.replaySlider.addEventListener('input', (e) => {
      const seekSec = parseFloat(e.target.value);
      const maxPos = this.replayWindowEnd || parseFloat(this.replaySlider.max) || 600;
      const diff = Math.max(0, Math.round(maxPos - seekSec));
      this.replayTime.textContent = diff <= 3 ? '实时边缘' : `-${this.formatTime(diff)}`;
    });

    const executeSliderSeek = (e) => {
      const seekSec = parseFloat(e.target.value);
      if (!isNaN(seekSec) && this.video) {
        this.video.currentTime = seekSec;
      }
      if (dragReleaseTimer) clearTimeout(dragReleaseTimer);
      dragReleaseTimer = setTimeout(() => {
        isDraggingSlider = false;
        dragReleaseTimer = null;
      }, 150);
    };

    this.replaySlider.addEventListener('change', executeSliderSeek);

    this.replaySlider.addEventListener('mouseup', () => {
      if (dragReleaseTimer) clearTimeout(dragReleaseTimer);
      dragReleaseTimer = setTimeout(() => {
        isDraggingSlider = false;
        dragReleaseTimer = null;
      }, 150);
    });
    this.replaySlider.addEventListener('touchend', () => {
      if (dragReleaseTimer) clearTimeout(dragReleaseTimer);
      dragReleaseTimer = setTimeout(() => {
        isDraggingSlider = false;
        dragReleaseTimer = null;
      }, 150);
    });

    // 回看与 VOD 播放时，自动跟随更新进度条
    this.video.addEventListener('timeupdate', () => {
      if (this.isCatchReplayMode && !isDraggingSlider && !this.video?.seeking) {
        const cur = this.video.currentTime || 0;
        this.replaySlider.value = cur;
        const maxPos = this.replayWindowEnd || parseFloat(this.replaySlider.max) || 600;
        const diff = Math.max(0, Math.round(maxPos - cur));
        this.replayTime.textContent = diff <= 3 ? '实时边缘' : `-${this.formatTime(diff)}`;
      } else if (this.isVodMode && !this._vodSeekingSlider && !this.video?.seeking) {
        this.updateVodProgressUI();
      }
    });

    this.video.addEventListener('loadedmetadata', () => {
      if (!this.isVodMode) return;
      if (this.pendingVodSeekSec > 0) {
        const target = this.pendingVodSeekSec;
        this.pendingVodSeekSec = 0;
        const dur = Number.isFinite(this.video.duration) ? this.video.duration : 0;
        this.video.currentTime = dur > 0 ? Math.min(target, Math.max(0, dur - 0.5)) : target;
      }
      if (this.vodPlaybackRate && this.vodPlaybackRate !== 1.0) {
        this.video.playbackRate = this.vodPlaybackRate;
      }
      this.updateVodProgressUI();
      this.renderVodMetaRow();
      this.vodCtrl?.renderStatGraphCanvas();
      this.vodCtrl?.renderClipMarkers();
    });

    this.video.addEventListener('ended', () => {
      if (!this.isVodMode) return;
      if (this.currentVodPartIndex + 1 < this.vodParts.length) {
        this.loadVodPart(this.currentVodPartIndex + 1, 0);
      }
    });

    if (this.vodSeekSlider) {
      let vodDragTimer = null;
      let fineDragState = null;

      const endVodDrag = () => {
        if (vodDragTimer) clearTimeout(vodDragTimer);
        vodDragTimer = setTimeout(() => {
          this._vodSeekingSlider = false;
          vodDragTimer = null;
        }, 150);
      };

      const onFineMove = (ev) => {
        if (!fineDragState) return;
        const total = this.getTotalVodDuration();
        if (total <= 0) return;
        const seekRect = this.vodSeekWrap?.getBoundingClientRect();
        const pullUpPx = fineDragState.startY - ev.clientY;

        if (!fineDragState.fineMode && pullUpPx >= 26) {
          fineDragState.fineMode = true;
          this._fineScrubActive = true;
          fineDragState.anchorX = ev.clientX;
          fineDragState.anchorSec = parseFloat(this.vodSeekSlider.value) || fineDragState.startSec;
          fineDragState.targetSec = fineDragState.anchorSec;
          if (this.vodSeekTip) this.vodSeekTip.style.display = 'none';
          this.slotControls?.classList.add('vod-pinned');
          this.renderVodFineFilmstrip(fineDragState.targetSec);
        } else if (fineDragState.fineMode && seekRect && ev.clientY > seekRect.bottom + 14) {
          // Pulled back down below seek track -> return to normal coarse scrub
          fineDragState.fineMode = false;
          this._fineScrubActive = false;
          this.hideVodFineFilmstrip();
        }

        if (fineDragState.fineMode) {
          const secPerPx = total <= 180 ? 0.15 : 0.25;
          const nextSec = Math.max(0, Math.min(total, fineDragState.anchorSec + (ev.clientX - fineDragState.anchorX) * secPerPx));
          fineDragState.targetSec = nextSec;
          this.vodSeekSlider.value = String(Math.floor(nextSec));
          if (this.vodTimeText) {
            this.vodTimeText.textContent = `${formatVodTime(nextSec)} / ${formatVodTime(total)}`;
          }
          this.renderVodFineFilmstrip(nextSec);
        }
      };

      const onFineUp = () => {
        window.removeEventListener('mousemove', onFineMove);
        window.removeEventListener('mouseup', onFineUp);
        const st = fineDragState;
        fineDragState = null;
        if (st?.fineMode) {
          this._fineScrubActive = false;
          this._suppressSliderChangeUntil = Date.now() + 250;
          this.hideVodFineFilmstrip();
          this.seekToGlobalVodTime(st.targetSec);
        }
        endVodDrag();
      };

      const startVodDrag = (e) => {
        if (e?.type === 'mousedown' && e.button !== 0) return;
        this._vodSeekingSlider = true;
        if (vodDragTimer) {
          clearTimeout(vodDragTimer);
          vodDragTimer = null;
        }
        if (e?.type === 'mousedown') {
          window.removeEventListener('mousemove', onFineMove);
          window.removeEventListener('mouseup', onFineUp);
          fineDragState = {
            startY: e.clientY,
            startSec: parseFloat(this.vodSeekSlider.value) || this.getGlobalVodTime(),
            fineMode: false,
            anchorX: e.clientX,
            anchorSec: 0,
            targetSec: 0
          };
          window.addEventListener('mousemove', onFineMove);
          window.addEventListener('mouseup', onFineUp);
        }
      };

      this._cleanupFineDrag = () => {
        window.removeEventListener('mousemove', onFineMove);
        window.removeEventListener('mouseup', onFineUp);
        if (vodDragTimer) {
          clearTimeout(vodDragTimer);
          vodDragTimer = null;
        }
        fineDragState = null;
        this._fineScrubActive = false;
        this._vodSeekingSlider = false;
      };

      this.vodSeekSlider.addEventListener('mousedown', startVodDrag);
      this.vodSeekSlider.addEventListener('touchstart', startVodDrag, { passive: true });
      this.vodSeekSlider.addEventListener('input', (e) => {
        if (this._fineScrubActive) {
          if (fineDragState) this.vodSeekSlider.value = String(Math.floor(fineDragState.targetSec));
          return;
        }
        const globalSec = parseFloat(e.target.value) || 0;
        const total = this.getTotalVodDuration();
        if (this.vodTimeText) {
          this.vodTimeText.textContent = `${formatVodTime(globalSec)} / ${formatVodTime(total)}`;
        }
      });
      this.vodSeekSlider.addEventListener('change', (e) => {
        if (this._fineScrubActive || Date.now() < this._suppressSliderChangeUntil) {
          endVodDrag();
          return;
        }
        const globalSec = parseFloat(e.target.value);
        if (!isNaN(globalSec)) {
          this.seekToGlobalVodTime(globalSec);
        }
        endVodDrag();
      });
      this.vodSeekSlider.addEventListener('touchend', endVodDrag);

      if (this.vodSeekWrap && this.vodSeekTip) {
        this.vodSeekWrap.addEventListener('mousemove', (e) => {
          if (this._fineScrubActive) {
            this.vodSeekTip.style.display = 'none';
            return;
          }
          const total = this.getTotalVodDuration();
          if (total <= 0) return;
          const rect = this.vodSeekWrap.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          const sec = Math.floor(ratio * total);
          this.updateVodHoverPreview(sec, e.clientX, rect);
        });
        this.vodSeekWrap.addEventListener('mouseleave', () => {
          this.vodSeekTip.style.display = 'none';
        });
      }
    }

    // 点击全局时间戳原地输入并回车跳转
    if (this.vodTimeText && this.vodTimeInput) {
      const exitTimeEdit = () => {
        this.vodTimeInput.style.display = 'none';
        if (this.isVodMode) this.vodTimeText.style.display = 'inline-block';
      };
      this.vodTimeText.addEventListener('click', (e) => {
        if (!this.isVodMode) return;
        e.stopPropagation();
        this.vodTimeText.style.display = 'none';
        this.vodTimeInput.value = formatVodTime(this.getGlobalVodTime());
        this.vodTimeInput.style.display = 'inline-block';
        this.vodTimeInput.focus();
        this.vodTimeInput.select();
      });
      this.vodTimeInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          const sec = parseTimeInput(this.vodTimeInput.value);
          if (sec === null) {
            this.showToast('请输入有效时间 (如 01:22:30)');
            return;
          }
          const total = this.getTotalVodDuration();
          const clamped = total > 0 ? Math.min(total, sec) : sec;
          exitTimeEdit();
          this.seekToGlobalVodTime(clamped);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          exitTimeEdit();
        }
      });
      this.vodTimeInput.addEventListener('blur', exitTimeEdit);
    }

    if (this.btnVodSpeed) {
      this.btnVodSpeed.addEventListener('click', (e) => {
        e.stopPropagation();
        this.showVodSpeedMenu(e.clientX, e.clientY);
      });
    }

    if (this.btnVodStat) {
      this.btnVodStat.addEventListener('click', (e) => {
        e.stopPropagation();
        this.showVodStatMenu(e.clientX, e.clientY);
      });
    }

    if (this.vodStatWrap) {
      this.vodStatWrap.addEventListener('mousemove', (e) => {
        this.vodCtrl?.handleStatGraphPointer(e.clientX, false);
      });
      this.vodStatWrap.addEventListener('mouseleave', () => {
        if (this.vodStatTip) this.vodStatTip.style.display = 'none';
        if (this.vodStatLine) this.vodStatLine.style.display = 'none';
      });
      this.vodStatWrap.addEventListener('click', (e) => {
        e.stopPropagation();
        this.vodCtrl?.handleStatGraphPointer(e.clientX, true);
      });
    }

    if (this.vodClipMarkers) {
      this.vodClipMarkers.addEventListener('click', (e) => {
        const dot = e.target?.closest?.('.vod-clip-marker');
        if (!dot) return;
        e.stopPropagation();
        const sec = parseFloat(dot.dataset.sec);
        if (!isNaN(sec)) this.seekToGlobalVodTime(sec);
      });
    }

    if (this.btnVodTl) {
      this.btnVodTl.addEventListener('click', () => {
        window.__KRSTREAM_APP__?.toggleVodTimelinePanel(this);
      });
    }

    if (this.btnVodClip) {
      this.btnVodClip.addEventListener('click', () => {
        this.toggleVodClipBar();
      });
    }

    if (this.btnVodClipStartNow) {
      this.btnVodClipStartNow.addEventListener('click', () => {
        if (this.vodClipStartInput) {
          this.vodClipStartInput.value = formatVodTime(this.getGlobalVodTime());
        }
      });
    }

    if (this.btnVodClipEndNow) {
      this.btnVodClipEndNow.addEventListener('click', () => {
        if (this.vodClipEndInput) {
          this.vodClipEndInput.value = formatVodTime(this.getGlobalVodTime());
        }
      });
    }

    if (this.btnVodClipDownload) {
      this.btnVodClipDownload.addEventListener('click', () => {
        this.startVodRangeClipDownload();
      });
    }

    if (this.btnVodClipCancel) {
      this.btnVodClipCancel.addEventListener('click', () => {
        this.closeVodClipBar();
      });
    }

    if (this.btnVodOrigin) {
      this.btnVodOrigin.addEventListener('click', () => {
        this.jumpToOriginalVod();
      });
    }

    if (this.vodPartsWrap) {
      this.vodPartsWrap.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('.vod-part-btn');
        if (!btn) return;
        const idx = parseInt(btn.dataset.partIdx, 10);
        if (!isNaN(idx) && idx !== this.currentVodPartIndex) {
          this.loadVodPart(idx, 0);
        }
      });
    }

    // 录制 MP4
    this.btnRecord.addEventListener('click', () => {
      this.toggleRecordingMp4();
    });

    if (this.btnArchiveDl) {
      this.btnArchiveDl.addEventListener('click', () => {
        if (this.isVodMode) {
          this.downloadCurrentVodFull();
        } else {
          window.__KRSTREAM_APP__?.startSoopArchiveDownloadFromSlot(this);
        }
      });
    }

    // 截图
    this.dom.querySelector(`#btn-snap-${this.slotId}`).addEventListener('click', () => {
      this.takeScreenshot();
    });

    // 悬浮画中画 (Document PiP 支持弹幕与双语字幕，右键支持独立弹出窗口)
    if (this.btnPip) {
      this.btnPip.addEventListener('click', async () => {
        await this.toggleDocumentPip();
      });
      this.btnPip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.openStandalonePopupWindow();
      });
    }

    // 全屏
    this.dom.querySelector(`#btn-fullscreen-${this.slotId}`).addEventListener('click', () => {
      if (document.fullscreenElement) {
        document.exitFullscreen();
      } else {
        this.dom.requestFullscreen();
      }
    });

    // 拖拽窗口调整多屏网格布局顺序
    const dragHandle = this.dom.querySelector(`#drag-handle-${this.slotId}`);
    if (dragHandle) {
      dragHandle.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', String(this.slotId));
        e.dataTransfer.effectAllowed = 'move';
        this.dom.classList.add('dragging');
      });
      dragHandle.addEventListener('dragend', () => {
        this.dom.classList.remove('dragging');
        document.querySelectorAll('.stream-slot').forEach((s) => s.classList.remove('drag-over'));
      });
    }

    this.dom.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!this.dom.classList.contains('dragging')) {
        this.dom.classList.add('drag-over');
      }
    });

    this.dom.addEventListener('dragleave', (e) => {
      if (!this.dom.contains(e.relatedTarget)) {
        this.dom.classList.remove('drag-over');
      }
    });

    this.dom.addEventListener('drop', (e) => {
      e.preventDefault();
      this.dom.classList.remove('drag-over');
      const sourceSlotId = parseInt(e.dataTransfer.getData('text/plain'), 10);
      if (sourceSlotId && sourceSlotId !== this.slotId) {
        this.manager.reorderSlots(sourceSlotId, this.slotId);
      }
    });

    // 画质切换 (支持多画质 Hls.js 分级平滑切换与单流重载)
    this.selectQuality.addEventListener('change', (e) => {
      const val = e.target.value;
      if (this.currentStreamData?.platform === 'cime') {
        if (val === 'cime_4k') {
          this.switchCimeToUhd();
          return;
        }
        if (this.isCimeUhdMode) {
          if (val === '-1') {
            this.switchCimeToStandard(-1, { toastText: '已切换画质: 自动' });
            return;
          }
          if (val.startsWith('std:')) {
            const h = parseInt(val.slice(4), 10);
            if (!isNaN(h)) {
              this.switchCimeToStandard(h, { toastText: `已切换画质: ${h}p` });
              return;
            }
          }
        }
      }
      if (this.hls && this.hls.levels && this.hls.levels.length > 0) {
        const levelIdx = parseInt(val, 10);
        this.isForcedHighestQuality = false; // 用户主动干预，解除最高画质强制锁定
        this.hls.currentLevel = levelIdx;
        const text = this.selectQuality.options[this.selectQuality.selectedIndex]?.text || '';
        this.showToast(`已切换画质: ${text}`);
      } else if (this.currentStreamData?.platform === 'soop') {
        this.changeSoopQuality(val);
      }
    });

    // 视频容器与画面区域右键呼出快捷菜单（截图并复制、保存截图、SOOP 从头下载、统计信息）
    if (this.videoContainer) {
      this.videoContainer.addEventListener('contextmenu', (e) => {
        if (
          !this.currentStreamData ||
          e.target.closest('.slot-controls') ||
          e.target.closest('.slot-header') ||
          e.target.closest('.catch-replay-bar') ||
          e.target.closest('.vod-bar') ||
          e.target.closest('.vod-clip-bar') ||
          e.target.closest('.slot-debug-card') ||
          e.target.closest('.slot-guide-comic')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        this.showVideoContextMenu(e.clientX, e.clientY);
      });
    }

    // 按 Esc 键快速关闭调试面板
    this._onDocKeydownDebug = (e) => {
      if (e.key === 'Escape' && this.isDebugOpen) {
        this.hideDebugInfo();
      }
    };
    document.addEventListener('keydown', this._onDocKeydownDebug);

    // 独立加速 CDN 切换
    if (this.selectCdn) {
      this.selectCdn.addEventListener('change', (e) => {
        this.changeCdn(e.target.value);
      });
    }

    // 窗口尺寸自适应体积检测 (针对六屏与窄窗口自动切换纯图标精简模式)
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = entry.contentRect.width;
          this.applyResponsiveLayout(w);
        }
      });
      this.resizeObserver.observe(this.dom);
    }
    this.applyResponsiveLayout();
  }

  updateCdnDropdown() {
    if (!this.selectCdn) return;
    const platform = this.currentStreamData?.platform;
    const cdns = (platform && PLATFORM_CDNS[platform]) ? PLATFORM_CDNS[platform] : [
      { key: 'default', name: '官方默认' }
    ];

    this.selectCdn.innerHTML = '';
    cdns.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.key;
      opt.textContent = item.name;
      this.selectCdn.appendChild(opt);
    });

    if (this.selectedCdn) {
      this.selectCdn.value = this.selectedCdn;
    }
  }

  changeCdn(newCdnKey) {
    if (this.isVodMode) return;
    this.selectedCdn = newCdnKey;
    const platform = this.currentStreamData?.platform;
    let rawUrl = this.currentStreamData?.originalStreamUrl || this.currentStreamData?.streamUrl;
    if (!rawUrl || !platform) return;

    if (platform === 'soop' && this.selectedSoopQuality) {
      rawUrl = rawUrl.replace(/\/(original|hd|sd)\/playlist\.m3u8/i, `/${this.selectedSoopQuality}/playlist.m3u8`);
    }

    const finalUrl = StreamResolver.applyCdn(rawUrl, platform, newCdnKey);
    this.currentStreamData.streamUrl = finalUrl;
    this.currentStreamData.selectedCdn = newCdnKey;

    if (platform === 'cime' && this.isCimeUhdMode) {
      this.showToast('4K 流使用官方专用线路');
      this.manager.saveState();
      return;
    }

    if (this.hls) {
      this.showLoading(`正在无缝切换至: ${newCdnKey}...`);
      this.hls.loadSource(finalUrl);
      this.hls.startLoad();
      this.video.play().catch(() => {});
      setTimeout(() => this.hideLoading(), 1000);
    }
    this.manager.saveState();
  }

  async changeSoopQuality(qualityKey) {
    this.selectedSoopQuality = qualityKey;
    const is1440 = Boolean(
      this.currentStreamData?.is1440p ||
      this.currentStreamData?.resolution === '2560x1440' ||
      (Array.isArray(this.currentStreamData?.viewPreset) && this.currentStreamData.viewPreset.some(p => p.label_resolution === '1440'))
    );
    this.isForcedHighestQuality = (qualityKey === 'original' || (is1440 && qualityKey === 'hd8k'));
    if (this.selectQuality) {
      this.selectQuality.value = qualityKey;
    }

    const curUrl = this.currentStreamData?.originalStreamUrl || this.currentStreamData?.streamUrl;
    if (!curUrl) return;

    const labelMap = {
      original: is1440 ? '1440p 超清原画' : '1080p 原画',
      hd8k: '1080p 高清原画',
      hd4k: '720p 高清',
      hd: '540p 标清',
      sd: '360p 流畅'
    };
    const label = labelMap[qualityKey] || qualityKey;

    let finalUrl = '';
    // 如果是传统路径式 /quality/playlist.m3u8，直接执行极速替换
    if (/\/(original|hd8k|hd4k|hd|sd)\/playlist\.m3u8/i.test(curUrl)) {
      const newOriginal = curUrl.replace(/\/(original|hd8k|hd4k|hd|sd)\/playlist\.m3u8/i, `/${qualityKey}/playlist.m3u8`);
      const cdnKey = this.selectedCdn || 'global';
      finalUrl = StreamResolver.applyCdn(newOriginal, 'soop', cdnKey);
      this.currentStreamData.originalStreamUrl = newOriginal;
      this.currentStreamData.streamUrl = finalUrl;
    } else {
      // 集群式 auth_playlist.m3u8，通过后台统一重新调度对应画质的流地址
      this.showLoading(`正在无缝切换至 ${label}...`);
      try {
        const channelId = this.currentStreamData?.channelId;
        const res = await chrome.runtime.sendMessage({
          action: 'RESOLVE_STREAM',
          payload: {
            input: `https://play.sooplive.com/${channelId}`,
            options: {
              broadNo: this.currentStreamData?.bno,
              quality: qualityKey,
              cdnPreference: this.selectedCdn,
              password: this.currentStreamData?.password || ''
            }
          }
        });
        if (res.success && res.data?.streamUrl) {
          finalUrl = res.data.streamUrl;
          this.currentStreamData = { ...this.currentStreamData, ...res.data };
        }
      } catch (err) {
        console.warn(`[KRStream] 重新调度画质 ${qualityKey} 异常:`, err);
      }
    }

    if (!finalUrl) {
      finalUrl = this.currentStreamData?.streamUrl;
    }

    this.currentStreamData.selectedQuality = qualityKey;
    this.showToast(`已切换至 SOOP ${label}`);

    if (this.hls && finalUrl) {
      this.showLoading(`正在载入 ${label}...`);
      this.hls.loadSource(finalUrl);
      this.hls.startLoad();
      this.video.play().catch(() => {});
      setTimeout(() => this.hideLoading(), 800);
    } else {
      this.hideLoading();
    }
    this.manager.saveState();
  }

  async signCimeUhdCookie(channelId) {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      const res = await chrome.runtime.sendMessage({
        action: 'SIGN_CIME_UHD_COOKIE',
        payload: { channelId }
      });
      if (!res?.success || !res.data) {
        throw new Error(res?.error || 'CI.ME 4K 鉴权失败');
      }
      return res.data;
    }
    return await StreamResolver.signCimeUhdCookie(channelId);
  }

  stopCimeUhdCookieRefresh() {
    if (this.cimeUhdRefreshTimer) {
      clearTimeout(this.cimeUhdRefreshTimer);
      this.cimeUhdRefreshTimer = null;
    }
  }

  async startCimeUhdCookieRefresh(channelId) {
    this.stopCimeUhdCookieRefresh();
    const targetId = String(channelId ?? '').trim();
    if (!targetId) return null;

    const info = await this.signCimeUhdCookie(targetId);
    const scheduleNext = (signInfo) => {
      this.stopCimeUhdCookieRefresh();
      const expMs = Date.parse(signInfo?.expiresAt || '');
      const refreshAfterSec = Number(signInfo?.refreshAfterSec) || 0;
      const delayMs = Number.isFinite(expMs) && expMs > 0
        ? Math.max(30000, expMs - Date.now() - refreshAfterSec * 1000)
        : 120000;

      this.cimeUhdRefreshTimer = setTimeout(async () => {
        if (!this.isCimeUhdMode || String(this.currentStreamData?.cimeChannelId || '') !== targetId) {
          return;
        }
        try {
          const nextInfo = await this.signCimeUhdCookie(targetId);
          scheduleNext(nextInfo);
        } catch (err) {
          console.warn(`[KRStream] 窗口 #${this.slotId} CI.ME 4K Cookie 续期异常，3s 后重试:`, err);
          this.cimeUhdRefreshTimer = setTimeout(async () => {
            if (!this.isCimeUhdMode || String(this.currentStreamData?.cimeChannelId || '') !== targetId) {
              return;
            }
            try {
              const retryInfo = await this.signCimeUhdCookie(targetId);
              scheduleNext(retryInfo);
            } catch (retryErr) {
              console.warn(`[KRStream] 窗口 #${this.slotId} CI.ME 4K Cookie 续期重试失败:`, retryErr);
            }
          }, 3000);
        }
      }, delayMs);
    };

    scheduleNext(info);
    return info;
  }

  async fetchCimeStandardLevels() {
    const stdUrl = this.currentStreamData?.originalStreamUrl || this.currentStreamData?.streamUrl;
    if (!stdUrl) return [];
    try {
      const res = await fetch(stdUrl, { credentials: 'omit' });
      if (!res.ok) return [];
      const text = await res.text();
      const variants = StreamResolver.parseHlsVariants(text);
      if (variants.length > 0) {
        this.cimeStandardLevels = variants;
        if (this.isCimeUhdMode && this.hls) {
          this.populateQualities(this.hls.levels || []);
        }
      }
      return variants;
    } catch (_) {
      return [];
    }
  }

  async switchCimeToUhd({ silent = false } = {}) {
    if (this.currentStreamData?.platform !== 'cime' || !this.currentStreamData?.uhdStreamUrl) {
      return false;
    }
    const cimeChannelId = this.currentStreamData.cimeChannelId;
    this.isCimeUhdMode = true;
    this.isForcedHighestQuality = true;
    this.cimeUhdResignAttempted = false;

    if (cimeChannelId) {
      try {
        await this.startCimeUhdCookieRefresh(cimeChannelId);
      } catch (err) {
        console.warn(`[KRStream] 窗口 #${this.slotId} CI.ME 4K 鉴权失败:`, err);
        this.stopCimeUhdCookieRefresh();
        this.isCimeUhdMode = false;
        this.isForcedHighestQuality = false;
        this.showToast('4K 鉴权失败，已使用标准画质');
        return false;
      }
    }

    this.currentStreamData.selectedQuality = 'cime_4k';
    if (this.cimeStandardLevels.length === 0) {
      this.fetchCimeStandardLevels().catch(() => {});
    }

    this.showLoading(`正在载入 2160p${this.currentStreamData.uhdFps || ''} (4K)...`);
    this.startHlsPlay(this.currentStreamData.uhdStreamUrl, { withCredentials: true, isCimeUhd: true });
    if (!silent) {
      this.showToast(`已切换画质: 2160p${this.currentStreamData.uhdFps || ''} (4K)`);
    }
    this.manager.saveState();
    return true;
  }

  switchCimeToStandard(targetHeight = null, { toastText = '' } = {}) {
    this.stopCimeUhdCookieRefresh();
    this.isCimeUhdMode = false;
    this.isForcedHighestQuality = false;
    this.pendingCimeStandardHeight = targetHeight;

    if (this.currentStreamData) {
      this.currentStreamData.selectedQuality = targetHeight && targetHeight > 0 ? `${targetHeight}p` : 'auto';
    }
    const standardUrl = this.currentStreamData?.streamUrl || StreamResolver.applyCdn(
      this.currentStreamData?.originalStreamUrl,
      'cime',
      this.selectedCdn
    );
    if (!standardUrl) return;

    this.showLoading('正在切换至标准画质...');
    this.startHlsPlay(standardUrl, { withCredentials: false, isCimeUhd: false });
    if (toastText) {
      this.showToast(toastText);
    }
    this.manager.saveState();
  }

  setAudioSyncProtection(enabled) {
    this.isAudioSynced = Boolean(enabled);
    this._applyHlsSyncProtection();
  }

  _applyHlsSyncProtection() {
    const sc = this.hls?.streamController;
    if (!sc) return;
    if (this.isAudioSynced) {
      if (!this._origSynchronizeToLiveEdge && typeof sc.synchronizeToLiveEdge === 'function') {
        this._origSynchronizeToLiveEdge = sc.synchronizeToLiveEdge.bind(sc);
      }
      // Prevent hls.js from yanking intentionally delayed live sync slots back to the live edge
      sc.synchronizeToLiveEdge = () => {};
      if (this.hls.config) {
        this.hls.config.maxBufferLength = Math.max(this.hls.config.maxBufferLength || 30, 60);
        this.hls.config.maxMaxBufferLength = Math.max(this.hls.config.maxMaxBufferLength || 600, 600);
        this.hls.config.backBufferLength = Math.max(this.hls.config.backBufferLength || 600, 600);
      }
    } else if (this._origSynchronizeToLiveEdge && !this.isCatchReplayMode) {
      sc.synchronizeToLiveEdge = this._origSynchronizeToLiveEdge;
      this._origSynchronizeToLiveEdge = null;
    }
  }

  initAudio() {
    if (this._audioBus) return;
    const syncMgr = window.__KRSTREAM_APP__?.multiSyncManager;
    if (syncMgr) {
      const bus = syncMgr.attachSlot(this);
      if (bus) return;
    }
    if (!this.audioCtx) {
      try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        this.audioCtx = new AudioContext();
        this.gainNode = this.audioCtx.createGain();
        const source = this.audioCtx.createMediaElementSource(this.video);
        source.connect(this.gainNode);
        this.gainNode.connect(this.audioCtx.destination);
      } catch (e) {
        console.warn('[KRStream] 音频增益节点初始化异常:', e);
      }
    }
  }

  isMuted() {
    if (this._audioBus) {
      return this.volumePercent === 0;
    }
    return Boolean(this.video?.muted || this.volumePercent === 0);
  }

  toggleMute() {
    if (this.isMuted()) {
      this.setVolume(this._lastNonZeroVolume || 100);
    } else {
      this.setVolume(0);
    }
  }

  setVolume(val) {
    const volumePercent = Math.max(0, Math.min(200, isNaN(parseInt(val, 10)) ? 100 : parseInt(val, 10)));
    this.volumePercent = volumePercent;
    if (volumePercent > 0) {
      this._lastNonZeroVolume = volumePercent;
    }
    const elText = this.dom?.querySelector(`#vol-text-${this.slotId}`);
    const elSlider = this.dom?.querySelector(`#vol-slider-${this.slotId}`);
    if (elText) elText.textContent = `${volumePercent}%`;
    if (elSlider) elSlider.value = volumePercent;

    if (this._audioBus) {
      this.video.muted = false;
      this.video.volume = 1.0;
      window.__KRSTREAM_APP__?.multiSyncManager?.ensureAudioContext();
      window.__KRSTREAM_APP__?.multiSyncManager?.setSlotUserVolume(this.slotId, volumePercent);
      return;
    }

    if (volumePercent === 0) {
      this.video.muted = true;
    } else {
      this.video.muted = false;
      if (volumePercent <= 100) {
        this.video.volume = volumePercent / 100;
        if (this.gainNode) this.gainNode.gain.value = 1.0;
      } else {
        this.video.volume = 1.0;
        this.initAudio();
        if (this._audioBus) {
          window.__KRSTREAM_APP__?.multiSyncManager?.setSlotUserVolume(this.slotId, volumePercent);
          return;
        }
        if (this.audioCtx && this.audioCtx.state === 'suspended') {
          this.audioCtx.resume();
        }
        if (this.gainNode) {
          this.gainNode.gain.value = volumePercent / 100;
        }
      }
    }
  }

  showLoading(text = '正在加载直播流...') {
    if (this.guideComic) this.guideComic.classList.add('hidden');
    this.loadingMsg.textContent = text;
    this.loading.classList.add('active');
  }

  hideLoading() {
    this.loading.classList.remove('active');
    if (this.guideComic) this.guideComic.classList.add('hidden');
  }

  showToast(message, durationMs = 2500) {
    if (!this.dom) return;
    let toastEl = this.dom.querySelector('.slot-toast');
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'slot-toast';
      this.dom.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.remove('active');
    void toastEl.offsetWidth; // 触发 reflow 确保动画平滑重启
    toastEl.classList.add('active');

    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      toastEl.classList.remove('active');
    }, durationMs);
  }

  async loadStream(streamData) {
    const prevStreamData = this.currentStreamData ? { ...this.currentStreamData } : null;
    const prevSelectedCdn = this.selectedCdn;
    const prevSelectedQuality = this.selectedSoopQuality;
    const prevStartTime = this.streamStartTime;
    const prevLabel = this.labelStreamer?.textContent || '';
    const hadActiveStream = Boolean(this.hls);

    this.currentStreamData = { ...streamData };
    let { streamUrl, platform, streamer, title, channelId } = streamData;
    const prefs = getUserPrefs();

    if (streamData.selectedCdn) {
      this.selectedCdn = streamData.selectedCdn;
    } else {
      this.selectedCdn = this.getPreferredCdn(platform, prefs);
    }
    this.selectedSoopQuality = streamData.selectedQuality || '';

    // 统一设置开播时间点，供进度条及 Debug Info 精准显示
    const initOpen = streamData.openTime || streamData.openDate;
    if (initOpen) {
      if (typeof initOpen === 'number') {
        this.streamStartTime = initOpen > 1e11 ? initOpen : initOpen * 1000;
      } else if (typeof initOpen === 'string') {
        const iso = initOpen.includes('T') ? initOpen : initOpen.replace(' ', 'T');
        const tz = iso.includes('+') || iso.includes('Z') ? iso : `${iso}+09:00`;
        const t = new Date(tz).getTime();
        this.streamStartTime = (!isNaN(t) && t > 0) ? t : (Date.parse(initOpen) || 0);
      }
    } else if (streamData.btime) {
      this.streamStartTime = Date.now() - streamData.btime * 1000;
    }

    this.showLoading(streamData.isVod ? `正在载入 ${streamer || channelId} 录像...` : `正在连接 ${streamer || channelId} 直播源...`);
    this.labelStreamer.textContent = streamer || channelId || '未知主播';

    if (!streamUrl) {
      try {
        const resolveInput = streamData.isVod && streamData.titleNo
          ? `https://vod.sooplive.com/player/${encodeURIComponent(streamData.titleNo)}${streamData.vodType === 'CATCHSTORY' ? '/catchstory' : streamData.vodType === 'CATCH' ? '/catch' : ''}`
          : `${platform === 'cime' ? 'https://ci.me/@' : platform === 'chzzk' ? 'https://chzzk.naver.com/live/' : 'https://play.sooplive.com/'}${channelId}`;
        const resolveOptions = streamData.isVod
          ? { seekSeconds: streamData.seekSeconds || 0 }
          : {
              broadNo: streamData.broadNo || streamData.bno,
              cdnPreference: this.selectedCdn,
              password: streamData.password || ''
            };
        const app = this.manager?.app || window.__KRSTREAM_APP__;
        const res = (!streamData.isVod && app?.resolveStreamWithPassword)
          ? await app.resolveStreamWithPassword(resolveInput, resolveOptions, streamData)
          : await chrome.runtime.sendMessage({
              action: 'RESOLVE_STREAM',
              payload: { input: resolveInput, options: resolveOptions }
            });
        if (res?.cancelled) {
          if (prevStreamData && hadActiveStream) {
            this.currentStreamData = prevStreamData;
            this.selectedCdn = prevSelectedCdn;
            this.selectedSoopQuality = prevSelectedQuality;
            this.streamStartTime = prevStartTime;
            if (this.labelStreamer) this.labelStreamer.textContent = prevLabel;
          } else {
            this.currentStreamData = null;
            if (this.labelStreamer) this.labelStreamer.textContent = '';
            this.guideComic?.classList.remove('hidden');
          }
          this.hideLoading();
          return;
        }
        if (res && res.success && res.data?.streamUrl) {
          streamUrl = res.data.streamUrl;
          this.currentStreamData = { ...this.currentStreamData, ...res.data };
          if (res.data.streamer && this.labelStreamer) {
            this.labelStreamer.textContent = res.data.streamer;
          }
          const resolvedOpen = res.data.openTime || res.data.openDate;
          if (resolvedOpen) {
            if (typeof resolvedOpen === 'number') {
              this.streamStartTime = resolvedOpen > 1e11 ? resolvedOpen : resolvedOpen * 1000;
            } else if (typeof resolvedOpen === 'string') {
              const iso = resolvedOpen.includes('T') ? resolvedOpen : resolvedOpen.replace(' ', 'T');
              const tz = iso.includes('+') || iso.includes('Z') ? iso : `${iso}+09:00`;
              const t = new Date(tz).getTime();
              this.streamStartTime = (!isNaN(t) && t > 0) ? t : (Date.parse(resolvedOpen) || 0);
            }
          } else if (res.data.btime) {
            this.streamStartTime = Date.now() - res.data.btime * 1000;
          }
        } else {
          this.showLoading(`${streamData.isVod ? '获取录像失败' : '获取直播流失败'}: ${res?.data?.message || res?.error || (streamData.isVod ? '录像不可用' : '主播可能未开播')}`);
          return;
        }
      } catch (e) {
        this.showLoading(`解析异常: ${e.message}`);
        return;
      }
    }

    if (this.currentStreamData?.isVod) {
      this.enterVodPlayback();
      return;
    }

    this.applyVodModeUI(false);

    this.isCatchReplayMode = false;
    this.hasInitialLiveSynced = false;
    this.isForcedHighestQuality = true;
    this.highestStallCount = 0;
    this.sessionId = Math.random().toString(36).substring(2, 10) + Math.random().toString(36).substring(2, 10);
    this.networkRetryCount = 0;
    if (this.networkRetryTimer) clearTimeout(this.networkRetryTimer);
    this.replayBar.classList.remove('active');
    if (this.superChatEngine) {
      this.superChatEngine.reset();
      const scOn = streamData.scEnabled !== undefined ? Boolean(streamData.scEnabled) : Boolean(prefs.autoSc);
      this.superChatEngine.enabled = scOn;
      this.superChatEngine.updateButtonState();
    }

    if (streamData.safeCatchupDistance !== undefined) {
      this.safeCatchupDistance = parseFloat(streamData.safeCatchupDistance) || 2.0;
    }
    this.stopCatchUp();

    // 针对 SOOP 与 CHZZK 均支持实时回放/时光机
    const isReplaySupported = (platform === 'soop' || platform === 'chzzk');
    if (this.btnCtrlReplay) {
      this.btnCtrlReplay.style.display = isReplaySupported ? 'inline-flex' : 'none';
      this.btnCtrlReplay.classList.remove('active');
      this.btnCtrlReplay.title = platform === 'soop' ? '开启实时回看 (SOOP Catch 归档回看)' : '开启实时回看 (Chzzk 10分钟时光机)';
      if (this.ctrlReplayTag) this.ctrlReplayTag.textContent = platform === 'soop' ? '回看' : '时光机';
    }
    if (this.btnArchiveDl) {
      this.btnArchiveDl.style.display = this.isSoopArchiveSupported() ? 'inline-flex' : 'none';
    }

    // 根据选定的 CDN 适配最终播放流
    if (this.selectedCdn && this.selectedCdn !== 'default') {
      streamUrl = StreamResolver.applyCdn(this.currentStreamData.originalStreamUrl || streamUrl, platform, this.selectedCdn);
      this.currentStreamData.streamUrl = streamUrl;
    }

    this.updateCdnDropdown();

    // 若未附带开播时间 (例如从快捷输入直达)，异步增补频道开播状态与分区
    if (!this.currentStreamData.openTime && platform === 'chzzk' && channelId) {
      fetch(`https://api.chzzk.naver.com/service/v2/channels/${channelId}/live-detail`, {
        headers: { 'front-client-platform-type': 'PC', 'Accept': 'application/json' }
      })
        .then((r) => r.json())
        .then((d) => {
          const c = d?.content;
          if (c) {
            const raw = c.openDate || c.liveOpenDate;
            if (raw) {
              const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
              const tz = iso.includes('+') || iso.includes('Z') ? iso : `${iso}+09:00`;
              const t = new Date(tz).getTime();
              const validTime = (!isNaN(t) && t > 0) ? t : 0;
              this.currentStreamData.openTime = validTime;
              this.currentStreamData.openDate = raw;
              this.streamStartTime = validTime;
            }
            if (c.liveCategoryValue) {
              this.currentStreamData.category = c.liveCategoryValue;
            }
            if (c.channel?.channelName && (!this.currentStreamData.streamer || this.currentStreamData.streamer === channelId)) {
              this.currentStreamData.streamer = c.channel.channelName;
              if (this.labelStreamer) this.labelStreamer.textContent = c.channel.channelName;
            }
          }
        })
        .catch(() => {});
    }

    // 恢复字幕设置与引擎
    this.subtitleEngine.setPrimaryLang(streamData.subtitlePrimaryLang || prefs.subPrimaryLang || 'zh-CN');
    this.subtitleEngine.setSecondaryLang(streamData.subtitleSecondaryLang || prefs.subSecondaryLang || 'ko');
    if (streamData.subtitleIsBilingual !== undefined) {
      this.subtitleEngine.setBilingual(Boolean(streamData.subtitleIsBilingual));
    } else if (streamData.subtitleMode) {
      this.subtitleEngine.setMode(streamData.subtitleMode);
    } else {
      this.subtitleEngine.setBilingual(Boolean(prefs.subBilingual));
    }
    if (streamData.subtitleFontSize) {
      this.subtitleEngine.setFontSize(streamData.subtitleFontSize);
    }
    if (streamData.subtitleOpacity) {
      this.subtitleEngine.setOpacity(streamData.subtitleOpacity);
    }
    if (streamData.subtitleColor) {
      this.subtitleEngine.setFontColor(streamData.subtitleColor);
    }
    if (streamData.subtitleAlign) {
      this.subtitleEngine.setTextAlign(streamData.subtitleAlign);
    }
    const shouldEnableSubs = streamData.subtitlesEnabled !== undefined
      ? Boolean(streamData.subtitlesEnabled)
      : Boolean(prefs.autoSubs);
    const subSupported = this.subtitleEngine.isStreamSubtitleSupported(this.currentStreamData);
    this.subtitleEngine.setSupported(subSupported);

    if (subSupported && shouldEnableSubs) {
      this.subtitleEngine.enabled = true;
      this.subtitleEngine.updateButtonState();
      this.subtitleEngine.start();
    } else {
      this.subtitleEngine.enabled = false;
      this.subtitleEngine.updateButtonState();
      this.subtitleEngine.stop();
    }
    this.subtitleEngine.checkStreamSupport(this.currentStreamData);

    // 启动实时弹幕 (Bilibili/Niconico 弹幕引擎)
    if (this.danmakuEngine) {
      const dmOn = streamData.danmakuEnabled !== undefined
        ? Boolean(streamData.danmakuEnabled)
        : Boolean(prefs.autoDanmaku);
      this.danmakuEngine.enabled = dmOn;
      this.danmakuEngine.updateButtonState();
      if (this.danmakuEngine.containerEl) {
        this.danmakuEngine.containerEl.style.display = dmOn ? 'block' : 'none';
      }
      this.danmakuEngine.start(this.currentStreamData);
    }

    this.stopCimeUhdCookieRefresh();
    this.isCimeUhdMode = false;
    this.cimeStandardLevels = [];
    this.pendingCimeStandardHeight = null;
    this.cimeUhdResignAttempted = false;

    const wantCimeUhd =
      platform === 'cime' &&
      Boolean(this.currentStreamData.uhdStreamUrl) &&
      (streamData.selectedQuality === 'cime_4k' ||
        (!streamData.selectedQuality && (prefs.preferredQuality || 'highest') === 'highest'));

    if (wantCimeUhd) {
      const ok = await this.switchCimeToUhd({ silent: true });
      if (!ok) {
        this.startHlsPlay(streamUrl);
      }
    } else {
      this.startHlsPlay(streamUrl);
    }
    this.startClockSync();
    window.__KRSTREAM_APP__?.multiSyncManager?.onSlotStreamChanged(this);
    this.manager.saveState();
  }

  startHlsPlay(url, options = {}) {
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }

    const isVod = Boolean(options.isVod);
    const isReplay = isVod ? false : (options.isReplay !== undefined ? options.isReplay : this.isCatchReplayMode);
    const isCimeUhd = Boolean(options.isCimeUhd);
    const withCredentials = Boolean(options.withCredentials);

    if (Hls.isSupported()) {
      const hlsConfig = {
        enableWorker: true,
        lowLatencyMode: !isVod && !isReplay && !isCimeUhd,
        backBufferLength: isVod ? 120 : (isReplay ? 1200 : 600), // 回看模式允许 20 分钟历史缓存
        maxBufferLength: isReplay ? 60 : 30,
        maxMaxBufferLength: 600, // 暂停时支持扩展至 600 秒
        maxBufferSize: 60 * 1000 * 1000,
        // 直播模式开启 3.0s 低延迟同步与 600s 保护；
        // 回看/时光机模式下彻底置空 liveSyncDuration 与 liveMaxLatencyDuration，避免因落后边缘被强制 snap
        liveSyncDuration: isReplay ? undefined : 3.0,
        liveMaxLatencyDuration: isReplay ? undefined : 600,
        liveSyncDurationCount: isReplay ? 3 : undefined,
        liveMaxLatencyDurationCount: isReplay ? Infinity : undefined,
        maxLiveSyncPlaybackRate: 1.0,
        liveDurationInfinity: Boolean(isReplay),
        xhrSetup: function (xhr) {
          xhr.withCredentials = withCredentials;
        }
      };
      if (isVod) {
        hlsConfig.liveSyncDuration = undefined;
        hlsConfig.liveMaxLatencyDuration = undefined;
        hlsConfig.liveSyncDurationCount = undefined;
        hlsConfig.liveMaxLatencyDurationCount = undefined;
        hlsConfig.liveDurationInfinity = false;
        if (typeof options.startPosition === 'number' && options.startPosition > 0) {
          hlsConfig.startPosition = options.startPosition;
        }
        // Chzzk VOD/Clip Akamai HLS requires inheriting `__gda__` auth token on relative child playlists and `.ts` segments
        if (String(url || '').includes('__gda__=') && Hls.DefaultConfig?.loader) {
          const BaseLoader = Hls.DefaultConfig.loader;
          const authSourceUrl = url;
          class SignedQueryHlsLoader extends BaseLoader {
            load(context, config, callbacks) {
              if (context?.url) {
                context.url = appendAuthQueryIfMissing(context.url, authSourceUrl);
              }
              return super.load(context, config, callbacks);
            }
          }
          hlsConfig.loader = SignedQueryHlsLoader;
        }
      } else if (isCimeUhd && !isReplay) {
        hlsConfig.liveSyncDuration = 2.6;
      }

      try {
        this.hls = new Hls(hlsConfig);
        this._origSynchronizeToLiveEdge = null;
        // 回看模式下彻底禁用 Hls.js 的 synchronizeToLiveEdge，切断内部因延迟或 readyState 检测向直播边缘强制跳转
        if (isReplay && this.hls.streamController) {
          this.hls.streamController.synchronizeToLiveEdge = () => {};
        } else if (this.isAudioSynced) {
          this._applyHlsSyncProtection();
        }
      } catch (e) {
        console.error(`[KRStream] 初始化 Hls 实例失败:`, e);
        this.showLoading(`播放器初始化失败: ${e.message}`);
        return;
      }

      this.hls.loadSource(url);
      this.hls.attachMedia(this.video);

      this.hls.on(Hls.Events.MANIFEST_PARSED, (event, data) => {
        this.hideLoading();
        this.populateQualities(data.levels);
        if (typeof options.startPosition === 'number' && options.startPosition >= 0) {
          this.video.currentTime = options.startPosition;
          if (isVod) this.pendingVodSeekSec = 0;
        }
        if (isVod && this.vodPlaybackRate && this.vodPlaybackRate !== 1.0) {
          this.video.playbackRate = this.vodPlaybackRate;
        }
        const playPromise = this.video.play();
        if (playPromise !== undefined) {
          playPromise.catch((err) => {
            console.warn(`[KRStream] 窗口 #${this.slotId} 自动播放受阻，降级静音自动播放:`, err);
            this.video.muted = true;
            this.video.play().catch(() => {});
          });
        }
      });

      this.hls.on(Hls.Events.LEVEL_LOADED, (event, data) => {
        if (isReplay && data.details) {
          const frags = data.details.fragments || [];
          if (frags.length > 0) {
            const start = frags[0].start || 0;
            const end = data.details.edge || (start + (data.details.totalduration || 600));
            this.replayWindowStart = start;
            this.replayWindowEnd = end;
            this.replaySlider.min = Math.floor(start);
            this.replaySlider.max = Math.ceil(end);
            this.replayTotalDuration = end - start;

            if (!this.replayInitialized) {
              this.replayInitialized = true;
              this.replaySlider.value = Math.ceil(end);
              this.replayTime.textContent = '实时边缘';
            } else if (this.video && this.video.currentTime < start) {
              // 若播放时间已被服务端滑动窗口淘汰，平滑对齐至可用的最早历史分片，绝不跳回直播边缘
              this.video.currentTime = start;
            }
          }
        } else if (!isVod && !isReplay && data.details && !this.hasInitialLiveSynced) {
          const livePos = this.hls.liveSyncPosition;
          if (typeof livePos === 'number' && livePos > 0) {
            this.video.currentTime = livePos;
            this.hasInitialLiveSynced = true;
          } else if (typeof data.details.edge === 'number' && data.details.edge > 3.0) {
            this.video.currentTime = Math.max(0, data.details.edge - 3.0);
            this.hasInitialLiveSynced = true;
          }
        }
      });

      this.hls.on(Hls.Events.FRAG_LOADED, () => {
        // 分片正常传输，清空网络异常自愈计数与卡顿计数
        this.networkRetryCount = 0;
        this.highestStallCount = 0;
      });

      this.hls.on(Hls.Events.ERROR, (event, data) => {
        if (this.isCimeUhdMode && this.currentStreamData?.platform === 'cime') {
          if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (!this.cimeUhdResignAttempted && this.currentStreamData?.cimeChannelId) {
              this.cimeUhdResignAttempted = true;
              this.startCimeUhdCookieRefresh(this.currentStreamData.cimeChannelId)
                .then(() => {
                  if (this.hls && this.isCimeUhdMode) {
                    this.hls.startLoad();
                  }
                })
                .catch(() => {
                  if (this.isCimeUhdMode) {
                    this.switchCimeToStandard(1080, { toastText: '4K 播放受限，已自动回退 1080p' });
                  }
                });
              return;
            }
            this.switchCimeToStandard(1080, { toastText: '4K 播放受限，已自动回退 1080p' });
            return;
          }
          if (data.fatal && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            this.switchCimeToStandard(1080, { toastText: '4K 解码受限，已自动回退 1080p' });
            return;
          }
          if (!data.fatal && data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
            this.highestStallCount = (this.highestStallCount || 0) + 1;
            if (this.highestStallCount >= 2) {
              this.switchCimeToStandard(1080, { toastText: '4K 缓冲受限，已自动回退 1080p' });
              return;
            }
          }
        }

        // 最高画质分片加载异常或超时，自动平滑降级至 Auto (Chzzk/VOD) 或高清 (SOOP 直播)
        if (this.isForcedHighestQuality && this.hls) {
          if (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR || 
              data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT_ERROR ||
              (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR)) {
            if (this.currentStreamData?.platform === 'soop' && !this.isVodMode) {
              if (this.selectedSoopQuality === 'original') {
                const fallbackQ = this.currentStreamData?.is1440p ? 'hd8k' : 'hd';
                const fallbackLabel = fallbackQ === 'hd8k' ? '1080p 高清' : '720p 高清';
                console.warn(`[KRStream] 窗口 #${this.slotId} SOOP 原画拉取受阻，自动降级至 ${fallbackLabel}...`);
                this.isForcedHighestQuality = false;
                this.changeSoopQuality(fallbackQ);
                this.showToast(`SOOP 原画分片网络拉取受阻，已自动降级至 ${fallbackLabel}`);
                return;
              }
            } else if (this.hls.currentLevel !== -1) {
              console.warn(`[KRStream] 窗口 #${this.slotId} 最高画质分片拉取受阻，自动降级至 Auto (自适应码率)...`);
              this.isForcedHighestQuality = false;
              this.hls.currentLevel = -1;
              if (this.selectQuality) this.selectQuality.value = '-1';
              this.showToast('最高画质分片网络拉取受阻，已自动切换至自适应画质 (Auto)');
            }
          }
        }

        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              if (this.networkRetryCount < this.maxNetworkRetries) {
                this.networkRetryCount++;
                // 跨国弱网指数退避重试 (1.5s, 2.7s, 4.8s, 8.0s)
                const delayMs = Math.min(8000, Math.round(1500 * Math.pow(1.8, this.networkRetryCount - 1)));
                console.warn(`[KRStream] 窗口 #${this.slotId} 网络波动，第 ${this.networkRetryCount}/${this.maxNetworkRetries} 次自愈重连中 (${delayMs}ms)...`, data);
                this.showToast(`网络抖动，正在自愈重连 (${this.networkRetryCount}/${this.maxNetworkRetries})...`, delayMs);
                if (this.networkRetryTimer) clearTimeout(this.networkRetryTimer);
                this.networkRetryTimer = setTimeout(() => {
                  if (this.hls) this.hls.startLoad();
                }, delayMs);
              } else {
                this.showLoading('网络连接超时，请点击右上角刷新重连');
                this.showToast('连续重连超时，已暂停重试，可点击刷新重试');
              }
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              console.warn(`[KRStream] 窗口 #${this.slotId} 解码错误，执行自愈恢复...`, data);
              this.hls.recoverMediaError();
              break;
            default:
              this.showLoading('直播流连接中断或未响应');
              this.hls.destroy();
              break;
          }
        } else if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
          // 最高画质下连续卡顿自动降级至 Auto (Chzzk/VOD) 或高清 (SOOP 直播)
          const inSyncGrace = Date.now() < (this._syncSeekGraceUntil || 0);
          if (this.isForcedHighestQuality && this.hls && !inSyncGrace) {
            this.highestStallCount = (this.highestStallCount || 0) + 1;
            if (this.highestStallCount >= 2) {
              if (this.currentStreamData?.platform === 'soop' && !this.isVodMode) {
                if (this.selectedSoopQuality === 'original') {
                  const fallbackQ = this.currentStreamData?.is1440p ? 'hd8k' : 'hd';
                  const fallbackLabel = fallbackQ === 'hd8k' ? '1080p 高清' : '720p 高清';
                  console.warn(`[KRStream] 窗口 #${this.slotId} SOOP 原画连续缓冲卡顿，自动降级至 ${fallbackLabel}...`);
                  this.isForcedHighestQuality = false;
                  this.changeSoopQuality(fallbackQ);
                  this.showToast(`原画下网络带宽受限，已自动降级至 ${fallbackLabel}`);
                  return;
                }
              } else if (this.hls.currentLevel !== -1) {
                console.warn(`[KRStream] 窗口 #${this.slotId} 最高画质连续缓冲卡顿，自动降级至 Auto...`);
                this.isForcedHighestQuality = false;
                this.hls.currentLevel = -1;
                if (this.selectQuality) this.selectQuality.value = '-1';
                this.showToast('最高画质下网络下行带宽受限，已自动切换至自适应画质 (Auto)');
              }
            }
          }

          // 非致命缓冲卡顿 (网络抖动造成解码滞后):
          if (this.video && !this.video.paused && !this.isUserPaused) {
            if (!this.isCatchReplayMode && !this.isVodMode && !this.isAudioSynced) {
              const livePos = this.hls?.liveSyncPosition;
              if (typeof livePos === 'number' && livePos > 0 && Math.abs(livePos - this.video.currentTime) > 5.0) {
                this.video.currentTime = livePos;
              } else if (this.video.currentTime > 0) {
                this.video.currentTime += 0.05;
              }
            } else if (this.video.currentTime > 0) {
              // 回看、VOD 与多屏同步模式下仅微调 0.05s 越过微缝隙，绝对禁止跳至直播边缘
              this.video.currentTime += 0.05;
            }
          }
        }
      });
    } else if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.video.src = url;
      this.video.addEventListener('loadedmetadata', () => {
        this.hideLoading();
        this.video.play().catch(() => {});
      });
    }
  }

  // 获取直播最前端边缘时间戳 (统一兼容 SOOP 与 Chzzk LL-HLS)
  getLiveEdgePosition() {
    if (!this.hls) return this.video?.currentTime || 0;

    // 1. 优先从 level details 获取真实的直播最前端 (edge)
    const details = this.hls.levels?.[this.hls.currentLevel]?.details || this.hls.levels?.[0]?.details;
    if (details) {
      if (typeof details.edge === 'number' && details.edge > 0) {
        return details.edge;
      }
      if (details.fragments && details.fragments.length > 0) {
        const lastFrag = details.fragments[details.fragments.length - 1];
        if (typeof lastFrag.start === 'number' && typeof lastFrag.duration === 'number') {
          return lastFrag.start + lastFrag.duration;
        }
      }
    }

    // 2. 尝试从 video.buffered 获取最远缓冲点
    if (this.video && this.video.buffered && this.video.buffered.length > 0) {
      const bufEnd = this.video.buffered.end(this.video.buffered.length - 1);
      if (bufEnd > 0) {
        return bufEnd;
      }
    }

    // 3. 兜底从 latencyController.estimateLiveEdge 获取
    if (this.hls.latencyController?.estimateLiveEdge) {
      const est = this.hls.latencyController.estimateLiveEdge();
      if (typeof est === 'number' && est > 0) {
        return est;
      }
    }

    return this.video?.currentTime || 0;
  }

  // 读取 Chzzk 直播流内嵌的 com.navercorp.nmss.timestamp 元数据 cue（来自 Better Chzzk）
  readChzzkCueLatencySec() {
    if (!this.video || this.currentStreamData?.platform !== 'chzzk' || this.isVodMode || this.isCatchReplayMode) {
      return null;
    }
    const tracks = this.video.textTracks;
    if (!tracks || tracks.length === 0) return null;
    try {
      for (const track of tracks) {
        if (track.kind !== 'metadata' || !track.activeCues) continue;
        for (const cue of track.activeCues) {
          if (cue?.value?.info !== 'com.navercorp.nmss.timestamp' || !cue.value.data) continue;
          const stamp = JSON.parse(new TextDecoder().decode(cue.value.data));
          const ingestUtc = stamp?.['ingest-utc'];
          if (typeof ingestUtc === 'number' && ingestUtc > 0) {
            const ms = Date.now() - ingestUtc - 1000 * ((this.video.currentTime || 0) - (cue.startTime || 0));
            if (ms > 0 && ms < 300000) return ms / 1000;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  // 计算当前真实直播延迟 (精确解决 Chzzk 显示 0s 与 SOOP 延迟计算)
  getLiveLatency() {
    if (!this.video) return 0;
    if (this.isCatchReplayMode || this.isVodMode) return 0;

    // 0. Chzzk 直播流优先使用服务端内嵌 nmss timestamp cue 计算精确端到端延迟
    const chzzkCueSec = this.readChzzkCueLatencySec();
    if (typeof chzzkCueSec === 'number' && chzzkCueSec > 0) {
      return chzzkCueSec;
    }

    // 1. 如果 Hls.js 原生 latency 可用且有效 (>= 0.5s)
    if (this.hls && typeof this.hls.latency === 'number' && !isNaN(this.hls.latency) && this.hls.latency >= 0.5) {
      return this.hls.latency;
    }

    // 2. 根据 liveEdgePosition - video.currentTime 计算
    const curTime = this.video.currentTime || 0;
    const liveEdge = this.getLiveEdgePosition();
    let diff = liveEdge - curTime;

    // 3. 如果 liveEdge 几乎等于 curTime (例如在 LL-HLS 或 Chzzk 播放到最新缓冲)
    // 现实网络流中即使紧贴直播，由于切片发布与网络开销，至少有 1.5s ~ 2.0s 基础时差
    if (diff < 1.0) {
      if (this.video.buffered && this.video.buffered.length > 0) {
        const bufEnd = this.video.buffered.end(this.video.buffered.length - 1);
        const bufLead = Math.max(0, bufEnd - curTime);
        diff = Math.max(1.5, bufLead + 1.5);
      } else {
        diff = 1.8;
      }
    }

    return Math.max(0, diff);
  }

  // 时钟同步与实时延迟监控
  startClockSync() {
    if (this.syncTimer) clearInterval(this.syncTimer);

    this.syncTimer = setInterval(() => {
      if (this.isCatchReplayMode) return;
      if (!this.video) return;

      // 1. 计算已播时长
      if (this.streamStartTime > 0) {
        const elapsedSec = Math.floor((Date.now() - this.streamStartTime) / 1000);
        this.txtDuration.textContent = `开播 ${this.formatTime(elapsedSec)}`;
      } else {
        const cur = Math.floor(this.video.currentTime || 0);
        this.txtDuration.textContent = `播放 ${this.formatTime(cur)}`;
      }

      // 2. 计算当前延迟落后秒数 (即使暂停，也持续计算并更新延迟标签)
      const latency = this.getLiveLatency();
      const latencyDisplay = this.formatLatency(latency);

      if (latency < 2.5) {
        this.tagLatency.className = 'latency-tag good';
        this.tagLatency.textContent = `延迟 ${latencyDisplay}`;
      } else if (latency < 6.0) {
        this.tagLatency.className = 'latency-tag medium';
        this.tagLatency.textContent = `延迟 ${latencyDisplay}`;
      } else {
        this.tagLatency.className = 'latency-tag bad';
        this.tagLatency.textContent = `延迟 ${latencyDisplay}`;
      }

      // 3. 动态追帧与延迟管理 (2.0x 极速追帧至安全延迟)
      if (this.isCatchingUp) {
        const effectiveSafe = this.getEffectiveSafeLatency();
        if (latency <= effectiveSafe || this.video.paused || this.isCatchReplayMode) {
          this.stopCatchUp(`已对齐至安全延迟: ${latency.toFixed(1)}s`);
        } else if (this.video.playbackRate !== 2.0) {
          this.video.playbackRate = 2.0;
        }
      } else {
        // 超过本地 10 分钟 (600秒) 最大缓冲限制时，才被迫跃进至实时边缘
        if (latency > 600.0 && this.hls && !this.isCatchReplayMode && !this.video.paused && !this.isUserPaused) {
          const livePos = this.getLiveEdgePosition();
          this.video.currentTime = Math.max(0, livePos - 1.5);
          this.video.playbackRate = 1.0;
          this.wasPausedResume = false;
        } else if (this.video && this.video.playbackRate !== 1.0 && !this.isCatchReplayMode && !this.isAudioSyncControllingRate) {
          this.video.playbackRate = 1.0;
        }
      }
    }, 1000);
  }

  formatLatency(sec) {
    if (sec < 60) {
      return `${sec.toFixed(1)}s`;
    }
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}分${s < 10 ? '0' : ''}${s}秒`;
  }

  // 获取当前直播流单分片长度 (下限保护)
  getSegmentDuration() {
    if (this.hls) {
      const details = this.hls.levels?.[this.hls.currentLevel]?.details || this.hls.levels?.[0]?.details;
      if (details) {
        // 1. LL-HLS 存在独立微切片 partTarget (例如 Chzzk LL-HLS 为 1.0s)
        if (typeof details.partTarget === 'number' && details.partTarget > 0) {
          return details.partTarget;
        }
        // 2. 从真实分片计算物理切片长度 (SOOP 为 2.0s，Chzzk 完整片为 4.16s)
        if (details.fragments && details.fragments.length > 0) {
          const d = details.fragments[0].duration;
          if (typeof d === 'number' && d > 0 && d <= 6.0) {
            return d;
          }
        }
        // 3. 合理的 targetduration (<= 4.0s，如 SOOP 为 2.0s)
        if (typeof details.targetduration === 'number' && details.targetduration > 0 && details.targetduration <= 4.0) {
          return details.targetduration;
        }
      }
      if (typeof this.hls.targetDuration === 'number' && this.hls.targetDuration > 0 && this.hls.targetDuration <= 4.0) {
        return this.hls.targetDuration;
      }
    }
    return 2.0; // 默认分片保底 2.0 秒
  }

  // 计算实际生效的安全延迟距离 (硬性限定不能少于一个分片长度)
  getEffectiveSafeLatency() {
    const segDur = this.getSegmentDuration();
    const configured = typeof this.safeCatchupDistance === 'number' && this.safeCatchupDistance > 0 
      ? this.safeCatchupDistance 
      : 2.0;
    // 限定死不能少于一个分片长度
    return Math.max(configured, segDur);
  }

  // 2.0x 极速追帧开关
  toggleCatchUpLiveEdge() {
    if (this.isCatchingUp) {
      this.stopCatchUp('已取消追帧，恢复正常倍速');
      return;
    }
    this.startCatchUp();
  }

  startCatchUp() {
    if (!this.video || !this.hls) return;
    if (this.isCatchReplayMode) {
      this.returnToLive();
    }
    if (this.video.paused) {
      this.video.play().catch(() => {});
    }

    const curDelay = this.getLiveLatency();
    const effectiveSafe = this.getEffectiveSafeLatency();
    const segDur = this.getSegmentDuration();

    if (curDelay <= effectiveSafe) {
      // 达到安全延迟/最小分片时，给出清晰的按钮文字反馈与 Toast 提示
      if (this.ctrlCatchupTag) {
        this.ctrlCatchupTag.textContent = '已是最新';
        setTimeout(() => {
          if (!this.isCatchingUp && this.ctrlCatchupTag) {
            this.ctrlCatchupTag.textContent = '追帧';
          }
        }, 1500);
      }
      this.showToast(`已对齐实时边缘 (当前延迟 ${curDelay.toFixed(1)}s 已达安全下限 ${effectiveSafe.toFixed(1)}s，单分片保底 ${segDur.toFixed(1)}s)`);
      this.stopCatchUp();
      return;
    }

    this.isCatchingUp = true;
    this.video.playbackRate = 2.0;
    this.wasPausedResume = false;

    if (this.btnCtrlCatchup) {
      this.btnCtrlCatchup.classList.add('active');
    }
    if (this.ctrlCatchupTag) {
      this.ctrlCatchupTag.textContent = '2.0x 追帧';
    }
    this.showToast(`开启 2.0x 极速追帧 (目标安全延迟: ${effectiveSafe.toFixed(1)}s)`);

    if (this.catchupCheckerTimer) {
      clearInterval(this.catchupCheckerTimer);
    }
    this.catchupCheckerTimer = setInterval(() => {
      if (!this.isCatchingUp) {
        clearInterval(this.catchupCheckerTimer);
        return;
      }
      const delay = this.getLiveLatency();
      const safeTarget = this.getEffectiveSafeLatency();

      if (delay <= safeTarget || this.video.paused || this.isCatchReplayMode) {
        clearInterval(this.catchupCheckerTimer);
        this.stopCatchUp(this.video.paused ? '' : `已完成追帧，对齐至安全延迟: ${delay.toFixed(1)}s`);
      } else {
        if (this.video.playbackRate !== 2.0) {
          this.video.playbackRate = 2.0;
        }
      }
    }, 250);
  }

  stopCatchUp(toastText = '') {
    this.isCatchingUp = false;
    if (this.catchupCheckerTimer) {
      clearInterval(this.catchupCheckerTimer);
      this.catchupCheckerTimer = null;
    }
    if (this.video) {
      this.video.playbackRate = 1.0;
    }
    if (this.btnCtrlCatchup) {
      this.btnCtrlCatchup.classList.remove('active');
    }
    if (this.ctrlCatchupTag) {
      this.ctrlCatchupTag.textContent = '追帧';
    }
    if (toastText) {
      this.showToast(toastText);
    }
  }

  // 追帧安全延迟设置右键菜单
  createCatchupSettingsMenu() {
    let menu = document.getElementById(`catchup-menu-${this.slotId}`);
    if (!menu) {
      menu = document.createElement('div');
      menu.className = 'catchup-settings-menu';
      menu.id = `catchup-menu-${this.slotId}`;
      document.body.appendChild(menu);
    }
    this.catchupMenu = menu;
    this.updateCatchupSettingsMenu();
  }

  updateCatchupSettingsMenu() {
    if (!this.catchupMenu) return;
    const options = [1.0, 1.5, 2.0, 3.0, 5.0];

    const optsHtml = options.map((sec) => {
      const isSelected = Math.abs(this.safeCatchupDistance - sec) < 0.05;
      return `
        <button class="sub-opt-btn ${isSelected ? 'active' : ''}" data-sec="${sec}">
          ${sec.toFixed(1)}s
        </button>
      `;
    }).join('');

    this.catchupMenu.innerHTML = `
      <div class="sub-menu-header">
        <span class="sub-menu-title">追帧延迟</span>
      </div>
      <div class="sub-menu-group">
        <label class="sub-group-label">目标延迟</label>
        <div class="sub-options">
          ${optsHtml}
        </div>
      </div>
    `;

    this.catchupMenu.querySelectorAll('.sub-opt-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sec = parseFloat(btn.getAttribute('data-sec'));
        this.setSafeCatchupDistance(sec);
      });
    });
  }

  setSafeCatchupDistance(sec) {
    this.safeCatchupDistance = sec;
    try {
      localStorage.setItem('krstream_safe_catchup_latency', String(sec));
    } catch (e) {}
    const eff = this.getEffectiveSafeLatency();
    this.showToast(`追帧延迟: ${eff.toFixed(1)}s`);
    this.updateCatchupSettingsMenu();
    this.manager?.saveState?.();
  }

  showCatchupSettingsMenu(x, y) {
    if (!this.catchupMenu) {
      this.createCatchupSettingsMenu();
    } else {
      this.updateCatchupSettingsMenu();
    }

    this.catchupMenu.classList.add('active');

    let left = x;
    let top = y;
    if (left === undefined || top === undefined) {
      const rect = this.btnCtrlCatchup.getBoundingClientRect();
      left = rect.left;
      top = rect.top - 105;
    }

    const menuWidth = 260;
    const menuHeight = 105;
    if (left + menuWidth > window.innerWidth - 10) {
      left = window.innerWidth - menuWidth - 10;
    }
    if (left < 10) left = 10;
    if (top + menuHeight > window.innerHeight - 10) {
      top = window.innerHeight - menuHeight - 10;
    }
    if (top < 10) top = 10;

    this.catchupMenu.style.left = `${left}px`;
    this.catchupMenu.style.top = `${top}px`;
  }

  hideCatchupSettingsMenu() {
    if (this.catchupMenu) {
      this.catchupMenu.classList.remove('active');
    }
  }

  // 实时回看 (SOOP Catch 归档 / CHZZK 时光机)
  async toggleCatchReplay() {
    if (!this.currentStreamData) {
      this.showToast('请先选择并播放一个直播频道');
      return;
    }

    if (this.isCatchReplayMode) {
      this.returnToLive();
      return;
    }

    const platform = this.currentStreamData.platform;
    const channelId = this.currentStreamData.channelId;

    if (!['soop', 'chzzk'].includes(platform)) {
      this.showToast('实时回放功能当前专用于 SOOP 与 Chzzk 直播');
      return;
    }

    const broadNo = this.currentStreamData.bno || this.currentStreamData.broadNo;
    const platformLabel = platform === 'soop' ? 'SOOP Catch 归档' : 'Chzzk 10分钟时光机';
    this.showLoading(`正在请求 ${platformLabel} 实时回看流...`);

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'GET_STREAM_REPLAY',
        payload: {
          platform,
          channelId,
          extra: { bno: broadNo, cdnPreference: this.selectedCdn }
        }
      });

      if (res && res.success && res.data?.replayUrl) {
        this.isCatchReplayMode = true;
        this.replayInitialized = false;
        this.replayManifestUrl = res.data.replayUrl;
        this.replayTotalDuration = parseFloat(res.data.totalDuration) || 600;

        // 切换 Hls 源到回看流，指定 isReplay: true，彻底规避因延迟落后而被强制跳回直播边缘
        this.startHlsPlay(this.replayManifestUrl, { isReplay: true });
        this.replayBar.classList.add('active');
        this.replaySlider.min = 0;
        this.replaySlider.max = this.replayTotalDuration;
        this.replaySlider.value = this.replayTotalDuration;
        this.replayTime.textContent = '实时边缘';

        if (this.btnCtrlReplay) {
          this.btnCtrlReplay.classList.add('active');
          this.btnCtrlReplay.title = '点击返回实时直播边缘';
          if (this.ctrlReplayTag) this.ctrlReplayTag.textContent = '回看中';
        }
      } else {
        alert('无法获取实时回看流: ' + (res?.error || '该直播暂无时光机或归档尚未生成'));
        this.hideLoading();
      }
    } catch (e) {
      alert('回放请求异常: ' + e.message);
      this.hideLoading();
    }
  }

  // 从时光机返回实时直播
  returnToLive() {
    this.isCatchReplayMode = false;
    this.replayInitialized = false;
    this.hasInitialLiveSynced = false;
    this.networkRetryCount = 0;
    if (this.networkRetryTimer) clearTimeout(this.networkRetryTimer);
    this.replayBar.classList.remove('active');
    if (this.superChatEngine) this.superChatEngine.reset();

    const platform = this.currentStreamData?.platform;
    if (this.btnCtrlReplay) {
      this.btnCtrlReplay.classList.remove('active');
      this.btnCtrlReplay.title = platform === 'soop' ? '开启实时回看 (SOOP Catch 归档回看)' : '开启实时回看 (Chzzk 10分钟时光机)';
      if (this.ctrlReplayTag) this.ctrlReplayTag.textContent = platform === 'soop' ? '回看' : '时光机';
    }

    if (this.currentStreamData?.streamUrl) {
      this.startHlsPlay(this.currentStreamData.streamUrl, { isReplay: false });
      this.startCatchUp();
    }
  }

  // 录制 HLS 流并自动封装为 MP4 保存
  toggleRecordingMp4() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.stopRecordingMp4();
    } else {
      this.startRecordingMp4();
    }
  }

  startRecordingMp4() {
    try {
      const stream = this.video.captureStream ? this.video.captureStream() : this.video.mozCaptureStream();
      this.recordedChunks = [];

      // 优先采用原生 video/mp4 容器
      let mimeType = 'video/mp4;codecs=avc1,mp4a.40.2';
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        mimeType = 'video/mp4';
      }
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        mimeType = 'video/webm;codecs=vp9,opus';
      }

      this.mediaRecorder = new MediaRecorder(stream, { mimeType });
      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.recordedChunks.push(e.data);
      };

      this.mediaRecorder.onstop = () => {
        this.finishDownloadMp4(mimeType);
      };

      this.mediaRecorder.start(1000);
      this.btnRecord.classList.add('recording');
      this.recordingSeconds = 0;
      this.recordingTimer = setInterval(() => {
        this.recordingSeconds++;
        this.recordTxt.textContent = this.formatDuration(this.recordingSeconds);
      }, 1000);
    } catch (e) {
      alert('录制启动失败: ' + e.message);
    }
  }

  stopRecordingMp4() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
    }
    clearInterval(this.recordingTimer);
    this.btnRecord.classList.remove('recording');
    this.recordTxt.textContent = 'MP4';
  }

  finishDownloadMp4(mimeType) {
    const isNativeMp4 = mimeType.includes('mp4');
    const finalMime = isNativeMp4 ? 'video/mp4' : 'video/mp4'; // 自动封装为 mp4 扩展名
    const blob = new Blob(this.recordedChunks, { type: finalMime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const name = this.currentStreamData?.streamer || `slot_${this.slotId}`;
    a.download = `${name}_${Date.now()}.mp4`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  takeScreenshot() {
    if (!this.video || !this.video.videoWidth) {
      this.showToast('画面尚未就绪');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = this.video.videoWidth;
    canvas.height = this.video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.video, 0, 0, canvas.width, canvas.height);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    const name = this.currentStreamData?.streamer || `slot_${this.slotId}`;
    a.download = `${name}_${Date.now()}.png`;
    a.click();
  }

  isSoopArchiveSupported() {
    const data = this.currentStreamData;
    return Boolean(
      data &&
      data.platform === 'soop' &&
      !data.isVod &&
      !data.isDirectHls &&
      data.channelId &&
      data.channelId !== 'custom'
    );
  }

  getVodTypeLabel(vodType = '') {
    const t = String(vodType || '').toUpperCase();
    if (t === 'CATCH' || t === 'CATCHSTORY') return 'Catch';
    if (t === 'CLIP') return '切片';
    return '录像';
  }

  getCurrentVodPartDuration() {
    const vidDur = this.video && Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : 0;
    const partDur = Number(this.vodParts[this.currentVodPartIndex]?.durationSec) || 0;
    return vidDur || partDur || 0;
  }

  getTotalVodDuration() {
    if (Array.isArray(this.vodParts) && this.vodParts.length > 1) {
      const sum = this.vodParts.reduce((s, p) => s + (Number(p?.durationSec) || 0), 0);
      if (sum > 0) return sum;
    }
    return Number(this.currentStreamData?.totalDurationSec) || this.getCurrentVodPartDuration() || 0;
  }

  getGlobalVodTime() {
    const part = this.vodParts[this.currentVodPartIndex];
    const base = Number(part?.cumulativeStartSec) || 0;
    return base + (this.video?.currentTime || 0);
  }

  applyVodModeUI(isVod) {
    this.isVodMode = Boolean(isVod);
    this.dom?.classList.toggle('is-vod-mode', this.isVodMode);
    if (this.vodBar) {
      this.vodBar.classList.toggle('active', this.isVodMode);
    }
    if (!this.isVodMode) {
      this.vodCtrl?.resetForNewVod();
      this.closeVodClipBar();
      if (this.vodClipStartInput) this.vodClipStartInput.value = '';
      if (this.vodClipEndInput) this.vodClipEndInput.value = '';
      if (this.vodPartsWrap) this.vodPartsWrap.innerHTML = '';
      if (this.vodChapterSplits) this.vodChapterSplits.innerHTML = '';
      if (this.vodSeekTip) this.vodSeekTip.style.display = 'none';
      if (this.vodTimeText) this.vodTimeText.style.display = 'none';
      if (this.vodTimeInput) this.vodTimeInput.style.display = 'none';
      this.hideVodFineFilmstrip();
      this.hideVodKeyHud();
      this.setVodPlaybackRate(1.0);
      if (this.vodWallTimeText) {
        this.vodWallTimeText.textContent = '';
        this.vodWallTimeText.style.display = 'none';
      }
      if (this.btnVodOrigin) this.btnVodOrigin.style.display = 'none';
      if (this.txtDuration) this.txtDuration.textContent = '--:--:--';
      window.__KRSTREAM_APP__?.closeVodTimelineIfSlot(this);
    } else if (this.vodTimeText) {
      this.vodTimeText.style.display = 'inline-block';
    }
    const data = this.currentStreamData;
    const platform = data?.platform || 'soop';
    const hasStats = Boolean(this.isVodMode && platform === 'soop' && data?.stationNo && data?.bbsNo);
    const hasChat = Boolean(
      this.isVodMode && (
        platform === 'chzzk'
          ? Boolean(data?.videoChatEnabled || this.vodParts?.some((p) => p?.videoChatEnabled))
          : this.vodParts?.some((p) => p?.chatUrl)
      )
    );
    const hasVodSubs = Boolean(
      !this.isVodMode || (platform === 'soop' && this.vodParts?.some((p) => p?.fileInfoKey || p?.fileKey))
    );
    if (this.btnVodSpeed) this.btnVodSpeed.style.display = this.isVodMode ? 'inline-flex' : 'none';
    if (this.btnVodStat) this.btnVodStat.style.display = hasStats ? 'inline-flex' : 'none';
    if (this.btnVodTl) this.btnVodTl.style.display = this.isVodMode ? 'inline-flex' : 'none';
    if (this.btnVodClip) this.btnVodClip.style.display = this.isVodMode ? 'inline-flex' : 'none';
    if (this.btnArchiveDl) {
      if (this.isVodMode) {
        this.btnArchiveDl.style.display = 'inline-flex';
        this.btnArchiveDl.title = this.vodParts.length > 1 ? '下载当前分段' : '下载视频';
      } else {
        this.btnArchiveDl.style.display = this.isSoopArchiveSupported() ? 'inline-flex' : 'none';
        this.btnArchiveDl.title = '从头下载';
      }
    }

    const liveOnlyEls = [
      this.btnCtrlCatchup,
      this.btnCtrlReplay,
      this.tagLatency,
      this.btnRecord,
      this.btnSubHistory,
      this.selectCdn,
      this.superChatEngine?.btnEl
    ];
    for (const el of liveOnlyEls) {
      if (!el) continue;
      el.style.display = this.isVodMode ? 'none' : '';
    }

    if (this.btnSubs) {
      this.btnSubs.style.display = hasVodSubs ? '' : 'none';
    }
    if (this.danmakuEngine?.btnEl) {
      this.danmakuEngine.btnEl.style.display = (!this.isVodMode || hasChat) ? '' : 'none';
    }
  }

  showVodKeyHud(text, { sticky = false, duration = 900 } = {}) {
    if (!this.vodKeyHud) return;
    if (this._vodKeyHudTimer) {
      clearTimeout(this._vodKeyHudTimer);
      this._vodKeyHudTimer = null;
    }
    this.vodKeyHud.textContent = text;
    this.vodKeyHud.style.display = 'inline-flex';
    if (!sticky) {
      this._vodKeyHudTimer = setTimeout(() => {
        this.hideVodKeyHud();
      }, duration);
    }
  }

  hideVodKeyHud() {
    if (this._vodKeyHudTimer) {
      clearTimeout(this._vodKeyHudTimer);
      this._vodKeyHudTimer = null;
    }
    if (this.vodKeyHud) {
      this.vodKeyHud.style.display = 'none';
    }
  }

  setVodPlaybackRate(rate) {
    const clean = Math.max(0.25, Math.min(4.0, Number(rate) || 1.0));
    this.vodPlaybackRate = clean;
    if (this.video && this.isVodMode) {
      this.video.playbackRate = clean;
    }
    if (this.btnVodSpeed) {
      const label = Number.isInteger(clean) ? `${clean.toFixed(1)}x` : `${clean}x`;
      this.btnVodSpeed.textContent = label;
      this.btnVodSpeed.classList.toggle('active', Math.abs(clean - 1.0) > 0.01);
    }
  }

  showVodSpeedMenu(clientX, clientY) {
    let menu = document.getElementById('vod-speed-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'vod-speed-menu';
      menu.className = 'card-context-menu vod-speed-menu';
      document.addEventListener('click', (ev) => {
        if (!menu.contains(ev.target)) menu.classList.remove('active');
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') menu.classList.remove('active');
      });
    }
    const mountHost = document.fullscreenElement || document.body;
    if (menu.parentElement !== mountHost) mountHost.appendChild(menu);

    const rates = [3.0, 2.0, 1.75, 1.5, 1.25, 1.0, 0.75, 0.5];
    const cur = this.vodPlaybackRate || 1.0;
    menu.innerHTML = rates.map((r) => {
      const txt = Number.isInteger(r) ? `${r.toFixed(1)}x` : `${r}x`;
      const active = Math.abs(cur - r) < 0.01;
      return `<button class="menu-item-btn" data-vod-rate="${r}"><span>${active ? '✓ ' : ''}${txt}</span></button>`;
    }).join('');

    const menuW = 92;
    const menuH = 232;
    const x = Math.min(window.innerWidth - menuW - 10, Math.max(10, clientX - menuW / 2));
    const y = Math.min(window.innerHeight - menuH - 10, Math.max(10, clientY - menuH - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.classList.add('active');

    menu.querySelectorAll('[data-vod-rate]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        menu.classList.remove('active');
        const r = parseFloat(btn.dataset.vodRate);
        if (!isNaN(r)) this.setVodPlaybackRate(r);
      });
    });
  }

  updateVodHoverPreview(sec, clientX, rect) {
    if (!this.vodSeekTip) return;
    const mapped = mapGlobalSecondsToPart(sec, this.vodParts);
    const chapSuffix = this.vodParts.length > 1 ? ` · P${mapped.partIndex + 1}` : '';
    const wallMs = computeVodWallClockMs(this.vodParts, mapped.partIndex, mapped.localSeconds);
    const wallSuffix = Number.isFinite(wallMs) ? `\n${formatShortWallClockTime(wallMs)}` : '';
    const frame = getVodStoryboardFrame(this.vodParts, sec);

    if (this.vodPreviewThumb) {
      if (frame?.url) {
        this.vodPreviewThumb.style.display = 'block';
        this.vodPreviewThumb.style.backgroundImage = `url("${frame.url.replace(/"/g, '\\"')}")`;
        this.vodPreviewThumb.style.backgroundSize = frame.bgSize;
        this.vodPreviewThumb.style.backgroundPosition = frame.bgPos;
        this.vodSeekTip.classList.add('has-thumb');
      } else {
        this.vodPreviewThumb.style.display = 'none';
        this.vodSeekTip.classList.remove('has-thumb');
      }
    }
    if (this.vodPreviewLabel) {
      this.vodPreviewLabel.textContent = `${formatVodTime(sec)}${chapSuffix}${wallSuffix}`;
    } else {
      this.vodSeekTip.textContent = `${formatVodTime(sec)}${chapSuffix}${wallSuffix}`;
    }
    this.vodSeekTip.style.display = 'flex';
    const tipW = this.vodSeekTip.offsetWidth || (frame ? 166 : 96);
    const left = Math.max(4, Math.min(rect.width - tipW - 4, (clientX - rect.left) - tipW / 2));
    this.vodSeekTip.style.left = `${left}px`;
  }

  renderVodFineFilmstrip(targetGlobalSec) {
    if (!this.vodFilmstrip || !this.vodFilmstripTrack) return;
    const total = this.getTotalVodDuration();
    if (total <= 0) return;

    this.vodFilmstrip.style.display = 'flex';
    const clamped = Math.max(0, Math.min(total, targetGlobalSec));
    const mapped = mapGlobalSecondsToPart(clamped, this.vodParts);
    const chapSuffix = this.vodParts.length > 1 ? ` · P${mapped.partIndex + 1}` : '';
    const wallMs = computeVodWallClockMs(this.vodParts, mapped.partIndex, mapped.localSeconds);
    const wallSuffix = Number.isFinite(wallMs) ? ` · ${formatShortWallClockTime(wallMs)}` : '';

    if (this.vodFilmstripMeta) {
      this.vodFilmstripMeta.textContent = `${formatVodTime(clamped)}${chapSuffix}${wallSuffix}`;
    }

    const centerFrame = getVodStoryboardFrame(this.vodParts, clamped);
    const tileStep = centerFrame ? Math.max(1, centerFrame.intervalSec) : 5;
    const tileWidth = 112;
    const baseIdx = Math.floor(clamped / tileStep);
    const frac = (clamped - baseIdx * tileStep) / tileStep; // 0..1 within center tile
    const shiftPx = -(frac - 0.5) * tileWidth;

    const tiles = [];
    for (let offset = -3; offset <= 3; offset += 1) {
      const tileSec = (baseIdx + offset) * tileStep;
      const inRange = tileSec >= 0 && tileSec <= total;
      const fr = inRange ? getVodStoryboardFrame(this.vodParts, tileSec) : null;
      const isCenter = offset === 0;
      if (fr?.url) {
        const safeUrl = fr.url.replace(/"/g, '&quot;');
        tiles.push(
          `<div class="vod-filmstrip-tile${isCenter ? ' is-center' : ''}" style="background-image:url(&quot;${safeUrl}&quot;);background-size:${fr.bgSize};background-position:${fr.bgPos};">` +
          `<span class="vod-filmstrip-tile-time">${formatVodTime(tileSec)}</span></div>`
        );
      } else {
        tiles.push(
          `<div class="vod-filmstrip-tile is-blank${isCenter ? ' is-center' : ''}">` +
          `<span class="vod-filmstrip-tile-time">${inRange ? formatVodTime(tileSec) : ''}</span></div>`
        );
      }
    }
    this.vodFilmstripTrack.innerHTML = tiles.join('');
    this.vodFilmstripTrack.style.transform = `translateX(${shiftPx.toFixed(1)}px)`;
  }

  hideVodFineFilmstrip() {
    if (this.vodFilmstrip) {
      this.vodFilmstrip.style.display = 'none';
    }
    if (!this.isClipBarOpen && (!this.vodCtrl || this.vodCtrl.statMode === 'off')) {
      this.slotControls?.classList.remove('vod-pinned');
    }
  }

  seekByVodDelta(deltaSec, { silentHud = false } = {}) {
    if (!this.isVodMode) return;
    const total = this.getTotalVodDuration();
    const cur = this.getGlobalVodTime();
    const next = Math.max(0, total > 0 ? Math.min(total - 0.2, cur + deltaSec) : cur + deltaSec);
    this.seekToGlobalVodTime(next);
    if (!silentHud) {
      const sign = deltaSec > 0 ? '+' : '';
      this.showVodKeyHud(`${sign}${Math.round(deltaSec)}s`);
    }
  }

  toggleVodPlayPause() {
    if (!this.video) return;
    const btnPlayPause = this.dom?.querySelector(`#btn-playpause-${this.slotId}`);
    if (this.video.paused) {
      this.video.play().catch(() => {});
      if (btnPlayPause) {
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`;
      }
      this.isUserPaused = false;
      this.showVodKeyHud('播放');
    } else {
      this.video.pause();
      if (btnPlayPause) {
        btnPlayPause.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
      }
      this.isUserPaused = true;
      this.showVodKeyHud('暂停');
    }
  }

  async downloadCurrentVodFull() {
    if (!this.isVodMode) return;
    const app = window.__KRSTREAM_APP__;
    const part = this.vodParts[this.currentVodPartIndex];
    if (!app?.archiveManager || !part?.url) {
      this.showToast('录像流尚未就绪');
      return;
    }
    if (typeof window.showSaveFilePicker !== 'function') {
      alert('当前浏览器不支持 File System Access API，无法直接写入文件');
      return;
    }

    const data = this.currentStreamData || {};
    const isTsVod = Boolean(data.isTsVod || data.platform === 'chzzk');
    const partSuffix = this.vodParts.length > 1 ? ` P${this.currentVodPartIndex + 1}` : '';
    const suggestedName = buildVodClipFilename({
      bjId: data.streamer || data.channelId || (data.platform || 'soop'),
      titleNo: part.titleNo || data.titleNo || 'vod',
      title: `${data.title || ''}${partSuffix}`,
      ext: isTsVod ? 'ts' : 'mp4',
      isFull: true
    });

    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: isTsVod
          ? [{ description: 'TS 视频 (无损)', accept: { 'video/mp2t': ['.ts'] } }]
          : [{ description: 'MP4 视频', accept: { 'video/mp4': ['.mp4'] } }]
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      alert('打开保存对话框失败: ' + (err?.message || '未知错误'));
      return;
    }

    app.openDownloadPanel();
    try {
      await app.archiveManager.startVodClipTask({
        titleNo: part.titleNo || data.titleNo || '',
        bjId: data.channelId || '',
        streamer: data.streamer || data.channelId || (data.platform === 'chzzk' ? 'Chzzk' : 'SOOP'),
        title: `${data.title || `VOD #${data.titleNo}`}${partSuffix}`,
        manifestUrl: part.url,
        quality: 'best',
        startSec: 0,
        endSec: Infinity,
        isFull: true,
        fileHandle
      });
    } catch (err) {
      alert('启动下载失败: ' + (err?.message || '写入文件失败'));
    }
  }

  updateVodStatButtonUI(mode = 'off') {
    if (!this.btnVodStat) return;
    const labels = { off: '热度', chat: '聊天热度', viewer: '观众人数', up: 'UP 热度' };
    this.btnVodStat.classList.toggle('active', mode !== 'off');
    if (this.ctrlVodStatTag) {
      this.ctrlVodStatTag.textContent = labels[mode] || '热度';
    }
  }

  showVodStatMenu(clientX, clientY) {
    let menu = document.getElementById('vod-stat-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'vod-stat-menu';
      menu.className = 'card-context-menu vod-stat-menu';
      document.addEventListener('click', (ev) => {
        if (!menu.contains(ev.target)) menu.classList.remove('active');
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') menu.classList.remove('active');
      });
    }
    const mountHost = document.fullscreenElement || document.body;
    if (menu.parentElement !== mountHost) mountHost.appendChild(menu);

    const cur = this.vodCtrl?.statMode || 'off';
    const items = [
      { id: 'off', label: '关闭' },
      { id: 'chat', label: '聊天热度' },
      { id: 'viewer', label: '观众人数' },
      { id: 'up', label: 'UP 热度' }
    ];
    menu.innerHTML = items.map((it) => `
      <button class="menu-item-btn" data-stat-mode="${it.id}">
        <span>${cur === it.id ? '✓ ' : ''}${it.label}</span>
      </button>
    `).join('');

    const x = Math.min(window.innerWidth - 130, Math.max(10, clientX - 40));
    const y = Math.min(window.innerHeight - 130, Math.max(10, clientY - 125));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.classList.add('active');

    menu.querySelectorAll('[data-stat-mode]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        menu.classList.remove('active');
        this.vodCtrl?.setStatMode(btn.dataset.statMode);
      });
    });
  }

  enterVodPlayback() {
    const data = this.currentStreamData;
    if (!data) return;
    const prefs = getUserPrefs();

    this.isCatchReplayMode = false;
    this.hasInitialLiveSynced = false;
    this.isForcedHighestQuality = true;
    this.highestStallCount = 0;
    this.networkRetryCount = 0;
    if (this.networkRetryTimer) clearTimeout(this.networkRetryTimer);
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    this.stopCatchUp();
    this.stopCimeUhdCookieRefresh();
    this.isCimeUhdMode = false;
    this.replayBar?.classList.remove('active');

    this.danmakuEngine?.stop?.();
    this.subtitleEngine?.stop?.();
    this.superChatEngine?.reset?.();

    const parts = Array.isArray(data.vodParts) && data.vodParts.length > 0
      ? data.vodParts
      : [{ index: 0, fileOrder: 1, url: data.streamUrl, durationSec: Number(data.totalDurationSec) || 0, cumulativeStartSec: 0 }];
    this.vodParts = parts;
    this.vodComments = [];
    this.vodTimestamps = [];
    this.vodCommentsLoaded = false;

    this.applyVodModeUI(true);
    this.closeVodClipBar();
    if (this.vodClipStartInput) this.vodClipStartInput.value = '';
    if (this.vodClipEndInput) this.vodClipEndInput.value = '';

    // Restore Danmaku & Subtitle toggle states for VOD replay
    if (this.danmakuEngine) {
      const dmOn = data.danmakuEnabled !== undefined ? Boolean(data.danmakuEnabled) : Boolean(prefs.autoDanmaku);
      this.danmakuEngine.enabled = dmOn;
      this.danmakuEngine.updateButtonState();
      if (this.danmakuEngine.containerEl) {
        this.danmakuEngine.containerEl.style.display = dmOn ? 'block' : 'none';
      }
    }
    if (this.subtitleEngine) {
      const hasSubSource = parts.some((p) => Boolean(p?.fileInfoKey || p?.fileKey));
      this.subtitleEngine.setSupported(hasSubSource);
      const subOn = data.subtitlesEnabled !== undefined ? Boolean(data.subtitlesEnabled) : Boolean(prefs.autoSubs);
      this.subtitleEngine.enabled = hasSubSource && subOn;
      this.subtitleEngine.updateButtonState();
    }

    this.vodCtrl?.resetForNewVod();
    this.updateVodStatButtonUI('off');
    window.__KRSTREAM_APP__?.refreshVodTimelineIfSlot(this);

    const loadToken = ++this._vodLoadToken;
    const seekSec = Math.max(0, Number(data.seekSeconds) || 0);
    let initPartIndex = 0;
    let initLocalSeek = 0;
    if (Number.isInteger(data.preferredPartIndex) && parts[data.preferredPartIndex]) {
      initPartIndex = data.preferredPartIndex;
      initLocalSeek = Math.max(0, Number(data.preferredLocalSeek) || 0);
    } else if (seekSec > 0) {
      const mapped = mapGlobalSecondsToPart(seekSec, parts);
      initPartIndex = mapped.partIndex;
      initLocalSeek = mapped.localSeconds;
    }

    if (this.txtDuration) {
      const badge = this.getVodTypeLabel(data.vodType);
      const totalDur = Number(data.totalDurationSec) || parts.reduce((s, p) => s + (Number(p.durationSec) || 0), 0);
      this.txtDuration.textContent = totalDur > 0 ? `${badge} · ${formatVodTime(totalDur)}` : badge;
    }

    this.renderVodMetaRow();
    this.loadVodPart(initPartIndex, initLocalSeek);
    this.vodCtrl?.start();
    this.loadVodComments(loadToken);
    window.__KRSTREAM_APP__?.multiSyncManager?.onSlotStreamChanged(this);
    this.manager.saveState();
  }

  renderVodMetaRow() {
    const parts = this.vodParts || [];
    const link = this.currentStreamData?.originalLink || null;
    const showParts = parts.length > 1;
    const showOrigin = Boolean(link && (link.type === 'vod' || link.type === 'live'));

    if (this.vodPartsWrap) {
      if (showParts) {
        this.vodPartsWrap.innerHTML = parts
          .map((p, i) => {
            const startLabel = formatVodTime(Number(p.cumulativeStartSec) || 0);
            return `<button type="button" class="vod-part-btn${i === this.currentVodPartIndex ? ' active' : ''}" data-part-idx="${i}" title="P${i + 1} (${startLabel})">P${i + 1}</button>`;
          })
          .join('');
      } else {
        this.vodPartsWrap.innerHTML = '';
      }
    }

    // YouTube-style chapter notch dividers along the unified global seek track
    if (this.vodChapterSplits) {
      const totalDur = this.getTotalVodDuration();
      if (showParts && totalDur > 0) {
        this.vodChapterSplits.innerHTML = parts
          .slice(1)
          .map((p) => {
            const pct = Math.max(0.5, Math.min(99.5, ((Number(p.cumulativeStartSec) || 0) / totalDur) * 100));
            return `<span class="vod-chapter-split" style="left:${pct.toFixed(2)}%"></span>`;
          })
          .join('');
      } else {
        this.vodChapterSplits.innerHTML = '';
      }
    }

    if (this.btnVodOrigin) {
      if (showOrigin) {
        this.btnVodOrigin.style.display = 'inline-flex';
        this.btnVodOrigin.textContent = link.type === 'vod'
          ? `跳到原录像 ${formatVodTime(link.globalSeconds || 0)}`
          : '进入原直播间';
      } else {
        this.btnVodOrigin.style.display = 'none';
      }
    }
  }

  loadVodPart(partIndex, localSeekSec = 0) {
    const part = this.vodParts[partIndex];
    if (!part || !part.url) return;

    const changedPart = partIndex !== this.currentVodPartIndex;
    this.currentVodPartIndex = partIndex;
    this.pendingVodSeekSec = Math.max(0, Number(localSeekSec) || 0);
    if (this.currentStreamData) {
      this.currentStreamData.streamUrl = part.url;
    }

    if (this.vodPartsWrap) {
      this.vodPartsWrap.querySelectorAll('.vod-part-btn').forEach((btn) => {
        btn.classList.toggle('active', parseInt(btn.dataset.partIdx, 10) === partIndex);
      });
    }

    const globalStart = (Number(part.cumulativeStartSec) || 0) + this.pendingVodSeekSec;
    const totalDur = Math.max(1, Math.ceil(this.getTotalVodDuration() || 100));
    if (this.vodSeekSlider) {
      this.vodSeekSlider.min = '0';
      this.vodSeekSlider.max = String(totalDur);
      this.vodSeekSlider.value = String(Math.min(totalDur, Math.floor(globalStart)));
    }
    if (this.vodTimeText) {
      this.vodTimeText.textContent = `${formatVodTime(globalStart)} / ${formatVodTime(totalDur)}`;
    }

    this.showLoading(this.vodParts.length > 1 ? `正在载入 P${partIndex + 1}...` : '正在载入录像...');
    const hlsOpts = { isVod: true };
    if (this.pendingVodSeekSec > 0) {
      hlsOpts.startPosition = this.pendingVodSeekSec;
    }
    this.startHlsPlay(part.url, hlsOpts);
    this.vodCtrl?.onPartChanged();

    if (changedPart && (this.currentStreamData?.vodType === 'CATCHSTORY' || this.currentStreamData?.platform === 'chzzk') && part.titleNo) {
      this.vodComments = [];
      this.vodTimestamps = [];
      this.vodCommentsLoaded = false;
      window.__KRSTREAM_APP__?.refreshVodTimelineIfSlot(this);
      const token = ++this._vodLoadToken;
      this.loadVodComments(token);
    }
  }

  updateVodProgressUI() {
    if (!this.isVodMode || !this.video) return;
    const globalCur = Math.max(0, this.getGlobalVodTime());
    const total = this.getTotalVodDuration();
    if (this.vodSeekSlider && total > 0) {
      this.vodSeekSlider.max = String(Math.ceil(total));
      this.vodSeekSlider.value = String(Math.min(Math.ceil(total), Math.floor(globalCur)));
    }
    if (this.vodTimeText) {
      this.vodTimeText.textContent = `${formatVodTime(globalCur)} / ${formatVodTime(total)}`;
    }
  }

  seekToGlobalVodTime(globalSec) {
    if (!this.isVodMode) return;
    const mapped = mapGlobalSecondsToPart(globalSec, this.vodParts);
    if (mapped.partIndex !== this.currentVodPartIndex) {
      this.loadVodPart(mapped.partIndex, mapped.localSeconds);
    } else if (this.video) {
      const dur = this.getCurrentVodPartDuration();
      const target = dur > 0 ? Math.min(mapped.localSeconds, Math.max(0, dur - 0.5)) : mapped.localSeconds;
      this.video.currentTime = target;
      this.updateVodProgressUI();
      if (this.video.paused) {
        this.video.play().catch(() => {});
      }
    }
  }

  async loadVodComments(loadToken) {
    const data = this.currentStreamData;
    const platform = data?.platform || 'soop';
    const bjId = data?.channelId || '';
    const titleNo = this.vodParts[this.currentVodPartIndex]?.titleNo || data?.titleNo || '';
    const officialEntries = Array.isArray(data?.officialChapters)
      ? data.officialChapters.map((c) => ({
          seconds: c.seconds,
          timeText: formatVodTime(c.seconds),
          label: c.label,
          section: '',
          partIndex: c.partIndex ?? 0,
          localSeconds: c.localSeconds ?? c.seconds,
          author: '',
          isBestTop: true,
          likeCount: 0,
          isOfficialChapter: true
        }))
      : [];

    if (!titleNo || (platform === 'soop' && !bjId)) {
      this.vodTimestamps = officialEntries;
      this.vodCommentsLoaded = true;
      window.__KRSTREAM_APP__?.refreshVodTimelineIfSlot(this);
      return;
    }

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'GET_VOD_COMMENTS',
        payload: {
          platform,
          bjId,
          channelId: bjId,
          titleNo,
          videoNo: titleNo,
          objectType: data?.vodType === 'CLIP' ? 'CLIP' : 'STREAMING_VIDEO',
          maxPages: 2
        }
      });
      if (this._vodLoadToken !== loadToken) return;
      const comments = (res?.success && Array.isArray(res.data)) ? res.data : [];
      this.vodComments = comments;
      const extracted = extractTimestampsFromComments(comments, this.vodParts, Number(data?.totalDurationSec) || 0);
      if (officialEntries.length > 0) {
        const merged = [...officialEntries];
        const seen = new Set(officialEntries.map((x) => `${x.seconds}|${x.label.slice(0, 24)}`));
        for (const item of extracted) {
          const key = `${item.seconds}|${item.label.slice(0, 24)}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        merged.sort((a, b) => a.seconds - b.seconds);
        this.vodTimestamps = merged;
      } else {
        this.vodTimestamps = extracted;
      }
    } catch (_) {
      if (this._vodLoadToken !== loadToken) return;
      this.vodComments = [];
      this.vodTimestamps = officialEntries;
    } finally {
      if (this._vodLoadToken === loadToken) {
        this.vodCommentsLoaded = true;
        window.__KRSTREAM_APP__?.refreshVodTimelineIfSlot(this);
      }
    }
  }

  openVodClipBar() {
    if (!this.isVodMode || !this.vodClipBar) return;
    this.isClipBarOpen = true;
    this.vodClipBar.classList.add('active');
    this.slotControls?.classList.add('vod-pinned');
    this.btnVodClip?.classList.add('active');
    const curGlobal = this.getGlobalVodTime();
    const totalDur = this.getTotalVodDuration();
    if (this.vodClipStartInput && !this.vodClipStartInput.value.trim()) {
      this.vodClipStartInput.value = formatVodTime(curGlobal);
    }
    if (this.vodClipEndInput && !this.vodClipEndInput.value.trim()) {
      const suggestedEnd = totalDur > 0 ? Math.min(totalDur, curGlobal + 60) : curGlobal + 60;
      this.vodClipEndInput.value = formatVodTime(suggestedEnd);
    }
  }

  closeVodClipBar() {
    this.isClipBarOpen = false;
    this.vodClipBar?.classList.remove('active');
    this.btnVodClip?.classList.remove('active');
    if (!this.vodCtrl || this.vodCtrl.statMode === 'off') {
      this.slotControls?.classList.remove('vod-pinned');
    }
  }

  toggleVodClipBar() {
    if (this.isClipBarOpen) {
      this.closeVodClipBar();
    } else {
      this.openVodClipBar();
    }
  }

  setVodClipPoint(which, globalSec) {
    if (!this.isVodMode) return;
    this.isClipBarOpen = true;
    this.vodClipBar?.classList.add('active');
    this.slotControls?.classList.add('vod-pinned');
    this.btnVodClip?.classList.add('active');
    if (which === 'start' && this.vodClipStartInput) {
      this.vodClipStartInput.value = formatVodTime(globalSec);
    } else if (which === 'end' && this.vodClipEndInput) {
      this.vodClipEndInput.value = formatVodTime(globalSec);
    }
  }

  async startVodRangeClipDownload() {
    if (!this.isVodMode) return;
    const app = window.__KRSTREAM_APP__;
    if (!app?.archiveManager || !this.vodParts?.length) {
      this.showToast('录像流尚未就绪');
      return;
    }

    const totalDur = this.getTotalVodDuration();
    const rawStart = this.vodClipStartInput?.value?.trim() || '';
    const rawEnd = this.vodClipEndInput?.value?.trim() || '';
    const globalStart = rawStart ? parseTimeInput(rawStart) : 0;
    const globalEnd = rawEnd ? parseTimeInput(rawEnd) : (totalDur > 0 ? totalDur : Infinity);

    if (globalStart === null || globalEnd === null || (Number.isFinite(globalEnd) && globalEnd <= globalStart)) {
      this.showToast('请输入有效的起止时间');
      return;
    }

    const mappedStart = mapGlobalSecondsToPart(globalStart, this.vodParts);
    const mappedEnd = Number.isFinite(globalEnd)
      ? mapGlobalSecondsToPart(Math.max(globalStart, globalEnd - 0.1), this.vodParts)
      : { partIndex: mappedStart.partIndex, localSeconds: Infinity };

    if (mappedEnd.partIndex !== mappedStart.partIndex) {
      this.showToast(`起点与终点跨越 P${mappedStart.partIndex + 1}/P${mappedEnd.partIndex + 1} 分段，请分两次剪辑`);
      return;
    }

    const part = this.vodParts[mappedStart.partIndex];
    if (!part?.url) {
      this.showToast('录像流尚未就绪');
      return;
    }

    const startSec = mappedStart.localSeconds;
    const endSec = Number.isFinite(globalEnd)
      ? Math.max(startSec + 1, globalEnd - (Number(part.cumulativeStartSec) || 0))
      : (Number(part.durationSec) || Infinity);

    if (typeof window.showSaveFilePicker !== 'function') {
      alert('当前浏览器不支持 File System Access API，无法直接写入文件');
      return;
    }

    const data = this.currentStreamData || {};
    const isTsVod = Boolean(data.isTsVod || data.platform === 'chzzk');
    const partSuffix = this.vodParts.length > 1 ? ` P${mappedStart.partIndex + 1}` : '';
    const suggestedName = buildVodClipFilename({
      bjId: data.streamer || data.channelId || (data.platform || 'soop'),
      titleNo: data.titleNo || 'vod',
      title: `${data.title || ''}${partSuffix}`,
      startSec: globalStart,
      endSec: globalEnd,
      ext: isTsVod ? 'ts' : 'mp4'
    });

    // Must run synchronously inside click gesture before any async IPC
    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: isTsVod
          ? [{ description: 'TS 视频 (无损)', accept: { 'video/mp2t': ['.ts'] } }]
          : [{ description: 'MP4 视频', accept: { 'video/mp4': ['.mp4'] } }]
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      alert('打开保存对话框失败: ' + (err?.message || '未知错误'));
      return;
    }

    app.openDownloadPanel();
    try {
      await app.archiveManager.startVodClipTask({
        titleNo: data.titleNo || '',
        bjId: data.channelId || '',
        streamer: data.streamer || data.channelId || 'SOOP',
        title: `${data.title || `VOD #${data.titleNo}`}${partSuffix}`,
        manifestUrl: part.url,
        quality: 'best',
        startSec,
        endSec,
        fileHandle
      });
      this.closeVodClipBar();
    } catch (err) {
      alert('启动剪辑下载失败: ' + (err?.message || '写入文件失败'));
    }
  }

  async jumpToOriginalVod() {
    const link = this.currentStreamData?.originalLink;
    if (!link) return;
    const linkPlatform = link.platform || this.currentStreamData?.platform || 'soop';

    if (link.type === 'vod' && link.titleNo) {
      this.showLoading('正在跳转原录像...');
      try {
        const inputUrl = linkPlatform === 'chzzk'
          ? `https://chzzk.naver.com/video/${encodeURIComponent(link.titleNo)}`
          : `https://vod.sooplive.com/player/${encodeURIComponent(link.titleNo)}`;
        const res = await chrome.runtime.sendMessage({
          action: 'RESOLVE_STREAM',
          payload: {
            input: inputUrl,
            options: { seekSeconds: link.globalSeconds || 0 }
          }
        });
        if (res?.success && res.data?.streamUrl) {
          await this.loadStream({
            ...res.data,
            seekSeconds: link.globalSeconds || 0,
            preferredPartIndex: link.partIndex,
            preferredLocalSeek: link.seekSeconds
          });
        } else {
          this.hideLoading();
          this.showToast(res?.error || '原录像不可访问');
        }
      } catch (err) {
        this.hideLoading();
        this.showToast('跳转失败: ' + (err?.message || '网络异常'));
      }
      return;
    }

    const liveTargetId = link.bjId || link.channelId;
    if (link.type === 'live' && liveTargetId) {
      this.showLoading('正在进入原直播间...');
      try {
        const app = this.manager?.app || window.__KRSTREAM_APP__;
        const resolveInput = linkPlatform === 'chzzk'
          ? `https://chzzk.naver.com/live/${encodeURIComponent(liveTargetId)}`
          : `https://play.sooplive.com/${encodeURIComponent(liveTargetId)}`;
        const resolveOptions = { broadNo: link.broadNo || undefined };
        const res = app?.resolveStreamWithPassword
          ? await app.resolveStreamWithPassword(resolveInput, resolveOptions, { streamer: this.currentStreamData?.streamer || link.bjId })
          : await chrome.runtime.sendMessage({
              action: 'RESOLVE_STREAM',
              payload: { input: resolveInput, options: resolveOptions }
            });
        if (res?.cancelled) {
          this.hideLoading();
          return;
        }
        if (res?.success && res.data?.isLive) {
          await this.loadStream(res.data);
        } else {
          this.hideLoading();
          this.showToast('原直播已结束');
        }
      } catch (err) {
        this.hideLoading();
        this.showToast('进入直播间失败: ' + (err?.message || '网络异常'));
      }
    }
  }

  async copyScreenshotToClipboard() {
    if (!this.video || !this.video.videoWidth) {
      this.showToast('画面尚未就绪');
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = this.video.videoWidth;
      canvas.height = this.video.videoHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(this.video, 0, 0, canvas.width, canvas.height);
      const blobPromise = new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('生成截图失败'));
        }, 'image/png');
      });
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': blobPromise })
      ]);
      this.showToast('已复制截图');
    } catch (err) {
      this.showToast('复制截图失败: ' + (err?.message || '无权限'));
    }
  }

  showVideoContextMenu(clientX, clientY) {
    const cardMenu = document.getElementById('card-context-menu');
    if (cardMenu) cardMenu.classList.remove('active');

    let menu = document.getElementById('video-context-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'video-context-menu';
      menu.className = 'card-context-menu video-context-menu';
      document.addEventListener('click', (ev) => {
        if (!menu.contains(ev.target)) {
          menu.classList.remove('active');
        }
      });
      document.addEventListener('contextmenu', (ev) => {
        if (!ev.target?.closest?.('.video-container')) {
          menu.classList.remove('active');
        }
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          menu.classList.remove('active');
        }
      });
    } else {
      menu.className = 'card-context-menu video-context-menu';
    }

    const mountHost = document.fullscreenElement || document.body;
    if (menu.parentElement !== mountHost) {
      mountHost.appendChild(menu);
    }

    menu.dataset.slotId = String(this.slotId);
    const isVod = this.isVodMode;
    const isSoop = !isVod && this.isSoopArchiveSupported();
    const vodDlLabel = this.vodParts.length > 1 ? `下载当前分段 P${this.currentVodPartIndex + 1}` : '下载视频';
    const debugLabel = this.isDebugOpen ? '隐藏统计信息' : '统计信息';
    menu.innerHTML = `
      <button class="menu-item-btn" data-action="copy-snap"><span>截图并复制</span></button>
      <button class="menu-item-btn" data-action="save-snap"><span>保存截图</span></button>
      ${isVod ? `<button class="menu-item-btn" data-action="vod-download"><span>${vodDlLabel}</span></button>` : ''}
      ${isVod ? '<button class="menu-item-btn" data-action="vod-clip"><span>剪辑</span></button>' : ''}
      ${isSoop ? '<button class="menu-item-btn" data-action="archive-dl"><span>从头下载</span></button>' : ''}
      <div class="menu-divider"></div>
      <button class="menu-item-btn" data-action="toggle-debug"><span>${debugLabel}</span></button>
    `;

    const menuWidth = 168;
    const menuHeight = isVod ? 168 : (isSoop ? 140 : 112);
    const x = Math.min(window.innerWidth - menuWidth - 10, Math.max(10, clientX));
    const y = Math.min(window.innerHeight - menuHeight - 10, Math.max(10, clientY));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.classList.add('active');

    menu.querySelectorAll('.menu-item-btn').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        menu.classList.remove('active');
        const action = btn.dataset.action;
        if (action === 'copy-snap') {
          this.copyScreenshotToClipboard();
        } else if (action === 'save-snap') {
          this.takeScreenshot();
        } else if (action === 'vod-download') {
          this.downloadCurrentVodFull();
        } else if (action === 'vod-clip') {
          this.openVodClipBar();
        } else if (action === 'archive-dl') {
          window.__KRSTREAM_APP__?.startSoopArchiveDownloadFromSlot(this);
        } else if (action === 'toggle-debug') {
          this.toggleDebugInfo();
        }
      });
    });
  }

  populateQualities(levels) {
    if (this.isVodMode && (!levels || levels.length === 0)) {
      this.selectQuality.innerHTML = '<option value="-1">原画</option>';
      return;
    }
    if (this.currentStreamData?.platform === 'soop' && (!levels || levels.length === 0)) {
      const is1440 = Boolean(
        this.currentStreamData.is1440p ||
        this.currentStreamData.resolution === '2560x1440' ||
        (Array.isArray(this.currentStreamData.viewPreset) && this.currentStreamData.viewPreset.some((p) => p.label_resolution === '1440'))
      );

      const presets = Array.isArray(this.currentStreamData.viewPreset) && this.currentStreamData.viewPreset.length > 0
        ? this.currentStreamData.viewPreset.filter((p) => p.name && p.name !== 'auto')
        : null;

      if (presets && presets.length > 0) {
        // 根据官方 viewPreset 动态生成从高至低的分辨率列表
        const sorted = [...presets].sort((a, b) => (parseInt(b.label_resolution, 10) || b.bps || 0) - (parseInt(a.label_resolution, 10) || a.bps || 0));
        this.selectQuality.innerHTML = sorted.map((p) => {
          const res = p.label_resolution ? `${p.label_resolution}p` : p.label;
          const bpsStr = p.bps ? `, ${p.bps} kbps` : '';
          const tag = (p.name === 'original' && !is1440) || (p.name === 'hd8k' && is1440)
            ? '原画'
            : (p.name === 'original' && is1440 ? '超清原画' : (p.bps >= 4000 ? '高清' : (p.bps >= 1000 ? '标清' : '流畅')));
          return `<option value="${p.name}">${res} (${tag}${bpsStr})</option>`;
        }).join('');
      } else if (is1440) {
        this.selectQuality.innerHTML = `
          <option value="original">1440p (超清原画, 16000 kbps)</option>
          <option value="hd8k">1080p (高清原画, 8000 kbps)</option>
          <option value="hd4k">720p (高清, 4000 kbps)</option>
          <option value="hd">540p (标清, 1000 kbps)</option>
          <option value="sd">360p (流畅, 500 kbps)</option>
        `;
      } else {
        this.selectQuality.innerHTML = `
          <option value="original">1080p (原画最高, 8000 kbps)</option>
          <option value="hd">720p (高清, 4000 kbps)</option>
          <option value="sd">540p (标清, 1500 kbps)</option>
        `;
      }

      let defaultQ = this.currentStreamData.selectedQuality;
      if (!defaultQ) {
        const prefQ = getUserPrefs().preferredQuality || 'highest';
        if (prefQ === '720p') {
          defaultQ = presets?.find((p) => String(p.label_resolution) === '720')?.name || (is1440 ? 'hd4k' : 'hd');
        } else if (prefQ === '1080p') {
          defaultQ = presets?.find((p) => String(p.label_resolution) === '1080')?.name || (is1440 ? 'hd8k' : 'original');
        } else {
          defaultQ = is1440 ? 'hd8k' : 'original';
          if (prefQ === 'highest' && is1440) {
            defaultQ = 'original';
          }
        }
      }
      this.selectedSoopQuality = this.selectedSoopQuality || defaultQ;
      this.selectQuality.value = this.selectedSoopQuality;
      return;
    }

    if (this.currentStreamData?.platform === 'cime' && this.isCimeUhdMode) {
      this.selectQuality.innerHTML = '<option value="-1">自动</option>';
      const fpsStr = this.currentStreamData.uhdFps || '';
      const uhdLvl = levels && levels[0];
      const uhdBps = uhdLvl?.bitrate ? `, ${Math.round(uhdLvl.bitrate / 1000)} kbps` : '';
      const uhdOpt = document.createElement('option');
      uhdOpt.value = 'cime_4k';
      uhdOpt.textContent = `2160p${fpsStr} (4K${uhdBps})`;
      this.selectQuality.appendChild(uhdOpt);

      for (const v of this.cimeStandardLevels) {
        const opt = document.createElement('option');
        opt.value = `std:${v.height}`;
        const bpsStr = v.bitrate ? ` (${Math.round(v.bitrate / 1000)} kbps)` : '';
        opt.textContent = `${v.height}p${bpsStr}`;
        this.selectQuality.appendChild(opt);
      }
      this.selectQuality.value = 'cime_4k';
      return;
    }

    this.selectQuality.innerHTML = '<option value="-1">自动</option>';
    if (this.currentStreamData?.platform === 'cime') {
      const fpsStr = this.currentStreamData.uhdFps || '';
      if (this.currentStreamData.uhdStreamUrl) {
        const uhdOpt = document.createElement('option');
        uhdOpt.value = 'cime_4k';
        uhdOpt.textContent = `2160p${fpsStr} (4K)`;
        this.selectQuality.appendChild(uhdOpt);
      } else if (this.currentStreamData.uhdActive && !this.currentStreamData.canWatchUhd) {
        const lockedOpt = document.createElement('option');
        lockedOpt.value = 'cime_4k_locked';
        lockedOpt.disabled = true;
        lockedOpt.textContent = '2160p (4K 需登录/权限)';
        this.selectQuality.appendChild(lockedOpt);
      }
    }
    if (!levels || levels.length === 0) return;

    if (this.currentStreamData?.platform === 'cime') {
      const byHeight = new Map();
      levels.forEach((lvl) => {
        if (!lvl.height || lvl.height <= 0) return;
        const prev = byHeight.get(lvl.height);
        if (!prev || (lvl.bitrate || 0) > prev.bitrate) {
          byHeight.set(lvl.height, {
            width: lvl.width || 0,
            height: lvl.height,
            bitrate: lvl.bitrate || 0,
            frameRate: Math.round(lvl.frameRate || 0)
          });
        }
      });
      this.cimeStandardLevels = [...byHeight.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
    }

    // 计算并寻找最优/最高画质分级 (优先 height 最大，同高度下比对 bitrate)
    let highestIdx = -1;
    let maxScore = -1;
    levels.forEach((lvl, idx) => {
      const score = (lvl.height || 0) * 10000000 + (lvl.bitrate || 0);
      if (score > maxScore) {
        maxScore = score;
        highestIdx = idx;
      }
    });

    levels.forEach((lvl, idx) => {
      const opt = document.createElement('option');
      opt.value = idx;
      const height = lvl.height ? `${lvl.height}p` : `${Math.round((lvl.bitrate || 0) / 1000)}k`;
      const bitrateStr = lvl.bitrate ? `${Math.round(lvl.bitrate / 1000)} kbps` : '';
      const isTop = idx === highestIdx;
      opt.textContent = isTop ? `${height} (原画最高${bitrateStr ? ', ' + bitrateStr : ''})` : `${height}${bitrateStr ? ' (' + bitrateStr + ')' : ''}`;
      this.selectQuality.appendChild(opt);
    });

    if (this.currentStreamData?.platform === 'cime' && this.pendingCimeStandardHeight !== null && this.hls) {
      const targetH = this.pendingCimeStandardHeight;
      this.pendingCimeStandardHeight = null;
      if (targetH === -1) {
        this.isForcedHighestQuality = false;
        this.hls.startLevel = -1;
        this.hls.currentLevel = -1;
        this.selectQuality.value = '-1';
      } else {
        let targetIdx = -1;
        let bestScore = -1;
        levels.forEach((lvl, idx) => {
          if ((lvl.height || 0) <= targetH) {
            const s = (lvl.height || 0) * 10000000 + (lvl.bitrate || 0);
            if (s > bestScore) {
              bestScore = s;
              targetIdx = idx;
            }
          }
        });
        if (targetIdx < 0) targetIdx = highestIdx;
        this.isForcedHighestQuality = (targetIdx === highestIdx);
        this.hls.startLevel = targetIdx;
        this.hls.currentLevel = targetIdx;
        this.selectQuality.value = String(targetIdx);
      }
      return;
    }

    // 根据默认画质偏好选择目标清晰度
    const prefQ = getUserPrefs().preferredQuality || 'highest';
    if (prefQ === 'auto' && this.hls) {
      this.isForcedHighestQuality = false;
      this.hls.startLevel = -1;
      this.hls.currentLevel = -1;
      this.selectQuality.value = '-1';
    } else if ((prefQ === '1080p' || prefQ === '720p') && this.hls) {
      const targetH = prefQ === '1080p' ? 1080 : 720;
      let targetIdx = -1;
      let bestScore = -1;
      levels.forEach((lvl, idx) => {
        if ((lvl.height || 0) <= targetH) {
          const s = (lvl.height || 0) * 10000000 + (lvl.bitrate || 0);
          if (s > bestScore) {
            bestScore = s;
            targetIdx = idx;
          }
        }
      });
      if (targetIdx < 0) targetIdx = highestIdx;
      this.isForcedHighestQuality = (targetIdx === highestIdx);
      this.hls.startLevel = targetIdx;
      this.hls.currentLevel = targetIdx;
      this.selectQuality.value = String(targetIdx);
    } else if (this.isForcedHighestQuality && highestIdx >= 0 && this.hls) {
      this.hls.startLevel = highestIdx;
      this.hls.currentLevel = highestIdx;
      this.selectQuality.value = String(highestIdx);
    } else if (this.hls) {
      this.selectQuality.value = String(this.hls.currentLevel);
    }
  }

  // ===================================================================
  // 视频统计与调试面板 (Stats for Nerds / Debug Info - 仿 Chzzk 极简深色风格)
  // ===================================================================
  initDebugCard() {
    if (this.debugCard) return;
    const card = document.createElement('div');
    card.className = 'slot-debug-card';
    card.id = `debug-card-${this.slotId}`;
    card.innerHTML = `
      <button class="btn-debug-close" id="btn-close-debug-${this.slotId}" title="关闭 (Esc / 再次右键)">✕</button>
      <div class="debug-grid">
        <div class="debug-row">
          <span class="debug-label">视频分辨率</span>
          <span class="debug-val" id="dbg-res-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">渲染帧率</span>
          <span class="debug-val" id="dbg-frames-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">网络带宽</span>
          <span class="debug-val" id="dbg-bw-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">当前码率</span>
          <span class="debug-val" id="dbg-bitrate-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">视频缓冲</span>
          <div class="debug-meter-val">
            <span id="dbg-buffer-${this.slotId}">-- s</span>
            <div class="debug-gauge" id="dbg-gauge-buffer-${this.slotId}"></div>
          </div>
        </div>
        <div class="debug-row">
          <span class="debug-label">实时延迟</span>
          <div class="debug-meter-val">
            <span id="dbg-latency-${this.slotId}">-- s</span>
            <div class="debug-gauge" id="dbg-gauge-latency-${this.slotId}"></div>
          </div>
        </div>
        <div class="debug-row">
          <span class="debug-label">编解码器</span>
          <span class="debug-val" id="dbg-codecs-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">Session ID</span>
          <span class="debug-val" id="dbg-session-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">平台 / 主播</span>
          <span class="debug-val" id="dbg-streamer-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">直播分区</span>
          <span class="debug-val" id="dbg-category-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">开播时间</span>
          <span class="debug-val" id="dbg-time-${this.slotId}">--</span>
        </div>
        <div class="debug-row">
          <span class="debug-label">CDN 节点</span>
          <span class="debug-val" id="dbg-cdn-${this.slotId}">--</span>
        </div>
      </div>
    `;

    // 阻止面板上的右键冒泡关闭自身
    card.addEventListener('contextmenu', (e) => {
      e.stopPropagation();
    });

    const btnClose = card.querySelector(`#btn-close-debug-${this.slotId}`);
    if (btnClose) {
      btnClose.addEventListener('click', (e) => {
        e.stopPropagation();
        this.hideDebugInfo();
      });
    }

    if (this.videoContainer) {
      this.videoContainer.appendChild(card);
    }
    this.debugCard = card;
  }

  toggleDebugInfo() {
    if (this.isDebugOpen) {
      this.hideDebugInfo();
    } else {
      this.showDebugInfo();
    }
  }

  showDebugInfo() {
    if (!this.debugCard) {
      this.initDebugCard();
    }
    this.debugCard.classList.add('active');
    this.isDebugOpen = true;
    this.updateDebugMetrics();
    if (this.debugTimer) clearInterval(this.debugTimer);
    this.debugTimer = setInterval(() => this.updateDebugMetrics(), 500);
  }

  hideDebugInfo() {
    if (this.debugCard) {
      this.debugCard.classList.remove('active');
    }
    this.isDebugOpen = false;
    if (this.debugTimer) {
      clearInterval(this.debugTimer);
      this.debugTimer = null;
    }
  }

  renderGaugeTicks(activeCount, totalCount = 30) {
    let html = '';
    const clamped = Math.max(0, Math.min(totalCount, activeCount));
    for (let i = 0; i < totalCount; i++) {
      html += `<span class="debug-tick ${i < clamped ? 'active' : ''}"></span>`;
    }
    return html;
  }

  updateDebugMetrics() {
    if (!this.debugCard || !this.isDebugOpen) return;

    // 1. Resolution
    const curW = this.video?.videoWidth || 0;
    const curH = this.video?.videoHeight || 0;
    let optimalStr = '--';
    let curLevel = null;
    if (this.hls && this.hls.levels && this.hls.levels.length > 0) {
      let maxLvl = this.hls.levels[0];
      this.hls.levels.forEach((l) => {
        if ((l.height || 0) > (maxLvl.height || 0) || ((l.height || 0) === (maxLvl.height || 0) && (l.bitrate || 0) > (maxLvl.bitrate || 0))) {
          maxLvl = l;
        }
      });
      optimalStr = `${maxLvl.width || Math.round((maxLvl.height || 1080) * 16 / 9)}×${maxLvl.height || 1080}@60`;
      curLevel = this.hls.levels[this.hls.currentLevel] || maxLvl;
    } else if (this.currentStreamData?.platform === 'soop') {
      const is1440 = Boolean(
        this.currentStreamData.is1440p ||
        this.currentStreamData.resolution === '2560x1440' ||
        (Array.isArray(this.currentStreamData.viewPreset) && this.currentStreamData.viewPreset.some((p) => p.label_resolution === '1440'))
      );
      optimalStr = is1440 ? '2560×1440@60' : '1920×1080@60';
    }
    const elRes = this.debugCard.querySelector(`#dbg-res-${this.slotId}`);
    if (elRes) {
      elRes.textContent = `${curW}×${curH} / 最优 ${optimalStr}`;
    }

    // 2. Frames & Drops
    const now = performance.now();
    let fps = 0;
    let dropped = 0;
    let total = 0;
    if (this.video && typeof this.video.getVideoPlaybackQuality === 'function') {
      const q = this.video.getVideoPlaybackQuality();
      total = q.totalVideoFrames || 0;
      dropped = q.droppedVideoFrames || 0;
      if (this.lastFrameCheckTime > 0 && now > this.lastFrameCheckTime) {
        const deltaFrames = total - this.lastTotalFrames;
        const deltaSec = (now - this.lastFrameCheckTime) / 1000;
        if (deltaSec > 0.1) {
          fps = Math.round(deltaFrames / deltaSec);
        }
      }
      this.lastTotalFrames = total;
      this.lastFrameCheckTime = now;
    }
    const elFrames = this.debugCard.querySelector(`#dbg-frames-${this.slotId}`);
    if (elFrames) {
      elFrames.textContent = `${fps || (curW > 0 ? 60 : 0)} fps · 丢帧 ${dropped} / ${total.toLocaleString()}`;
    }

    // 3. Bandwidth
    const bw = this.hls?.bandwidthEstimate || 0;
    const elBw = this.debugCard.querySelector(`#dbg-bw-${this.slotId}`);
    if (elBw) {
      elBw.textContent = bw > 0 ? `${Math.round(bw / 1000).toLocaleString()} Kbps` : '--';
    }

    // 4. Bitrate
    let bitrate = curLevel?.bitrate || 0;
    if (!bitrate && this.currentStreamData?.platform === 'soop') {
      const q = this.selectedSoopQuality || 'original';
      const is1440 = Boolean(
        this.currentStreamData.is1440p ||
        this.currentStreamData.resolution === '2560x1440' ||
        (Array.isArray(this.currentStreamData.viewPreset) && this.currentStreamData.viewPreset.some((p) => p.label_resolution === '1440'))
      );
      if (is1440) {
        const bpsMap = { original: 16000000, hd8k: 8000000, hd4k: 4000000, hd: 1000000, sd: 500000 };
        bitrate = bpsMap[q] || 8000000;
      } else {
        const bpsMap = { original: 8000000, hd: 4000000, sd: 1500000 };
        bitrate = bpsMap[q] || 8000000;
      }
    }
    const elBitrate = this.debugCard.querySelector(`#dbg-bitrate-${this.slotId}`);
    if (elBitrate) {
      elBitrate.textContent = bitrate > 0 ? `${Math.round(bitrate / 1000).toLocaleString()} Kbps` : '--';
    }

    // 5. Buffer
    let bufferSec = 0;
    if (this.video && this.video.buffered && this.video.buffered.length > 0) {
      const cur = this.video.currentTime || 0;
      for (let i = 0; i < this.video.buffered.length; i++) {
        const start = this.video.buffered.start(i);
        const end = this.video.buffered.end(i);
        if (start <= cur && cur <= end) {
          bufferSec = Math.max(0, end - cur);
          break;
        }
      }
    }
    const elBuf = this.debugCard.querySelector(`#dbg-buffer-${this.slotId}`);
    const elGaugeBuf = this.debugCard.querySelector(`#dbg-gauge-buffer-${this.slotId}`);
    if (elBuf) elBuf.textContent = `${bufferSec.toFixed(1)} s`;
    if (elGaugeBuf) {
      const activeBufTicks = Math.round((bufferSec / 15.0) * 30);
      elGaugeBuf.innerHTML = this.renderGaugeTicks(activeBufTicks, 30);
    }

    // 6. Latency
    const latency = this.getLiveLatency();
    const elLat = this.debugCard.querySelector(`#dbg-latency-${this.slotId}`);
    const elGaugeLat = this.debugCard.querySelector(`#dbg-gauge-latency-${this.slotId}`);
    if (elLat) elLat.textContent = `${latency.toFixed(1)} s`;
    if (elGaugeLat) {
      const activeLatTicks = Math.round((latency / 15.0) * 30);
      elGaugeLat.innerHTML = this.renderGaugeTicks(activeLatTicks, 30);
    }

    // 7. Codecs
    const vCodec = curLevel?.videoCodec || (curLevel?.attrs?.CODECS ? curLevel.attrs.CODECS.split(',')[0] : 'avc1.4D001E');
    const aCodec = curLevel?.audioCodec || (curLevel?.attrs?.CODECS ? curLevel.attrs.CODECS.split(',')[1] : 'mp4a.40.2');
    const elCodecs = this.debugCard.querySelector(`#dbg-codecs-${this.slotId}`);
    if (elCodecs) elCodecs.textContent = `${vCodec} / ${aCodec}`;

    // 8. Session ID
    const elSession = this.debugCard.querySelector(`#dbg-session-${this.slotId}`);
    if (elSession) {
      elSession.textContent = this.sessionId;
    }

    // 8.5 Platform & Streamer
    const platform = (this.currentStreamData?.platform || 'soop').toUpperCase();
    const streamer = this.currentStreamData?.streamer || this.currentStreamData?.channelId || '--';
    const elStreamer = this.debugCard.querySelector(`#dbg-streamer-${this.slotId}`);
    if (elStreamer) elStreamer.textContent = `[${platform}] ${streamer}`;

    // 9. Category
    let category = this.currentStreamData?.category;
    if (!category || category === 'Live' || category === '综合直播') {
      const cateNo = this.currentStreamData?.cateNo || this.currentStreamData?.cate;
      if (cateNo && SOOP_CATEGORY_MAP[cateNo]) {
        category = SOOP_CATEGORY_MAP[cateNo];
      }
    }
    const elCat = this.debugCard.querySelector(`#dbg-category-${this.slotId}`);
    if (elCat) elCat.textContent = category || '综合直播';

    // 10. Broad Time & Duration
    const elTime = this.debugCard.querySelector(`#dbg-time-${this.slotId}`);
    if (elTime) {
      let openTime = this.streamStartTime;
      if (!openTime) {
        const raw = this.currentStreamData?.openTime || this.currentStreamData?.openDate || this.currentStreamData?.liveOpenDate;
        if (typeof raw === 'number') {
          openTime = raw > 1e11 ? raw : raw * 1000;
        } else if (typeof raw === 'string') {
          const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
          const tz = iso.includes('+') || iso.includes('Z') ? iso : `${iso}+09:00`;
          const t = new Date(tz).getTime();
          openTime = (!isNaN(t) && t > 0) ? t : (Date.parse(raw) || 0);
        } else if (this.currentStreamData?.btime) {
          openTime = Date.now() - this.currentStreamData.btime * 1000;
        }
      }
      if (openTime && openTime > 0) {
        const d = new Date(openTime);
        const timeStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const durSec = Math.max(0, Math.floor((Date.now() - openTime) / 1000));
        const durH = Math.floor(durSec / 3600);
        const durM = Math.floor((durSec % 3600) / 60);
        const durStr = durH > 0 ? `${durH}小时${durM}分` : `${durM}分`;
        elTime.textContent = `${timeStr} (已播 ${durStr})`;
      } else {
        elTime.textContent = '暂无记录';
      }
    }

    // 11. CDN Node
    let cdnHost = '--';
    try {
      const activeUrl = (this.isCimeUhdMode && this.currentStreamData?.uhdStreamUrl)
        ? this.currentStreamData.uhdStreamUrl
        : this.currentStreamData?.streamUrl;
      if (activeUrl) {
        cdnHost = new URL(activeUrl).hostname;
      }
    } catch (e) {}
    const elCdn = this.debugCard.querySelector(`#dbg-cdn-${this.slotId}`);
    if (elCdn) {
      elCdn.textContent = `${cdnHost} (${this.selectedCdn || 'global'})`;
    }
  }

  formatTime(totalSec) {
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return h === '00' ? `${m}:${s}` : `${h}:${m}:${s}`;
  }

  formatDuration(sec) {
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  /**
   * 开启/关闭桌面置顶悬浮画中画 (Document Picture-in-Picture)
   * 区别于传统底层 Video PiP，支持完整 DOM 渲染，实时同步显示弹幕、AI 双语字幕与迷你控制条
   */
  async toggleDocumentPip() {
    // 1. 如果已有悬浮小窗处于开启状态，再次触发则关闭并收回
    if (this.pipWindow && !this.pipWindow.closed) {
      this.pipWindow.close();
      return;
    }

    // 2. 检查浏览器环境是否支持 Document Picture-in-Picture API
    if (!('documentPictureInPicture' in window)) {
      console.warn('[KRStream PiP] 当前浏览器不支持 Document PiP，自动切换为独立弹出窗口模式');
      this.openStandalonePopupWindow();
      return;
    }

    try {
      // 3. 请求系统级置顶悬浮小窗 (Always-on-Top)
      const pipWindow = await window.documentPictureInPicture.requestWindow({
        width: 854,
        height: 480,
      });
      pipWindow.document.title = 'KRStream';
      this.pipWindow = pipWindow;

      // 4. 将主窗口的所有外部样式和行内样式拷贝至悬浮窗口，确保弹幕动画与字幕样式无损
      [...document.styleSheets].forEach((styleSheet) => {
        try {
          if (styleSheet.href) {
            const link = pipWindow.document.createElement('link');
            link.rel = 'stylesheet';
            link.type = styleSheet.type || 'text/css';
            link.href = styleSheet.href;
            pipWindow.document.head.appendChild(link);
          } else if (styleSheet.cssRules) {
            const style = pipWindow.document.createElement('style');
            for (const rule of styleSheet.cssRules) {
              style.appendChild(pipWindow.document.createTextNode(rule.cssText));
            }
            pipWindow.document.head.appendChild(style);
          }
        } catch (e) {
          if (styleSheet.href) {
            const link = pipWindow.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = styleSheet.href;
            pipWindow.document.head.appendChild(link);
          }
        }
      });

      // 注入悬浮小窗专用控制层样式
      const customStyle = pipWindow.document.createElement('style');
      customStyle.textContent = `
        html, body {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          background: #000;
          overflow: hidden;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          user-select: none;
        }
        .pip-window-shell {
          position: relative;
          width: 100%;
          height: 100%;
          display: flex;
          flex-direction: column;
          background: #000;
          overflow: hidden;
        }
        .pip-window-shell .video-container {
          position: relative;
          width: 100% !important;
          height: 100% !important;
          flex: 1 1 auto;
          background: #000;
          overflow: hidden;
        }
        .pip-window-shell .video-container video {
          width: 100% !important;
          height: 100% !important;
          object-fit: contain;
        }
        .pip-window-shell .slot-subtitle-overlay {
          position: absolute;
          left: 0;
          right: 0;
          bottom: clamp(6px, 2.2%, 14px);
          pointer-events: none;
          z-index: 20;
          display: flex;
          justify-content: center;
          transition: bottom 0.18s ease;
        }
        .pip-window-shell:hover .slot-subtitle-overlay {
          bottom: 42px;
        }
        @media (max-height: 360px) {
          .pip-window-shell .subtitle-box {
            padding: 3px 8px;
            max-width: 94%;
          }
          .pip-window-shell .pip-mini-controls {
            height: 34px;
          }
          .pip-window-shell:hover .slot-subtitle-overlay {
            bottom: 36px;
          }
        }
        .pip-window-shell .slot-danmaku-overlay {
          position: absolute;
          inset: 0;
          pointer-events: none;
          overflow: hidden;
          z-index: 12;
        }
        .pip-mini-controls {
          position: absolute;
          bottom: 0;
          left: 0;
          right: 0;
          height: 42px;
          background: linear-gradient(to top, rgba(0, 0, 0, 0.9) 0%, rgba(0, 0, 0, 0.5) 75%, transparent 100%);
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 10px;
          box-sizing: border-box;
          opacity: 0;
          transition: opacity 0.25s ease;
          z-index: 50;
          pointer-events: auto;
        }
        .pip-window-shell:hover .pip-mini-controls {
          opacity: 1;
        }
        .pip-ctrl-group {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .pip-info-tag {
          color: #fff;
          font-size: 11px;
          font-weight: 600;
          max-width: 180px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          text-shadow: 0 1px 2px rgba(0,0,0,0.8);
        }
        .pip-btn {
          background: rgba(255, 255, 255, 0.16);
          border: 1px solid rgba(255, 255, 255, 0.22);
          color: #f1f5f9;
          border-radius: 4px;
          padding: 4px 8px;
          font-size: 11px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 3px;
          line-height: 1;
          transition: background 0.15s, border-color 0.15s, color 0.15s;
        }
        .pip-btn:hover {
          background: rgba(255, 255, 255, 0.3);
          border-color: rgba(255, 255, 255, 0.45);
          color: #fff;
        }
        .pip-btn.active {
          background: rgba(0, 255, 163, 0.22);
          border-color: #00ffa3;
          color: #00ffa3;
          font-weight: bold;
        }
        .pip-btn.disabled,
        .pip-btn.disabled:hover {
          opacity: 0.38;
          cursor: not-allowed;
          background: rgba(255, 255, 255, 0.06);
          border-color: rgba(255, 255, 255, 0.12);
          color: #71717a;
        }
        .pip-btn-retrieve {
          background: #2563eb;
          border-color: #3b82f6;
          color: #fff;
          font-weight: 500;
        }
        .pip-btn-retrieve:hover {
          background: #1d4ed8;
        }
      `;
      pipWindow.document.head.appendChild(customStyle);

      // 5. 在原主窗口槽位中放置优雅占位符
      const placeholder = document.createElement('div');
      placeholder.className = 'pip-slot-placeholder';
      placeholder.id = `pip-placeholder-${this.slotId}`;
      placeholder.innerHTML = `
        <div class="pip-slot-placeholder-inner">
          <div class="pip-ph-icon"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M3 9h18"/></svg></div>
          <div class="pip-ph-title">画中画播放中</div>
          <button class="btn-pip-restore-main" type="button">收回窗口</button>
        </div>
      `;

      placeholder.querySelector('.btn-pip-restore-main').addEventListener('click', () => {
        if (this.pipWindow && !this.pipWindow.closed) {
          this.pipWindow.close();
        }
      });

      if (this.videoContainer && this.videoContainer.parentNode) {
        this.videoContainer.parentNode.insertBefore(placeholder, this.videoContainer);
      }

      // 6. 构造 PiP 外壳并移入视频容器及迷你控制条
      const shell = pipWindow.document.createElement('div');
      shell.className = 'pip-window-shell';
      shell.appendChild(this.videoContainer);

      const miniBar = pipWindow.document.createElement('div');
      miniBar.className = 'pip-mini-controls';

      const streamerName = this.currentStreamData?.streamer || `窗口 #${this.slotId}`;
      const platformName = (this.currentStreamData?.platform || 'Live').toUpperCase();

      miniBar.innerHTML = `
        <div class="pip-ctrl-group">
          <span class="pip-info-tag" title="${streamerName}">[${platformName}] ${streamerName}</span>
          <button class="pip-btn" id="pip-btn-play" title="播放/暂停"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg></button>
          <button class="pip-btn" id="pip-btn-mute" title="静音切换"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg></button>
        </div>
        <div class="pip-ctrl-group">
          <button class="pip-btn ${this.danmakuEngine?.enabled ? 'active' : ''}" id="pip-btn-danmaku" title="切换弹幕">弹幕</button>
          <button class="pip-btn ${this.subtitleEngine?.supported === false ? 'disabled' : (this.subtitleEngine?.enabled ? 'active' : '')}" id="pip-btn-subs" title="${this.subtitleEngine?.supported === false ? '该直播无字幕' : '切换字幕'}">字幕</button>
          <button class="pip-btn" id="pip-btn-catchup" title="一键追帧">追帧</button>
          <button class="pip-btn pip-btn-retrieve" id="pip-btn-retrieve" title="收回至主工作台窗口">收回</button>
        </div>
      `;

      shell.appendChild(miniBar);
      pipWindow.document.body.appendChild(shell);
      if (!this.isUserPaused && this.video) {
        this.video.play().catch(() => {});
      }

      // 绑定 miniBar 按钮事件
      const btnPlay = miniBar.querySelector('#pip-btn-play');
      const btnMute = miniBar.querySelector('#pip-btn-mute');
      const btnDanmaku = miniBar.querySelector('#pip-btn-danmaku');
      const btnSubs = miniBar.querySelector('#pip-btn-subs');
      const btnCatchup = miniBar.querySelector('#pip-btn-catchup');
      const btnRetrieve = miniBar.querySelector('#pip-btn-retrieve');

      const updatePlayState = () => {
        if (this.video.paused) {
          btnPlay.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
        } else {
          btnPlay.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
        }
      };
      updatePlayState();
      this.video.addEventListener('play', updatePlayState);
      this.video.addEventListener('pause', updatePlayState);

      btnPlay.addEventListener('click', () => {
        if (this.video.paused) {
          this.video.play();
        } else {
          this.video.pause();
        }
      });

      const updateMuteState = () => {
        const isMuted = this.isMuted();
        btnMute.innerHTML = isMuted
          ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="1" y1="1" x2="23" y2="23"/><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>'
          : '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
      };
      updateMuteState();
      this.video.addEventListener('volumechange', updateMuteState);

      btnMute.addEventListener('click', () => {
        this.toggleMute();
        updateMuteState();
      });

      btnDanmaku.addEventListener('click', () => {
        if (this.danmakuEngine) {
          this.danmakuEngine.toggle();
          if (this.danmakuEngine.enabled) {
            btnDanmaku.classList.add('active');
          } else {
            btnDanmaku.classList.remove('active');
          }
        }
      });

      btnSubs.addEventListener('click', () => {
        if (this.subtitleEngine) {
          this.subtitleEngine.toggle();
          btnSubs.classList.toggle('disabled', !this.subtitleEngine.supported);
          btnSubs.classList.toggle('active', Boolean(this.subtitleEngine.supported && this.subtitleEngine.enabled));
        }
      });

      btnCatchup.addEventListener('click', () => {
        this.toggleCatchUpLiveEdge();
      });

      btnRetrieve.addEventListener('click', () => {
        pipWindow.close();
      });

      // 7. 更新底部 PiP 按钮状态为激活
      this.btnPip?.classList.add('active');
      if (this.btnPip) this.btnPip.title = '收回桌面悬浮小窗至主窗口';

      // 8. 监听 PiP 窗口关闭事件
      const onPipClose = () => {
        pipWindow.removeEventListener('pagehide', onPipClose);
        this.video.removeEventListener('play', updatePlayState);
        this.video.removeEventListener('pause', updatePlayState);
        this.video.removeEventListener('volumechange', updateMuteState);

        // 将 this.videoContainer 无损还原回主窗口原位置
        if (placeholder.parentNode) {
          placeholder.parentNode.insertBefore(this.videoContainer, placeholder);
          placeholder.remove();
        } else {
          this.dom.querySelector('.slot-controls')?.before(this.videoContainer);
        }
        if (!this.isUserPaused && this.video) {
          this.video.play().catch(() => {});
        }

        this.pipWindow = null;
        this.btnPip?.classList.remove('active');
        if (this.btnPip) this.btnPip.title = '悬浮小窗播放 (含弹幕与字幕 | 左键: 桌面置顶画中画, 右键: 独立弹出窗口)';
      };

      pipWindow.addEventListener('pagehide', onPipClose);

    } catch (err) {
      console.error('[KRStream PiP] 打开 Document PiP 失败，降级为独立弹出窗口:', err);
      this.openStandalonePopupWindow();
    }
  }

  /**
   * 打开独立弹出窗口模式 (Popup Player Window)
   * 支持多显示器独立摆放，全屏无边框，同时渲染视频、弹幕与实时字幕
   */
  openStandalonePopupWindow() {
    if (!this.currentStreamData || !this.currentStreamData.streamUrl) {
      alert('请先选择或加载一个直播流');
      return;
    }

    const d = this.currentStreamData;
    const params = new URLSearchParams();
    params.set('standalone', 'true');
    params.set('platform', d.platform || 'soop');
    params.set('streamer', d.streamer || 'Live');
    params.set('title', d.title || '');
    params.set('channelId', d.channelId || '');
    params.set('streamUrl', d.streamUrl || '');
    params.set('sc', this.superChatEngine?.enabled ? '1' : '0');
    params.set('danmaku', this.danmakuEngine?.enabled ? '1' : '0');
    params.set('subs', this.subtitleEngine?.enabled ? '1' : '0');
    params.set('subP', this.subtitleEngine?.primaryLang || 'zh-CN');
    params.set('subS', this.subtitleEngine?.secondaryLang || 'ko');
    params.set('subBi', this.subtitleEngine?.isBilingual ? '1' : '0');
    params.set('subSize', this.subtitleEngine?.fontSize || 'medium');
    params.set('subMode', this.subtitleEngine?.mode || 'bilingual');
    params.set('cdn', this.selectedCdn || 'default');

    const popupUrl = (typeof chrome !== 'undefined' && chrome.runtime?.getURL) ?
      chrome.runtime.getURL(`player/player.html?${params.toString()}`) :
      `player.html?${params.toString()}`;

    const width = 960;
    const height = 540;
    const left = Math.max(0, Math.round((screen.width - width) / 2));
    const top = Math.max(0, Math.round((screen.height - height) / 2));

    const popupWin = window.open(
      popupUrl,
      `krstream_popup_${this.slotId}_${Date.now()}`,
      `popup=1,width=${width},height=${height},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no`
    );

    if (popupWin) {
      popupWin.focus();
    }
  }

  /**
   * 窗口尺寸体积检测与自适应布局
   * 当处于六屏或小尺寸槽位 (width < 600px / 780px) 时，自适应隐藏文字标签，仅展示图标，并收拢音量条与下拉框
   */
  applyResponsiveLayout(width) {
    if (!this.dom) return;
    const w = width !== undefined ? width : (this.dom.clientWidth || 0);
    if (w <= 0) return;

    if (w < 430) {
      this.dom.classList.add('slot-nano', 'slot-mini', 'slot-compact');
    } else if (w < 600) {
      this.dom.classList.add('slot-mini', 'slot-compact');
      this.dom.classList.remove('slot-nano');
    } else if (w < 780) {
      this.dom.classList.add('slot-compact');
      this.dom.classList.remove('slot-mini', 'slot-nano');
    } else {
      this.dom.classList.remove('slot-compact', 'slot-mini', 'slot-nano');
    }
  }

  destroy() {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.pipWindow && !this.pipWindow.closed) {
      try {
        this.pipWindow.close();
      } catch (e) {}
      this.pipWindow = null;
    }
    if (this.danmakuEngine) {
      this.danmakuEngine.destroy();
      this.danmakuEngine = null;
    }
    if (this.subtitleEngine) {
      this.subtitleEngine.destroy();
      this.subtitleEngine = null;
    }
    if (this.superChatEngine) {
      this.superChatEngine.destroy();
      this.superChatEngine = null;
    }
    if (this.vodCtrl) {
      this.vodCtrl.destroy();
      this.vodCtrl = null;
    }
    this._cleanupFineDrag?.();
    this._cleanupFineDrag = null;
    this.hideVodKeyHud();
    document.getElementById('vod-speed-menu')?.classList.remove('active');
    document.getElementById('vod-stat-menu')?.classList.remove('active');
    if (this._onDocClickCatchup) {
      document.removeEventListener('click', this._onDocClickCatchup);
      this._onDocClickCatchup = null;
    }
    if (this._onDocKeydownDebug) {
      document.removeEventListener('keydown', this._onDocKeydownDebug);
      this._onDocKeydownDebug = null;
    }
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.stopCimeUhdCookieRefresh();
    this.isCimeUhdMode = false;
    if (this.catchupCheckerTimer) clearInterval(this.catchupCheckerTimer);
    if (this.networkRetryTimer) {
      clearTimeout(this.networkRetryTimer);
      this.networkRetryTimer = null;
    }
    if (this.recordingTimer) clearInterval(this.recordingTimer);
    if (this.debugTimer) clearInterval(this.debugTimer);
    if (this.debugCard && this.debugCard.parentNode) {
      this.debugCard.parentNode.removeChild(this.debugCard);
      this.debugCard = null;
    }
    if (this.catchupMenu && this.catchupMenu.parentNode) {
      this.catchupMenu.parentNode.removeChild(this.catchupMenu);
      this.catchupMenu = null;
    }
    const videoMenu = document.getElementById('video-context-menu');
    if (videoMenu && videoMenu.dataset.slotId === String(this.slotId)) {
      videoMenu.classList.remove('active');
    }
    window.__KRSTREAM_APP__?.closeVodTimelineIfSlot(this);
    window.__KRSTREAM_APP__?.multiSyncManager?.detachSlot(this.slotId);
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
    }
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.dom) {
      this.dom.remove();
    }
  }
}

// 动态多屏网格调度管理器
class SlotManager {
  constructor() {
    this.slots = new Map();
    this.slotOrder = []; // 窗口自定义排列顺序 [slotId1, slotId2, ...]
    this.currentLayout = '1';
    this.gridContainer = document.getElementById('viewport-grid');
    this.initTemplates();
  }

  initTemplates() {
    this.templateSelect = document.getElementById('template-select');
    this.btnSaveTemplate = document.getElementById('btn-save-template');
    this.btnDeleteTemplate = document.getElementById('btn-delete-template');

    this.renderTemplateOptions();

    if (this.templateSelect) {
      this.templateSelect.addEventListener('change', (e) => {
        const val = e.target.value;
        if (val === 'current') {
          if (this.btnDeleteTemplate) this.btnDeleteTemplate.style.display = 'none';
        } else {
          this.applyTemplate(val);
        }
      });
    }

    if (this.btnSaveTemplate) {
      this.btnSaveTemplate.addEventListener('click', () => {
        this.saveCurrentAsTemplate();
      });
    }

    if (this.btnDeleteTemplate) {
      this.btnDeleteTemplate.addEventListener('click', () => {
        const val = this.templateSelect.value;
        if (val && val !== 'current') {
          this.deleteTemplate(val);
        }
      });
    }
  }

  getTemplates() {
    try {
      return JSON.parse(localStorage.getItem('krstream_layout_templates') || '[]');
    } catch {
      return [];
    }
  }

  saveTemplates(templates) {
    localStorage.setItem('krstream_layout_templates', JSON.stringify(templates));
    this.renderTemplateOptions();
  }

  renderTemplateOptions(selectedId = 'current') {
    if (!this.templateSelect) return;
    const templates = this.getTemplates();
    this.templateSelect.innerHTML = `<option value="current">当前工作区 (${this.slots.size}P)</option>`;
    templates.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = `${t.name} (${t.slots?.length || 0}P)`;
      if (t.id === selectedId) opt.selected = true;
      this.templateSelect.appendChild(opt);
    });
    if (this.btnDeleteTemplate) {
      this.btnDeleteTemplate.style.display = selectedId !== 'current' ? 'inline-flex' : 'none';
    }
  }

  saveCurrentAsTemplate() {
    const slotsData = [];
    for (const id of this.slotOrder) {
      const slot = this.slots.get(id);
      if (slot && slot.currentStreamData) {
        const { password: _pwd, fanTicket: _ftk, ...safeStreamData } = slot.currentStreamData;
        slotsData.push({
          ...safeStreamData,
          selectedCdn: slot.selectedCdn || 'default',
          safeCatchupDistance: slot.safeCatchupDistance || 2.0
        });
      }
    }

    if (slotsData.length === 0) {
      alert('当前没有正在播放的主播窗口，请先打开至少一个直播频道再保存为模板。');
      return;
    }

    const defaultName = `模板: ` + slotsData.map((s) => s.streamer || s.channelId).slice(0, 3).join('+');
    const name = prompt('请输入新模板名称:', defaultName);
    if (!name || !name.trim()) return;

    const templates = this.getTemplates();
    const newTemplate = {
      id: `tpl_${Date.now()}`,
      name: name.trim(),
      createdAt: Date.now(),
      slots: slotsData
    };
    templates.push(newTemplate);
    this.saveTemplates(templates);
    this.renderTemplateOptions(newTemplate.id);
  }

  applyTemplate(templateId) {
    const templates = this.getTemplates();
    const target = templates.find((t) => t.id === templateId);
    if (!target || !target.slots || target.slots.length === 0) return;

    // 清空现有窗口
    for (const [id, slot] of this.slots.entries()) {
      slot.destroy();
    }
    this.slots.clear();
    this.slotOrder = [];

    // 重建模板窗口
    for (const slotData of target.slots) {
      this.createSlot(slotData);
    }

    if (this.btnDeleteTemplate) {
      this.btnDeleteTemplate.style.display = 'inline-flex';
    }
  }

  deleteTemplate(templateId) {
    const templates = this.getTemplates().filter((t) => t.id !== templateId);
    this.saveTemplates(templates);
    this.renderTemplateOptions('current');
    if (this.btnDeleteTemplate) {
      this.btnDeleteTemplate.style.display = 'none';
    }
  }

  createSlot(initialData = null) {
    const id = nextSlotId++;
    const data = initialData ? { ...initialData } : null;
    const slot = new StreamSlot(id, this, data);
    if (slot && !slot.selectedCdn) {
      slot.selectedCdn = slot.getPreferredCdn(data?.platform);
    }
    this.slots.set(id, slot);
    this.slotOrder.push(id);
    this.updateSlotOrderStyles();
    this.adjustLayout();
    this.renderTemplateOptions(this.templateSelect?.value || 'current');
    this.saveState();
    return slot;
  }

  removeSlot(slotId) {
    const slot = this.slots.get(slotId);
    if (slot) {
      slot.destroy();
      this.slots.delete(slotId);
      this.slotOrder = this.slotOrder.filter((id) => id !== slotId);
      this.updateSlotOrderStyles();
      this.adjustLayout();
      this.renderTemplateOptions(this.templateSelect?.value || 'current');
      this.saveState();
    }
  }

  reorderSlots(sourceId, targetId) {
    const srcIdx = this.slotOrder.indexOf(sourceId);
    const tgtIdx = this.slotOrder.indexOf(targetId);
    if (srcIdx === -1 || tgtIdx === -1 || srcIdx === tgtIdx) return;
    this.slotOrder.splice(srcIdx, 1);
    this.slotOrder.splice(tgtIdx, 0, sourceId);
    this.updateSlotOrderStyles();
    window.__KRSTREAM_APP__?.multiSyncManager?._notify();
    this.saveState();
  }

  updateSlotOrderStyles() {
    this.slotOrder.forEach((id, index) => {
      const slot = this.slots.get(id);
      if (slot && slot.dom) {
        slot.dom.style.order = index;
      }
    });
  }

  setLayout(preset) {
    this.currentLayout = preset;
    document.querySelectorAll('.preset-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.layout === String(preset));
    });
    this.gridContainer.className = `viewport-grid layout-${preset}`;
    // 立即刷新所有槽位的体积自适应模式
    setTimeout(() => {
      for (const slot of this.slots.values()) {
        slot.applyResponsiveLayout();
      }
    }, 50);
    this.saveState();
  }

  adjustLayout() {
    const count = this.slots.size;
    if (this.currentLayout !== 'auto') {
      if (count === 1) this.setLayout('1');
      else if (count === 2) this.setLayout('2');
      else if (count === 3) this.setLayout('3');
      else if (count === 4) this.setLayout('4');
      else if (count > 4) this.setLayout('6');
    }
  }

  findAvailableSlot() {
    for (const [id, slot] of this.slots.entries()) {
      if (!slot.currentStreamData) return slot;
    }
    return null;
  }

  clearAll() {
    for (const [id, slot] of this.slots.entries()) {
      slot.destroy();
    }
    this.slots.clear();
    this.slotOrder = [];
    this.createSlot(); // 保留 1 个默认窗口
    this.saveState();
  }

  saveState() {
    if (document.body.classList.contains('mode-standalone')) return;
    window.__KRSTREAM_APP__?.rightDrawer?.updateSlotSelector();
    const state = [];
    for (const id of this.slotOrder) {
      const slot = this.slots.get(id);
      if (slot && slot.currentStreamData) {
        const { password: _pwd, fanTicket: _ftk, ...safeStreamData } = slot.currentStreamData;
        const vodExtra = slot.isVodMode
          ? { streamUrl: '', seekSeconds: Math.floor(slot.getGlobalVodTime()) }
          : {};
        state.push({
          ...safeStreamData,
          ...vodExtra,
          selectedCdn: slot.selectedCdn || 'default',
          safeCatchupDistance: slot.safeCatchupDistance || 2.0,
          scEnabled: slot.superChatEngine?.enabled !== false,
          danmakuEnabled: slot.danmakuEngine?.enabled !== false,
          subtitlesEnabled: slot.subtitleEngine?.enabled || false,
          subtitlePrimaryLang: slot.subtitleEngine?.primaryLang || 'zh-CN',
          subtitleSecondaryLang: slot.subtitleEngine?.secondaryLang || 'ko',
          subtitleIsBilingual: slot.subtitleEngine?.isBilingual !== false,
          subtitleMode: slot.subtitleEngine?.mode || 'bilingual',
          subtitleFontSize: slot.subtitleEngine?.fontSize || 'medium',
          subtitleOpacity: slot.subtitleEngine?.opacity || '100',
          subtitleColor: slot.subtitleEngine?.fontColor || '#ffffff',
          subtitleAlign: slot.subtitleEngine?.textAlign || 'center'
        });
      }
    }
    localStorage.setItem('krstream_active_slots', JSON.stringify(state));
    localStorage.setItem('krstream_active_layout', this.currentLayout);
  }

  restoreState() {
    const isStandalone = new URLSearchParams(location.search).get('standalone') === 'true' || 
                         new URLSearchParams(location.search).get('popup') === '1';
    if (isStandalone) {
      this.setLayout('1');
      return;
    }
    try {
      const savedLayout = localStorage.getItem('krstream_active_layout');
      if (savedLayout) this.setLayout(savedLayout);

      const savedSlots = JSON.parse(localStorage.getItem('krstream_active_slots') || '[]');
      if (savedSlots.length > 0) {
        for (const data of savedSlots) {
          this.createSlot(data);
        }
      } else {
        this.createSlot();
      }
    } catch (e) {
      this.createSlot();
    }
  }
}

// ===================================================================
// 右侧字幕历史抽屉、10分钟本地缓存回溯与电影台词式长图生成器
// ===================================================================
class RightDrawerManager {
  constructor(app) {
    this.app = app;
    this.drawerEl = document.getElementById('right-drawer');
    this.toggleBtn = document.getElementById('btn-toggle-right-drawer');
    this.closeBtn = document.getElementById('btn-close-right-drawer');
    this.slotSelect = document.getElementById('drawer-slot-select');
    this.searchInput = document.getElementById('sub-search-input');
    this.selectAllBtn = document.getElementById('btn-sub-select-all');
    this.clearSelectBtn = document.getElementById('btn-sub-clear-select');
    this.genLongImageBtn = document.getElementById('btn-gen-long-image');
    this.subList = document.getElementById('drawer-sub-list');
    this.countBadge = document.getElementById('sub-history-count-badge');

    // 模态弹窗相关
    this.modal = document.getElementById('modal-long-image');
    this.modalCloseBtn = document.getElementById('btn-close-modal');
    this.canvas = document.getElementById('long-image-canvas');
    this.previewImg = document.getElementById('long-image-preview-img');
    this.copyBtn = document.getElementById('btn-copy-long-image');
    this.downloadBtn = document.getElementById('btn-download-long-image');

    this.selectedIds = new Set();
    this.currentSlotId = null;
    this.searchKeyword = '';

    this.init();
  }

  init() {
    this.bindEvents();
    this.updateSlotSelector();
  }

  bindEvents() {
    this.closeBtn?.addEventListener('click', () => {
      this.close();
    });

    this.slotSelect?.addEventListener('change', (e) => {
      this.currentSlotId = e.target.value;
      this.selectedIds.clear();
      this.renderHistoryList();
      this.updateSlotButtonStates();
    });

    this.searchInput?.addEventListener('input', (e) => {
      this.searchKeyword = e.target.value.trim().toLowerCase();
      this.renderHistoryList();
    });

    this.selectAllBtn?.addEventListener('click', () => {
      const history = this.getCurrentSlotHistory();
      history.forEach((item) => this.selectedIds.add(item.id));
      this.updateSelectionUI();
    });

    this.clearSelectBtn?.addEventListener('click', () => {
      this.selectedIds.clear();
      this.updateSelectionUI();
    });

    this.genLongImageBtn?.addEventListener('click', () => {
      this.generateLongImage();
    });

    this.modalCloseBtn?.addEventListener('click', () => {
      this.modal.style.display = 'none';
    });

    this.modal?.addEventListener('click', (e) => {
      if (e.target === this.modal) this.modal.style.display = 'none';
    });

    document.querySelectorAll('input[name="long-img-style"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        if (this.modal.style.display !== 'none') {
          this.generateLongImage(radio.value);
        }
      });
    });

    this.copyBtn?.addEventListener('click', () => this.copyLongImage());
    this.downloadBtn?.addEventListener('click', () => this.downloadLongImage());

    // 监听全局字幕事件
    window.addEventListener('krstream:subtitle-added', (e) => {
      this.updateBadgeCount();
      if (this.drawerEl.classList.contains('open') && e.detail?.slotId === this.getActiveSlotId()) {
        this.renderHistoryList();
      }
    });

    window.addEventListener('krstream:subtitle-updated', (e) => {
      if (this.drawerEl.classList.contains('open') && e.detail?.slotId === this.getActiveSlotId()) {
        this.renderHistoryList();
      }
    });
  }

  toggleForSlot(slotId) {
    if (this.drawerEl.classList.contains('open') && this.currentSlotId === slotId) {
      this.close();
      return;
    }
    this.openForSlot(slotId);
  }

  openForSlot(slotId) {
    this.currentSlotId = slotId;
    this.updateSlotSelector();
    if (this.slotSelect) {
      this.slotSelect.value = slotId;
    }
    this.drawerEl.classList.add('open');
    this.renderHistoryList();
    this.updateSlotButtonStates();
  }

  close() {
    this.drawerEl.classList.remove('open');
    this.updateSlotButtonStates();
  }

  updateSlotButtonStates() {
    const isOpen = this.drawerEl.classList.contains('open');
    for (const slot of this.app.slotManager.slots.values()) {
      const btn = slot.dom?.querySelector(`#btn-sub-history-${slot.slotId}`);
      if (btn) {
        btn.classList.toggle('active', isOpen && this.currentSlotId === slot.slotId);
      }
    }
  }

  getActiveSlotId() {
    if (this.currentSlotId && this.app.slotManager.slots.has(this.currentSlotId)) {
      return this.currentSlotId;
    }
    // 默认选用第一个活动中的窗口
    for (const [id, slot] of this.app.slotManager.slots) {
      if (slot.currentStreamData) return id;
    }
    return this.app.slotManager.slots.keys().next().value || 'slot-1';
  }

  getCurrentSlotHistory() {
    const slotId = this.getActiveSlotId();
    const slot = this.app.slotManager.slots.get(slotId);
    return slot?.subtitleEngine?.history || [];
  }

  updateSlotSelector() {
    if (!this.slotSelect) return;
    const slots = Array.from(this.app.slotManager.slots.values());
    this.slotSelect.innerHTML = '';
    slots.forEach((slot, idx) => {
      const opt = document.createElement('option');
      opt.value = slot.slotId;
      const streamer = slot.currentStreamData?.streamer || slot.currentStreamData?.channelId || `空闲窗口`;
      const platform = (slot.currentStreamData?.platform || '').toUpperCase();
      opt.textContent = `窗口 #${slot.slotId} (${platform ? platform + ' ' : ''}${streamer})`;
      if (slot.slotId === this.getActiveSlotId()) opt.selected = true;
      this.slotSelect.appendChild(opt);
    });
    this.updateBadgeCount();
  }

  updateBadgeCount() {
    if (this.countBadge) {
      let total = 0;
      for (const slot of this.app.slotManager.slots.values()) {
        total += slot.subtitleEngine?.history?.length || 0;
      }
      this.countBadge.textContent = String(total);
    }
  }

  updateSelectionUI() {
    const checkboxes = this.subList.querySelectorAll('.sub-card-checkbox');
    checkboxes.forEach((cb) => {
      const card = cb.closest('.sub-card');
      const id = cb.dataset.id;
      cb.checked = this.selectedIds.has(id);
      card?.classList.toggle('selected', cb.checked);
    });
  }

  renderHistoryList() {
    if (!this.subList) return;
    const history = this.getCurrentSlotHistory();
    const filtered = this.searchKeyword
      ? history.filter((item) =>
          (item.zh && item.zh.toLowerCase().includes(this.searchKeyword)) ||
          (item.ko && item.ko.toLowerCase().includes(this.searchKeyword)) ||
          (item.speaker && item.speaker.toLowerCase().includes(this.searchKeyword))
        )
      : history;

    if (filtered.length === 0) {
      this.subList.innerHTML = `<div class="sub-empty-tip">${this.searchKeyword ? '无匹配记录' : '暂无字幕'}</div>`;
      return;
    }

    // 倒序展示：最新出现在最上方，便于直观阅读
    const displayList = [...filtered].reverse();
    this.subList.innerHTML = '';

    displayList.forEach((item) => {
      const card = document.createElement('div');
      card.className = `sub-card ${this.selectedIds.has(item.id) ? 'selected' : ''}`;
      card.dataset.id = item.id;

      const date = new Date(item.time);
      const timeStr = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
      const diffSec = Math.max(0, Math.round((Date.now() - item.time) / 1000));
      const diffStr = diffSec < 60 ? `${diffSec}秒前` : `-${Math.floor(diffSec / 60)}分${diffSec % 60}秒`;

      const thumbHtml = item.frameThumbnail
        ? `<div class="sub-card-thumb-wrap">
             <img src="${item.frameThumbnail}" class="sub-card-thumb" alt="帧预览" />
             <div class="sub-card-thumb-play"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></div>
           </div>`
        : `<div class="sub-card-thumb-wrap" style="display:flex;align-items:center;justify-content:center;background:#1e293b;color:#64748b;font-size:10px;">
             <span>无画面</span>
           </div>`;

      card.innerHTML = `
        <input type="checkbox" class="sub-card-checkbox" data-id="${item.id}" ${this.selectedIds.has(item.id) ? 'checked' : ''} />
        ${thumbHtml}
        <div class="sub-card-content">
          <div class="sub-card-meta">
            <span class="sub-card-speaker">${item.speaker || '主播'}</span>
            <span class="sub-card-time" title="发生时间: ${timeStr}">${timeStr} (${diffStr})</span>
          </div>
          ${item.zh ? `<div class="sub-card-zh">${item.zh}</div>` : ''}
          ${item.ko ? `<div class="sub-card-ko">${item.ko}</div>` : ''}
        </div>
      `;

      // 点击复选框只切换选择
      const checkbox = card.querySelector('.sub-card-checkbox');
      checkbox.addEventListener('click', (e) => {
        e.stopPropagation();
        if (checkbox.checked) {
          this.selectedIds.add(item.id);
          card.classList.add('selected');
        } else {
          this.selectedIds.delete(item.id);
          card.classList.remove('selected');
        }
      });

      // 点击卡片其余部分：触发跳转到对应时间播放
      card.addEventListener('click', () => {
        this.jumpToSubtitle(item);
        this.subList.querySelectorAll('.sub-card').forEach((c) => c.classList.remove('playing'));
        card.classList.add('playing');
      });

      this.subList.appendChild(card);
    });
  }

  /**
   * 点击历史字幕卡片跳转至该时间播放画面与本地缓存
   */
  jumpToSubtitle(item) {
    const slotId = this.getActiveSlotId();
    const slot = this.app.slotManager.slots.get(slotId);
    if (!slot || !slot.video) return;

    const targetTime = item.currentTime;
    console.log(`[KRStream] 点击字幕跳转播放: slot=${slotId}, targetTime=${targetTime}, offset=${item.liveOffset}s`);

    // 1. 如果已处于时光机 / Catch 模式
    if (slot.isCatchReplayMode) {
      slot.video.currentTime = targetTime;
      slot.video.play().catch(() => {});
      slot.showToast(`已跳转至时光机历史画面: -${Math.round(item.liveOffset || 0)}秒`);
      return;
    }

    // 2. 本地缓存检查 (由于配置了 backBufferLength: 600，10分钟以内的历史帧已缓存在 MediaSource 中)
    let inBuffer = false;
    const buffered = slot.video.buffered;
    for (let i = 0; i < buffered.length; i++) {
      if (targetTime >= buffered.start(i) && targetTime <= buffered.end(i)) {
        inBuffer = true;
        break;
      }
    }

    if (inBuffer) {
      slot.video.currentTime = targetTime;
      slot.video.play().catch(() => {});
      slot.showToast(`已跳转至 10 分钟本地缓存画面 (${item.zh || item.ko})`);
    } else {
      // 3. 超出当前 MSE 缓冲区，自动拉起官方时光机并精确定位
      slot.toggleCatchReplay().then(() => {
        setTimeout(() => {
          if (slot.video) {
            slot.video.currentTime = targetTime;
            slot.video.play().catch(() => {});
            slot.showToast(`启动时光机并定位至历史时刻 (${item.zh || item.ko})`);
          }
        }, 800);
      });
    }
  }

  /**
   * 一键转换字幕长图 (经典台词切片模式 vs 全幅平铺模式)
   */
  async generateLongImage(styleOverride) {
    const history = this.getCurrentSlotHistory();
    let selected = history.filter((item) => this.selectedIds.has(item.id));

    // 若未手动选择，自动取最近 4 条
    if (selected.length === 0) {
      if (history.length === 0) {
        alert('当前窗口暂无已转录的字幕记录！');
        return;
      }
      selected = history.slice(-4);
      selected.forEach((it) => this.selectedIds.add(it.id));
      this.updateSelectionUI();
    }

    // 按时间正序排列
    selected.sort((a, b) => a.time - b.time);

    const style = styleOverride || document.querySelector('input[name="long-img-style"]:checked')?.value || 'movie';
    const W = 1280;
    const H_HEADER = 80;
    const H_FIRST = Math.round((W * 9) / 16); // 720px
    const H_SLICE = style === 'movie' ? 140 : H_FIRST;
    const H_FOOTER = 50;

    const totalHeight = H_HEADER + H_FIRST + (selected.length - 1) * H_SLICE + H_FOOTER;

    this.canvas.width = W;
    this.canvas.height = totalHeight;
    const ctx = this.canvas.getContext('2d');

    // 1. 绘制背景与 Header
    ctx.fillStyle = '#050506';
    ctx.fillRect(0, 0, W, totalHeight);

    // Header 深色底栏与 1px 细边框
    ctx.fillStyle = '#101013';
    ctx.fillRect(0, 0, W, H_HEADER);
    ctx.fillStyle = '#232328';
    ctx.fillRect(0, H_HEADER - 1, W, 1);

    const slot = this.app.slotManager.slots.get(this.getActiveSlotId());
    const streamerName = slot?.currentStreamData?.streamer || 'KRStream 主播';
    const streamTitle = slot?.currentStreamData?.title || '精彩直播时刻记录';

    ctx.fillStyle = '#ededed';
    ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(`${streamerName} · 实时字幕集锦`, 30, 42);

    ctx.fillStyle = '#888892';
    ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const dateStr = new Date(selected[0].time).toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    ctx.fillText(`${streamTitle}  |  记录时间: ${dateStr}  |  共 ${selected.length} 句台词`, 30, 68);

    // 辅助加载图片 Promise
    const loadImage = (src) =>
      new Promise((resolve) => {
        if (!src) {
          resolve(null);
          return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = src;
      });

    const loadedImgs = await Promise.all(selected.map((s) => loadImage(s.frameThumbnail)));

    // 2. 绘制首张完整画面 (Top Full Image)
    const firstImg = loadedImgs[0];
    const topY = H_HEADER;
    if (firstImg) {
      ctx.drawImage(firstImg, 0, topY, W, H_FIRST);
    } else {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(0, topY, W, H_FIRST);
    }

    // 绘制首图字幕条 (带半透明遮罩与柔和阴影)
    this.drawSubtitleBar(ctx, selected[0], 0, topY + H_FIRST - 120, W, 120);

    // 3. 绘制后续切片行 (Subsequent Slices)
    for (let i = 1; i < selected.length; i++) {
      const item = selected[i];
      const img = loadedImgs[i] || firstImg;
      const curY = topY + H_FIRST + (i - 1) * H_SLICE;

      if (style === 'movie') {
        // 经典台词模式：取该画面底部切片
        if (img) {
          const sy = Math.max(0, img.height - Math.round(img.height * (H_SLICE / H_FIRST)));
          const sh = img.height - sy;
          ctx.drawImage(img, 0, sy, img.width, sh, 0, curY, W, H_SLICE);
        } else {
          ctx.fillStyle = '#172033';
          ctx.fillRect(0, curY, W, H_SLICE);
        }
        // 切片分割线
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, curY);
        ctx.lineTo(W, curY);
        ctx.stroke();

        this.drawSubtitleBar(ctx, item, 0, curY, W, H_SLICE);
      } else {
        // 全幅平铺模式
        if (img) {
          ctx.drawImage(img, 0, curY, W, H_FIRST);
        } else {
          ctx.fillStyle = '#1e293b';
          ctx.fillRect(0, curY, W, H_FIRST);
        }
        this.drawSubtitleBar(ctx, item, 0, curY + H_FIRST - 120, W, 120);
      }
    }

    // 4. Footer
    const footerY = totalHeight - H_FOOTER;
    ctx.fillStyle = '#0b0f19';
    ctx.fillRect(0, footerY, W, H_FOOTER);
    ctx.fillStyle = '#64748b';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('KRStream Hub • 多平台多屏直播与 AI 实时多语言同传 • 生成并分享', W / 2, footerY + 30);
    ctx.textAlign = 'left';

    // 导出显示
    const dataUrl = this.canvas.toDataURL('image/png');
    this.previewImg.src = dataUrl;
    this.modal.style.display = 'flex';
  }

  drawSubtitleBar(ctx, item, x, y, w, h) {
    // 阴影渐变背景
    const grad = ctx.createLinearGradient(0, y, 0, y + h);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0.2)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.85)');
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);

    // 文字绘制
    ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetX = 2;
    ctx.shadowOffsetY = 2;

    const hasZh = Boolean(item.zh);
    const hasKo = Boolean(item.ko);

    if (hasZh && hasKo) {
      // 双语：中文在上(显眼黄色/纯白大字)，韩语在下
      ctx.fillStyle = '#fef08a';
      ctx.font = 'bold 25px sans-serif';
      ctx.fillText(item.zh, x + 35, y + Math.round(h * 0.45));

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '18px sans-serif';
      ctx.fillText(item.ko, x + 35, y + Math.round(h * 0.8));
    } else {
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText(item.zh || item.ko || '', x + 35, y + Math.round(h * 0.6));
    }

    // 重置 shadow
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }

  async copyLongImage() {
    this.canvas.toBlob(async (blob) => {
      if (!blob) return;
      try {
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': blob })
        ]);
        alert('字幕长图已成功复制到剪贴板，可以直接在社交平台或聊天软件中粘贴 (Ctrl+V) 分享。');
      } catch (err) {
        alert('复制失败，请点击下载长图: ' + err.message);
      }
    }, 'image/png');
  }

  downloadLongImage() {
    this.canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const timeStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      a.href = url;
      a.download = `KRStream_字幕长图_${timeStr}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, 'image/png');
  }
}

// 主应用程序 Hub
class AppHub {
  constructor() {
    this.slotManager = new SlotManager();
    this.slotManager.app = this;
    this.followings = [];
    this.currentFilter = 'all';
    this.pollTimer = null;
    this.pinnedStreamers = new Set(JSON.parse(localStorage.getItem('krstream_pinned_streamers') || '[]'));

    this.sidebar = document.getElementById('sidebar');
    this.btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
    this.btnExpandSidebar = document.getElementById('btn-expand-sidebar');
    this.btnSyncAll = document.getElementById('btn-sync-all');
    this.customInput = document.getElementById('custom-stream-input');
    this.btnCustomPlay = document.getElementById('btn-custom-play');
    this.streamerListContainer = document.getElementById('streamer-list');
    this.btnAddWindow = document.getElementById('btn-add-window');
    this.btnClearAll = document.getElementById('btn-clear-all');

    this.initCardContextMenu();
    this.init();
  }

  promptRoomPassword(streamInfo = {}, errorMsg = '') {
    const runPrompt = () => new Promise((resolve) => {
      const modal = document.getElementById('modal-room-password');
      const targetEl = document.getElementById('room-pwd-target');
      const inputEl = document.getElementById('room-pwd-input');
      const errorEl = document.getElementById('room-pwd-error');
      const btnClose = document.getElementById('btn-close-room-pwd');
      const btnCancel = document.getElementById('btn-cancel-room-pwd');
      const btnSubmit = document.getElementById('btn-submit-room-pwd');

      if (!modal || !inputEl) {
        resolve(null);
        return;
      }

      const targetLabel = streamInfo.streamer || streamInfo.channelId || '';
      if (targetEl) {
        targetEl.textContent = targetLabel;
        targetEl.style.display = targetLabel ? 'block' : 'none';
      }

      inputEl.value = '';
      if (errorEl) {
        if (errorMsg) {
          errorEl.textContent = errorMsg;
          errorEl.style.display = 'block';
        } else {
          errorEl.textContent = '';
          errorEl.style.display = 'none';
        }
      }

      let settled = false;
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        btnSubmit?.removeEventListener('click', onSubmit);
        btnCancel?.removeEventListener('click', onCancel);
        btnClose?.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        inputEl.removeEventListener('input', onInput);
        inputEl.removeEventListener('keydown', onKeydown);
        document.removeEventListener('keydown', onDocKeydown);
        modal.style.display = 'none';
        inputEl.value = '';
        resolve(result);
      };

      const onSubmit = () => {
        const val = inputEl.value;
        if (!val) {
          if (errorEl) {
            errorEl.textContent = '请输入密码';
            errorEl.style.display = 'block';
          }
          inputEl.focus();
          return;
        }
        cleanup(val);
      };

      const onCancel = () => cleanup(null);
      const onBackdrop = (e) => {
        if (e.target === modal) cleanup(null);
      };
      const onInput = () => {
        if (errorEl && errorEl.style.display !== 'none') {
          errorEl.textContent = '';
          errorEl.style.display = 'none';
        }
      };
      const onKeydown = (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          onSubmit();
        }
      };
      const onDocKeydown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cleanup(null);
        }
      };

      btnSubmit?.addEventListener('click', onSubmit);
      btnCancel?.addEventListener('click', onCancel);
      btnClose?.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      inputEl.addEventListener('input', onInput);
      inputEl.addEventListener('keydown', onKeydown);
      document.addEventListener('keydown', onDocKeydown);

      modal.style.display = 'flex';
      setTimeout(() => inputEl.focus(), 0);
    });

    const next = (this._passwordPromptQueue || Promise.resolve()).then(runPrompt, runPrompt);
    this._passwordPromptQueue = next.catch(() => null);
    return next;
  }

  async resolveStreamWithPassword(input, options = {}, targetInfo = {}) {
    let password = typeof options.password === 'string' ? options.password : '';
    while (true) {
      const reqOptions = { ...options };
      if (password) {
        reqOptions.password = password;
      } else {
        delete reqOptions.password;
      }

      const res = await chrome.runtime.sendMessage({
        action: 'RESOLVE_STREAM',
        payload: { input, options: reqOptions }
      });

      if (res && res.success && res.data?.requiresPassword) {
        const entered = await this.promptRoomPassword(
          {
            streamer: res.data.streamer || targetInfo.streamer || targetInfo.channelId || '',
            channelId: res.data.channelId || targetInfo.channelId || '',
            title: res.data.title || targetInfo.title || ''
          },
          res.data.passwordError ? (res.data.message || '密码错误，请重新输入') : ''
        );
        if (entered === null) {
          return {
            success: false,
            cancelled: true,
            error: '已取消输入密码',
            data: res.data
          };
        }
        password = entered;
        continue;
      }

      return res;
    }
  }

  initCardContextMenu() {
    let menu = document.getElementById('card-context-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'card-context-menu';
      menu.className = 'card-context-menu';
      document.body.appendChild(menu);
    }
    this.contextMenu = menu;

    document.addEventListener('click', (e) => {
      if (this.contextMenu && !this.contextMenu.contains(e.target)) {
        this.contextMenu.classList.remove('active');
      }
    });
  }

  isPinned(item) {
    return this.pinnedStreamers.has(`${item.platform}:${item.channelId}`);
  }

  togglePin(item) {
    const key = `${item.platform}:${item.channelId}`;
    if (this.pinnedStreamers.has(key)) {
      this.pinnedStreamers.delete(key);
    } else {
      this.pinnedStreamers.add(key);
    }
    localStorage.setItem('krstream_pinned_streamers', JSON.stringify([...this.pinnedStreamers]));
    this.renderStreamerList();
  }

  getOriginalStreamUrl(item) {
    if (!item || !item.channelId) return '';
    const cleanId = String(item.channelId).trim();
    if (item.platform === 'cime') {
      return `https://ci.me/@${encodeURIComponent(cleanId.replace(/^@/, ''))}`;
    }
    if (item.platform === 'chzzk') {
      return item.isLive
        ? `https://chzzk.naver.com/live/${encodeURIComponent(cleanId)}`
        : `https://chzzk.naver.com/${encodeURIComponent(cleanId)}`;
    }
    const suffix = (item.isLive && item.broadNo) ? `/${encodeURIComponent(String(item.broadNo))}` : '';
    return `https://play.sooplive.com/${encodeURIComponent(cleanId)}${suffix}`;
  }

  showCardMenu(e, item, isDirectLinkOnly = false) {
    if (!this.contextMenu) return;
    document.getElementById('video-context-menu')?.classList.remove('active');
    const isPinned = this.isPinned(item);
    const cdns = PLATFORM_CDNS[item.platform] || [];

    let cdnHtml = '';
    if (cdns.length > 0) {
      cdnHtml = `
        <div class="menu-group-header">复制直链</div>
        ${cdns.map((c) => `
          <button class="menu-item-btn" data-action="copy-cdn" data-cdn="${c.key}">
            <span>${c.name}</span>
          </button>
        `).join('')}
      `;
    }

    let generalHtml = '';
    if (!isDirectLinkOnly) {
      const canVodBrowser = item.platform === 'soop' || item.platform === 'chzzk';
      const canArchiveDownload = item.platform === 'soop' && Boolean(item.isLive);
      generalHtml = `
        <button class="menu-item-btn" data-action="toggle-pin">
          <span>${isPinned ? '取消置顶' : '置顶'}</span>
        </button>
        <button class="menu-item-btn" data-action="play-new">
          <span>新窗口播放</span>
        </button>
        ${canVodBrowser ? `
          <button class="menu-item-btn" data-action="vod-browser">
            <span>录像与切片</span>
          </button>
        ` : ''}
        ${canArchiveDownload ? `
          <button class="menu-item-btn" data-action="archive-download">
            <span>从头下载</span>
          </button>
        ` : ''}
        <button class="menu-item-btn" data-action="open-origin">
          <span>打开原直播间</span>
        </button>
        <div class="menu-divider"></div>
      `;
    }

    this.contextMenu.innerHTML = `${generalHtml}${cdnHtml}`;

    const menuWidth = 200;
    const extraHeight = !isDirectLinkOnly
      ? (item.platform === 'soop' ? (item.isLive ? 56 : 28) : (item.platform === 'chzzk' ? 28 : 0))
      : 0;
    const menuHeight = isDirectLinkOnly ? (cdns.length * 28 + 30) : (cdns.length * 28 + 130 + extraHeight);
    const x = Math.min(window.innerWidth - menuWidth - 10, Math.max(10, e.clientX));
    const y = Math.min(window.innerHeight - menuHeight - 10, Math.max(10, e.clientY));
    this.contextMenu.style.left = `${x}px`;
    this.contextMenu.style.top = `${y}px`;
    this.contextMenu.classList.add('active');

    this.contextMenu.querySelectorAll('.menu-item-btn').forEach((btn) => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        this.contextMenu.classList.remove('active');
        const action = btn.dataset.action;
        if (action === 'toggle-pin') {
          this.togglePin(item);
        } else if (action === 'play-new') {
          const slot = this.slotManager.createSlot();
          slot.loadStream(item);
        } else if (action === 'vod-browser') {
          this.openVodBrowser(item);
        } else if (action === 'archive-download') {
          this.startSoopArchiveDownloadFromItem(item);
        } else if (action === 'open-origin') {
          const originUrl = this.getOriginalStreamUrl(item);
          if (originUrl) {
            window.open(originUrl, '_blank', 'noopener,noreferrer');
          }
        } else if (action === 'copy-cdn') {
          const cdnKey = btn.dataset.cdn;
          const cdnObj = cdns.find((c) => c.key === cdnKey);
          try {
            const resolveInput = `${item.platform === 'cime' ? 'https://ci.me/@' : item.platform === 'chzzk' ? 'https://chzzk.naver.com/live/' : 'https://play.sooplive.com/'}${item.channelId}`;
            const res = await this.resolveStreamWithPassword(
              resolveInput,
              { broadNo: item.broadNo, cdnPreference: cdnKey },
              item
            );
            if (res?.cancelled) return;
            if (res?.data?.streamUrl) {
              await navigator.clipboard.writeText(res.data.streamUrl);
              alert(`已复制 [${cdnObj?.name || cdnKey}] 直链到剪贴板！`);
            } else {
              alert('获取直链失败: ' + (res?.error || res?.data?.message || '主播可能未开播'));
            }
          } catch (err) {
            alert('解析异常: ' + err.message);
          }
        }
      });
    });
  }

  init() {
    const isStandalone = new URLSearchParams(location.search).get('standalone') === 'true' || 
                         new URLSearchParams(location.search).get('popup') === '1';
    if (isStandalone) {
      document.body.classList.add('mode-standalone');
    }

    this.bindEvents();
    this.initPreferencesModal();
    this.initDownloadManager();
    this.initMultiSyncManager();
    this.initVodBrowserModal();
    this.initVodTimelinePanel();
    this.initVodKeyboardControls();
    if (localStorage.getItem('krstream_sidebar_collapsed') === 'true') {
      this.sidebar.classList.add('collapsed');
    }
    this.rightDrawer = new RightDrawerManager(this);
    this.slotManager.restoreState();
    if (!isStandalone) {
      this.checkAccounts();
      this.loadSavedFollowings();
      this.startAutoRefresh();
    }
    this.parseUrlParams();
  }

  initDownloadManager() {
    this.downloadPanel = document.getElementById('download-panel');
    this.downloadBadge = document.getElementById('download-badge');
    this.downloadListEl = document.getElementById('dl-task-list');
    this.downloadQuickInput = document.getElementById('dl-quick-input');

    this.archiveManager = new SoopArchiveDownloadManager({
      workers: 12,
      pollIntervalMs: 10000,
      fetchCatchReplay: async (bjId, broadNo) => {
        const res = await chrome.runtime.sendMessage({
          action: 'GET_SOOP_REPLAY',
          payload: { bjId, broadNo }
        });
        if (!res || !res.success || !res.data) {
          throw new Error(res?.error || '获取 SOOP Catch 归档失败');
        }
        return res.data;
      },
      fetchBroadcastStatus: async (bjId, broadNo, roomPassword = '') => {
        const res = await chrome.runtime.sendMessage({
          action: 'RESOLVE_STREAM',
          payload: {
            input: `https://play.sooplive.com/${bjId}`,
            options: { broadNo, password: roomPassword || undefined }
          }
        });
        if (!res || !res.success || !res.data) return null;
        return {
          isLive: Boolean(res.data.isLive),
          requiresPassword: Boolean(res.data.requiresPassword),
          broadNo: res.data.bno || res.data.broadNo || ''
        };
      },
      onChange: (tasks) => this.renderDownloadTasks(tasks)
    });

    this.archiveManager.loadPersistedTasks().catch(() => {});

    const btnOpen = document.getElementById('btn-open-downloads');
    const btnClose = document.getElementById('btn-close-downloads');
    const btnStart = document.getElementById('btn-dl-quick-start');

    btnOpen?.addEventListener('click', () => {
      if (!this.downloadPanel) return;
      const isHidden = this.downloadPanel.style.display === 'none';
      if (isHidden) {
        this.closeVodTimelinePanel();
        this.closeSyncPanel();
        this.downloadPanel.style.display = 'flex';
        this.renderDownloadTasks(this.archiveManager.getTasks());
      } else {
        this.downloadPanel.style.display = 'none';
      }
    });
    btnClose?.addEventListener('click', () => {
      if (this.downloadPanel) this.downloadPanel.style.display = 'none';
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.downloadPanel && this.downloadPanel.style.display !== 'none') {
        this.downloadPanel.style.display = 'none';
      }
    });

    // Event delegation on task list so rapid progress updates never swallow button clicks.
    this.downloadListEl?.addEventListener('click', async (ev) => {
      const btn = ev.target?.closest?.('[data-dl-action]');
      if (!btn || !this.archiveManager) return;
      const action = btn.dataset.dlAction;
      const id = btn.dataset.dlId;
      if (!id) return;
      try {
        if (action === 'pause') {
          await this.archiveManager.pauseTask(id);
        } else if (action === 'finish') {
          await this.archiveManager.finishTask(id);
        } else if (action === 'resume') {
          await this.archiveManager.resumeTask(id);
        } else if (action === 'remove') {
          await this.archiveManager.removeTask(id);
        }
      } catch (err) {
        alert('操作失败: ' + (err?.message || '未知错误'));
      }
    });

    const handleQuickStart = () => {
      const val = this.downloadQuickInput?.value?.trim();
      if (!val) return;
      if (/vod\.sooplive\.(?:com|co\.kr)\/player\//i.test(val) || /chzzk\.naver\.com\/(?:video|clips)\//i.test(val)) {
        if (this.downloadQuickInput) this.downloadQuickInput.value = '';
        this.downloadVodItemDirect({ url: val });
        return;
      }
      const parsed = parseSoopTarget(val);
      if (!parsed) {
        alert('请输入有效的 SOOP 直播链接或主播 ID');
        return;
      }
      this.startSoopArchiveDownload({ bjId: parsed.bjId, broadNo: parsed.broadNo || '' });
    };
    btnStart?.addEventListener('click', handleQuickStart);
    this.downloadQuickInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleQuickStart();
    });

    window.addEventListener('beforeunload', (e) => {
      if (this.archiveManager && this.archiveManager.getActiveCount() > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  openDownloadPanel() {
    this.closeVodTimelinePanel();
    this.closeSyncPanel();
    if (this.downloadPanel) {
      this.downloadPanel.style.display = 'flex';
    }
  }

  startSoopArchiveDownloadFromSlot(slot) {
    if (!slot?.isSoopArchiveSupported?.()) return;
    const data = slot.currentStreamData;
    this.startSoopArchiveDownload({
      bjId: data.channelId,
      broadNo: data.bno || data.broadNo || '',
      streamer: data.streamer || data.channelId,
      title: data.title || '',
      password: data.password || ''
    });
  }

  startSoopArchiveDownloadFromItem(item) {
    if (!item || item.platform !== 'soop') return;
    this.startSoopArchiveDownload({
      bjId: item.channelId,
      broadNo: item.broadNo ? String(item.broadNo) : '',
      streamer: item.streamer || item.channelId,
      title: item.title || '',
      password: ''
    });
  }

  async startSoopArchiveDownload({ bjId, broadNo = '', streamer = '', title = '', password = '' }) {
    if (!this.archiveManager) return;

    // Avoid redundant Save dialog when this broadcast already has an active or resumable task.
    if (broadNo) {
      const existing = this.archiveManager.getTaskByBroadcast(bjId, broadNo);
      if (existing) {
        this.openDownloadPanel();
        if (existing.status === 'catching' || existing.status === 'tailing' || existing.status === 'reconnecting') {
          this.renderDownloadTasks(this.archiveManager.getTasks());
          return;
        }
        if ((existing.status === 'paused' || existing.status === 'error') && existing.fileHandle) {
          if (password) existing._roomPassword = password;
          try {
            await this.archiveManager.resumeTask(existing.id);
          } catch (err) {
            alert('继续下载失败: ' + (err?.message || '未知错误'));
          }
          return;
        }
      }
    }

    if (typeof window.showSaveFilePicker !== 'function') {
      alert('当前浏览器不支持 File System Access API，无法直接写入大文件');
      return;
    }

    // Must run synchronously inside user click gesture before any async IPC.
    const suggestedName = buildArchiveFilename({
      bjId,
      broadNo: broadNo || 'live',
      title: title || streamer || bjId
    });
    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: 'MP4 视频', accept: { 'video/mp4': ['.mp4'] } }]
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      alert('打开保存对话框失败: ' + (err?.message || '未知错误'));
      return;
    }

    this.openDownloadPanel();

    let resolvedBj = bjId;
    let resolvedBno = broadNo;
    let resolvedStreamer = streamer || bjId;
    let resolvedTitle = title;

    if (!resolvedBno || !resolvedTitle) {
      try {
        const res = await chrome.runtime.sendMessage({
          action: 'RESOLVE_STREAM',
          payload: {
            input: `https://play.sooplive.com/${resolvedBj}`,
            options: { broadNo: resolvedBno || undefined, password: password || undefined }
          }
        });
        if (res?.success && res.data) {
          resolvedBno = resolvedBno || String(res.data.bno || res.data.broadNo || '');
          resolvedStreamer = res.data.streamer || resolvedStreamer;
          resolvedTitle = res.data.title || resolvedTitle;
        }
      } catch (_) {}
    }

    if (!resolvedBno) {
      alert('未能获取该 SOOP 直播的场次编号，请确认主播当前正在直播');
      return;
    }

    let catchData;
    try {
      const catchRes = await chrome.runtime.sendMessage({
        action: 'GET_SOOP_REPLAY',
        payload: { bjId: resolvedBj, broadNo: resolvedBno }
      });
      if (!catchRes?.success || !catchRes.data) {
        throw new Error(catchRes?.error || '该直播暂无 Catch 归档或尚未登录 SOOP');
      }
      catchData = catchRes.data;
    } catch (err) {
      alert('无法启动从头下载: ' + (err?.message || 'Catch 归档不可用'));
      return;
    }

    try {
      if (this.downloadQuickInput) this.downloadQuickInput.value = '';
      if (Number(catchData.fileOrder) > 1) {
        const startClock = String(catchData.fileStart || '').slice(11, 19);
        this.showGlobalToast(
          startClock
            ? `直播已切至第 ${catchData.fileOrder} 段（${startClock} 起）`
            : `直播已切至第 ${catchData.fileOrder} 段`
        );
      }
      await this.archiveManager.startTask({
        bjId: resolvedBj,
        broadNo: resolvedBno,
        streamer: resolvedStreamer,
        title: resolvedTitle,
        fileHandle,
        initialCatch: catchData,
        roomPassword: password
      });
    } catch (err) {
      alert('启动下载失败: ' + (err?.message || '写入文件失败'));
    }
  }

  renderDownloadTasks(tasks = []) {
    if (this.downloadBadge) {
      const activeCount = tasks.filter((t) => t.status !== 'completed').length;
      if (activeCount > 0) {
        this.downloadBadge.textContent = String(activeCount);
        this.downloadBadge.style.display = 'inline-flex';
      } else {
        this.downloadBadge.style.display = 'none';
      }
    }

    if (!this.downloadListEl) return;
    if (!tasks.length) {
      this.downloadListEl.innerHTML = '<div class="dl-empty">暂无任务</div>';
      return;
    }

    const emptyEl = this.downloadListEl.querySelector('.dl-empty');
    if (emptyEl) emptyEl.remove();

    const statusLabels = {
      catching: '追赶中',
      tailing: '追录中',
      reconnecting: '重连中',
      paused: '已暂停',
      completed: '已完成',
      error: '失败'
    };

    const escapeHtml = (str) => String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    const existingNodes = new Map();
    this.downloadListEl.querySelectorAll('.dl-task-item[data-task-id]').forEach((el) => {
      existingNodes.set(el.dataset.taskId, el);
    });

    const activeIds = new Set(tasks.map((t) => t.id));
    for (const [id, node] of existingNodes.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        existingNodes.delete(id);
      }
    }

    tasks.forEach((task, index) => {
      const label = statusLabels[task.status] || task.status;
      const isRunning = task.status === 'catching' || task.status === 'tailing' || task.status === 'reconnecting';
      const actionMode = isRunning ? 'running' : (task.status === 'paused' || task.status === 'error') ? 'paused' : 'done';
      const durText = task.totalDuration > 0 && task.status === 'catching'
        ? `${formatArchiveDuration(task.duration)} / ${formatArchiveDuration(task.totalDuration)}`
        : formatArchiveDuration(task.duration);
      const sizeText = formatArchiveBytes(task.bytesWritten);
      const speedText = isRunning && task.speedBps > 0 ? ` · ${formatArchiveBytes(task.speedBps)}/s` : '';
      const startFo = Number(task.startFileOrder || task.fileOrder || 1);
      const startClock = String(task.startFileStart || task.fileStart || '').slice(11, 19);
      const partPrefix = (task.mode !== 'vod_clip' && startFo > 1)
        ? `P${startFo}${startClock ? `(${startClock}起)` : ''} · `
        : '';
      const metaText = task.status === 'error' && task.error
        ? `${partPrefix}${label} · ${task.error}`
        : `${partPrefix}${label} · ${durText} · ${sizeText}${speedText}`;

      let pct = 0;
      if (task.status === 'completed' || task.status === 'tailing') {
        pct = 100;
      } else if (task.totalSegments > 0) {
        pct = Math.min(100, Math.round((task.segmentCount / task.totalSegments) * 100));
      } else if (task.totalDuration > 0) {
        pct = Math.min(100, Math.round((task.duration / task.totalDuration) * 100));
      }

      const barClass = task.status === 'tailing' || task.status === 'completed'
        ? 'is-tailing'
        : task.status === 'reconnecting'
          ? 'is-reconnecting'
          : task.status === 'error'
            ? 'is-error'
            : '';

      const heading = `${task.streamer || task.bjId}${task.title ? ` · ${task.title}` : ''}`;

      let itemEl = existingNodes.get(task.id);
      if (!itemEl) {
        itemEl = document.createElement('div');
        itemEl.className = 'dl-task-item';
        itemEl.dataset.taskId = task.id;
        itemEl.innerHTML = `
          <div class="dl-task-head"></div>
          <div class="dl-task-meta"></div>
          <div class="dl-progress-track"><div class="dl-progress-fill"></div></div>
          <div class="dl-task-actions"></div>
        `;
        this.downloadListEl.appendChild(itemEl);
      }

      const headEl = itemEl.querySelector('.dl-task-head');
      if (headEl && headEl.textContent !== heading) {
        headEl.textContent = heading;
        headEl.title = heading;
      }

      const metaEl = itemEl.querySelector('.dl-task-meta');
      if (metaEl) {
        metaEl.textContent = metaText;
        metaEl.classList.toggle('is-error', task.status === 'error');
      }

      const fillEl = itemEl.querySelector('.dl-progress-fill');
      if (fillEl) {
        fillEl.style.width = `${pct}%`;
        fillEl.className = `dl-progress-fill${barClass ? ' ' + barClass : ''}`;
      }

      // Only rebuild action buttons when mode transitions so clicks on 暂停/完成保存/继续 are never interrupted.
      if (itemEl.dataset.actionMode !== actionMode) {
        itemEl.dataset.actionMode = actionMode;
        const actionsEl = itemEl.querySelector('.dl-task-actions');
        if (actionsEl) {
          const safeId = escapeHtml(task.id);
          if (actionMode === 'running') {
            actionsEl.innerHTML = `
              <button class="btn-secondary" data-dl-action="pause" data-dl-id="${safeId}">暂停</button>
              <button class="btn-primary" data-dl-action="finish" data-dl-id="${safeId}">完成保存</button>
            `;
          } else if (actionMode === 'paused') {
            actionsEl.innerHTML = `
              <button class="btn-primary" data-dl-action="resume" data-dl-id="${safeId}">继续</button>
              <button class="btn-subtle" data-dl-action="remove" data-dl-id="${safeId}">删除</button>
            `;
          } else {
            actionsEl.innerHTML = `
              <button class="btn-subtle" data-dl-action="remove" data-dl-id="${safeId}">移除</button>
            `;
          }
        }
      }

      // Maintain order without detaching existing nodes unnecessarily.
      const currentChild = this.downloadListEl.children[index];
      if (currentChild !== itemEl) {
        this.downloadListEl.insertBefore(itemEl, currentChild || null);
      }
    });
  }

  escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  initVodBrowserModal() {
    this.vodBrowserModal = document.getElementById('modal-vod-browser');
    this.vodBrowserTitle = document.getElementById('vod-browser-title');
    this.vodBrowserTabs = document.getElementById('vod-browser-tabs');
    this.vodSearchInput = document.getElementById('vod-search-input');
    this.vodBrowserList = document.getElementById('vod-browser-list');
    this.vodBrowserFooter = document.getElementById('vod-browser-footer');
    this.btnVodLoadMore = document.getElementById('btn-vod-load-more');
    this.vodBrowserState = {
      platform: 'soop',
      bjId: '',
      streamer: '',
      tab: 'review',
      keyword: '',
      page: 1,
      cursor: '',
      items: [],
      hasMore: false,
      loading: false,
      requestSeq: 0
    };

    if (!this.vodBrowserModal) return;

    document.getElementById('btn-close-vod-browser')?.addEventListener('click', () => this.closeVodBrowser());
    this.vodBrowserModal.addEventListener('click', (e) => {
      if (e.target === this.vodBrowserModal) this.closeVodBrowser();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.vodBrowserModal && this.vodBrowserModal.style.display !== 'none') {
        this.closeVodBrowser();
      }
    });

    this.vodBrowserTabs?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-vod-tab]');
      if (!btn) return;
      const nextTab = btn.dataset.vodTab;
      if (nextTab === this.vodBrowserState.tab) return;
      this.vodBrowserState.tab = nextTab;
      this.vodBrowserTabs.querySelectorAll('.vod-tab-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.vodTab === nextTab);
      });
      this.loadVodBrowserPage(false);
    });

    const triggerSearch = () => {
      this.vodBrowserState.keyword = this.vodSearchInput?.value?.trim() || '';
      this.loadVodBrowserPage(false);
    };
    document.getElementById('btn-vod-search')?.addEventListener('click', triggerSearch);
    this.vodSearchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') triggerSearch();
    });

    this.btnVodLoadMore?.addEventListener('click', () => {
      if (!this.vodBrowserState.loading && this.vodBrowserState.hasMore) {
        this.loadVodBrowserPage(true);
      }
    });

    this.vodBrowserList?.addEventListener('click', (e) => {
      const dlBtn = e.target?.closest?.('[data-vod-dl-idx]');
      if (dlBtn) {
        e.stopPropagation();
        const idx = parseInt(dlBtn.dataset.vodDlIdx, 10);
        const item = this.vodBrowserState.items[idx];
        if (item) this.downloadVodItemDirect(item);
        return;
      }
      const card = e.target?.closest?.('.vod-card');
      if (!card) return;
      const idx = parseInt(card.dataset.vodIdx, 10);
      const item = this.vodBrowserState.items[idx];
      if (item) this.playVodFromBrowser(item);
    });
  }

  openVodBrowser(item) {
    if (!this.vodBrowserModal || !item?.channelId) return;
    this.vodBrowserState.platform = item.platform === 'chzzk' ? 'chzzk' : 'soop';
    this.vodBrowserState.bjId = String(item.channelId);
    this.vodBrowserState.streamer = String(item.streamer || item.channelId);
    this.vodBrowserState.tab = 'review';
    this.vodBrowserState.keyword = '';
    this.vodBrowserState.page = 1;
    this.vodBrowserState.cursor = '';
    this.vodBrowserState.items = [];
    this.vodBrowserState.hasMore = false;

    if (this.vodBrowserTitle) {
      this.vodBrowserTitle.textContent = `${this.vodBrowserState.streamer} · 录像与切片`;
    }
    if (this.vodSearchInput) this.vodSearchInput.value = '';
    const isChzzk = this.vodBrowserState.platform === 'chzzk';
    this.vodBrowserTabs?.querySelectorAll('.vod-tab-btn').forEach((b) => {
      if (b.dataset.vodTab === 'catch') {
        b.style.display = isChzzk ? 'none' : '';
      }
      b.classList.toggle('active', b.dataset.vodTab === 'review');
    });

    this.vodBrowserModal.style.display = 'flex';
    this.loadVodBrowserPage(false);
  }

  closeVodBrowser() {
    if (this.vodBrowserModal) {
      this.vodBrowserModal.style.display = 'none';
    }
  }

  async loadVodBrowserPage(append = false) {
    const st = this.vodBrowserState;
    if (!st.bjId) return;
    const seq = ++st.requestSeq;
    st.loading = true;
    const nextPage = append ? st.page + 1 : 1;

    if (!append) {
      st.items = [];
      st.hasMore = false;
      st.cursor = '';
      if (this.vodBrowserList) {
        this.vodBrowserList.innerHTML = '<div class="vod-empty">加载中...</div>';
      }
      if (this.vodBrowserFooter) this.vodBrowserFooter.style.display = 'none';
    } else if (this.btnVodLoadMore) {
      this.btnVodLoadMore.disabled = true;
      this.btnVodLoadMore.textContent = '加载中...';
    }

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'GET_CHANNEL_VODS',
        payload: {
          platform: st.platform,
          channelId: st.bjId,
          bjId: st.bjId,
          streamer: st.streamer,
          tab: st.tab,
          keyword: st.keyword,
          page: nextPage,
          perPage: 20,
          cursor: append ? st.cursor : ''
        }
      });
      if (st.requestSeq !== seq) return;
      if (!res?.success || !res.data) {
        throw new Error(res?.error || '获取列表失败');
      }
      const incoming = Array.isArray(res.data.items) ? res.data.items : [];
      st.page = nextPage;
      st.cursor = String(res.data.nextCursor || '');
      st.items = append ? [...st.items, ...incoming] : incoming;
      st.hasMore = Boolean(res.data.hasMore);
      this.renderVodBrowserList();
    } catch (err) {
      if (st.requestSeq !== seq) return;
      if (!append && this.vodBrowserList) {
        this.vodBrowserList.innerHTML = `<div class="vod-empty">加载失败: ${this.escapeHtml(err?.message || '网络异常')}</div>`;
      } else {
        this.showGlobalToast('加载更多失败: ' + (err?.message || '网络异常'));
      }
    } finally {
      if (st.requestSeq === seq) {
        st.loading = false;
        if (this.btnVodLoadMore) {
          this.btnVodLoadMore.disabled = false;
          this.btnVodLoadMore.textContent = '加载更多';
        }
      }
    }
  }

  renderVodBrowserList() {
    if (!this.vodBrowserList) return;
    const items = this.vodBrowserState.items;
    if (!items.length) {
      this.vodBrowserList.innerHTML = '<div class="vod-empty">暂无内容</div>';
      if (this.vodBrowserFooter) this.vodBrowserFooter.style.display = 'none';
      return;
    }

    const typeLabel = (ft) => {
      const t = String(ft || '').toUpperCase();
      if (t === 'CATCH' || t === 'CATCHSTORY') return 'Catch';
      if (t === 'CLIP') return '切片';
      return '录像';
    };

    this.vodBrowserList.innerHTML = items.map((item, idx) => {
      const thumbHtml = item.thumbnail
        ? `<img src="${this.escapeHtml(item.thumbnail)}" alt="" loading="lazy" />`
        : '';
      const durText = item.durationSec > 0 ? formatVodTime(item.durationSec) : '';
      return `
        <div class="vod-card" data-vod-idx="${idx}">
          <div class="vod-thumb-wrap">
            ${thumbHtml}
            ${durText ? `<span class="vod-dur-badge">${durText}</span>` : ''}
          </div>
          <div class="vod-card-info">
            <div class="vod-card-title">${this.escapeHtml(item.title || `VOD #${item.titleNo}`)}</div>
            <div class="vod-card-meta">
              <span>${typeLabel(item.fileType)}</span>
              ${item.regDate ? `<span>${this.escapeHtml(item.regDate)}</span>` : ''}
            </div>
          </div>
          <button type="button" class="btn-secondary vod-card-dl-btn" data-vod-dl-idx="${idx}" title="一键下载">下载</button>
        </div>
      `;
    }).join('');

    if (this.vodBrowserFooter) {
      this.vodBrowserFooter.style.display = this.vodBrowserState.hasMore ? 'flex' : 'none';
    }
  }

  async downloadVodItemDirect(item) {
    if (!item?.url || !this.archiveManager) return;
    if (typeof window.showSaveFilePicker !== 'function') {
      alert('当前浏览器不支持 File System Access API，无法直接写入文件');
      return;
    }

    const platform = item.platform || (String(item.url).includes('chzzk.naver.com') ? 'chzzk' : 'soop');
    const isTs = platform === 'chzzk';
    const suggestedName = buildVodClipFilename({
      bjId: item.streamer || item.bjId || this.vodBrowserState?.streamer || platform,
      titleNo: item.titleNo || 'vod',
      title: item.title || 'video',
      ext: isTs ? 'ts' : 'mp4',
      isFull: true
    });

    // Must run synchronously inside user click gesture before async stream resolution
    let fileHandle;
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: isTs
          ? [{ description: 'TS 视频 (无损)', accept: { 'video/mp2t': ['.ts'] } }]
          : [{ description: 'MP4 视频', accept: { 'video/mp4': ['.mp4'] } }]
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      alert('打开保存对话框失败: ' + (err?.message || '未知错误'));
      return;
    }

    this.closeVodBrowser();
    this.openDownloadPanel();
    this.showGlobalToast('正在解析视频流...');

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'RESOLVE_STREAM',
        payload: { input: item.url, options: {} }
      });
      if (!res?.success || !res.data?.streamUrl) {
        throw new Error(res?.error || '无法解析视频流地址');
      }
      const d = res.data;
      const manifestUrl = d.streamUrl || d.vodParts?.[0]?.url;
      await this.archiveManager.startVodClipTask({
        titleNo: d.titleNo || item.titleNo || '',
        bjId: d.channelId || item.bjId || '',
        streamer: d.streamer || item.streamer || (isTs ? 'Chzzk' : 'SOOP'),
        title: d.title || item.title || `VOD #${d.titleNo || item.titleNo}`,
        manifestUrl,
        quality: 'best',
        startSec: 0,
        endSec: Infinity,
        isFull: true,
        fileHandle
      });
    } catch (err) {
      alert('一键下载失败: ' + (err?.message || '网络异常'));
    }
  }

  initVodKeyboardControls() {
    this.focusedSlotId = null;
    const grid = document.getElementById('viewport-grid');
    grid?.addEventListener('pointerdown', (e) => {
      const slotEl = e.target?.closest?.('.stream-slot');
      if (slotEl) {
        const id = parseInt(slotEl.dataset.slotId, 10);
        if (!isNaN(id)) this.focusedSlotId = id;
      }
    }, true);

    const getFocusedVodSlot = () => {
      const fsSlotEl = document.fullscreenElement?.closest?.('.stream-slot') ||
        (document.fullscreenElement?.classList?.contains?.('stream-slot') ? document.fullscreenElement : null);
      if (fsSlotEl) {
        const fsId = parseInt(fsSlotEl.dataset.slotId, 10);
        const fsSlot = this.slotManager?.slots?.get(fsId);
        if (fsSlot?.isVodMode) return fsSlot;
      }
      if (this.focusedSlotId != null) {
        const s = this.slotManager?.slots?.get(this.focusedSlotId);
        if (s?.isVodMode) return s;
      }
      for (const s of this.slotManager?.slots?.values() || []) {
        if (s.isVodMode) return s;
      }
      return null;
    };

    const isEditableTarget = (el) => {
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
    };

    const isAnyModalOpen = () => {
      for (const id of ['modal-vod-browser', 'modal-preferences', 'modal-room-password', 'modal-long-image']) {
        const el = document.getElementById(id);
        if (el && el.style.display !== 'none' && el.style.display !== '') return true;
      }
      return false;
    };

    const keyState = {
      rightDown: false,
      rightSlot: null,
      rightHoldTimer: null,
      fastForwardActive: false,
      leftDown: false,
      leftSlot: null,
      leftHoldTimer: null,
      rewindInterval: null,
      rewindActive: false,
      rewindTotal: 0
    };

    const releaseRight = (triggerShortTap) => {
      if (!keyState.rightDown) return;
      const slot = keyState.rightSlot;
      const wasFf = keyState.fastForwardActive;
      if (keyState.rightHoldTimer) clearTimeout(keyState.rightHoldTimer);
      keyState.rightDown = false;
      keyState.rightSlot = null;
      keyState.rightHoldTimer = null;
      keyState.fastForwardActive = false;

      if (!slot || !slot.isVodMode) return;
      if (wasFf) {
        if (slot.video) slot.video.playbackRate = slot.vodPlaybackRate || 1.0;
        slot.hideVodKeyHud();
      } else if (triggerShortTap) {
        slot.seekByVodDelta(10);
      }
    };

    const releaseLeft = (triggerShortTap) => {
      if (!keyState.leftDown) return;
      const slot = keyState.leftSlot;
      const wasRew = keyState.rewindActive;
      if (keyState.leftHoldTimer) clearTimeout(keyState.leftHoldTimer);
      if (keyState.rewindInterval) clearInterval(keyState.rewindInterval);
      keyState.leftDown = false;
      keyState.leftSlot = null;
      keyState.leftHoldTimer = null;
      keyState.rewindInterval = null;
      keyState.rewindActive = false;
      keyState.rewindTotal = 0;

      if (!slot || !slot.isVodMode) return;
      if (wasRew) {
        setTimeout(() => slot.hideVodKeyHud(), 450);
      } else if (triggerShortTap) {
        slot.seekByVodDelta(-10);
      }
    };

    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(document.activeElement) || isEditableTarget(e.target) || isAnyModalOpen()) return;
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.code !== 'Space') return;

      const slot = getFocusedVodSlot();
      if (!slot) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) slot.toggleVodPlayPause();
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.repeat || keyState.rightDown) return;
        keyState.rightDown = true;
        keyState.rightSlot = slot;
        keyState.fastForwardActive = false;
        keyState.rightHoldTimer = setTimeout(() => {
          if (!keyState.rightDown || !slot.isVodMode || !slot.video) return;
          keyState.fastForwardActive = true;
          const tempRate = (slot.vodPlaybackRate || 1.0) >= 2.0 ? 3.0 : 2.0;
          slot.video.playbackRate = tempRate;
          if (slot.video.paused) slot.video.play().catch(() => {});
          slot.showVodKeyHud(`${tempRate.toFixed(1)}x »`, { sticky: true });
        }, 280);
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.repeat || keyState.leftDown) return;
        keyState.leftDown = true;
        keyState.leftSlot = slot;
        keyState.rewindActive = false;
        keyState.rewindTotal = 0;
        keyState.leftHoldTimer = setTimeout(() => {
          if (!keyState.leftDown || !slot.isVodMode) return;
          keyState.rewindActive = true;
          const stepBack = () => {
            if (!keyState.leftDown || !slot.isVodMode) return;
            keyState.rewindTotal -= 10;
            slot.seekByVodDelta(-10, { silentHud: true });
            slot.showVodKeyHud(`${keyState.rewindTotal}s «`, { sticky: true });
          };
          stepBack();
          keyState.rewindInterval = setInterval(stepBack, 220);
        }, 280);
      }
    });

    document.addEventListener('keyup', (e) => {
      if (e.key === 'ArrowRight') releaseRight(true);
      else if (e.key === 'ArrowLeft') releaseLeft(true);
    });

    window.addEventListener('blur', () => {
      releaseRight(false);
      releaseLeft(false);
    });
  }

  async playVodFromBrowser(item) {
    this.closeVodBrowser();
    let slot = this.slotManager.findAvailableSlot();
    if (!slot) {
      slot = this.slotManager.createSlot();
    }
    slot.showLoading(`正在载入 ${item.streamer || this.vodBrowserState.streamer} 录像...`);
    try {
      const res = await chrome.runtime.sendMessage({
        action: 'RESOLVE_STREAM',
        payload: { input: item.url, options: {} }
      });
      if (res?.success && res.data?.streamUrl) {
        await slot.loadStream(res.data);
      } else {
        slot.showLoading(`解析失败: ${res?.error || '录像不可用'}`);
      }
    } catch (err) {
      slot.showLoading(`解析异常: ${err?.message || '网络错误'}`);
    }
  }

  initVodTimelinePanel() {
    this.vodTimelinePanel = document.getElementById('vod-timeline-panel');
    this.vodPanelToolbar = document.getElementById('vod-panel-toolbar');
    this.vodTimelineList = document.getElementById('vod-timeline-list');
    this.vodTimelineSlot = null;
    this.vodTimelineTab = 'timestamps';
    this.vodSubSearchKeyword = '';
    this.vodSubPage = 1;
    this.vodSubActiveIdx = -1;
    this.vodPovQuery = '';
    this.vodPovPlatform = 'auto';
    this.vodPovBusyId = '';

    if (!this.vodTimelinePanel) return;

    document.getElementById('btn-close-vod-timeline')?.addEventListener('click', () => {
      this.closeVodTimelinePanel();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.vodTimelinePanel && this.vodTimelinePanel.style.display !== 'none') {
        this.closeVodTimelinePanel();
      }
    });

    this.vodTimelinePanel.querySelector('.vod-timeline-tabs')?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-tl-tab]');
      if (!btn) return;
      this.vodTimelineTab = btn.dataset.tlTab;
      this.vodTimelinePanel.querySelectorAll('.vod-tl-tab').forEach((b) => {
        b.classList.toggle('active', b.dataset.tlTab === this.vodTimelineTab);
      });
      this.renderVodPanelToolbar();
      this.renderVodTimelineList();
    });

    this.vodTimelineList?.addEventListener('click', (e) => {
      const slot = this.vodTimelineSlot;
      if (!slot || !slot.isVodMode) return;

      const clipBtn = e.target?.closest?.('[data-tl-clip]');
      if (clipBtn) {
        e.stopPropagation();
        const sec = parseFloat(clipBtn.dataset.sec);
        if (!isNaN(sec)) {
          slot.setVodClipPoint(clipBtn.dataset.tlClip, sec);
        }
        return;
      }

      const openClipBtn = e.target?.closest?.('[data-open-clip-url]');
      if (openClipBtn) {
        e.stopPropagation();
        this.playVodFromBrowser({
          url: openClipBtn.dataset.openClipUrl,
          streamer: slot.currentStreamData?.streamer || ''
        });
        return;
      }

      const dlClipBtn = e.target?.closest?.('[data-dl-clip-url]');
      if (dlClipBtn) {
        e.stopPropagation();
        this.downloadVodItemDirect({
          url: dlClipBtn.dataset.dlClipUrl,
          title: dlClipBtn.dataset.dlClipTitle || 'clip',
          titleNo: dlClipBtn.dataset.dlClipId || 'clip',
          platform: dlClipBtn.dataset.dlClipPlatform || slot.currentStreamData?.platform || 'soop',
          streamer: slot.currentStreamData?.streamer || ''
        });
        return;
      }

      const povBtn = e.target?.closest?.('[data-pov-bj]');
      if (povBtn) {
        e.stopPropagation();
        this.openStreamerVodAtCurrentTime(slot, {
          platform: povBtn.dataset.povPlatform || 'auto',
          bjId: povBtn.dataset.povBj,
          streamerQuery: povBtn.dataset.povNick || povBtn.dataset.povBj,
          targetMode: povBtn.dataset.povMode || 'new'
        });
        return;
      }

      const pageBtn = e.target?.closest?.('[data-sub-page]');
      if (pageBtn) {
        e.stopPropagation();
        const nextP = parseInt(pageBtn.dataset.subPage, 10);
        if (!isNaN(nextP) && nextP >= 1) {
          this.vodSubPage = nextP;
          if (slot.vodCtrl) slot.vodCtrl.fullSubsAutoSync = false;
          const chk = document.getElementById('vod-sub-autosync');
          if (chk) chk.checked = false;
          this.renderVodTimelineList();
        }
        return;
      }

      const inlineBtn = e.target?.closest?.('.vod-inline-ts');
      if (inlineBtn) {
        e.stopPropagation();
        const sec = parseFloat(inlineBtn.dataset.sec);
        if (!isNaN(sec)) slot.seekToGlobalVodTime(sec);
        return;
      }

      const seekRow = e.target?.closest?.('.vod-ts-item, .vod-sub-row, .vod-clip-card');
      if (seekRow) {
        const sec = parseFloat(seekRow.dataset.sec);
        if (!isNaN(sec)) slot.seekToGlobalVodTime(sec);
      }
    });
  }

  toggleVodTimelinePanel(slot) {
    if (!this.vodTimelinePanel || !slot?.isVodMode) return;
    const isOpen = this.vodTimelinePanel.style.display !== 'none';
    if (isOpen && this.vodTimelineSlot === slot) {
      this.closeVodTimelinePanel();
      return;
    }
    if (this.downloadPanel) this.downloadPanel.style.display = 'none';
    this.closeSyncPanel();
    this.vodTimelineSlot = slot;
    this.vodSubActiveIdx = -1;
    this.vodSubPage = 1;
    this.vodTimelinePanel.style.display = 'flex';
    this.renderVodTimelinePanel();
  }

  closeVodTimelinePanel() {
    if (this.vodTimelinePanel) {
      this.vodTimelinePanel.style.display = 'none';
    }
    this.vodTimelineSlot = null;
  }

  closeVodTimelineIfSlot(slot) {
    if (this.vodTimelineSlot === slot) {
      this.closeVodTimelinePanel();
    }
  }

  refreshVodTimelineIfSlot(slot) {
    if (this.vodTimelineSlot === slot && this.vodTimelinePanel && this.vodTimelinePanel.style.display !== 'none') {
      this.renderVodTimelinePanel();
    }
  }

  renderVodTimelinePanel() {
    const slot = this.vodTimelineSlot;
    const isChzzk = slot?.currentStreamData?.platform === 'chzzk';
    const subTabBtn = this.vodTimelinePanel?.querySelector('[data-tl-tab="subtitles"]');
    if (subTabBtn) {
      subTabBtn.style.display = isChzzk ? 'none' : '';
    }
    if (isChzzk && this.vodTimelineTab === 'subtitles') {
      this.vodTimelineTab = 'timestamps';
      this.vodTimelinePanel?.querySelectorAll('.vod-tl-tab').forEach((b) => {
        b.classList.toggle('active', b.dataset.tlTab === 'timestamps');
      });
    }
    this.renderVodPanelToolbar();
    this.renderVodTimelineList();
  }

  getFilteredVodSubtitles(slot) {
    const ctrl = slot?.vodCtrl;
    if (!ctrl) return [];
    const lang = ctrl.fullSubsLang;
    const raw = ctrl.fullSubsByLang.get(lang) || [];
    const kw = (this.vodSubSearchKeyword || '').trim().toLowerCase();
    const cache = this._vodSubFilterCache;
    if (cache && cache.slot === slot && cache.lang === lang && cache.kw === kw && cache.rawRef === raw) {
      return cache.list;
    }
    const list = kw ? raw.filter((s) => String(s.msg || '').toLowerCase().includes(kw)) : raw;
    this._vodSubFilterCache = { slot, lang, kw, rawRef: raw, list };
    return list;
  }

  renderVodPanelToolbar() {
    if (!this.vodPanelToolbar) return;
    const slot = this.vodTimelineSlot;
    if (!slot || !slot.isVodMode) {
      this.vodPanelToolbar.style.display = 'none';
      this.vodPanelToolbar.innerHTML = '';
      return;
    }

    const tab = this.vodTimelineTab;
    if (tab === 'timestamps' || tab === 'comments') {
      this.vodPanelToolbar.style.display = 'none';
      this.vodPanelToolbar.innerHTML = '';
      return;
    }

    this.vodPanelToolbar.style.display = 'flex';

    if (tab === 'subtitles') {
      const ctrl = slot.vodCtrl;
      const curLang = ctrl?.fullSubsLang || 'zh_CN';
      const hasList = (ctrl?.fullSubsByLang?.get(curLang) || []).length > 0;
      const langs = [
        { code: 'zh_CN', label: '简体中文' },
        { code: 'ko_KR', label: '한국어' },
        { code: 'zh_TW', label: '繁體中文' },
        { code: 'en_US', label: 'English' },
        { code: 'ja_JP', label: '日本語' },
        { code: 'th_TH', label: 'ภาษาไทย' }
      ];
      const statusText = ctrl?.isFetchingFullSubs
        ? ctrl.fullSubsProgressText
        : (hasList ? `共 ${ctrl.fullSubsByLang.get(curLang).length} 条` : (ctrl?.fullSubsProgressText || ''));

      this.vodPanelToolbar.innerHTML = `
        <div class="vod-tb-row">
          <select id="vod-sub-lang">
            ${langs.map((l) => `<option value="${l.code}"${l.code === curLang ? ' selected' : ''}>${l.label}</option>`).join('')}
          </select>
          <button type="button" class="btn-primary" id="btn-vod-sub-fetch"${ctrl?.isFetchingFullSubs ? ' disabled' : ''}>拉取全量</button>
          <button type="button" class="btn-secondary" id="btn-vod-sub-srt"${hasList ? '' : ' disabled'}>导出 SRT</button>
        </div>
        <div class="vod-tb-row">
          <input type="text" id="vod-sub-search" placeholder="搜索字幕..." value="${this.escapeHtml(this.vodSubSearchKeyword)}" spellcheck="false" autocomplete="off" />
          <label class="sync-switch-item">
            <span>自动跟随</span>
            <span class="bili-switch">
              <input type="checkbox" id="vod-sub-autosync"${ctrl?.fullSubsAutoSync !== false ? ' checked' : ''}>
              <span class="bili-switch-slider"></span>
            </span>
          </label>
        </div>
        ${statusText ? `<div class="vod-tb-meta"><span id="vod-sub-status">${this.escapeHtml(statusText)}</span></div>` : ''}
      `;

      document.getElementById('vod-sub-lang')?.addEventListener('change', (e) => {
        if (slot.vodCtrl) slot.vodCtrl.fullSubsLang = e.target.value;
        this.vodSubPage = 1;
        this.vodSubActiveIdx = -1;
        this.renderVodTimelinePanel();
      });
      document.getElementById('btn-vod-sub-fetch')?.addEventListener('click', () => {
        const lang = document.getElementById('vod-sub-lang')?.value || 'zh_CN';
        slot.vodCtrl?.fetchFullSubtitles(lang, () => {
          if (this.vodTimelineSlot === slot && this.vodTimelineTab === 'subtitles') {
            const stEl = document.getElementById('vod-sub-status');
            if (stEl && slot.vodCtrl.isFetchingFullSubs) {
              stEl.textContent = slot.vodCtrl.fullSubsProgressText;
            } else {
              this.renderVodTimelinePanel();
            }
          }
        });
      });
      document.getElementById('btn-vod-sub-srt')?.addEventListener('click', () => {
        slot.vodCtrl?.downloadFullSubtitlesSrt(slot.vodCtrl.fullSubsLang);
      });
      document.getElementById('vod-sub-search')?.addEventListener('input', (e) => {
        this.vodSubSearchKeyword = e.target.value || '';
        this.vodSubPage = 1;
        this.vodSubActiveIdx = -1;
        this.renderVodTimelineList();
      });
      document.getElementById('vod-sub-autosync')?.addEventListener('change', (e) => {
        if (slot.vodCtrl) slot.vodCtrl.fullSubsAutoSync = e.target.checked;
      });
      return;
    }

    if (tab === 'clips') {
      const ctrl = slot.vodCtrl;
      const count = ctrl?.clipMapItems?.length || 0;
      this.vodPanelToolbar.innerHTML = `
        <div class="vod-tb-row">
          <button type="button" class="btn-primary" id="btn-vod-scan-clips"${ctrl?.isScanningClips ? ' disabled' : ''}>${ctrl?.isScanningClips ? '扫描中...' : '扫描切片'}</button>
          <span class="vod-tb-meta" style="margin-left:auto;">${ctrl?.clipMapLoaded ? `共 ${count} 条` : ''}</span>
        </div>
      `;
      document.getElementById('btn-vod-scan-clips')?.addEventListener('click', () => {
        slot.vodCtrl?.scanClipMap(() => {
          if (this.vodTimelineSlot === slot && this.vodTimelineTab === 'clips') {
            this.renderVodTimelinePanel();
          }
        });
      });
      return;
    }

    if (tab === 'pov') {
      const epochMs = slot.vodCtrl?.getActiveWallClockMs();
      const timeStr = Number.isFinite(epochMs) ? formatShortWallClockTime(epochMs) : '--';
      const defaultTimeInput = Number.isFinite(epochMs)
        ? `${String(new Date(epochMs).getHours()).padStart(2, '0')}:${String(new Date(epochMs).getMinutes()).padStart(2, '0')}:${String(new Date(epochMs).getSeconds()).padStart(2, '0')}`
        : '';
      const curPlat = this.vodPovPlatform || 'auto';

      this.vodPanelToolbar.innerHTML = `
        <div class="vod-tb-meta">
          <span id="vod-pov-clock">当前时刻：${this.escapeHtml(timeStr)}</span>
          <button type="button" class="btn-secondary vod-tb-btn-xs" id="btn-vod-sync-all"${Number.isFinite(epochMs) ? '' : ' disabled'}>同步所有窗口</button>
        </div>
        <div class="vod-tb-row">
          <input type="time" step="1" class="vod-tb-time-input" id="vod-manual-time" value="${defaultTimeInput}" />
          <button type="button" class="btn-secondary" id="btn-vod-manual-jump"${Number.isFinite(epochMs) ? '' : ' disabled'}>跳转</button>
          <div class="vod-sync-fine-group">
            <button type="button" class="vod-clip-btn-sm" data-vod-nudge="-0.1">-0.1</button>
            <button type="button" class="vod-clip-btn-sm" data-vod-nudge="-0.05">-0.05</button>
            <button type="button" class="vod-clip-btn-sm" data-vod-nudge="0.05">+0.05</button>
            <button type="button" class="vod-clip-btn-sm" data-vod-nudge="0.1">+0.1</button>
          </div>
        </div>
        <div class="vod-tb-row">
          <select id="vod-pov-platform" class="vod-pov-plat-select">
            <option value="auto"${curPlat === 'auto' ? ' selected' : ''}>自动</option>
            <option value="chzzk"${curPlat === 'chzzk' ? ' selected' : ''}>Chzzk</option>
            <option value="soop"${curPlat === 'soop' ? ' selected' : ''}>SOOP</option>
          </select>
          <input type="text" id="vod-pov-input" placeholder="输入主播名称或 ID" value="${this.escapeHtml(this.vodPovQuery)}" spellcheck="false" autocomplete="off" />
          <button type="button" class="btn-primary" id="btn-vod-pov-find">查找</button>
        </div>
      `;

      document.getElementById('btn-vod-sync-all')?.addEventListener('click', () => {
        this.syncAllVodSlotsToSlot(slot);
      });
      document.getElementById('btn-vod-manual-jump')?.addEventListener('click', () => {
        const val = document.getElementById('vod-manual-time')?.value || '';
        this.jumpSlotToWallClockInput(slot, val);
      });
      this.vodPanelToolbar.querySelectorAll('[data-vod-nudge]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const delta = parseFloat(btn.dataset.vodNudge);
          if (!isNaN(delta) && slot.video) {
            const maxT = Number.isFinite(slot.video.duration) && slot.video.duration > 0
              ? Math.max(0, slot.video.duration - 0.1)
              : Infinity;
            slot.video.currentTime = Math.min(maxT, Math.max(0, (slot.video.currentTime || 0) + delta));
            slot.updateVodProgressUI();
            slot.vodCtrl?.tick();
          }
        });
      });
      document.getElementById('vod-pov-platform')?.addEventListener('change', (e) => {
        this.vodPovPlatform = e.target.value || 'auto';
      });
      const runFind = () => {
        const q = document.getElementById('vod-pov-input')?.value?.trim() || '';
        const plat = document.getElementById('vod-pov-platform')?.value || 'auto';
        this.vodPovQuery = q;
        this.vodPovPlatform = plat;
        if (!q) return;
        this.openStreamerVodAtCurrentTime(slot, { platform: plat, streamerQuery: q, targetMode: 'new' });
      };
      document.getElementById('btn-vod-pov-find')?.addEventListener('click', runFind);
      document.getElementById('vod-pov-input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') runFind();
      });
    }
  }

  renderVodTimelineList() {
    if (!this.vodTimelineList) return;
    const slot = this.vodTimelineSlot;
    if (!slot || !slot.isVodMode) {
      this.vodTimelineList.innerHTML = '<div class="vod-empty">暂无时间戳</div>';
      return;
    }

    if (this.vodTimelineTab === 'timestamps') {
      if (!slot.vodCommentsLoaded) {
        this.vodTimelineList.innerHTML = '<div class="vod-empty">加载中...</div>';
        return;
      }
      const list = slot.vodTimestamps || [];
      if (!list.length) {
        this.vodTimelineList.innerHTML = '<div class="vod-empty">暂无时间戳</div>';
        return;
      }
      this.vodTimelineList.innerHTML = list.map((item) => `
        <div class="vod-ts-item" data-sec="${item.seconds}">
          <span class="vod-ts-time">${this.escapeHtml(item.timeText)}</span>
          <span class="vod-ts-label">${this.escapeHtml(item.label)}</span>
          <span class="vod-ts-clip-btns">
            <button type="button" class="vod-clip-btn-sm" data-tl-clip="start" data-sec="${item.seconds}">起点</button>
            <button type="button" class="vod-clip-btn-sm" data-tl-clip="end" data-sec="${item.seconds}">终点</button>
          </span>
        </div>
      `).join('');
      return;
    }

    if (this.vodTimelineTab === 'subtitles') {
      const list = this.getFilteredVodSubtitles(slot);
      if (!list.length) {
        const msg = this.vodSubSearchKeyword.trim() ? '未找到匹配内容' : '暂无字幕';
        this.vodTimelineList.innerHTML = `<div class="vod-empty">${msg}</div>`;
        return;
      }
      const pageSize = 200;
      const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
      this.vodSubPage = Math.max(1, Math.min(totalPages, this.vodSubPage));
      const startIdx = (this.vodSubPage - 1) * pageSize;
      const pageItems = list.slice(startIdx, startIdx + pageSize);

      const rowsHtml = pageItems.map((s, idx) => {
        const absIdx = startIdx + idx;
        const activeCls = absIdx === this.vodSubActiveIdx ? ' active' : '';
        return `
          <div class="vod-sub-row${activeCls}" data-sub-idx="${absIdx}" data-sec="${s.absolutePos}">
            <span class="vod-ts-time">${formatVodTime(s.absolutePos)}</span>
            <span class="vod-ts-label">${this.escapeHtml(s.msg || '')}</span>
          </div>
        `;
      }).join('');

      const pagerHtml = totalPages > 1 ? `
        <div class="vod-sub-pager">
          <button type="button" class="vod-clip-btn-sm" data-sub-page="${this.vodSubPage - 1}"${this.vodSubPage <= 1 ? ' disabled' : ''}>上一页</button>
          <span>${this.vodSubPage} / ${totalPages}</span>
          <button type="button" class="vod-clip-btn-sm" data-sub-page="${this.vodSubPage + 1}"${this.vodSubPage >= totalPages ? ' disabled' : ''}>下一页</button>
        </div>
      ` : '';
      this.vodTimelineList.innerHTML = rowsHtml + pagerHtml;
      return;
    }

    if (this.vodTimelineTab === 'clips') {
      const ctrl = slot.vodCtrl;
      if (ctrl?.isScanningClips) {
        this.vodTimelineList.innerHTML = '<div class="vod-empty">扫描中...</div>';
        return;
      }
      const items = ctrl?.clipMapItems || [];
      if (!items.length) {
        this.vodTimelineList.innerHTML = '<div class="vod-empty">暂无关联切片</div>';
        return;
      }
      const clipPlatform = slot.currentStreamData?.platform || 'soop';
      this.vodTimelineList.innerHTML = items.map((it) => `
        <div class="vod-clip-card" data-sec="${it.seconds}">
          <span class="vod-ts-time">${formatVodTime(it.seconds)}</span>
          <span class="vod-clip-kind${it.kind === 'CATCH' ? ' is-catch' : ''}">${it.kind === 'CATCH' ? 'Catch' : '切片'}</span>
          <span class="vod-ts-label">${this.escapeHtml(it.title || '')}</span>
          <span class="vod-ts-clip-btns">
            <button type="button" class="vod-clip-btn-sm" data-open-clip-url="${this.escapeHtml(it.url)}">打开</button>
            <button type="button" class="vod-clip-btn-sm" data-dl-clip-url="${this.escapeHtml(it.url)}" data-dl-clip-title="${this.escapeHtml(it.title || 'clip')}" data-dl-clip-id="${this.escapeHtml(it.titleNo || 'clip')}" data-dl-clip-platform="${clipPlatform}">下载</button>
          </span>
        </div>
      `).join('');
      return;
    }

    if (this.vodTimelineTab === 'pov') {
      const curBj = String(slot.currentStreamData?.channelId || '').toLowerCase();
      const curPlat = String(slot.currentStreamData?.platform || 'soop').toLowerCase();
      const povFollows = (this.followings || []).filter(
        (f) => f && (f.platform === 'soop' || f.platform === 'chzzk') && f.channelId &&
          !(String(f.platform).toLowerCase() === curPlat && String(f.channelId).toLowerCase() === curBj)
      );
      if (!povFollows.length) {
        this.vodTimelineList.innerHTML = '<div class="vod-empty">暂无已关注的 SOOP / Chzzk 主播</div>';
        return;
      }
      this.vodTimelineList.innerHTML = povFollows.map((f) => {
        const plat = String(f.platform || 'soop').toLowerCase();
        const busy = this.vodPovBusyId === `${plat}:${f.channelId}`;
        const safeId = this.escapeHtml(f.channelId);
        const safeNick = this.escapeHtml(f.streamer || f.channelId);
        const platLabel = plat === 'chzzk' ? 'CHZZK' : 'SOOP';
        return `
          <div class="vod-pov-row">
            <span class="vod-pov-plat is-${plat}">${platLabel}</span>
            <span class="vod-pov-name" title="${safeNick}">${safeNick}</span>
            <span class="vod-pov-actions">
              <button type="button" class="btn-secondary" data-pov-platform="${plat}" data-pov-bj="${safeId}" data-pov-nick="${safeNick}" data-pov-mode="new"${busy ? ' disabled' : ''}>${busy ? '查找中...' : '新窗口'}</button>
              <button type="button" class="btn-subtle" data-pov-platform="${plat}" data-pov-bj="${safeId}" data-pov-nick="${safeNick}" data-pov-mode="current"${busy ? ' disabled' : ''}>当前窗口</button>
            </span>
          </div>
        `;
      }).join('');
      return;
    }

    // Comments tab
    if (!slot.vodCommentsLoaded) {
      this.vodTimelineList.innerHTML = '<div class="vod-empty">加载中...</div>';
      return;
    }
    const comments = slot.vodComments || [];
    if (!comments.length) {
      this.vodTimelineList.innerHTML = '<div class="vod-empty">暂无评论</div>';
      return;
    }

    const linkifyTimestamps = (text) => {
      const escaped = this.escapeHtml(text);
      return escaped.replace(/(^|[\s[\]("'`•▷▶\-–—~·ㄴ])(\d{1,2}:\d{2}(?::\d{2})?)(?=$|[\s[\])"'`,.!?:;~·\-–—/]|[^\d:])/g, (m, prefix, token) => {
        const sec = parseTimeInput(token);
        if (sec === null) return m;
        return `${prefix}<button type="button" class="vod-inline-ts" data-sec="${sec}">${token}</button>`;
      });
    };

    const flat = [];
    for (const c of comments) {
      flat.push(c);
      if (Array.isArray(c.replies)) {
        for (const r of c.replies) {
          flat.push({ ...r, author: `↳ ${r.author}` });
        }
      }
    }

    this.vodTimelineList.innerHTML = flat.map((c) => `
      <div class="vod-comment-item">
        <div class="vod-comment-head">
          <span class="vod-comment-author">${this.escapeHtml(c.author || '')}</span>
          <span class="vod-comment-date">${this.escapeHtml(String(c.regDate || '').slice(0, 16))}</span>
        </div>
        <div class="vod-comment-body">${linkifyTimestamps(c.comment || '')}</div>
      </div>
    `).join('');
  }

  onVodPlaybackTick(slot, globalSec) {
    if (this.vodTimelineSlot !== slot || !this.vodTimelinePanel || this.vodTimelinePanel.style.display === 'none') {
      return;
    }
    if (this.vodTimelineTab === 'pov') {
      const clockEl = document.getElementById('vod-pov-clock');
      const epochMs = slot.vodCtrl?.getActiveWallClockMs();
      if (clockEl && Number.isFinite(epochMs)) {
        const txt = `当前时刻：${formatShortWallClockTime(epochMs)}`;
        if (clockEl.textContent !== txt) clockEl.textContent = txt;
      }
      return;
    }
    if (this.vodTimelineTab !== 'subtitles' || !slot.vodCtrl?.fullSubsAutoSync) return;

    const list = this.getFilteredVodSubtitles(slot);
    if (!list.length) return;
    let found = -1;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].absolutePos <= globalSec) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0 || found === this.vodSubActiveIdx) return;
    this.vodSubActiveIdx = found;

    const pageSize = 200;
    const targetPage = Math.floor(found / pageSize) + 1;
    if (targetPage !== this.vodSubPage) {
      this.vodSubPage = targetPage;
      this.renderVodTimelineList();
    } else {
      this.vodTimelineList?.querySelectorAll('.vod-sub-row.active').forEach((el) => el.classList.remove('active'));
      const row = this.vodTimelineList?.querySelector(`.vod-sub-row[data-sub-idx="${found}"]`);
      if (row) {
        row.classList.add('active');
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }
  }

  syncAllVodSlotsToSlot(sourceSlot) {
    const targetEpochMs = sourceSlot?.vodCtrl?.getActiveWallClockMs();
    if (!Number.isFinite(targetEpochMs)) {
      this.showGlobalToast('当前录播缺少真实时间信息');
      return;
    }
    const others = Array.from(this.slotManager.slots.values()).filter(
      (s) => s !== sourceSlot && s.isVodMode && s.vodParts?.length > 0
    );
    if (!others.length) {
      this.showGlobalToast('没有其他可同步的录播窗口');
      return;
    }
    let synced = 0;
    let outOfRange = 0;
    for (const other of others) {
      const pos = findVodPositionForEpochMs(other.vodParts, targetEpochMs);
      if (pos.matched) {
        other.seekToGlobalVodTime(pos.globalSeconds);
        synced += 1;
      } else {
        outOfRange += 1;
      }
    }
    if (synced > 0) {
      this.showGlobalToast(
        outOfRange > 0
          ? `已同步 ${synced} 个录播窗口（${outOfRange} 个不在该时段）`
          : `已同步 ${synced} 个录播窗口`
      );
    } else {
      this.showGlobalToast('其他录播窗口均不在该时间段内');
    }
  }

  jumpSlotToWallClockInput(slot, timeVal) {
    if (!slot?.isVodMode || !timeVal) return;
    const startMs = computeVodWallClockMs(slot.vodParts, 0, 0);
    if (!Number.isFinite(startMs)) {
      this.showGlobalToast('当前录播缺少真实时间信息');
      return;
    }
    const parts = String(timeVal).split(':').map((n) => parseInt(n, 10));
    if (parts.length < 2 || parts.some((n) => isNaN(n))) return;
    const [h, m, s = 0] = parts;
    const targetDate = new Date(startMs);
    targetDate.setHours(h, m, s, 0);
    if (targetDate.getTime() < startMs - 5000) {
      targetDate.setDate(targetDate.getDate() + 1);
    }
    const pos = findVodPositionForEpochMs(slot.vodParts, targetDate.getTime());
    if (!pos.matched) {
      this.showGlobalToast('输入时刻超出当前录播时间范围');
      return;
    }
    slot.seekToGlobalVodTime(pos.globalSeconds);
  }

  async openStreamerVodAtCurrentTime(sourceSlot, { platform = 'auto', bjId = '', streamerQuery = '', targetMode = 'new' } = {}) {
    const epochMs = sourceSlot?.vodCtrl?.getActiveWallClockMs();
    if (!Number.isFinite(epochMs)) {
      this.showGlobalToast('当前录播缺少真实时间信息');
      return;
    }
    const reqPlatform = String(platform || 'auto').toLowerCase();
    this.vodPovBusyId = `${reqPlatform}:${bjId || streamerQuery}`;
    if (this.vodTimelineTab === 'pov') this.renderVodTimelineList();

    try {
      const res = await chrome.runtime.sendMessage({
        action: 'FIND_VOD_BY_TIME',
        payload: {
          platform: reqPlatform,
          bjId,
          channelId: bjId,
          streamerQuery,
          targetEpochMs: epochMs
        }
      });
      if (!res?.success || !res.data?.found) {
        this.showGlobalToast(res?.data?.reason || '暂无同时间段录播');
        return;
      }
      const match = res.data;
      const targetSlot = targetMode === 'current'
        ? sourceSlot
        : (this.slotManager.findAvailableSlot() || this.slotManager.createSlot());
      targetSlot.showLoading(`正在载入 ${match.streamer} 同时间段录播...`);
      const resolved = await chrome.runtime.sendMessage({
        action: 'RESOLVE_STREAM',
        payload: {
          input: match.url,
          options: {
            seekSeconds: match.platform === 'chzzk' ? match.seekSeconds : match.globalSeconds,
            preferredPartIndex: match.partIndex,
            preferredLocalSeek: match.seekSeconds
          }
        }
      });
      if (resolved?.success && resolved.data?.streamUrl) {
        await targetSlot.loadStream({
          ...resolved.data,
          seekSeconds: match.globalSeconds,
          preferredPartIndex: match.partIndex,
          preferredLocalSeek: match.seekSeconds
        });
      } else {
        targetSlot.showLoading(`载入失败: ${resolved?.error || '录播不可访问'}`);
      }
    } catch (err) {
      this.showGlobalToast('查找失败: ' + (err?.message || '网络异常'));
    } finally {
      this.vodPovBusyId = '';
      if (this.vodTimelineSlot === sourceSlot && this.vodTimelineTab === 'pov') {
        this.renderVodTimelineList();
      }
    }
  }

  initMultiSyncManager() {
    this.syncPanel = document.getElementById('sync-panel');
    this.syncActiveDot = document.getElementById('sync-active-dot');
    this.btnSyncAlign = document.getElementById('btn-sync-align');
    this.btnSyncReset = document.getElementById('btn-sync-reset');
    this.chkSyncPhaseLock = document.getElementById('sync-phase-lock');
    this.chkSyncSmartMic = document.getElementById('sync-smart-mic');
    this.syncSmartOpts = document.getElementById('sync-smart-mic-opts');
    this.syncSensitivity = document.getElementById('sync-sensitivity');
    this.syncQuietGroup = document.getElementById('sync-quiet-group');
    this.syncSlotList = document.getElementById('sync-slot-list');

    this.multiSyncManager = new MultiSyncManager({
      slotManager: this.slotManager,
      onChange: (snap) => this.renderSyncPanel(snap)
    });

    const btnOpen = document.getElementById('btn-open-sync');
    const btnClose = document.getElementById('btn-close-sync');

    btnOpen?.addEventListener('click', () => {
      if (!this.syncPanel) return;
      const isHidden = this.syncPanel.style.display === 'none';
      if (isHidden) {
        this.closeVodTimelinePanel();
        if (this.downloadPanel) this.downloadPanel.style.display = 'none';
        this.syncPanel.style.display = 'flex';
        this.multiSyncManager.attachAllActiveSlots();
        this.renderSyncPanel(this.multiSyncManager.getSnapshot());
      } else {
        this.closeSyncPanel();
      }
    });

    btnClose?.addEventListener('click', () => this.closeSyncPanel());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.syncPanel && this.syncPanel.style.display !== 'none') {
        this.closeSyncPanel();
      }
    });

    this.btnSyncAlign?.addEventListener('click', async () => {
      const res = await this.multiSyncManager.alignAll();
      if (res?.error) {
        this.showGlobalToast(res.error);
      } else if (res?.alignedCount > 0) {
        const total = res.totalParticipants || res.alignedCount;
        this.showGlobalToast(
          res.alignedCount < total
            ? `已对齐 ${res.alignedCount}/${total} 个窗口`
            : `已对齐 ${res.alignedCount} 个窗口`
        );
      }
    });

    this.btnSyncReset?.addEventListener('click', () => {
      this.multiSyncManager.resetAll();
    });

    this.chkSyncPhaseLock?.addEventListener('change', (e) => {
      this.multiSyncManager.setPhaseLock(e.target.checked);
    });

    this.chkSyncSmartMic?.addEventListener('change', (e) => {
      this.multiSyncManager.setSmartMic(e.target.checked);
    });

    this.syncSensitivity?.addEventListener('input', (e) => {
      this.multiSyncManager.setSensitivity(e.target.value);
    });

    this.syncQuietGroup?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-quiet]');
      if (!btn) return;
      this.multiSyncManager.setQuietLevel(parseFloat(btn.dataset.quiet));
    });

    // Event delegation so live voice-dot updates never disturb open role <select>
    this.syncSlotList?.addEventListener('change', (e) => {
      const sel = e.target?.closest?.('.sync-role-select');
      if (!sel) return;
      const slotId = parseInt(sel.dataset.slotId, 10);
      if (!isNaN(slotId)) {
        this.multiSyncManager.setSlotRole(slotId, sel.value);
      }
    });

    this.syncSlotList?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('.sync-nudge-btn');
      if (!btn || btn.disabled) return;
      const slotId = parseInt(btn.dataset.slotId, 10);
      const deltaMs = parseInt(btn.dataset.nudgeMs, 10);
      if (!isNaN(slotId) && !isNaN(deltaMs)) {
        this.multiSyncManager.nudgeSlot(slotId, deltaMs);
      }
    });
  }

  closeSyncPanel() {
    if (this.syncPanel) {
      this.syncPanel.style.display = 'none';
    }
  }

  formatSyncOffset(row, hasSynced) {
    if (row.role === 'ignore') return '--';
    if (hasSynced && row.role !== 'master' && !row.locked) return '未匹配';
    const d = Number(row.appliedDelaySec) || 0;
    if (row.role === 'master' && Math.abs(d) < 0.005) return '基准';
    if (!hasSynced && Math.abs(d) < 0.005) return '0ms';
    if (Math.abs(d) < 0.005) return '0ms';
    // Positive appliedDelaySec means delayed backward in time => displayed with '-'
    const signedSec = -d;
    if (Math.abs(signedSec) < 1) {
      const ms = Math.round(signedSec * 1000);
      return `${ms > 0 ? '+' : ''}${ms}ms`;
    }
    return `${signedSec > 0 ? '+' : ''}${signedSec.toFixed(2)}s`;
  }

  renderSyncPanel(snap) {
    if (!snap) return;

    if (this.syncActiveDot) {
      this.syncActiveDot.style.display = snap.active ? 'inline-block' : 'none';
    }
    if (this.btnSyncAlign) {
      this.btnSyncAlign.disabled = Boolean(snap.isAligning) || snap.rows.length < 2;
      this.btnSyncAlign.textContent = snap.isAligning ? '测算中...' : '一键对齐';
    }
    if (this.chkSyncPhaseLock) {
      this.chkSyncPhaseLock.checked = Boolean(snap.phaseLockEnabled);
    }
    if (this.chkSyncSmartMic) {
      this.chkSyncSmartMic.checked = Boolean(snap.smartMicEnabled);
    }
    if (this.syncSmartOpts) {
      this.syncSmartOpts.style.display = snap.smartMicEnabled ? 'flex' : 'none';
    }
    if (this.syncSensitivity && document.activeElement !== this.syncSensitivity) {
      this.syncSensitivity.value = String(snap.sensitivity);
    }
    if (this.syncQuietGroup) {
      this.syncQuietGroup.querySelectorAll('.sync-quiet-btn').forEach((b) => {
        b.classList.toggle('active', Math.abs(parseFloat(b.dataset.quiet) - snap.quietLevel) < 0.01);
      });
    }

    if (!this.syncSlotList) return;
    if (snap.rows.length < 2) {
      this.syncSlotList.innerHTML = '<div class="sync-empty">需至少打开 2 个窗口</div>';
      return;
    }

    const emptyEl = this.syncSlotList.querySelector('.sync-empty');
    if (emptyEl) emptyEl.remove();

    const existing = new Map();
    this.syncSlotList.querySelectorAll('.sync-slot-row[data-sync-slot-id]').forEach((el) => {
      existing.set(parseInt(el.dataset.syncSlotId, 10), el);
    });

    const activeIds = new Set(snap.rows.map((r) => r.slotId));
    for (const [id, node] of existing.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        existing.delete(id);
      }
    }

    snap.rows.forEach((row, index) => {
      let rowEl = existing.get(row.slotId);
      if (!rowEl) {
        rowEl = document.createElement('div');
        rowEl.className = 'sync-slot-row';
        rowEl.dataset.syncSlotId = String(row.slotId);
        rowEl.innerHTML = `
          <span class="sync-voice-dot"></span>
          <span class="sync-slot-name"></span>
          <select class="sync-role-select" data-slot-id="${row.slotId}">
            <option value="master">主声源</option>
            <option value="unique">独麦</option>
            <option value="mute">静音</option>
            <option value="ignore">忽略</option>
          </select>
          <span class="sync-offset-text"></span>
          <span class="sync-nudge-group">
            <button type="button" class="sync-nudge-btn" data-slot-id="${row.slotId}" data-nudge-ms="-50" title="-50ms">-</button>
            <button type="button" class="sync-nudge-btn" data-slot-id="${row.slotId}" data-nudge-ms="50" title="+50ms">+</button>
          </span>
        `;
        this.syncSlotList.appendChild(rowEl);
      }

      const dotEl = rowEl.querySelector('.sync-voice-dot');
      if (dotEl) {
        const isLit = row.role === 'master' || (snap.smartMicEnabled && row.role === 'unique' && row.speaking);
        dotEl.classList.toggle('speaking', Boolean(isLit));
      }

      const nameEl = rowEl.querySelector('.sync-slot-name');
      const label = `#${row.slotId} ${row.streamer}`;
      if (nameEl && nameEl.textContent !== label) {
        nameEl.textContent = label;
        nameEl.title = label;
      }

      const selEl = rowEl.querySelector('.sync-role-select');
      if (selEl && document.activeElement !== selEl && selEl.value !== row.role) {
        selEl.value = row.role;
      }

      const offsetEl = rowEl.querySelector('.sync-offset-text');
      const offsetText = this.formatSyncOffset(row, snap.hasSynced);
      if (offsetEl && offsetEl.textContent !== offsetText) {
        offsetEl.textContent = offsetText;
      }

      const isIgnored = row.role === 'ignore';
      rowEl.querySelectorAll('.sync-nudge-btn').forEach((btn) => {
        btn.disabled = isIgnored;
      });

      const currentChild = this.syncSlotList.children[index];
      if (currentChild !== rowEl) {
        this.syncSlotList.insertBefore(rowEl, currentChild || null);
      }
    });
  }

  initPreferencesModal() {
    const btnOpen = document.getElementById('btn-open-prefs');
    const modal = document.getElementById('modal-preferences');
    const btnClose = document.getElementById('btn-close-prefs');
    if (!btnOpen || !modal) return;

    const controls = {
      autoSc: document.getElementById('pref-auto-sc'),
      autoDanmaku: document.getElementById('pref-auto-danmaku'),
      autoSubs: document.getElementById('pref-auto-subs'),
      subBilingual: document.getElementById('pref-sub-bilingual'),
      subPrimaryLang: document.getElementById('pref-sub-primary'),
      subSecondaryLang: document.getElementById('pref-sub-secondary'),
      preferredQuality: document.getElementById('pref-quality'),
      cdnSoop: document.getElementById('pref-cdn-soop'),
      cdnChzzk: document.getElementById('pref-cdn-chzzk'),
      cdnCime: document.getElementById('pref-cdn-cime')
    };

    const langHtml = SUBTITLE_LANGS.map((l) => `<option value="${l.id}">${l.label}</option>`).join('');
    if (controls.subPrimaryLang) controls.subPrimaryLang.innerHTML = langHtml;
    if (controls.subSecondaryLang) controls.subSecondaryLang.innerHTML = langHtml;

    const syncForm = (prefs = getUserPrefs()) => {
      if (controls.autoSc) controls.autoSc.checked = Boolean(prefs.autoSc);
      if (controls.autoDanmaku) controls.autoDanmaku.checked = Boolean(prefs.autoDanmaku);
      if (controls.autoSubs) controls.autoSubs.checked = Boolean(prefs.autoSubs);
      if (controls.subBilingual) controls.subBilingual.checked = Boolean(prefs.subBilingual);
      if (controls.subPrimaryLang) controls.subPrimaryLang.value = prefs.subPrimaryLang || 'zh-CN';
      if (controls.subSecondaryLang) {
        controls.subSecondaryLang.value = prefs.subSecondaryLang || 'ko';
        controls.subSecondaryLang.disabled = !prefs.subBilingual;
      }
      if (controls.preferredQuality) controls.preferredQuality.value = prefs.preferredQuality || 'highest';
      if (controls.cdnSoop) controls.cdnSoop.value = prefs.cdnSoop || 'global';
      if (controls.cdnChzzk) controls.cdnChzzk.value = prefs.cdnChzzk || 'default';
      if (controls.cdnCime) controls.cdnCime.value = prefs.cdnCime || 'default';
    };

    btnOpen.addEventListener('click', () => {
      syncForm(getUserPrefs());
      modal.style.display = 'flex';
    });

    const closeModal = () => {
      modal.style.display = 'none';
    };
    btnClose?.addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal.style.display !== 'none') {
        closeModal();
      }
    });

    const bindings = [
      ['autoSc', 'checked'],
      ['autoDanmaku', 'checked'],
      ['autoSubs', 'checked'],
      ['subBilingual', 'checked'],
      ['subPrimaryLang', 'value'],
      ['subSecondaryLang', 'value'],
      ['preferredQuality', 'value'],
      ['cdnSoop', 'value'],
      ['cdnChzzk', 'value'],
      ['cdnCime', 'value']
    ];

    for (const [key, prop] of bindings) {
      const el = controls[key];
      if (!el) continue;
      el.addEventListener('change', () => {
        const current = getUserPrefs();
        current[key] = el[prop];
        const saved = saveUserPrefs(current);
        if (key === 'subBilingual' && controls.subSecondaryLang) {
          controls.subSecondaryLang.disabled = !saved.subBilingual;
        }
        this.applyPreferenceToSlots(key, saved);
      });
    }
  }

  applyPreferenceToSlots(changedKey, prefs) {
    for (const slot of this.slotManager.slots.values()) {
      if (changedKey === 'autoSc' && slot.superChatEngine) {
        slot.superChatEngine.enabled = Boolean(prefs.autoSc);
        slot.superChatEngine.updateButtonState();
        if (!prefs.autoSc) slot.superChatEngine.clearFloatingCards();
      } else if (changedKey === 'autoDanmaku' && slot.danmakuEngine) {
        if (slot.danmakuEngine.enabled !== Boolean(prefs.autoDanmaku)) {
          slot.danmakuEngine.toggle();
          if (prefs.autoDanmaku && slot.currentStreamData?.isLive) {
            slot.danmakuEngine.start(slot.currentStreamData);
          }
        }
      } else if (changedKey === 'autoSubs' && slot.subtitleEngine) {
        if (!slot.subtitleEngine.supported) continue;
        if (slot.subtitleEngine.enabled !== Boolean(prefs.autoSubs)) {
          if (slot.currentStreamData?.isLive || slot.isVodMode) {
            slot.subtitleEngine.toggle();
          } else {
            slot.subtitleEngine.enabled = Boolean(prefs.autoSubs);
            slot.subtitleEngine.updateButtonState();
          }
        }
      } else if (changedKey === 'subBilingual' && slot.subtitleEngine) {
        slot.subtitleEngine.setBilingual(Boolean(prefs.subBilingual));
      } else if (changedKey === 'subPrimaryLang' && slot.subtitleEngine) {
        slot.subtitleEngine.setPrimaryLang(prefs.subPrimaryLang);
      } else if (changedKey === 'subSecondaryLang' && slot.subtitleEngine) {
        slot.subtitleEngine.setSecondaryLang(prefs.subSecondaryLang);
      } else if (
        !slot.isVodMode &&
        ((changedKey === 'cdnSoop' && slot.currentStreamData?.platform === 'soop') ||
        (changedKey === 'cdnChzzk' && slot.currentStreamData?.platform === 'chzzk') ||
        (changedKey === 'cdnCime' && slot.currentStreamData?.platform === 'cime'))
      ) {
        slot.changeCdn(prefs[changedKey]);
      }
    }
    this.slotManager.saveState();
  }

  bindEvents() {
    // 侧边栏折叠与展开 (修复收起后无法再次弹出的 Bug)
    this.btnToggleSidebar.addEventListener('click', () => {
      this.sidebar.classList.toggle('collapsed');
      localStorage.setItem('krstream_sidebar_collapsed', this.sidebar.classList.contains('collapsed'));
    });
    this.btnExpandSidebar?.addEventListener('click', () => {
      this.sidebar.classList.remove('collapsed');
      localStorage.setItem('krstream_sidebar_collapsed', 'false');
    });

    // 布局切换
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.slotManager.setLayout(btn.dataset.layout);
      });
    });

    // 增加窗口 / 清空网格
    this.btnAddWindow.addEventListener('click', () => {
      this.slotManager.createSlot();
    });
    this.btnClearAll.addEventListener('click', () => {
      if (confirm('确定清空所有已打开的播放窗口？')) {
        this.slotManager.clearAll();
      }
    });

    // 账号检测与同步
    this.btnSyncAll.addEventListener('click', () => this.syncFollowings());

    // 过滤标签切换
    document.querySelectorAll('.filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentFilter = btn.dataset.filter;
        this.renderStreamerList();
      });
    });

    // 自定义输入播放
    this.btnCustomPlay.addEventListener('click', () => this.handleCustomPlay());
    this.customInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.handleCustomPlay();
    });

    // 页面可见性恢复时，立即执行一次主播开播状态静默同步
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this.silentRefreshFollowings();
      }
    });
  }

  async checkAccounts() {
    const badgeSoop = document.getElementById('acc-soop');
    const badgeChzzk = document.getElementById('acc-chzzk');
    const badgeCime = document.getElementById('acc-cime');

    chrome.runtime.sendMessage({ action: 'GET_ACCOUNTS_STATUS' }, (res) => {
      if (res && res.success && res.data) {
        const { soop, chzzk, cime } = res.data;

        if (soop.isLoggedIn) {
          badgeSoop.className = 'acc-badge online';
          const soopText = soop.username ? `SOOP · ${soop.username}` : 'SOOP';
          badgeSoop.title = soopText;
          badgeSoop.querySelector('.name').textContent = soopText;
          badgeSoop.onclick = null;
        } else {
          badgeSoop.className = 'acc-badge';
          badgeSoop.title = '登录 SOOP';
          badgeSoop.querySelector('.name').textContent = '登录 SOOP';
          badgeSoop.onclick = () => window.open('https://www.sooplive.com', '_blank');
        }

        if (chzzk.isLoggedIn) {
          badgeChzzk.className = 'acc-badge online';
          const chzzkText = chzzk.username ? `CHZZK · ${chzzk.username}` : 'CHZZK';
          badgeChzzk.title = chzzkText;
          badgeChzzk.querySelector('.name').textContent = chzzkText;
          badgeChzzk.onclick = null;
        } else {
          badgeChzzk.className = 'acc-badge';
          badgeChzzk.title = '登录 CHZZK';
          badgeChzzk.querySelector('.name').textContent = '登录 CHZZK';
          badgeChzzk.onclick = () => window.open('https://chzzk.naver.com', '_blank');
        }

        if (cime.isLoggedIn) {
          badgeCime.className = 'acc-badge online';
          const cimeText = cime.username ? `CI.ME · ${cime.username}` : 'CI.ME';
          badgeCime.title = cimeText;
          badgeCime.querySelector('.name').textContent = cimeText;
          badgeCime.onclick = null;
        } else {
          badgeCime.className = 'acc-badge';
          badgeCime.title = '登录 CI.ME';
          badgeCime.querySelector('.name').textContent = '登录 CI.ME';
          badgeCime.onclick = () => window.open('https://ci.me', '_blank');
        }
      }
    });
  }

  showGlobalToast(message, durationMs = 2500) {
    let toast = document.getElementById('global-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'global-toast';
      toast.className = 'global-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.remove('active');
    void toast.offsetWidth;
    toast.classList.add('active');
    if (this._globalToastTimer) clearTimeout(this._globalToastTimer);
    this._globalToastTimer = setTimeout(() => {
      toast.classList.remove('active');
    }, durationMs);
  }

  mergeFollowingsWithFallback(incomingList, errors = {}) {
    const safeIncoming = Array.isArray(incomingList) ? incomingList : [];
    if (!this.followings || this.followings.length === 0 || !errors || Object.keys(errors).length === 0) {
      return safeIncoming;
    }
    const merged = [...safeIncoming];
    for (const platform of ['soop', 'chzzk', 'cime']) {
      if (errors[platform] && !merged.some((item) => item.platform === platform)) {
        const cachedPlatformItems = this.followings.filter((item) => item.platform === platform);
        if (cachedPlatformItems.length > 0) {
          merged.push(...cachedPlatformItems);
        }
      }
    }
    return merged;
  }

  async syncFollowings() {
    const syncText = document.getElementById('sync-btn-text');
    syncText.textContent = '同步中...';
    this.btnSyncAll.disabled = true;

    chrome.runtime.sendMessage({ action: 'SYNC_FOLLOWINGS' }, (res) => {
      this.btnSyncAll.disabled = false;
      syncText.textContent = '同步关注';

      if (res && res.success && res.data) {
        this.followings = this.mergeFollowingsWithFallback(res.data, res.details?.errors);
        this.renderStreamerList();
        this.updateCounts();
        this.startAutoRefresh(); // 重置自动轮询间隔
      } else {
        alert('拉取关注失败: ' + (res?.error || '网络错误'));
      }
    });
  }

  // 侧边栏关注主播开播/下播状态定期自动静默刷新 (默认每 20 秒轮询一次)
  startAutoRefresh(intervalMs = 20000) {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (!document.hidden) {
        this.silentRefreshFollowings();
      }
    }, intervalMs);
  }

  // 静默更新：若关注列表或开播状态发生变动，平滑刷新卡片指示器与计数
  silentRefreshFollowings() {
    chrome.runtime.sendMessage({ action: 'SYNC_FOLLOWINGS' }, (res) => {
      if (res && res.success && res.data) {
        const nextFollowings = this.mergeFollowingsWithFallback(res.data, res.details?.errors);
        const oldSign = JSON.stringify(this.followings.map((f) => `${f.channelId}_${f.isLive}_${f.title}_${f.viewers}_${Boolean(f.subscriptionOnly)}_${Boolean(f.isPassword)}_${Boolean(f.geoRestricted)}`));
        const newSign = JSON.stringify(nextFollowings.map((f) => `${f.channelId}_${f.isLive}_${f.title}_${f.viewers}_${Boolean(f.subscriptionOnly)}_${Boolean(f.isPassword)}_${Boolean(f.geoRestricted)}`));
        this.followings = nextFollowings;
        if (oldSign !== newSign) {
          this.renderStreamerList();
          this.updateCounts();
        }
      }
    });
  }

  loadSavedFollowings() {
    chrome.storage.local.get(['syncedFollowings'], (res) => {
      if (res.syncedFollowings && res.syncedFollowings.length > 0) {
        this.followings = res.syncedFollowings;
        this.renderStreamerList();
        this.updateCounts();
      }
      // 无论本地是否有历史缓存，打开页面时均立即在后台刷新一次最新的直播信息，无需等待 20 秒
      this.syncFollowings();
    });
  }

  updateCounts() {
    const countAll = document.getElementById('count-all');
    const countLive = document.getElementById('count-live');
    const countSoop = document.getElementById('count-soop');
    const countChzzk = document.getElementById('count-chzzk');
    const countCime = document.getElementById('count-cime');

    if (countAll) countAll.textContent = this.followings.length;
    if (countLive) countLive.textContent = this.followings.filter((f) => f.isLive).length;
    if (countSoop) countSoop.textContent = this.followings.filter((f) => f.platform === 'soop' && f.isLive).length;
    if (countChzzk) countChzzk.textContent = this.followings.filter((f) => f.platform === 'chzzk' && f.isLive).length;
    if (countCime) countCime.textContent = this.followings.filter((f) => f.platform === 'cime' && f.isLive).length;
  }

  renderStreamerList() {
    let filtered = [...this.followings];

    if (this.currentFilter === 'live') {
      filtered = filtered.filter((f) => f.isLive);
    } else if (['soop', 'chzzk', 'cime'].includes(this.currentFilter)) {
      filtered = filtered.filter((f) => f.platform === this.currentFilter);
    }

    filtered.sort((a, b) => {
      const pinA = this.isPinned(a) ? 1 : 0;
      const pinB = this.isPinned(b) ? 1 : 0;
      if (pinA !== pinB) return pinB - pinA;
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      return (b.viewers || 0) - (a.viewers || 0);
    });

    if (filtered.length === 0) {
      this.streamerListContainer.innerHTML = `
        <div class="empty-state">暂无主播</div>
      `;
      return;
    }

    this.streamerListContainer.innerHTML = '';
    filtered.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'streamer-card';

      card.innerHTML = `
        <div class="avatar-wrapper">
          <img class="streamer-avatar" src="${item.avatar || item.thumbnail || '../icons/icon48.png'}" alt="" onerror="this.onerror=null;this.src='../icons/icon48.png';" />
          <span class="live-indicator ${item.isLive ? 'live' : 'offline'}"></span>
        </div>
        <div class="streamer-info">
          <div class="info-row-top">
            <span class="platform-pill ${item.platform}">${item.platform.toUpperCase()}</span>
            ${this.isPinned(item) ? '<span class="pinned-tag" title="已置顶主播">置顶</span>' : ''}
            ${item.isLive && item.subscriptionOnly ? '<span class="stream-restrict-tag sub-only" title="会员订阅限定直播">会员</span>' : ''}
            ${item.isLive && item.isPassword ? '<span class="stream-restrict-tag pwd-only" title="需要密码访问">密码</span>' : ''}
            ${item.isLive && item.geoRestricted ? '<span class="stream-restrict-tag geo-only" title="海外区域/版权受限直播">限区</span>' : ''}
            <span class="streamer-title-name">${item.streamer || item.channelId}</span>
            ${item.isLive ? `<span class="viewers-badge">${item.viewers ? item.viewers + ' 人' : '直播'}</span>` : ''}
          </div>
          <div class="stream-sub-title">${item.title || ''}</div>
        </div>

        <div class="card-hover-actions">
          <button class="card-btn btn-copy" title="复制直链">直链</button>
        </div>
      `;

      // 右键卡片呼出置顶与快捷操作菜单
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showCardMenu(e, item, false);
      });

      // 点击主体或【+ 播放】：优先放入空闲窗口，若无空闲窗口则新建窗口
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn-copy')) return;
        let slot = this.slotManager.findAvailableSlot();
        if (!slot) {
          slot = this.slotManager.createSlot();
        }
        slot.loadStream(item);
      });

      // 复制直链 (点击或右键均呼出 CDN 节点选择菜单)
      card.querySelector('.btn-copy').addEventListener('click', (e) => {
        e.stopPropagation();
        this.showCardMenu(e, item, true);
      });
      card.querySelector('.btn-copy').addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showCardMenu(e, item, true);
      });

      this.streamerListContainer.appendChild(card);
    });
  }

  async handleCustomPlay(options = {}) {
    const text = this.customInput.value.trim();
    if (!text) return null;

    let slot = this.slotManager.findAvailableSlot();
    if (!slot) {
      slot = this.slotManager.createSlot();
    }
    slot.showLoading('正在解析输入链接...');

    try {
      const res = await this.resolveStreamWithPassword(text, {});
      if (res?.cancelled) {
        slot.hideLoading();
        if (!slot.currentStreamData && slot.guideComic) {
          slot.guideComic.classList.remove('hidden');
        }
        return null;
      }
      if (res && res.success && (res.data?.isLive || res.data?.isVod)) {
        await slot.loadStream(res.data);
        this.customInput.value = '';
        if (options.mode === 'replay' && !res.data.isVod) {
          setTimeout(() => slot.toggleCatchReplay(), 800);
        }
        return slot;
      }
      alert('解析失败: ' + (res?.error || res?.data?.message || '主播未开播'));
      slot.hideLoading();
      return null;
    } catch (err) {
      alert('解析失败: ' + (err?.message || '网络异常'));
      slot.hideLoading();
      return null;
    }
  }

  parseUrlParams() {
    const params = new URLSearchParams(location.search);
    const isStandalone = params.get('standalone') === 'true' || params.get('popup') === '1';
    if (isStandalone) {
      document.body.classList.add('mode-standalone');
    }

    const streamUrl = params.get('streamUrl');
    const input = params.get('input');
    const mode = params.get('mode');

    if (streamUrl) {
      const streamer = params.get('streamer') || 'Live';
      if (isStandalone) {
        document.title = streamer ? `${streamer} · KRStream` : 'KRStream';
      }
      const slot = this.slotManager.findAvailableSlot() || this.slotManager.createSlot();
      const cdn = params.get('cdn') || 'default';
      slot.selectedCdn = cdn;
      const scEnabled = params.has('sc') ? params.get('sc') !== '0' : undefined;
      const danmakuEnabled = params.get('danmaku') !== '0';
      const subsEnabled = params.get('subs') === '1';
      const subMode = params.get('subMode') || 'bilingual';
      const subP = params.get('subP') || 'zh-CN';
      const subS = params.get('subS') || 'ko';
      const subBi = params.get('subBi') !== '0';
      const subSize = params.get('subSize') || 'medium';
      const openTimeParam = params.get('openTime');
      const openTime = openTimeParam ? (parseInt(openTimeParam, 10) || 0) : 0;
      const openDate = params.get('openDate') || '';
      const category = params.get('category') || '';

      slot.loadStream({
        streamUrl,
        platform: params.get('platform') || 'soop',
        streamer: streamer,
        title: params.get('title') || '',
        channelId: params.get('channelId') || '',
        openTime: openTime,
        openDate: openDate,
        category: category,
        scEnabled: scEnabled,
        danmakuEnabled: danmakuEnabled,
        subtitlesEnabled: subsEnabled,
        subtitlePrimaryLang: subP,
        subtitleSecondaryLang: subS,
        subtitleIsBilingual: subBi,
        subtitleFontSize: subSize,
        subtitleMode: subMode
      }).then(() => {
        if (subsEnabled && slot.subtitleEngine && slot.subtitleEngine.isStreamSubtitleSupported(slot.currentStreamData)) {
          slot.subtitleEngine.enabled = true;
          slot.subtitleEngine.setPrimaryLang(subP);
          slot.subtitleEngine.setSecondaryLang(subS);
          slot.subtitleEngine.setBilingual(subBi);
          slot.subtitleEngine.setFontSize(subSize);
          slot.subtitleEngine.updateButtonState();
          slot.subtitleEngine.start();
        }
        if (mode === 'replay') {
          setTimeout(() => slot.toggleCatchReplay(), 800);
        }
      });
    } else if (input) {
      this.customInput.value = input;
      this.handleCustomPlay({ mode });
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.__KRSTREAM_APP__ = new AppHub();
});
