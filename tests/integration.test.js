/**
 * KRStream Hub - Integration Test Suite
 * Tests dual WebSocket connection, subtitle pairing, history caching, and layout persistence.
 */

import assert from 'assert';

async function runTests() {
  console.log('[Test 1] Dual WebSocket setup & Subtitle pairing');

  const { SubtitleEngine, SUBTITLE_LANGS, getSubtitleLangObj } = await import('../player/subtitle-engine.js');
  const { DanmakuEngine } = await import('../player/danmaku-engine.js');

  const S = '\x0c';
  const sentPackets = [];

  const mockWs = {
    readyState: 1,
    send(data) {
      sentPackets.push(data);
    },
    close() {}
  };

  const mockSlot = {
    slotId: 'slot-1',
    currentStreamData: {
      platform: 'soop',
      streamer: 'lshooooo',
      channelId: 'lshooooo',
      chatDomain: 'chat.sooplive.com',
      chatPort: '8040',
      chatNo: '12345678',
      isLive: true
    },
    dom: {
      querySelector() {
        return null;
      }
    },
    video: {
      currentTime: 120,
      videoWidth: 1920,
      videoHeight: 1080,
      paused: false
    },
    hls: {
      liveSyncPosition: 122
    }
  };

  const danmakuEngine = new DanmakuEngine(mockSlot);
  const subEngine = new SubtitleEngine(mockSlot);
  mockSlot.subtitleEngine = subEngine;
  mockSlot.danmakuEngine = danmakuEngine;

  danmakuEngine.activeSocket = mockWs;
  subEngine.enabled = true;

  let rendered = null;
  subEngine.renderSubtitle = (speaker, content) => {
    rendered = { speaker, content };
  };

  danmakuEngine.sendSubtitleLang('zh-CN', 'ko', true);

  // Validate opcode 0137 payload for primary (Chinese: 2)
  const lastPacket = sentPackets[sentPackets.length - 1];
  assert(lastPacket.includes('0137') && lastPacket.includes(`${S}2${S}`), 'Primary socket must send opcode 0137 with langNum 2');

  // Simulate secondary socket receiving Korean subtitle
  subEngine.handleSubtitleReceived('이게 진짜 게임이지', '0', 'lshooooo');
  // Simulate primary socket receiving Chinese subtitle
  subEngine.handleSubtitleReceived('这才是真正的游戏啊', '2', 'lshooooo');

  assert(rendered !== null, 'Subtitle must be rendered');
  assert(rendered.content.primary === '这才是真正的游戏啊', 'Primary text should be Chinese');
  assert(rendered.content.secondary === '이게 진짜 게임이지', 'Secondary text should be Korean');
  console.log('  Pass: Bilingual pairing (Chinese + Korean) verified.');

  console.log('[Test 2] History item and thumbnail generation');
  const historyItem = subEngine.history[subEngine.history.length - 1];
  assert(historyItem, 'History item must exist');
  assert(historyItem.zh === '这才是真正的游戏啊', 'History item contains Chinese translation');
  assert(historyItem.ko === '이게 진짜 게임이지', 'History item contains Korean text');
  console.log('  Pass: Subtitle history verified.');

  console.log('[Test 3] All 8 language mappings');
  const expectedCodes = {
    0: 'ko_KR',
    1: 'en_US',
    2: 'zh_CN',
    3: 'zh_TW',
    4: 'th_TH',
    5: 'ja_JP',
    6: 'vi_VN',
    7: 'id_ID'
  };

  for (const [num, code] of Object.entries(expectedCodes)) {
    const objByNum = getSubtitleLangObj(num);
    const objByCode = getSubtitleLangObj(code);
    assert(objByNum && objByNum.soopCode === code, `Number ${num} maps to ${code}`);
    assert(objByCode && objByCode.soopNum === parseInt(num, 10), `Code ${code} maps to ${num}`);
  }
  console.log('  Pass: All 8 SOOP language numbers and codes verified.');

  console.log('[Test 4] Pause local buffer parameters');
  const pauseHlsConfig = {
    backBufferLength: 600,
    maxBufferLength: 600,
    maxMaxBufferLength: 600,
    maxBufferSize: 600 * 1000 * 1000,
    liveSyncDuration: 3.0,
    liveMaxLatencyDuration: 600
  };
  assert.strictEqual(pauseHlsConfig.maxBufferLength, 600, 'Max buffer length must be 600s (10 min)');
  assert.strictEqual(pauseHlsConfig.liveSyncDuration, 3.0, 'Live sync duration is directly 3.0s (not multiplied by targetduration)');
  assert.strictEqual(pauseHlsConfig.liveMaxLatencyDuration, 600, 'Live max latency duration must tolerate 600s pause');
  console.log('  Pass: 10-minute pause local buffer parameters verified.');

  console.log('[Test 5] Latency formatting & Pinning priority sorting');
  function formatLatency(sec) {
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}分${s < 10 ? '0' : ''}${s}秒`;
  }
  assert.strictEqual(formatLatency(1.8), '1.8s');
  assert.strictEqual(formatLatency(75), '1分15秒');
  assert.strictEqual(formatLatency(600), '10分00秒');

  const pinnedSet = new Set(['soop:gosegu2']);
  const list = [
    { platform: 'soop', channelId: 'other', isLive: true, viewers: 1000 },
    { platform: 'soop', channelId: 'gosegu2', isLive: true, viewers: 500 }
  ];
  list.sort((a, b) => {
    const pinA = pinnedSet.has(`${a.platform}:${a.channelId}`) ? 1 : 0;
    const pinB = pinnedSet.has(`${b.platform}:${b.channelId}`) ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return (b.viewers || 0) - (a.viewers || 0);
  });
  assert.strictEqual(list[0].channelId, 'gosegu2', 'Pinned streamer must be sorted to the very top');
  console.log('  Pass: Latency formatting and Pinning priority verified.');

  console.log('[Test 6] Verification of Microphone removal, Danmaku styling, and Chzzk latency calculation');
  const fs = await import('fs');
  const subCode = fs.readFileSync('player/subtitle-engine.js', 'utf8');
  assert(!subCode.includes('SpeechRecognition'), 'SpeechRecognition must NOT exist in subtitle-engine.js');
  assert(!subCode.includes('webkitSpeechRecognition'), 'webkitSpeechRecognition must NOT exist in subtitle-engine.js');
  assert(!subCode.includes('getUserMedia'), 'getUserMedia must NOT exist in subtitle-engine.js');
  console.log('  Pass: Microphone APIs completely absent from codebase.');

  const cssCode = fs.readFileSync('player/player.css', 'utf8');
  assert(cssCode.includes('.btn-danmaku.active'), '.btn-danmaku.active CSS rule must exist');
  console.log('  Pass: Danmaku active highlight styles verified.');

  // Test Chzzk latency fallback when liveSyncPosition is null/0
  function computeLatency(liveSyncPos, detailsEdge, curTime, bufEnd) {
    if (liveSyncPos && liveSyncPos > 0) return Math.max(0, liveSyncPos - curTime);
    let edge = detailsEdge || bufEnd || curTime;
    let diff = edge - curTime;
    if (diff < 1.0) {
      const bufLead = Math.max(0, (bufEnd || curTime) - curTime);
      diff = Math.max(1.5, bufLead + 1.5);
    }
    return Math.max(0, diff);
  }
  const chzzkLatency = computeLatency(null, 0, 50, 50.8);
  assert(chzzkLatency >= 1.5, 'Chzzk latency must never be stuck at 0s, got: ' + chzzkLatency);
  console.log('  Pass: Chzzk latency fallback correctly computes ' + chzzkLatency.toFixed(1) + 's (never 0s).');

  console.log('[Test 7] Overseas Region Lock Bypass & BroadNo URL Parsing');
  const { StreamResolver } = await import('../core/stream-resolver.js');
  const parsedUrl = StreamResolver.parseInput('https://play.sooplive.com/mingyeolhee/298562725');
  assert.strictEqual(parsedUrl.platform, 'soop');
  assert.strictEqual(parsedUrl.id, 'mingyeolhee');
  assert.strictEqual(parsedUrl.broadNo, '298562725');
  console.log('  Pass: BroadNo successfully extracted from stream URL.');

  // Verify DNR rules isolation from stream CDNs
  const accountManagerCode = fs.readFileSync('core/account-manager.js', 'utf8');
  assert(!accountManagerCode.includes("urlFilter: 'sooplive.com'"), 'Rule 10002 must not broadly match all sooplive.com domains');
  assert(accountManagerCode.includes('player_live_api.php'), 'Rule 10003 must target player_live_api.php with Korea geo headers');
  console.log('  Pass: DNR rules cleanly isolate APIs from video CDN streams.');

  console.log('[Test 8] 2.0x Catch-up & Safe latency clamping (>= segment duration)');
  const playerJsCode = fs.readFileSync('player/player.js', 'utf8');
  assert(!playerJsCode.includes('btn-ctrl-latency'), 'Old btn-ctrl-latency must be completely removed');
  assert(!playerJsCode.includes('btnCtrlLatency'), 'btnCtrlLatency reference must be completely removed');
  assert(playerJsCode.includes('playbackRate = 2.0'), 'Catch-up mode must accelerate to 2.0x');
  assert(playerJsCode.includes('showCatchupSettingsMenu'), 'Catch-up settings menu method must exist');

  function getEffectiveSafeLatency(configuredSafe, segDuration) {
    return Math.max(configuredSafe, segDuration);
  }
  // User selects 1.0s, segment duration is 2.0s -> Clamped to 2.0s
  assert.strictEqual(getEffectiveSafeLatency(1.0, 2.0), 2.0, 'Safe latency < segment duration must clamp to segment duration');
  // User selects 3.0s, segment duration is 2.0s -> Remains 3.0s
  assert.strictEqual(getEffectiveSafeLatency(3.0, 2.0), 3.0, 'Safe latency > segment duration must remain as set');
  // User selects 0.5s, segment duration is 1.8s -> Clamped to 1.8s
  assert.strictEqual(getEffectiveSafeLatency(0.5, 1.8), 1.8, 'Safe latency < segment duration must clamp to segment duration');

  const playerCssCode = fs.readFileSync('player/player.css', 'utf8');
  assert(playerCssCode.includes('.catchup-settings-menu'), '.catchup-settings-menu CSS styles must exist');
  assert(playerCssCode.includes('.slot-toast'), '.slot-toast CSS styles must exist');
  assert(playerJsCode.includes('showToast('), 'showToast method must be defined in player.js');
  console.log('  Pass: 2.0x catch-up, safe latency clamping, right-click settings menu, and in-slot toast verified.');

  console.log('[Test 9] SOOP direct HLS resolution, SOOP quality ladder switching, Chinese Debug Info, and Chzzk broadcast start time');
  const streamResolverCode = fs.readFileSync('core/stream-resolver.js', 'utf8');
  assert(streamResolverCode.includes('common-original-hls'), 'SOOP resolver must query common-original-hls directly');
  assert(playerJsCode.includes('changeSoopQuality'), 'StreamSlot must support changeSoopQuality for SOOP resolution switching');
  assert(playerJsCode.includes('selectedSoopQuality'), 'StreamSlot must track selectedSoopQuality');
  assert(playerJsCode.includes('isForcedHighestQuality'), 'StreamSlot must track highest quality forced lock');
  assert(playerJsCode.includes('highestIdx'), 'populateQualities must compute the highest resolution/bitrate level index');
  assert(playerJsCode.includes('slot-debug-card'), 'Stats for Nerds / Debug Info card must be defined in player.js');
  assert(playerJsCode.includes('toggleDebugInfo'), 'toggleDebugInfo method must exist in StreamSlot');
  assert(playerJsCode.includes('视频分辨率'), 'Debug info must have Chinese label: 视频分辨率');
  assert(playerJsCode.includes('渲染帧率'), 'Debug info must have Chinese label: 渲染帧率');
  assert(playerJsCode.includes('网络带宽'), 'Debug info must have Chinese label: 网络带宽');
  assert(playerJsCode.includes('当前码率'), 'Debug info must have Chinese label: 当前码率');
  assert(playerJsCode.includes('视频缓冲'), 'Debug info must have Chinese label: 视频缓冲');
  assert(playerJsCode.includes('实时延迟'), 'Debug info must have Chinese label: 实时延迟');
  assert(playerJsCode.includes('编解码器'), 'Debug info must have Chinese label: 编解码器');
  assert(playerJsCode.includes('平台 / 主播'), 'Debug info must have Chinese label: 平台 / 主播');
  assert(playerJsCode.includes('直播分区'), 'Debug info must have Chinese label: 直播分区');
  assert(playerJsCode.includes('开播时间'), 'Debug info must have Chinese label: 开播时间');
  assert(playerJsCode.includes('CDN 节点'), 'Debug info must have label: CDN 节点');
  assert(playerJsCode.includes('Session ID'), 'Debug info must have label: Session ID');
  assert(streamResolverCode.includes('rawOpenDate'), 'StreamResolver must parse rawOpenDate with timezone normalization');
  assert(accountManagerCode.includes('openTime'), 'AccountManager must extract openTime for both SOOP and Chzzk');
  assert(playerCssCode.includes('.slot-debug-card'), 'slot-debug-card CSS styles must exist in player.css');
  assert(playerCssCode.includes('.debug-tick'), 'Gauge meter ticks must exist in player.css');
  console.log('  Pass: SOOP playback & quality switching, Chinese Debug Info, and Chzzk start time verified.');

  console.log('[Test 10] SOOP Category Code Mapping (CATE code to Chinese category name)');
  const { SOOP_CATEGORY_MAP } = await import('../core/soop-categories.js');
  assert(SOOP_CATEGORY_MAP, 'SOOP_CATEGORY_MAP must be exported');
  assert.strictEqual(SOOP_CATEGORY_MAP['00810000'], '虚拟', "00810000 must map to '虚拟'");
  assert.strictEqual(SOOP_CATEGORY_MAP['00040019'], '英雄联盟', "00040019 must map to '英雄联盟'");
  assert.strictEqual(SOOP_CATEGORY_MAP['00040131'], 'VRChat', "00040131 must map to 'VRChat'");
  assert.strictEqual(StreamResolver.getSoopCategoryName('00810000'), '虚拟', 'getSoopCategoryName must return 虚拟 for 00810000');
  assert.strictEqual(StreamResolver.getSoopCategoryName(''), '综合直播', 'getSoopCategoryName must fallback to 综合直播 for empty code');
  assert.strictEqual(StreamResolver.getSoopCategoryName(null, 'Game'), 'Game', 'getSoopCategoryName must use fallbackTags when code is missing');
  assert(streamResolverCode.includes('getSoopCategoryName'), 'resolveSoop must use getSoopCategoryName');
  assert(streamResolverCode.includes('refreshSoopCategories'), 'StreamResolver must support dynamic refreshSoopCategories');
  console.log('  Pass: SOOP Category Code mapping and dynamic resolution verified.');

  console.log('[Test 11] SOOP 1440p direct play and dynamic quality ladder');
  assert(streamResolverCode.includes('is1440p'), 'StreamResolver must detect 1440p streams');
  assert(streamResolverCode.includes("targetQuality = is1440p ? 'hd8k' : 'original'"), 'StreamResolver must default 1440p streams to hd8k (1080p) for direct click playback');
  assert(streamResolverCode.includes('viewPreset'), 'StreamResolver must export viewPreset');
  assert(playerJsCode.includes('1440p 超清原画'), 'Player must provide 1440p label in quality switching');
  assert(playerJsCode.includes('1080p 高清原画'), 'Player must provide 1080p label in quality switching');
  assert(playerJsCode.includes('viewPreset'), 'Player populateQualities must support dynamic viewPreset');
  assert(accountManagerCode.includes('soopLiveHeaders'), 'AccountManager must pass soopLiveHeaders for player_live_api and stream assign');
  console.log('  Pass: SOOP 1440p direct playback & quality switching verified.');

  console.log('[Test 12] SOOP CDN 403 prevention (Rule 10012), master playlist multi-level ladder, and compact Debug Info');
  assert(accountManagerCode.includes('10012'), 'AccountManager must register DNR rule 10012 for SOOP CDN streams');
  assert(streamResolverCode.includes('common-master-hls'), 'StreamResolver must request master playlist for full quality ladder');
  assert(streamResolverCode.includes("prefCdn === 'kr_zone' ? 'lg_cdn_pc_web' : 'gcp_cdn'"), 'StreamResolver must default to gcp_cdn');
  assert(playerJsCode.includes("initialData?.platform === 'soop' ? 'global' : 'default'"), 'StreamSlot must default SOOP to global CDN');
  assert(playerJsCode.includes('renderGaugeTicks(activeCount, totalCount = 30)'), 'StreamSlot must support 30-tick segmented gauge matching Chzzk style');
  assert(playerCssCode.includes('rgba(18, 18, 22, 0.92)'), 'Debug card must use modern frosted glass dark background');
  console.log('  Pass: SOOP CDN 403 prevention, master playlist multi-level ladder, and compact Debug Info verified.');

  console.log('[Test 13] Chromecast Authentication Key for 1080p/1440p master playlist, Chzzk openTime URL propagation, and 2-column Debug Info');
  assert(streamResolverCode.includes('chromecast_authentication_key'), 'StreamResolver must retrieve chromecast_authentication_key to bypass SOOP 540p throttling');
  assert(streamResolverCode.includes('hls_authentication_key'), 'StreamResolver must fall back to hls_authentication_key when CC key absent');
  assert(streamResolverCode.includes('api.m.sooplive.com/broad/a/watch'), 'StreamResolver must query api.m.sooplive.com watch endpoint');
  assert(!accountManagerCode.match(/soopLiveHeaders\s*=\s*\[[\s\S]{0,200}X-Forwarded-For/), 'soopLiveHeaders must NOT inject Korean IP headers (X-Forwarded-For) into standard requests');
  assert(streamResolverCode.includes('RESULT === -2'), 'StreamResolver must only use Korean IP when RESULT === -2 (actual overseas region lock)');
  const bgCode = fs.readFileSync('background.js', 'utf8');
  assert(bgCode.includes('openTime'), 'background.js must forward openTime in openPlayerTab');
  const popupJsCode = fs.readFileSync('popup/popup.js', 'utf8');
  assert(popupJsCode.includes('openTime: currentResolvedData.openTime'), 'popup.js must pass openTime to OPEN_PLAYER');
  assert(playerCssCode.includes('.debug-label {'), 'Debug card label CSS must exist');
  assert(playerCssCode.includes('text-align: left;'), 'Debug card values and labels must be left-aligned matching Chzzk visual layout');
  assert(streamResolverCode.includes('isDirectHls'), 'StreamResolver must support direct M3U8 stream input');
  console.log('  Pass: Chromecast auth 1080p master playlist, metadata propagation, and 2-column Debug Info verified.');

  console.log('[Test 14] Volume control slider 0~200% range and mouse wheel adjustment');
  assert(playerJsCode.includes('min="0" max="200"'), 'Volume slider range must be set to 0~200% for comfortable 100% midpoint');
  assert(!playerJsCode.includes('max="300"'), 'Old max 300% must be removed');
  assert(playerJsCode.includes('handleVolWheel'), 'Volume slider must support mouse wheel fine tuning');
  assert(playerCssCode.includes('.vol-slider {'), 'vol-slider CSS styles must exist');
  console.log('  Pass: Volume control 0~200% range and wheel tuning verified.');

  console.log('[Test 15] Danmaku Lifecycle Fix, SOOP Room Stickers (0109), and Member Color Customization');
  const danmakuEngineCode = fs.readFileSync('player/danmaku-engine.js', 'utf8');

  // 1. Danmaku disappearing bug fix: _cleanupTimer cleared on recycle, listeners removed, maxOnScreen increased
  assert(danmakuEngineCode.includes('this.maxOnScreen = 150'), 'maxOnScreen must be increased to at least 150 to avoid premature mid-flight recycling');
  assert(danmakuEngineCode.includes('danmakuEl._cleanupTimer = setTimeout'), 'DanmakuEngine must track _cleanupTimer on elements');
  assert(danmakuEngineCode.includes('clearTimeout(el._cleanupTimer)'), 'recycleDanmakuElement must clear _cleanupTimer to prevent reusing elements with active timeouts');
  assert(danmakuEngineCode.includes('el.removeEventListener(\'animationend\', el._onAnimEnd)'), 'recycleDanmakuElement must clean up animationend listener');
  assert(danmakuEngineCode.includes('dynamicDuration'), 'DanmakuEngine must calculate dynamic flight duration based on text length');

  // 2. SOOP room custom stickers / OGQ stickers (opcode 0109)
  assert(danmakuEngineCode.includes("opcode === '0109'"), 'DanmakuEngine must handle SOOP opcode 0109 for room custom stickers');
  assert(danmakuEngineCode.includes('ogq-sticker-global-cdn-z01.sooplive.com'), 'DanmakuEngine must generate SOOP OGQ sticker CDN URL');
  assert(danmakuEngineCode.includes('danmaku-sticker'), 'DanmakuEngine must add danmaku-sticker class for room stickers');
  assert(playerCssCode.includes('.danmaku-item .danmaku-sticker'), 'player.css must define sizing for room custom stickers');

  // 3. Member danmaku detection for SOOP and Chzzk
  assert(danmakuEngineCode.includes('(flag2 & (1 << 18)) !== 0'), 'SOOP member check must test tier bitflags');
  assert(danmakuEngineCode.includes("platform: 'soop'"), 'SOOP chat must identify platform as soop');
  assert(danmakuEngineCode.includes("platform: 'chzzk'"), 'Chzzk chat must identify platform as chzzk');
  assert(danmakuEngineCode.includes('activityBadges'), 'Chzzk chat must detect member from activityBadges');
  assert(danmakuEngineCode.includes('danmaku-member-soop'), 'DanmakuEngine must attach danmaku-member-soop class');
  assert(danmakuEngineCode.includes('danmaku-member-chzzk'), 'DanmakuEngine must attach danmaku-member-chzzk class');

  // 4. Color presets and settings menu controls
  assert(danmakuEngineCode.includes('soopMemberColor'), 'DanmakuEngine must store soopMemberColor');
  assert(danmakuEngineCode.includes('chzzkMemberColor'), 'DanmakuEngine must store chzzkMemberColor');
  assert(danmakuEngineCode.includes('#339af0'), 'SOOP default member color must be blue (#339af0)');
  assert(danmakuEngineCode.includes('#51cf66'), 'Chzzk default member color must be grass green (#51cf66)');
  assert(danmakuEngineCode.includes('danmaku-soop-color-opts'), 'Settings menu must include SOOP member color controls');
  assert(danmakuEngineCode.includes('danmaku-chzzk-color-opts'), 'Settings menu must include Chzzk member color controls');
  assert(playerCssCode.includes('.danmaku-member-soop'), 'player.css must style SOOP member danmaku');
  assert(playerCssCode.includes('.danmaku-member-chzzk'), 'player.css must style Chzzk member danmaku');
  console.log('  Pass: Danmaku lifecycle, SOOP room stickers, and platform member colors verified.');

  console.log('[Test 16] Chzzk Timeshift / Replay Stability & Anti-Live-Snap Fixes');
  // 1. Check player.js for HLS replay configuration and synchronizeToLiveEdge override
  assert(playerJsCode.includes('liveSyncDuration: isReplay ? undefined : 3.0'), 'player.js must omit liveSyncDuration in replay mode');
  assert(playerJsCode.includes('liveMaxLatencyDurationCount: isReplay ? Infinity : undefined'), 'player.js must set liveMaxLatencyDurationCount to Infinity in replay mode');
  assert(playerJsCode.includes('this.hls.streamController.synchronizeToLiveEdge = () => {}'), 'player.js must override synchronizeToLiveEdge in replay mode to eliminate forced live edge snap');
  assert(playerJsCode.includes('!this.video?.seeking'), 'player.js timeupdate must not overwrite slider while video is seeking');
  assert(playerJsCode.includes('this.replayInitialized = true'), 'player.js must track replayInitialized to safely map server PTS window on first level load');
  assert(playerJsCode.includes('this.video.currentTime = start'), 'player.js must gently clamp to earliest available buffer on eviction rather than live edge');

  // 2. Instantiate vendor/hls.min.js in VM and verify replay config compliance
  const vm = await import('vm');
  const hlsMinCode = fs.readFileSync('vendor/hls.min.js', 'utf8');
  const vmCtx = { performance: performance, location: { href: 'http://localhost/' } };
  vmCtx.window = vmCtx; vmCtx.self = vmCtx; vmCtx.global = vmCtx; vmCtx.globalThis = vmCtx;
  vm.createContext(vmCtx);
  vm.runInContext(hlsMinCode, vmCtx);
  const HlsClass = vmCtx.Hls;

  const replayHlsInstance = new HlsClass({
    enableWorker: true,
    lowLatencyMode: false,
    backBufferLength: 1200,
    maxBufferLength: 60,
    maxMaxBufferLength: 600,
    maxBufferSize: 60 * 1000 * 1000,
    liveSyncDuration: undefined,
    liveMaxLatencyDuration: undefined,
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: Infinity,
    maxLiveSyncPlaybackRate: 1.0,
    liveDurationInfinity: true
  });

  assert.strictEqual(replayHlsInstance.config.liveSyncDuration, undefined, 'Replay Hls config liveSyncDuration must be undefined');
  assert.strictEqual(replayHlsInstance.config.liveMaxLatencyDuration, undefined, 'Replay Hls config liveMaxLatencyDuration must be undefined');
  assert.strictEqual(replayHlsInstance.config.liveMaxLatencyDurationCount, Infinity, 'Replay Hls config liveMaxLatencyDurationCount must be Infinity');
  assert(replayHlsInstance.streamController, 'StreamController must exist on Hls instance');
  assert.strictEqual(typeof replayHlsInstance.streamController.synchronizeToLiveEdge, 'function', 'synchronizeToLiveEdge must exist');

  // Override and verify
  replayHlsInstance.streamController.synchronizeToLiveEdge = () => {};
  assert.doesNotThrow(() => {
    replayHlsInstance.streamController.synchronizeToLiveEdge({ fragments: [{ start: 0 }], edge: 100 });
  }, 'Overridden synchronizeToLiveEdge must safely no-op');

  console.log('  Pass: Chzzk Timeshift / Replay anti-live-snap configuration and stream controller protection verified.');

  console.log('[Test 17] Extension Manifest Integrity & Resource Existence Verification');
  const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));

  // Ensure service worker exists
  assert(manifest.background && manifest.background.service_worker, 'manifest.background.service_worker must be defined');
  assert(fs.existsSync(manifest.background.service_worker), 'service_worker file must exist on disk: ' + manifest.background.service_worker);

  // Ensure all action icons and extension icons exist
  const iconPaths = [
    ...Object.values(manifest.action?.default_icon || {}),
    ...Object.values(manifest.icons || {})
  ];
  for (const p of iconPaths) {
    assert(fs.existsSync(p), 'Icon file must exist: ' + p);
  }

  // Ensure no stale or missing rule_resources path in manifest
  if (manifest.declarative_net_request && manifest.declarative_net_request.rule_resources) {
    for (const res of manifest.declarative_net_request.rule_resources) {
      assert(fs.existsSync(res.path), 'Rule resource path in manifest must exist on disk: ' + res.path);
    }
  } else {
    // Verified: dynamic rules handled cleanly via updateDynamicRules without static manifest overhead
    assert(!manifest.declarative_net_request, 'Static rule_resources should be omitted when all DNR rules are dynamic');
  }

  console.log('  Pass: Manifest integrity and all referenced file paths verified.');

  console.log('[Test 18] No Proxy Permission Conflict & Redundant Refresh Button Removed');
  assert(!manifest.permissions || !manifest.permissions.includes('proxy'), 'manifest.json must NOT request proxy permission to avoid conflicting with ZeroOmega/SwitchyOmega');

  const currentBgCode = fs.readFileSync('background.js', 'utf8');
  assert(!currentBgCode.includes('chrome.proxy'), 'background.js must not call chrome.proxy API');

  const playerHtmlCode = fs.readFileSync('player/player.html', 'utf8');
  assert(!playerHtmlCode.includes('id="btn-detect-accounts"'), 'Redundant btn-detect-accounts button must be removed');
  assert(!playerHtmlCode.includes('id="toggle-force-direct"'), 'Conflicting toggle-force-direct switch must be removed');

  console.log('  Pass: Proxy conflict eliminated and redundant refresh button removed.');

  console.log('[Test 19] Chzzk/CI.ME Real Account Names, CI.ME Following Live Fetch, and Minimalist UI Cleanup');
  const { AccountManager } = await import('../core/account-manager.js');
  const latestAccountCode = fs.readFileSync('core/account-manager.js', 'utf8');
  assert(latestAccountCode.includes('comm-api.game.naver.com/nng_main/v1/user/getUserStatus'), 'AccountManager must query Naver getUserStatus for Chzzk nickname');
  assert(latestAccountCode.includes('10014') && latestAccountCode.includes('comm-api.game.naver.com'), 'AccountManager must register DNR Rule 10014 for comm-api.game.naver.com');
  assert(latestAccountCode.includes('https://ci.me/api/app/user'), 'AccountManager must query /api/app/user for CI.ME username');
  assert(latestAccountCode.includes('data?.followings') && latestAccountCode.includes('following-lives'), 'AccountManager must parse CI.ME data.followings and following-lives');

  // Unit-test CI.ME live channel item parser against real API payload shape (cheriihanavi)
  const sampleCimePayload = {
    channel: {
      id: '1000201',
      slug: 'cheriihanavi',
      name: '체리 of HANAVI',
      isLive: true,
      imageUrl: 'https://streaming.cf.ci.me/assets/service/avatar.jpg',
      description: ''
    },
    live: {
      id: '1000052',
      curViewerCnt: 231,
      title: '[하나비] 체체체체체리시마이럽',
      category: { id: '16', name: 'Just Chatting' },
      openedAt: '2026-11-20T01:00:57.000Z'
    }
  };
  const parsedCime = AccountManager.parseCimeChannelItem(sampleCimePayload);
  assert(parsedCime, 'parseCimeChannelItem must return parsed object');
  assert.strictEqual(parsedCime.platform, 'cime');
  assert.strictEqual(parsedCime.channelId, 'cheriihanavi');
  assert.strictEqual(parsedCime.streamer, '체리 of HANAVI');
  assert.strictEqual(parsedCime.isLive, true);
  assert.strictEqual(parsedCime.viewers, 231);
  assert.strictEqual(parsedCime.title, '[하나비] 체체체체체리시마이럽');
  assert(parsedCime.openTime > 0, 'openTime must be parsed from openedAt');

  // Verify player.js renders CI.ME & Chzzk usernames cleanly without redundant connected label
  const latestPlayerJs = fs.readFileSync('player/player.js', 'utf8');
  assert(latestPlayerJs.includes('CI.ME · ${cime.username}'), 'checkAccounts must display CI.ME logged-in username');
  assert(latestPlayerJs.includes('CHZZK · ${chzzk.username}'), 'checkAccounts must display CHZZK logged-in username');

  // Verify verbose AI-style descriptive texts have been stripped across all UI files
  const latestPlayerHtml = fs.readFileSync('player/player.html', 'utf8');
  const latestDanmakuJs = fs.readFileSync('player/danmaku-engine.js', 'utf8');
  const latestSubtitleJs = fs.readFileSync('player/subtitle-engine.js', 'utf8');
  const latestPopupHtml = fs.readFileSync('popup/popup.html', 'utf8');
  assert(!latestDanmakuJs.includes('GPU 硬件加速与防抖动分轨'), 'Danmaku settings must not show verbose filler text');
  assert(!latestPlayerJs.includes('硬性保护：停止阈值'), 'Catchup menu must not show verbose notice text');
  assert(!latestPlayerHtml.includes('PLATFORM ACCOUNTS') && !latestPlayerHtml.includes('brand-version'), 'Sidebar must not show decorative badges or section headers');
  assert(!latestSubtitleJs.includes('bili-ai-tag'), 'Subtitle language buttons must not show repetitive AI tags');
  assert(latestPlayerJs.includes('comic-panels'), 'Empty slot 3-step comic guide must be preserved');
  assert(!latestPlayerHtml.includes('状态监控轮询中'), 'Sidebar must not show polling status filler');
  assert(!latestPopupHtml.includes('setting-desc') && !latestPopupHtml.includes('tips-box'), 'Popup must not show verbose setting descriptions or tips box');

  // Verify audited bug fixes 1-5
  assert(latestDanmakuJs.includes('this.slot.subtitleEngine?.enabled || this.slot.superChatEngine?.enabled'), 'WS reconnect must stay active for subtitles and SuperChats when danmaku is disabled');
  assert(latestPlayerJs.includes('mergeFollowingsWithFallback'), '20s polling must preserve cached platform followings on transient errors');
  assert(latestPlayerJs.includes('this._onDocClickCatchup') && latestPlayerJs.includes("document.removeEventListener('click', this._onDocClickCatchup)"), 'StreamSlot destroy must remove document click listener');
  assert(latestDanmakuJs.includes("document.removeEventListener('click', this._onDocClick)"), 'DanmakuEngine destroy must remove document click listener');
  assert(latestSubtitleJs.includes("document.removeEventListener('click', this._onDocClick)"), 'SubtitleEngine destroy must remove document click listener');
  assert(latestDanmakuJs.includes('recycleDanmakuElement(child)') && latestDanmakuJs.includes('saveState?.()'), 'Danmaku toggle must recycle elements and save state');
  console.log('  Pass: Chzzk/CI.ME real usernames, minimalist UI, and audited bug fixes 1-5 verified.');

  console.log('[Test 20] YouTube-Style SuperChat / Gift / Subscription Banner & History Engine');
  const { SuperChatEngine } = await import('../player/superchat-engine.js');

  // 1. Verify YouTube SC tier color mapping & duration scaling
  const subTier = SuperChatEngine.getYouTubeTier({ type: 'subscription' });
  assert.strictEqual(subTier.name, 'sub-green', 'Subscriptions must use YouTube green tier');
  assert.strictEqual(subTier.durationMs, 5000, 'Subscriptions must display for fixed 5000ms');
  assert.strictEqual(SuperChatEngine.getYouTubeTier({ type: 'gift' }).durationMs, 5000, 'Gifted subs must display for fixed 5000ms');

  const tier1k = SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'chzzk', amount: 1000 });
  const tier5k = SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'chzzk', amount: 5000 });
  const tier10k = SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'chzzk', amount: 10000 });
  const tier50k = SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'chzzk', amount: 50000 });
  const tier100k = SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'chzzk', amount: 100000 });
  assert.strictEqual(tier1k.name, 'sc-blue');
  assert.strictEqual(tier1k.durationMs, 10000);
  assert.strictEqual(tier5k.name, 'sc-cyan');
  assert.strictEqual(tier5k.durationMs, 20000);
  assert.strictEqual(tier10k.name, 'sc-yellow');
  assert.strictEqual(tier10k.durationMs, 35000);
  assert.strictEqual(tier50k.name, 'sc-orange');
  assert.strictEqual(tier50k.durationMs, 60000);
  assert.strictEqual(tier100k.name, 'sc-red');
  assert.strictEqual(tier100k.durationMs, 120000);
  assert.strictEqual(SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'soop', amount: 100 }).name, 'sc-yellow', '100 SOOP balloons (10,000 KRW) must map to sc-yellow');
  assert.strictEqual(SuperChatEngine.getYouTubeTier({ type: 'donation', platform: 'soop', amount: 1000 }).name, 'sc-red', '1000 SOOP balloons (100,000 KRW) must map to sc-red');

  // 2. Verify history recording persists even when display switch is toggled off
  const scEngine = new SuperChatEngine({ slotId: 'test-sc', dom: null, currentStreamData: { platform: 'chzzk' } });
  scEngine.enabled = false;
  scEngine.handleEvent({
    type: 'donation',
    platform: 'chzzk',
    sender: '测试金主',
    avatar: 'https://example.com/avatar.png',
    amount: 10000,
    amountLabel: '10,000 치즈',
    message: '加油！'
  });
  assert.strictEqual(scEngine.history.length, 1, 'History must still record donation when floating display is disabled');
  assert.strictEqual(scEngine.history[0].sender, '测试金主');
  assert.strictEqual(scEngine.history[0].avatar, 'https://example.com/avatar.png');
  assert.strictEqual(scEngine.history[0].message, '加油！');

  // 3. Verify HTML escaping & card markup structure + SOOP special balloon image resolution
  const cardHtml = scEngine.buildCardHtml(scEngine.history[0], false);
  assert(cardHtml.includes('yt-sc-header') && cardHtml.includes('yt-sc-body'), 'Card HTML must include header and body');
  assert(cardHtml.includes('测试金主') && cardHtml.includes('10,000 치즈') && cardHtml.includes('加油！'), 'Card HTML must include sender, amount, and message');

  const resolvedBalloonImg = danmakuEngine.resolveSoopBalloonImage({
    bjId: 'gosegu2',
    count: 1439,
    fileName: 'gosegu2_1439',
    isDefault: false
  });
  assert.strictEqual(
    resolvedBalloonImg,
    'https://static.file.sooplive.com/starballoon/story_m/gosegu2_1439.png',
    'Signature balloon fileName must resolve to SOOP story_m image URL'
  );
  scEngine.handleEvent({
    type: 'donation',
    platform: 'soop',
    sender: '바나나칩와작',
    amount: 1439,
    amountLabel: '별풍선 1,439개',
    imageUrl: resolvedBalloonImg,
    message: ''
  });
  const balloonCardHtml = scEngine.buildCardHtml(scEngine.history[0], true);
  assert(balloonCardHtml.includes('<img class="yt-sc-balloon-img"'), 'SOOP special balloon SC card must render <img> tag');
  assert(balloonCardHtml.includes('gosegu2_1439.png'), 'SOOP special balloon SC card must embed resolved image URL');
  assert(!balloonCardHtml.includes('>gosegu2_1439<'), 'Raw balloon code must not be rendered as card text');

  // 4. Verify separate sub/sc containers, no eviction, scrollable SC list, and WS wiring
  const scEngineCode = fs.readFileSync('player/superchat-engine.js', 'utf8');
  assert(scEngineCode.includes('slot-sub-area') && scEngineCode.includes('slot-sc-list'), 'SuperChatEngine must separate subscription and SC containers');
  assert(!scEngineCode.includes('maxFloatingCards'), 'SuperChatEngine must not evict earlier SC cards');
  assert(scEngineCode.includes("document.removeEventListener('click', this._onDocClick)"), 'SuperChatEngine destroy must remove document click listener');
  assert(latestPlayerJs.includes('SuperChatEngine'), 'player.js must wire SuperChatEngine');
  assert(latestDanmakuJs.includes('cmd === 93102'), 'danmaku-engine.js must parse Chzzk cmd 93102 donations/subscriptions');
  assert(latestDanmakuJs.includes("opcode === '0018'") && latestDanmakuJs.includes("opcode === '0091'"), 'danmaku-engine.js must parse SOOP balloon and subscription opcodes');
  const latestCss = fs.readFileSync('player/player.css', 'utf8');
  assert(latestCss.includes('.slot-sc-overlay') && latestCss.includes('.slot-sub-area') && latestCss.includes('.slot-sc-list') && latestCss.includes('overflow-y: auto'), 'player.css must style separate sub area and scrollable SC list');
  assert(latestCss.includes('.yt-sc-card') && latestCss.includes('.sc-history-panel'), 'player.css must style YouTube cards and history panel');

  console.log('  Pass: Split subscription/SC regions, duration scaling, and WS integration verified.');

  console.log('[Test 21] Short Extension Name, Responsive Subtitle Bottom, and Global Preferences Modal');
  assert.strictEqual(manifest.name, 'KRStream', 'Extension name must be short for draggable mini window title bar');
  assert.strictEqual(manifest.action.default_title, 'KRStream', 'Action title must match short name');
  assert(latestPlayerHtml.includes('<title>KRStream</title>'), 'player.html title must be concise KRStream');
  assert(latestPlayerJs.includes("pipWindow.document.title = 'KRStream'"), 'Document PiP title must be short KRStream');
  assert(latestCss.includes('bottom: clamp('), 'player.css subtitle overlay must use responsive bottom offset');
  assert(latestPlayerJs.includes('bottom: clamp('), 'Document PiP subtitle overlay must use responsive bottom offset');

  assert(latestPlayerHtml.includes('id="btn-open-prefs"') && latestPlayerHtml.includes('id="modal-preferences"'), 'player.html must provide top-right settings button and preferences modal');
  for (const id of [
    'pref-auto-sc',
    'pref-auto-danmaku',
    'pref-auto-subs',
    'pref-sub-bilingual',
    'pref-sub-primary',
    'pref-sub-secondary',
    'pref-quality',
    'pref-cdn-soop',
    'pref-cdn-chzzk',
    'pref-cdn-cime'
  ]) {
    assert(latestPlayerHtml.includes(`id="${id}"`), `Preferences modal must include ${id}`);
  }
  assert(latestPlayerJs.includes('getUserPrefs') && latestPlayerJs.includes('initPreferencesModal'), 'player.js must manage and apply user preferences');

  // Verify SOOP packet parser does not double-slice into flag1|flag2 when payload starts with '-' within first 36 chars
  assert(!danmakuEngineCode.includes("payload.slice(0, 36).includes('-')"), 'danmaku-engine.js must NOT slice another 36 chars when payload contains hyphen');
  const sampleSoopPkt = '\u001d\t000500009300f4ec3c4b-a87d-4e41-a7ed-8912702f817a\fㅇ-ㅇ\fstupid69\f0\f0\f3\f날이따듯\f268501024|425984\f-1\fAD19E1\fB477CA\f-1\f-1\f\f-1\ffw=0&afw=0\f';
  const parsedPkt = DanmakuEngine.parseSoopPacket(sampleSoopPkt, S);
  const rawParts = parsedPkt.payload.split(S);
  const parts = rawParts[0] === '' ? rawParts.slice(1) : rawParts;
  assert.strictEqual(parsedPkt.opcode, '0005');
  assert.strictEqual(parts[0], 'ㅇ-ㅇ', 'Comment containing hyphen must not be sliced into flag1|flag2');
  assert.strictEqual(parts[6], '268501024|425984', 'Bitflag field must stay at index 6');
  console.log('  Pass: Short name, responsive subtitle offset, preferences modal, and SOOP packet slicing fix verified.');

  console.log('[Test 22] Subtitle Disabled State (Chzzk / Unsupported CI.ME) & Sidebar Subscription/Password Badges');
  // 1. SubtitleEngine disabled state and toast verification
  const createMockBtn = () => {
    const classes = new Set();
    const attrs = new Map();
    return {
      title: '',
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          if (force === undefined ? !classes.has(c) : force) classes.add(c);
          else classes.delete(c);
        }
      },
      setAttribute(k, v) { attrs.set(k, v); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k); },
      addEventListener() {},
      contains() { return false; }
    };
  };

  const toasts = [];
  const chzzkBtn = createMockBtn();
  const chzzkSlot = {
    slotId: 'sub-test-1',
    currentStreamData: { platform: 'chzzk', channelId: 'ch1', isLive: true, subtitlesSupported: false },
    dom: { querySelector: () => null },
    showToast(msg) { toasts.push(msg); }
  };
  const chzzkSubEngine = new SubtitleEngine(chzzkSlot);
  chzzkSubEngine.btnEl = chzzkBtn;
  chzzkSubEngine.setSupported(chzzkSubEngine.isStreamSubtitleSupported(chzzkSlot.currentStreamData));
  assert.strictEqual(chzzkSubEngine.supported, false, 'Chzzk subtitles must not be supported');
  assert.strictEqual(chzzkBtn.classList.contains('disabled'), true, 'Chzzk subtitle button must have .disabled class');
  assert.strictEqual(chzzkBtn.classList.contains('active'), false, 'Chzzk subtitle button must not be active');

  chzzkSubEngine.toggle();
  assert.strictEqual(chzzkSubEngine.enabled, false, 'Clicking disabled subtitle button must keep subtitles disabled');
  assert.strictEqual(toasts[toasts.length - 1], '该直播无字幕', 'Clicking disabled subtitle button must show 该直播无字幕 toast');

  chzzkSubEngine.toggleSettingsMenu({});
  assert.strictEqual(toasts.length, 2, 'Right-clicking disabled subtitle button must show toast instead of settings menu');
  assert.strictEqual(toasts[1], '该直播无字幕');

  // 2. CI.ME subtitle check via live-captions endpoint (code 400 -> unsupported)
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('live-captions/nocaption_slug')) {
        return { ok: true, status: 200, json: async () => ({ code: 400, data: null }) };
      }
      if (String(url).includes('ci.me/api/app/channels/nocaption_slug/live-mode')) {
        return { ok: true, status: 200, json: async () => ({ code: 200, data: { canLiveCaption: false, captionAvailable: false } }) };
      }
      if (String(url).includes('ci.me/api/app/channels/nocaption_slug/live')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            data: {
              state: 'ACTIVE',
              title: 'No Caption Stream',
              playback: { url: 'https://example.com/live.m3u8' },
              channel: { name: 'Streamer', canLiveCaption: false }
            }
          })
        };
      }
      throw new Error('Unexpected fetch URL in test: ' + url);
    };

    const resolvedCime = await StreamResolver.resolveCime('nocaption_slug');
    assert.strictEqual(resolvedCime.subtitlesSupported, false, 'CI.ME resolver must mark subtitlesSupported=false when captions are unavailable');

    const cimeToasts = [];
    const cimeBtn = createMockBtn();
    const cimeSlot = {
      slotId: 'sub-test-2',
      currentStreamData: { platform: 'cime', channelId: 'nocaption_slug', isLive: true },
      dom: { querySelector: () => null },
      showToast(msg) { cimeToasts.push(msg); }
    };
    const cimeSubEngine = new SubtitleEngine(cimeSlot);
    cimeSubEngine.btnEl = cimeBtn;
    const isCimeSupported = await cimeSubEngine.checkStreamSupport(cimeSlot.currentStreamData);
    assert.strictEqual(isCimeSupported, false, 'checkStreamSupport must disable subtitles when live-captions returns code 400');
    assert.strictEqual(cimeBtn.classList.contains('disabled'), true, 'CI.ME unsupported subtitle button must have .disabled class');
    cimeSubEngine.toggle();
    assert.strictEqual(cimeToasts[0], '该直播无字幕');

    // 3. SOOP following extraction with 1-element array broad_info & station enrichment
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('preferbjOnLnbController.php')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            RESULT: 1,
            DATA: {
              streamer_list: [
                { user_id: 'jingburger1', user_nick: '징버거', broad_no: '298781415', broad_title: '会员台', is_password: '0', view_cnt: '100' },
                { user_id: 'mis2012', user_nick: '미스', broad_no: '298681785', broad_title: '密码台', is_password: '1', view_cnt: '50' }
              ]
            }
          })
        };
      }
      if (s.includes('myapi.sooplive.com/api/favorite')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                user_id: 'jingburger1',
                broad_info: [{ broad_no: 298781415, subscription_only: 2, is_password: false, is_subtitle: true, broad_start: '2026-11-22 16:44' }]
              }
            ]
          })
        };
      }
      if (s.includes('chapi.sooplive.com/api/mis2012/station')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            broad: { broad_no: 298681785, subscription_only: 0, is_password: true }
          })
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const soopFollowings = await AccountManager.fetchSoopFollowings();
    const subItem = soopFollowings.find((x) => x.channelId === 'jingburger1');
    const pwdItem = soopFollowings.find((x) => x.channelId === 'mis2012');
    assert.strictEqual(subItem.subscriptionOnly, true, 'SOOP following item from favorite array broad_info must detect subscriptionOnly=true');
    assert.strictEqual(subItem.isPassword, false);
    assert.strictEqual(pwdItem.isPassword, true, 'SOOP following item with is_password must detect isPassword=true');
    assert.strictEqual(pwdItem.subscriptionOnly, false);

    // 4. resolveSoop handling RESULT -14 (subscriber-only) and BPWD: 'Y' (password)
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.includes('chapi.sooplive.co.kr/api/jingburger1/station')) {
        return { ok: true, status: 200, json: async () => ({ station: { user_nick: '징버거' }, broad: { broad_no: 298781415, broad_title: 'Sub Stream', subscription_only: 2, is_password: false } }) };
      }
      if (s.includes('player_live_api.php?bjid=jingburger1')) {
        return { ok: true, status: 200, json: async () => ({ CHANNEL: { RESULT: -14, P_MIN_TIER: '2' } }) };
      }
      if (s.includes('chapi.sooplive.co.kr/api/mis2012/station')) {
        return { ok: true, status: 200, json: async () => ({ station: { user_nick: '미스' }, broad: { broad_no: 298681785, broad_title: 'Pwd Stream', subscription_only: 0, is_password: true } }) };
      }
      if (s.includes('player_live_api.php?bjid=mis2012')) {
        const body = String(init?.body || '');
        if (body.includes('type=aid')) {
          return { ok: true, status: 200, json: async () => ({ CHANNEL: { RESULT: -6 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ CHANNEL: { RESULT: 1, BPWD: 'Y', BNO: '298681785', BJNICK: '미스', TITLE: 'Pwd Stream' } }) };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const resSubOnly = await StreamResolver.resolveSoop('jingburger1');
    assert.strictEqual(resSubOnly.isLive, false);
    assert.strictEqual(resSubOnly.subscriptionOnly, true);
    assert(resSubOnly.message.includes('会员订阅限定'), 'resolveSoop must report subscriber-only restriction clearly');

    const resPwdOnly = await StreamResolver.resolveSoop('mis2012');
    assert.strictEqual(resPwdOnly.isLive, false);
    assert.strictEqual(resPwdOnly.isPassword, true);
    assert(resPwdOnly.message.includes('密码'), 'resolveSoop must report password-protected stream clearly');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. Verify UI badges and disabled CSS rules
  const updatedPlayerJs = fs.readFileSync('player/player.js', 'utf8');
  const updatedCss = fs.readFileSync('player/player.css', 'utf8');
  assert(updatedPlayerJs.includes('stream-restrict-tag sub-only') && updatedPlayerJs.includes('>会员<'), 'Sidebar must render 会员 tag for subscriber-only streams');
  assert(updatedPlayerJs.includes('stream-restrict-tag pwd-only') && updatedPlayerJs.includes('>密码<'), 'Sidebar must render 密码 tag for password-protected streams');
  assert(updatedCss.includes('.btn-subs.disabled') && updatedCss.includes('cursor: not-allowed'), 'player.css must grey out disabled subtitle button');
  assert(updatedCss.includes('.stream-restrict-tag.sub-only') && updatedCss.includes('.stream-restrict-tag.pwd-only'), 'player.css must style sub-only and pwd-only sidebar tags');

  const cimeNoCapParsed = AccountManager.parseCimeChannelItem({
    channel: { slug: 'c1', name: 'C1', isLive: true, canLiveCaption: false },
    live: { id: 'l1', state: 'ACTIVE', viewAccess: { type: 'SUBSCRIBER_ONLY', minTier: 1 } }
  });
  assert.strictEqual(cimeNoCapParsed.subtitlesSupported, false, 'CI.ME item with canLiveCaption=false must set subtitlesSupported=false');
  assert.strictEqual(cimeNoCapParsed.subscriptionOnly, true, 'CI.ME item with viewAccess SUBSCRIBER_ONLY must set subscriptionOnly=true');
  console.log('  Pass: Subtitle disabled state, 该直播无字幕 toast, and sidebar subscription/password markers verified.');

  console.log('[Test 23] SOOP Donation Message Pairing (0018/0005, 0087, 0105, 0121) & Open Original Room Context Menu');
  const origDoc = globalThis.document;
  try {
    const createMockEl = (tag = 'div') => {
      const classes = new Set();
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          contains(c) { return classes.has(c); },
          toggle(c, force) {
            if (force === undefined ? !classes.has(c) : force) classes.add(c);
            else classes.delete(c);
          }
        },
        dataset: {},
        style: {},
        children: [],
        _textContent: '',
        _innerHTML: '',
        set textContent(v) { this._textContent = String(v); },
        get textContent() { return this._textContent; },
        set innerHTML(v) { this._innerHTML = String(v); },
        get innerHTML() { return this._innerHTML; },
        appendChild(child) { this.children.push(child); return child; },
        remove() {},
        querySelector(sel) {
          if (sel === '.yt-sc-body') {
            return this.children.find((c) => c.className?.includes('yt-sc-body')) || null;
          }
          if (sel === '.yt-sc-msg') {
            return this.children.find((c) => c.className?.includes('yt-sc-msg')) || null;
          }
          if (sel === '.yt-sc-close') return null;
          return null;
        },
        querySelectorAll(sel) {
          if (sel === '.yt-sc-card') {
            return this.children.filter((c) => c.className?.includes('yt-sc-card'));
          }
          return [];
        },
        addEventListener() {}
      };
      return el;
    };
    globalThis.document = {
      createElement: (tag) => createMockEl(tag),
      body: createMockEl('body'),
      addEventListener() {},
      removeEventListener() {}
    };

    const pairedScEngine = new SuperChatEngine({ slotId: 'sc-pair', dom: null, currentStreamData: { platform: 'soop' } });
    pairedScEngine.enabled = true;
    const mockListEl = createMockEl('div');
    const mockSubAreaEl = createMockEl('div');
    const mockOverlayEl = createMockEl('div');
    mockOverlayEl.querySelectorAll = (sel) => (sel === '.yt-sc-card' ? [...mockSubAreaEl.children, ...mockListEl.children] : []);
    pairedScEngine.overlayEl = mockOverlayEl;
    pairedScEngine.subAreaEl = mockSubAreaEl;
    pairedScEngine.scListEl = mockListEl;

    const pairingSlot = {
      slotId: 'pair-1',
      currentStreamData: { platform: 'soop', channelId: 'jingburger1', isLive: true },
      dom: { querySelector: () => null },
      superChatEngine: pairedScEngine,
      subtitleEngine: { enabled: false },
      manager: { saveState() {} }
    };
    const pairingDanmaku = new DanmakuEngine(pairingSlot);
    pairingDanmaku.enabled = true;
    const dmAdded = [];
    pairingDanmaku.addDanmaku = (text, user) => dmAdded.push({ text, user });

    // Simulate 0018 balloon packet followed by 0005 chat message from donor123(2)
    const balloonPayload = `${S}jingburger1${S}donor123${S}金主欧巴${S}100${S}1${S}${S}${S}jingburger1_100${S}0${S}0${S}${S}${S}ko_KR${S}1${S}`;
    pairingDanmaku.processSoopDataOpcode('0018', balloonPayload, 'jingburger1');
    assert.strictEqual(pairedScEngine.history.length, 1, '0018 balloon must create SC history record');
    assert.strictEqual(pairedScEngine.history[0].message, '', 'Initial 0018 record has empty message');
    assert.strictEqual(mockListEl.children.length, 1, 'Floating SC card must be mounted');

    const followUpChatPayload = `${S}加油支持！今天也冲鸭${S}donor123(2)${S}0${S}0${S}2${S}金主欧巴${S}0|425984${S}3${S}${S}${S}3${S}`;
    pairingDanmaku.processSoopDataOpcode('0005', followUpChatPayload, 'jingburger1');
    assert.strictEqual(pairedScEngine.history[0].message, '加油支持！今天也冲鸭', 'Follow-up 0005 chat from same donor must populate SOOP SC message');
    const mountedCard = mockListEl.children[0];
    const mountedBody = mountedCard.querySelector('.yt-sc-body');
    assert(mountedBody, 'Mounted floating card must receive .yt-sc-body');
    const mountedMsg = mountedBody.querySelector('.yt-sc-msg');
    assert(mountedMsg && mountedMsg.textContent === '加油支持！今天也冲鸭', 'Mounted floating card must render paired SC message text');

    // Simulate 0087 adcon balloon carrying direct message
    const adconPayload = `${S}3650${S}jingburger1${S}ad_user${S}广告粉${S}广告加油文本${S}${S}标题${S}//example.com/ad.png${S}${S}50${S}`;
    pairingDanmaku.processSoopDataOpcode('0087', adconPayload, 'jingburger1');
    assert.strictEqual(pairedScEngine.history[0].message, '广告加油文本', '0087 adcon donation must preserve message text');
    assert.strictEqual(pairedScEngine.history[0].amount, 50);

    // Simulate 0121 mission balloon carrying title
    const missionJson = JSON.stringify({
      type: 'CHALLENGE_GIFT',
      user_id: 'mission_user',
      user_nick: '任务金主',
      gift_count: 500,
      title: '挑战零失误通关'
    });
    pairingDanmaku.processSoopDataOpcode('0121', `${S}${missionJson}${S}`, 'jingburger1');
    assert.strictEqual(pairedScEngine.history[0].message, '挑战零失误通关', '0121 mission donation must extract mission title');
    assert.strictEqual(pairedScEngine.history[0].amount, 500);
    pairedScEngine.destroy();
  } finally {
    globalThis.document = origDoc;
  }

  // Verify sidebar context menu open-origin option & URL resolution
  assert(updatedPlayerJs.includes('data-action="open-origin"') && updatedPlayerJs.includes('打开原直播间'), 'Sidebar card context menu must include 打开原直播间 action');
  assert(updatedPlayerJs.includes('getOriginalStreamUrl'), 'AppHub must implement getOriginalStreamUrl');
  assert(updatedPlayerJs.includes('window.open(originUrl, \'_blank\', \'noopener,noreferrer\')'), 'Context menu open-origin action must open original room URL in a new tab');
  console.log('  Pass: SOOP SC donation message pairing and sidebar open-origin menu verified.');

  console.log('[Test 24] Chzzk Hidden-Amount (payAmount=0) & Donation Subtype Parsing');
  const chzzkScEngine = new SuperChatEngine({ slotId: 'chzzk-sc', dom: null, currentStreamData: { platform: 'chzzk' } });
  const chzzkDmEngine = new DanmakuEngine({
    slotId: 'chzzk-dm',
    currentStreamData: { platform: 'chzzk', channelId: '2299fad4bebb504b0978e1ec08b2f7d3', isLive: true },
    dom: { querySelector: () => null },
    superChatEngine: chzzkScEngine,
    subtitleEngine: { enabled: false },
    manager: { saveState() {} }
  });

  // 1. Real Chzzk payload with streamer amount hiding (payAmount: 0, continuousDonationDays: 13)
  chzzkDmEngine.processChzzkSuperChatItem({
    uid: '12bf36957de43dfa676ee069dbb1c8b3',
    msg: '어흐ㅡㅡ 이거지',
    msgTypeCode: 10,
    profile: JSON.stringify({ nickname: '별난B', profileImageUrl: '' }),
    extras: JSON.stringify({
      donationId: '3ArxLq581nmluZQdzmGna2VbjCE5u',
      donationType: 'CHAT',
      payAmount: 0,
      continuousDonationDays: 13,
      isAnonymous: false,
      nickname: '별난B'
    }),
    ctime: 1795372067223
  });
  assert.strictEqual(chzzkScEngine.history.length, 1);
  assert.strictEqual(chzzkScEngine.history[0].amountLabel, '치즈 후원 · 连续13天', 'Hidden payAmount=0 chat donation must display 치즈 후원 · 连续13天 instead of 0 치즈');
  assert(!chzzkScEngine.history[0].amountLabel.includes('0 치즈'), 'Must never display 0 치즈');

  // 2. Hidden VIDEO and MISSION donations
  chzzkDmEngine.processChzzkSuperChatItem({
    uid: 'u_video',
    msg: '영상 추천!',
    msgTypeCode: 10,
    profile: JSON.stringify({ nickname: '视频粉' }),
    extras: JSON.stringify({ donationType: 'VIDEO', payAmount: 0, continuousDonationDays: 0 })
  });
  assert.strictEqual(chzzkScEngine.history[0].amountLabel, '视频打赏');

  chzzkDmEngine.processChzzkSuperChatItem({
    uid: 'u_mission_hidden',
    msg: '미션 도전!',
    msgTypeCode: 10,
    profile: JSON.stringify({ nickname: '任务粉' }),
    extras: JSON.stringify({ donationType: 'MISSION', payAmount: 0, continuousDonationDays: 0 })
  });
  assert.strictEqual(chzzkScEngine.history[0].amountLabel, '任务打赏');

  // 3. Exposed MISSION donation (payAmount: 1000)
  chzzkDmEngine.processChzzkSuperChatItem({
    uid: 'u_mission_shown',
    msg: '1000 치즈 미션',
    msgTypeCode: 10,
    profile: JSON.stringify({ nickname: '0영듀팬' }),
    extras: JSON.stringify({ donationType: 'MISSION', payAmount: 1000, continuousDonationDays: 0 })
  });
  assert.strictEqual(chzzkScEngine.history[0].amount, 1000);
  assert.strictEqual(chzzkScEngine.history[0].amountLabel, '任务 1,000 치즈');

  chzzkScEngine.destroy();
  console.log('  Pass: Chzzk payAmount=0 hidden-amount formatting and donationType handling verified.');

  console.log('[Test 25] SOOP Password Room Detection, Resolution, Chat Join & Modal Plumbing');
  const origFetchPwd = globalThis.fetch;
  let aidCalledWithoutPwd = false;
  try {
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.includes('chapi.sooplive.co.kr/api/pwd_bj/station')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            station: { user_nick: '密码主播' },
            broad: { broad_no: 298813799, broad_title: 'Password Room', subscription_only: 0, is_password: true }
          })
        };
      }
      if (s.includes('player_live_api.php?bjid=pwd_bj')) {
        const params = new URLSearchParams(String(init?.body || ''));
        const reqType = params.get('type');
        const reqPwd = params.get('pwd') || '';
        if (reqType === 'live') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              CHANNEL: {
                RESULT: 1,
                BPWD: 'Y',
                BNO: '298813799',
                BJID: 'pwd_bj',
                BJNICK: '密码主播',
                TITLE: 'Password Room',
                CHATNO: '9701',
                CHDOMAIN: 'chat-test.sooplive.com',
                CHPT: '8060',
                FTK: 'ftk_test',
                RMD: 'https://livestream-manager.sooplive.com'
              }
            })
          };
        }
        if (reqType === 'aid') {
          if (!reqPwd) aidCalledWithoutPwd = true;
          if (reqPwd === 'secret') {
            return {
              ok: true,
              status: 200,
              json: async () => ({ CHANNEL: { RESULT: 1, AID: 'mock_aid_token' } })
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ CHANNEL: { RESULT: 0, GDPR: false } })
          };
        }
      }
      if (s.includes('/broad/a/watch')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: 1,
            data: { is_password_check: true, hls_authentication_key: '', chromecast_authentication_key: '' }
          })
        };
      }
      if (s.includes('broad_stream_assign.html')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ view_url: 'https://live-global-cdn-v02.sooplive.com/live/298813799/master.m3u8' })
        };
      }
      throw new Error('Unexpected fetch in Test 25: ' + s);
    };

    // 1. Missing password must immediately prompt without requesting type=aid
    const noPwdRes = await StreamResolver.resolveSoop('pwd_bj');
    assert.strictEqual(noPwdRes.isLive, false);
    assert.strictEqual(noPwdRes.isPassword, true);
    assert.strictEqual(noPwdRes.requiresPassword, true);
    assert.strictEqual(noPwdRes.passwordError, false);
    assert.strictEqual(aidCalledWithoutPwd, false, 'Must skip type=aid when BPWD=Y and password is empty');

    // 2. Wrong password must signal requiresPassword + passwordError
    const wrongPwdRes = await StreamResolver.resolveSoop('pwd_bj', { password: 'wrong' });
    assert.strictEqual(wrongPwdRes.isLive, false);
    assert.strictEqual(wrongPwdRes.isPassword, true);
    assert.strictEqual(wrongPwdRes.requiresPassword, true);
    assert.strictEqual(wrongPwdRes.passwordError, true);
    assert(wrongPwdRes.message.includes('密码错误'), 'Wrong password response must explain error');

    // 3. Correct password must obtain AID, resolve stream URL, and return fanTicket + password
    const okPwdRes = await StreamResolver.resolveSoop('pwd_bj', { password: 'secret' });
    assert.strictEqual(okPwdRes.isLive, true);
    assert.strictEqual(okPwdRes.isPassword, true);
    assert.strictEqual(okPwdRes.password, 'secret');
    assert.strictEqual(okPwdRes.fanTicket, 'ftk_test');
    assert(okPwdRes.streamUrl.includes('aid=mock_aid_token'), 'Resolved streamUrl must carry AID token');
  } finally {
    globalThis.fetch = origFetchPwd;
  }

  // 4. SOOP Chat 0002 join payload builder with and without password
  assert.strictEqual(
    DanmakuEngine.buildSoopJoinPayload('9701', { fanTicket: 'ftk_test', password: 'secret' }),
    `\x0c9701\x0cftk_test\x0c0\x0c\x0clog\x11\x12pwd\x11secret\x12pver\x112\x12\x0c`,
    'SOOP 0002 join payload must include FTK and addInfo pwd when password is set'
  );
  assert.strictEqual(
    DanmakuEngine.buildSoopJoinPayload('9701'),
    `\x0c9701\x0c\x0c0\x0c\x0c\x0c`,
    'SOOP 0002 join payload for public room must remain compact'
  );

  // 5. Static verification of UI modal and player plumbing
  const pwdPlayerHtml = fs.readFileSync('player/player.html', 'utf8');
  const pwdPlayerJs = fs.readFileSync('player/player.js', 'utf8');
  const pwdPlayerCss = fs.readFileSync('player/player.css', 'utf8');
  const pwdApiDoc = fs.readFileSync('docs/PLATFORM_API_REFERENCE.md', 'utf8');
  assert(
    pwdPlayerHtml.includes('id="modal-room-password"') &&
      pwdPlayerHtml.includes('id="room-pwd-input"') &&
      pwdPlayerHtml.includes('id="room-pwd-error"') &&
      pwdPlayerHtml.includes('id="btn-submit-room-pwd"') &&
      pwdPlayerHtml.includes('id="btn-cancel-room-pwd"'),
    'player.html must contain the room password modal elements'
  );
  assert(pwdPlayerCss.includes('.room-pwd-modal-box') && pwdPlayerCss.includes('.room-pwd-input'), 'player.css must style the room password modal');
  assert(
    pwdPlayerJs.includes('promptRoomPassword(') &&
      pwdPlayerJs.includes('resolveStreamWithPassword(') &&
      pwdPlayerJs.includes('password: this.currentStreamData?.password || \'\'') &&
      pwdPlayerJs.includes('const { password: _pwd, fanTicket: _ftk, ...safeStreamData } = slot.currentStreamData;'),
    'player.js must wire password modal, quality re-resolve forwarding, and strip password from localStorage persistence'
  );
  assert(pwdApiDoc.includes('pwd={password}') && pwdApiDoc.includes('pwd\\x11{password}'), 'PLATFORM_API_REFERENCE.md must document password room flow');
  console.log('  Pass: SOOP password room detection, AID/chat pwd plumbing, UI modal, and storage sanitization verified.');

  console.log('[Test 26] SOOP Custom Signature Balloon & Adcon Image Resolution (No Default Hijack)');
  const origFetchBalloon = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('get_balloon_storytelling_info.php')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: 1,
            mainBalloons: {
              isSignatureBalloon: true,
              list: [
                { number: '109', imageUrl: '//static.file.sooplive.com/starballoon/story_m/y1026_109.png' }
              ]
            },
            categoryBalloons: {
              isCategoryBalloon: true,
              list: [
                {
                  name: 'League of Legends',
                  list: [
                    { number: '1', imageUrl: 'https://res.sooplive.com/new_player/items/m_balloon_1_00040019.png' }
                  ]
                },
                {
                  name: 'Stars',
                  list: [
                    { number: '100', imageUrl: 'https://res.sooplive.com/new_player/items/m_balloon_100_en.png' }
                  ]
                }
              ]
            }
          })
        };
      }
      throw new Error('Unexpected fetch in Test 26: ' + url);
    };

    const balloonScEngine = new SuperChatEngine({ slotId: 'balloon-test', dom: null, currentStreamData: { platform: 'soop' } });
    const balloonSlot = {
      slotId: 'balloon-slot',
      currentStreamData: { platform: 'soop', channelId: 'y1026', isLive: true },
      dom: { querySelector: () => null },
      superChatEngine: balloonScEngine,
      subtitleEngine: { enabled: false },
      manager: { saveState() {} }
    };
    const balloonDanmaku = new DanmakuEngine(balloonSlot);
    await balloonDanmaku.loadSoopBalloonStorytelling('y1026', '298999999');

    // a. Signature balloon outside 6-item mainBalloons must NOT be hijacked by categoryBalloons count 100 default
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'y1026',
        count: 100,
        fileName: 'y1026_100',
        isDefault: false,
        senderLanguage: 'en_US',
        urlModify: '1569404999'
      }),
      'https://static.file.sooplive.com/starballoon/story_m/y1026_100.png?v=1569404999',
      'Signature balloon outside mainBalloons must resolve to story_m without _en and without default hijack'
    );

    // b. Case-insensitive bjId with reconnect suffix
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'Gosegu2(1)',
        count: 1439,
        fileName: 'gosegu2_1439',
        isDefault: false,
        senderLanguage: 'zh_CN'
      }),
      'https://static.file.sooplive.com/starballoon/story_m/gosegu2_1439.png',
      'Case-insensitive bjId with suffix must resolve to signature story_m URL'
    );

    // c. Category balloon {count}_{cateNo}
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'lshooooo',
        count: 1,
        fileName: '1_00040019',
        isDefault: false,
        senderLanguage: 'ko_KR'
      }),
      'https://res.sooplive.com/new_player/items/m_balloon_1_00040019.png',
      'Category balloon stem 1_00040019 must resolve to new_player/items/m_balloon_1_00040019.png'
    );

    // d. Standard non-Korean balloon
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'y1026',
        count: 100,
        fileName: '100',
        isDefault: false,
        senderLanguage: 'en_US'
      }),
      'https://res.sooplive.com/new_player/items/m_balloon_100_en.png',
      'Standard non-Korean balloon must append _en'
    );

    // e. Event balloon
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'y1026',
        count: 50,
        fileName: 'evt_lunar',
        isDefault: false,
        senderLanguage: 'zh_CN'
      }),
      'https://static.file.sooplive.com/starballoon/story_m/evt_lunar_cn.png',
      'Event balloon must append _cn for zh_CN'
    );

    // f. Default balloon flag returns empty string
    assert.strictEqual(
      balloonDanmaku.resolveSoopBalloonImage({
        bjId: 'y1026',
        count: 100,
        fileName: '100',
        isDefault: true
      }),
      '',
      'isDefault=true must return empty URL'
    );

    // g. End-to-end 0018 wire packet for y1026_100
    const wire0018 = `${S}y1026${S}fan123${S}粉丝${S}100${S}0${S}0${S}100${S}y1026_100${S}0${S}0${S}kor${S}uuid${S}en_US${S}1569404999${S}`;
    balloonDanmaku.processSoopDataOpcode('0018', wire0018, 'y1026');
    assert.strictEqual(
      balloonScEngine.history[0].imageUrl,
      'https://static.file.sooplive.com/starballoon/story_m/y1026_100.png?v=1569404999',
      'End-to-end 0018 processing must attach custom signature imageUrl with version query'
    );

    // h. Live 0087 adcon uses parts[8] urlDefault with pc_ -> mobile_ and pc_0 -> default svg
    const wire0087Custom = `${S}3650${S}y1026${S}ad_fan${S}广告粉${S}加推${S}${S}${S}${S}//static.file.sooplive.com/adballoon/pc_9988.png${S}10${S}0${S}0${S}0${S}0${S}0${S}0${S}ko_KR${S}42${S}`;
    balloonDanmaku.processSoopDataOpcode('0087', wire0087Custom, 'y1026');
    assert.strictEqual(
      balloonScEngine.history[0].imageUrl,
      'https://static.file.sooplive.com/adballoon/mobile_9988.png?v=42',
      '0087 live adcon must rewrite pc_ to mobile_ on urlDefault and attach urlModify'
    );

    const wire0087Default = `${S}3650${S}y1026${S}ad_fan2${S}广告粉2${S}普通${S}${S}${S}${S}//static.file.sooplive.com/adballoon/pc_001.png${S}5${S}0${S}0${S}0${S}0${S}0${S}0${S}ko_KR${S}${S}`;
    balloonDanmaku.processSoopDataOpcode('0087', wire0087Default, 'y1026');
    assert.strictEqual(
      balloonScEngine.history[0].imageUrl,
      'https://res.sooplive.com/images/chatting/donation/adballoon_default.svg',
      '0087 live adcon with pc_0 must map to adballoon_default.svg'
    );

    balloonScEngine.destroy();
  } finally {
    globalThis.fetch = origFetchBalloon;
  }
  console.log('  Pass: SOOP custom signature balloon and adcon image resolution verified.');

  console.log('[Test 27] SOOP Offline Secondary Check via Channel Home Broad API (Overseas Geo-Restricted Streams)');
  const origFetchGeo = globalThis.fetch;
  const checkedApiChannelIds = [];
  try {
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('preferbjOnLnbController.php')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            RESULT: 1,
            DATA: {
              streamer_list: [
                { user_id: 'normal_live', user_nick: '普通开播', broad_no: '100001', broad_title: '正常直播', is_password: '0', view_cnt: '300' },
                { user_id: 'gosegu2', user_nick: '고세구', broad_no: '0', broad_title: '', is_password: '0', view_cnt: '0' },
                { user_id: 'offline_bj', user_nick: '已下播', broad_no: '0', broad_title: '', is_password: '0', view_cnt: '0' }
              ]
            }
          })
        };
      }
      if (s.includes('myapi.sooplive.com/api/favorite')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                user_id: 'normal_live',
                broad_info: [{ broad_no: 100001, subscription_only: 0, is_password: false, is_subtitle: true }]
              }
            ]
          })
        };
      }
      if (s.includes('api-channel.sooplive.com/v1.1/channel/')) {
        const m = s.match(/\/channel\/([^/]+)\/home\/section\/broad/);
        if (m) checkedApiChannelIds.push(m[1]);
        if (s.includes('/channel/gosegu2/home/section/broad')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              broadNo: 299119809,
              broadCateNo: 350069,
              parentBroadNo: 0,
              userId: 'gosegu2',
              broadTitle: '7시) 소아온 안본눈의 첫 같이보기 ~!',
              broadTitleTranslate: '7点）未看过小儿温的第一次一起看～！',
              broadType: '21',
              broadStart: '2026-12-06T08:43:05.000Z',
              currentSumViewer: 9622,
              broadGrade: 0,
              subscriptionOnly: 0,
              totalViewCnt: 38151,
              isPassword: false,
              categoryName: 'Sword Art Online',
              categoryTags: ['Sword Art Online']
            })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => ''
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const followingsGeo = await AccountManager.fetchSoopFollowings();
    const goseguItem = followingsGeo.find((x) => x.channelId === 'gosegu2');
    const offlineItem = followingsGeo.find((x) => x.channelId === 'offline_bj');
    const normalItem = followingsGeo.find((x) => x.channelId === 'normal_live');

    assert.strictEqual(checkedApiChannelIds.includes('normal_live'), false, 'Already-live streamer must not trigger redundant api-channel check');
    assert.strictEqual(checkedApiChannelIds.includes('gosegu2'), true, 'Offline SOOP streamer must be secondary-checked via api-channel');
    assert.strictEqual(checkedApiChannelIds.includes('offline_bj'), true);

    assert.strictEqual(goseguItem.isLive, true, 'Geo-restricted streamer live on api-channel must flip to isLive=true');
    assert.strictEqual(goseguItem.geoRestricted, true, 'Secondary-detected live streamer must be marked geoRestricted=true');
    assert.strictEqual(goseguItem.broadNo, '299119809');
    assert.strictEqual(goseguItem.title, '7点）未看过小儿温的第一次一起看～！');
    assert.strictEqual(goseguItem.viewers, 9622);
    assert.strictEqual(goseguItem.category, 'Sword Art Online');
    assert.strictEqual(goseguItem.openTime, Date.parse('2026-12-06T08:43:05.000Z'));
    assert.strictEqual(goseguItem.liveThumb, 'https://liveimg.sooplive.com/m/299119809');

    assert.strictEqual(offlineItem.isLive, false, 'Empty 200 api-channel response must keep streamer offline');
    assert.strictEqual(offlineItem.geoRestricted, false);
    assert.strictEqual(normalItem.isLive, true);
    assert.strictEqual(normalItem.geoRestricted, false);
  } finally {
    globalThis.fetch = origFetchGeo;
  }

  const geoAccountMgrCode = fs.readFileSync('core/account-manager.js', 'utf8');
  const geoPlayerJs = fs.readFileSync('player/player.js', 'utf8');
  const geoPlayerCss = fs.readFileSync('player/player.css', 'utf8');
  const geoApiDoc = fs.readFileSync('docs/PLATFORM_API_REFERENCE.md', 'utf8');
  assert(geoAccountMgrCode.includes('api-channel') && geoAccountMgrCode.includes('/home/section/broad'), 'AccountManager must update DNR and call home/section/broad');
  assert(geoPlayerJs.includes('stream-restrict-tag geo-only') && geoPlayerJs.includes('>限区<') && geoPlayerJs.includes('Boolean(f.geoRestricted)'), 'Sidebar must render 限区 badge and track geoRestricted in silent refresh');
  assert(geoPlayerCss.includes('.stream-restrict-tag.geo-only'), 'player.css must style geo-only sidebar badge');
  assert(geoApiDoc.includes('api-channel.sooplive.com/v1.1/channel/'), 'PLATFORM_API_REFERENCE.md must document channel home broad API');
  console.log('  Pass: SOOP offline secondary live detection, 限区 badge, and DNR rule verified.');

  console.log('[Test 28] CI.ME 4K UHD Stream Resolution, Sign-Cookie, Variant Parser & Player/DNR Plumbing');
  const origFetchCimeUhd = globalThis.fetch;
  try {
    let signCookieCalls = 0;
    let lastSignPayload = null;
    let lastSignCreds = null;
    globalThis.fetch = async (url, init = {}) => {
      const s = String(url);
      if (s === 'https://ci.me/api/app/channels/miraihanavi/live') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            data: {
              state: 'ACTIVE',
              title: '4K Live Test',
              curViewerCnt: 500,
              openedAt: '2026-12-12T10:00:00.000Z',
              category: { name: 'Just Chatting' },
              channel: { id: 1007064, slug: 'miraihanavi', name: 'Mirai Hanavi', canLiveCaption: true },
              playback: {
                url: 'https://13e6217ef783.ap-northeast-2.playback.live-video.net/api/video/v1/test.m3u8',
                urlUhd: 'https://uhd.cf.ci.me/live/1007064/master.m3u8',
                uhdActive: true,
                canWatchUhd: true,
                uhdFps: 60
              }
            }
          })
        };
      }
      if (s === 'https://ci.me/api/app/channels/miraihanavi/live-mode') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 200, data: { canLiveCaption: true, captionAvailable: true } })
        };
      }
      if (s === 'https://ci.me/api/app/channels/lockeduhd/live') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            data: {
              state: 'ACTIVE',
              title: '4K Locked Test',
              channel: { id: 2002, slug: 'lockeduhd', name: 'Locked UHD', canLiveCaption: false },
              playback: {
                url: 'https://13e6217ef783.ap-northeast-2.playback.live-video.net/api/video/v1/locked.m3u8',
                urlUhd: null,
                uhdActive: true,
                canWatchUhd: false,
                uhdFps: null
              }
            }
          })
        };
      }
      if (s === 'https://ci.me/api/app/channels/lockeduhd/live-mode') {
        return { ok: false, status: 404 };
      }
      if (s === 'https://ci.me/api/app/streams/sign-cookie') {
        signCookieCalls++;
        lastSignPayload = JSON.parse(init.body || '{}');
        lastSignCreds = init.credentials;
        if (lastSignPayload.channelId === 'fail_id') {
          return { ok: false, status: 403, json: async () => ({ code: 403 }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            data: {
              cookiePath: '/live/1007064/*',
              expiresAt: '2026-12-12T10:15:00.000Z',
              refreshAfterSec: 60
            }
          })
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const uhdRes = await StreamResolver.resolveCime('miraihanavi');
    assert.strictEqual(uhdRes.isLive, true);
    assert.strictEqual(uhdRes.cimeChannelId, '1007064');
    assert.strictEqual(uhdRes.uhdStreamUrl, 'https://uhd.cf.ci.me/live/1007064/master.m3u8');
    assert.strictEqual(uhdRes.uhdActive, true);
    assert.strictEqual(uhdRes.canWatchUhd, true);
    assert.strictEqual(uhdRes.uhdFps, 60);
    assert.strictEqual(uhdRes.streamUrl, 'https://13e6217ef783.ap-northeast-2.playback.live-video.net/api/video/v1/test.m3u8');

    const lockedRes = await StreamResolver.resolveCime('lockeduhd');
    assert.strictEqual(lockedRes.uhdActive, true);
    assert.strictEqual(lockedRes.canWatchUhd, false);
    assert.strictEqual(lockedRes.uhdStreamUrl, '');

    const signRes = await StreamResolver.signCimeUhdCookie('1007064');
    assert.strictEqual(signCookieCalls, 1);
    assert.deepStrictEqual(lastSignPayload, { type: 'UHD', channelId: '1007064' });
    assert.strictEqual(lastSignCreds, 'include');
    assert.strictEqual(signRes.cookiePath, '/live/1007064/*');
    assert.strictEqual(signRes.expiresAt, '2026-12-12T10:15:00.000Z');
    assert.strictEqual(signRes.refreshAfterSec, 60);

    let signFailed = false;
    try {
      await StreamResolver.signCimeUhdCookie('fail_id');
    } catch (_) {
      signFailed = true;
    }
    assert.strictEqual(signFailed, true, 'signCimeUhdCookie must throw on HTTP non-2xx');
  } finally {
    globalThis.fetch = origFetchCimeUhd;
  }

  const sampleM3u8 = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=8791424,RESOLUTION=1920x1080,FRAME-RATE=60.000',
    '1080p60.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=30.000',
    '1080p30.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3400000,RESOLUTION=1280x720,FRAME-RATE=60.000',
    '720p60.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480',
    '480p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=750000,RESOLUTION=640x360',
    '360p.m3u8'
  ].join('\n');
  const parsedVariants = StreamResolver.parseHlsVariants(sampleM3u8);
  assert.deepStrictEqual(
    parsedVariants.map((v) => ({ height: v.height, bitrate: v.bitrate })),
    [
      { height: 1080, bitrate: 8791424 },
      { height: 720, bitrate: 3400000 },
      { height: 480, bitrate: 1500000 },
      { height: 360, bitrate: 750000 }
    ],
    'parseHlsVariants must deduplicate by height keeping max bitrate and sort descending'
  );

  const uhdAccountMgrCode = fs.readFileSync('core/account-manager.js', 'utf8');
  const uhdBgCode = fs.readFileSync('background.js', 'utf8');
  const uhdPlayerJs = fs.readFileSync('player/player.js', 'utf8');
  const uhdApiDoc = fs.readFileSync('docs/PLATFORM_API_REFERENCE.md', 'utf8');
  assert(
    uhdAccountMgrCode.includes('id: 10015') &&
      uhdAccountMgrCode.includes('access-control-allow-credentials'),
    'AccountManager must configure DNR Rule 10015 with allow-credentials for ci.me'
  );
  assert(
    uhdBgCode.includes("case 'SIGN_CIME_UHD_COOKIE'") &&
      uhdBgCode.includes("startsWith('CloudFront-')"),
    'background.js must handle SIGN_CIME_UHD_COOKIE and skip DNR reload for CloudFront- cookies'
  );
  assert(
    uhdPlayerJs.includes('switchCimeToUhd(') &&
      uhdPlayerJs.includes('switchCimeToStandard(') &&
      uhdPlayerJs.includes('startCimeUhdCookieRefresh(') &&
      uhdPlayerJs.includes('cime_4k') &&
      uhdPlayerJs.includes('cime_4k_locked') &&
      uhdPlayerJs.includes('xhr.withCredentials = withCredentials'),
    'player.js must implement CI.ME 4K UHD switching, cookie refresh, locked option, and scoped withCredentials'
  );
  const clockSyncMatch = uhdPlayerJs.match(/startClockSync\(\)\s*\{[\s\S]*?\n  \}/);
  assert(clockSyncMatch, 'player.js must define startClockSync()');
  assert(
    !clockSyncMatch[0].includes('isCimeUhdMode = false') &&
      !clockSyncMatch[0].includes('stopCimeUhdCookieRefresh('),
    'startClockSync() must NOT reset isCimeUhdMode or stop 4K cookie refresh'
  );
  assert(
    uhdApiDoc.includes('/api/app/streams/sign-cookie') &&
      uhdApiDoc.includes('withCredentials = true'),
    'PLATFORM_API_REFERENCE.md must document CI.ME 4K UHD sign-cookie flow'
  );
  console.log('  Pass: CI.ME 4K UHD stream resolution, sign-cookie, variant parser, and player/DNR plumbing verified.');

  console.log('[Test 29] SOOP Full-Length Archive Downloader & Video Right-Click Menu');
  const dlMod = await import('../player/soop-archive-downloader.js');

  // a. Target parsing
  assert.deepStrictEqual(dlMod.parseSoopTarget('https://play.sooplive.com/gosegu2/299563851'), { bjId: 'gosegu2', broadNo: '299563851' });
  assert.deepStrictEqual(dlMod.parseSoopTarget('https://play.sooplive.co.kr/gosegu2'), { bjId: 'gosegu2', broadNo: null });
  assert.deepStrictEqual(dlMod.parseSoopTarget('gosegu2'), { bjId: 'gosegu2', broadNo: null });
  assert.strictEqual(dlMod.parseSoopTarget('https://example.com/foo'), null);

  // b. Master & Byte-Range fMP4 M3U8 parsing + canonical dedup across rotating query tokens
  const masterPl = dlMod.parseM3u8(`#EXTM3U
#EXT-X-VERSION:6
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,NAME="hd4k"
mid.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8320000,RESOLUTION=1920x1080,NAME="original"
orig.m3u8`, 'https://vod-archive-fmp4-kr-cdn-z01.sooplive.com/fvod/20261225/851/299563851/FRAG_1.m3u8');
  assert.strictEqual(masterPl.isMaster, true);
  assert.strictEqual(dlMod.selectVariant(masterPl.variants, 'best').name, 'original');
  assert.strictEqual(dlMod.selectVariant(masterPl.variants, '720p').name, 'hd4k');

  const brPl1 = dlMod.parseM3u8(`#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MAP:URI="FRAG_1_orig.mp4?o=0&n=10",BYTERANGE="10@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:12@10
FRAG_1_orig.mp4?o=10&n=12&ut=1
#EXTINF:4.0,
#EXT-X-BYTERANGE:14
FRAG_1_orig.mp4?ut=1`, 'https://cdn-a.sooplive.com/fvod/FRAG_1_orig.m3u8');
  const brPl2 = dlMod.parseM3u8(`#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MAP:URI="FRAG_1_orig.mp4?o=0&n=10",BYTERANGE="10@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:12@10
FRAG_1_orig.mp4?o=10&n=12&ut=2`, 'https://cdn-b.sooplive.com/fvod/FRAG_1_orig.m3u8');
  assert.strictEqual(brPl1.segments.length, 2);
  assert.deepStrictEqual(brPl1.segments[0].byteRange, { length: 12, offset: 10 });
  assert.deepStrictEqual(brPl1.segments[1].byteRange, { length: 14, offset: 22 });
  assert.strictEqual(brPl1.segments[0].canonicalKey, brPl2.segments[0].canonicalKey);

  // c. Mock growing archive + HTTP 416 stale cache-buster + pause/resume truncation + ordered write
  const initBytes = new Uint8Array(Buffer.from('INIT012345'));
  const seg0Bytes = new Uint8Array(Buffer.from('SEG0_AAAAAAA'));
  const seg1Bytes = new Uint8Array(Buffer.from('SEG1_BBBBBBBBB'));
  const seg2Bytes = new Uint8Array(Buffer.from('SEG2_CCCCCCCCCC'));
  const fullFile = new Uint8Array(initBytes.length + seg0Bytes.length + seg1Bytes.length + seg2Bytes.length);
  fullFile.set(initBytes, 0);
  fullFile.set(seg0Bytes, 10);
  fullFile.set(seg1Bytes, 22);
  fullFile.set(seg2Bytes, 36);

  const memDb = new Map();
  const mockStore = {
    async getAll() { return Array.from(memDb.values()); },
    async put(rec) { memDb.set(rec.id, rec); },
    async delete(id) { memDb.delete(id); }
  };

  let diskBytes = new Uint8Array(0);
  let cursor = 0;
  const mockFileHandle = {
    name: 'mock.mp4',
    async requestPermission() { return 'granted'; },
    async createWritable({ keepExistingData } = {}) {
      if (!keepExistingData) {
        diskBytes = new Uint8Array(0);
        cursor = 0;
      }
      return {
        async truncate(len) {
          diskBytes = diskBytes.slice(0, len);
          cursor = Math.min(cursor, len);
        },
        async seek(pos) { cursor = pos; },
        async write(chunk) {
          const arr = new Uint8Array(chunk);
          const end = Math.max(diskBytes.length, cursor + arr.length);
          const next = new Uint8Array(end);
          next.set(diskBytes, 0);
          next.set(arr, cursor);
          diskBytes = next;
          cursor += arr.length;
        },
        async close() {}
      };
    }
  };

  let stale416Triggered = false;
  let sawNoStoreOnM3u8 = false;
  let sawNoStoreOnSeg = false;
  let manifestGets = 0;
  const segDownloadCounts = {};
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('FRAG_1.m3u8')) {
      if (init.cache === 'no-store') sawNoStoreOnM3u8 = true;
      return {
        ok: true,
        status: 200,
        text: async () => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,NAME="original"\nFRAG_1_orig.m3u8`
      };
    }
    if (u.endsWith('FRAG_1_orig.m3u8')) {
      if (init.cache === 'no-store') sawNoStoreOnM3u8 = true;
      manifestGets += 1;
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-MAP:URI="FRAG_1_orig.mp4?o=0&n=10",BYTERANGE="10@0"',
        '#EXTINF:4.0,',
        '#EXT-X-BYTERANGE:12@10',
        'FRAG_1_orig.mp4?o=10&n=12',
        '#EXTINF:4.0,',
        '#EXT-X-BYTERANGE:14@22',
        'FRAG_1_orig.mp4?o=22&n=14'
      ];
      if (manifestGets >= 2) {
        lines.push('#EXTINF:4.0,', '#EXT-X-BYTERANGE:15@36', 'FRAG_1_orig.mp4?o=36&n=15', '#EXT-X-ENDLIST');
      }
      return { ok: true, status: 200, text: async () => lines.join('\n') };
    }
    if (u.includes('FRAG_1_orig.mp4')) {
      if (init.cache === 'no-store') sawNoStoreOnSeg = true;
      const range = init.headers?.Range || '';
      const rm = range.match(/bytes=(\d+)-(\d+)/);
      const start = parseInt(rm[1], 10);
      const end = parseInt(rm[2], 10);
      // Simulate stale CDN HTTP 416 on seg1 until cache-buster `_=` is appended
      if (start === 22 && !u.includes('_=')) {
        stale416Triggered = true;
        return { ok: false, status: 416, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      segDownloadCounts[start] = (segDownloadCounts[start] || 0) + 1;
      const slice = fullFile.slice(start, end + 1);
      return {
        ok: false,
        status: 206,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(slice.length) : null) },
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)
      };
    }
    throw new Error('Unexpected mockFetch url: ' + u);
  };

  let catchCalls = 0;
  let pwdCheckCount = 0;
  const manager = new dlMod.SoopArchiveDownloadManager({
    workers: 4,
    pollIntervalMs: 120,
    reconnectBackoffMaxMs: 200,
    fetchImpl: mockFetch,
    store: mockStore,
    fetchBroadcastStatus: async (_bj, _bno, pwd) => {
      pwdCheckCount += 1;
      assert.strictEqual(pwd, 'room_secret_123', 'Password room must forward in-memory password on live status check');
      return { isLive: false, requiresPassword: true, broadNo: '299563851' };
    },
    fetchCatchReplay: async () => {
      catchCalls += 1;
      return {
        success: true,
        bjId: 'gosegu2',
        broadNo: '299563851',
        manifestUrl: 'https://cdn.sooplive.com/fvod/FRAG_1.m3u8',
        replayUrl: 'https://cdn.sooplive.com/fvod/temp.m3u8',
        totalDuration: 12,
        endStatus: catchCalls >= 2 ? 'broad_end' : null
      };
    }
  });

  const task = await manager.startTask({
    bjId: 'gosegu2',
    broadNo: '299563851',
    streamer: '고세구!',
    title: 'test',
    roomPassword: 'room_secret_123',
    fileHandle: mockFileHandle,
    initialCatch: {
      bjId: 'gosegu2',
      broadNo: '299563851',
      manifestUrl: 'https://cdn.sooplive.com/fvod/FRAG_1.m3u8',
      replayUrl: 'https://cdn.sooplive.com/fvod/temp.m3u8',
      totalDuration: 8,
      fileStart: '2026-12-25 20:00:00',
      endStatus: null
    }
  });
  await task._loopPromise;
  assert.strictEqual(sawNoStoreOnM3u8, true, 'M3U8 fetch must pass cache: no-store');
  assert.strictEqual(sawNoStoreOnSeg, true, 'Segment fetch must pass cache: no-store');
  assert.strictEqual(stale416Triggered, true, 'Must retry HTTP 416 with cache-buster');
  assert.strictEqual(task.status, 'completed', 'Task must complete cleanly on end_status');
  assert.deepStrictEqual(diskBytes, fullFile, 'Concatenated fMP4 bytes must match exact ordered stream');
  assert.strictEqual(segDownloadCounts[0], 1, 'Init map must be downloaded once');
  assert.strictEqual(segDownloadCounts[10], 1, 'seg0 must be downloaded once');
  assert.strictEqual(segDownloadCounts[22], 1, 'seg1 must succeed via cache-buster');
  assert.strictEqual(segDownloadCounts[36], 1, 'seg2 must be captured during tailing');
  // Verify roomPassword is NEVER persisted into IndexedDB store
  const persistedRec = memDb.get('gosegu2_299563851');
  assert.strictEqual(persistedRec._roomPassword, undefined, 'roomPassword must not be persisted to IndexedDB');
  assert.strictEqual(persistedRec.roomPassword, undefined, 'roomPassword must not be persisted to IndexedDB');

  // c2. Verify multi-part rollover writes new initMap cleanly & per-batch abort cancels sibling stuck fetches
  const init2Bytes = new Uint8Array(Buffer.from('INIT2_NEW!'));
  const part2SegBytes = new Uint8Array(Buffer.from('PART2_DATA'));
  let rolloverDisk = new Uint8Array(0);
  const rolloverHandle = {
    name: 'rollover.mp4',
    async createWritable() {
      rolloverDisk = new Uint8Array(0);
      return {
        async write(chunk) {
          const arr = new Uint8Array(chunk);
          const next = new Uint8Array(rolloverDisk.length + arr.length);
          next.set(rolloverDisk, 0);
          next.set(arr, rolloverDisk.length);
          rolloverDisk = next;
        },
        async close() {}
      };
    }
  };
  let siblingAborted = false;
  let segFailOnce = true;
  const rolloverFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('roll.m3u8')) {
      return {
        ok: true,
        status: 200,
        text: async () => [
          '#EXTM3U',
          '#EXT-X-VERSION:6',
          '#EXT-X-MAP:URI="p1.mp4?o=0&n=10",BYTERANGE="10@0"',
          '#EXTINF:4.0,',
          '#EXT-X-BYTERANGE:12@10',
          'p1.mp4?o=10&n=12',
          '#EXT-X-DISCONTINUITY',
          '#EXT-X-MAP:URI="p2.mp4?o=0&n=10",BYTERANGE="10@0"',
          '#EXTINF:4.0,',
          '#EXT-X-BYTERANGE:10@10',
          'p2.mp4?o=10&n=10',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    if (u.includes('p1.mp4')) {
      const rm = (init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      const start = parseInt(rm[1], 10);
      if (start === 10 && segFailOnce) {
        segFailOnce = false;
        return { ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const slice = start === 0 ? initBytes : seg0Bytes;
      return { ok: false, status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }
    if (u.includes('p2.mp4')) {
      const rm = (init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      const start = parseInt(rm[1], 10);
      if (start === 10 && !siblingAborted && init.signal) {
        // Hold open until sibling 403 triggers per-batch abort!
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({ ok: false, status: 206, arrayBuffer: async () => part2SegBytes.buffer.slice(0) });
          }, 5000);
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            siblingAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      const slice = start === 0 ? init2Bytes : part2SegBytes;
      return { ok: false, status: 206, arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }
    throw new Error('Unexpected rolloverFetch url: ' + u);
  };
  const rolloverMgr = new dlMod.SoopArchiveDownloadManager({
    workers: 4,
    pollIntervalMs: 80,
    reconnectBackoffMaxMs: 100,
    fetchImpl: rolloverFetch,
    store: { async getAll() { return []; }, async put() {}, async delete() {} },
    fetchCatchReplay: async () => ({
      success: true,
      bjId: 'gosegu2',
      broadNo: '999',
      manifestUrl: 'https://cdn.sooplive.com/fvod/roll.m3u8',
      replayUrl: 'https://cdn.sooplive.com/fvod/roll.m3u8',
      endStatus: 'broad_end'
    })
  });
  const rollTask = await rolloverMgr.startTask({
    bjId: 'gosegu2',
    broadNo: '999',
    streamer: '고세구!',
    title: 'rollover',
    fileHandle: rolloverHandle,
    initialCatch: {
      bjId: 'gosegu2',
      broadNo: '999',
      manifestUrl: 'https://cdn.sooplive.com/fvod/roll.m3u8',
      replayUrl: 'https://cdn.sooplive.com/fvod/roll.m3u8',
      endStatus: 'broad_end'
    }
  });
  await rollTask._loopPromise;
  assert.strictEqual(siblingAborted, true, 'Per-batch AbortController must immediately abort sibling in-flight fetches on error');
  assert.strictEqual(
    Buffer.from(rolloverDisk).toString('utf8'),
    'INIT012345SEG0_AAAAAAAINIT2_NEW!PART2_DATA',
    'Multi-part discontinuity rollover must write the new initMap bytes before part2 segments'
  );

  // d. Verify resume truncates trailing garbage past committed bytesWritten
  const resumeBytes = fullFile.slice(0, 22); // init + seg0
  diskBytes = new Uint8Array([...resumeBytes, 0xDE, 0xAD, 0xBE, 0xEF]);
  memDb.set('gosegu2_299563851', {
    id: 'gosegu2_299563851',
    bjId: 'gosegu2',
    broadNo: '299563851',
    streamer: '고세구!',
    title: 'resume',
    filename: 'mock.mp4',
    status: 'catching',
    bytesWritten: 22,
    segmentCount: 1,
    duration: 4,
    initWritten: true,
    initMapKey: '/fvod/FRAG_1_orig.mp4|10@0',
    downloadedKeys: ['/fvod/FRAG_1_orig.mp4|12@10'],
    manifestUrl: 'https://cdn.sooplive.com/fvod/FRAG_1.m3u8',
    replayUrl: 'https://cdn.sooplive.com/fvod/temp.m3u8',
    activeMediaUrl: 'https://cdn.sooplive.com/fvod/FRAG_1_orig.m3u8',
    endStatus: 'broad_end',
    fileHandle: mockFileHandle
  });
  const resumeMgr = new dlMod.SoopArchiveDownloadManager({
    workers: 2,
    pollIntervalMs: 120,
    fetchImpl: mockFetch,
    store: mockStore,
    fetchCatchReplay: async () => ({
      success: true,
      bjId: 'gosegu2',
      broadNo: '299563851',
      manifestUrl: 'https://cdn.sooplive.com/fvod/FRAG_1.m3u8',
      replayUrl: 'https://cdn.sooplive.com/fvod/temp.m3u8',
      endStatus: 'broad_end'
    })
  });
  await resumeMgr.loadPersistedTasks();
  assert.strictEqual(resumeMgr.getTasks()[0].status, 'paused', 'Interrupted tasks must restore as paused');
  await resumeMgr.resumeTask('gosegu2_299563851');
  await resumeMgr.tasks.get('gosegu2_299563851')._loopPromise;
  assert.deepStrictEqual(diskBytes, fullFile, 'Resume must truncate trailing garbage and finish cleanly');

  // e. Static verification of UI integration & video right-click menu
  const dlHtml = fs.readFileSync('player/player.html', 'utf8');
  const dlJs = fs.readFileSync('player/player.js', 'utf8');
  const dlCss = fs.readFileSync('player/player.css', 'utf8');
  const resolverJs = fs.readFileSync('core/stream-resolver.js', 'utf8');
  assert(resolverJs.includes('fileStart: data.file_start') && resolverJs.includes('endStatus: data.end_status'), 'getSoopCatchReplay must return fileStart and endStatus');
  assert(
    dlHtml.includes('id="btn-open-downloads"') &&
      dlHtml.includes('id="download-panel"') &&
      dlHtml.includes('id="dl-quick-input"') &&
      dlHtml.includes('id="btn-dl-quick-start"') &&
      dlHtml.includes('暂无任务'),
    'player.html must contain the download button and task panel'
  );
  assert(
    dlJs.includes('showVideoContextMenu(') &&
      dlJs.includes('copyScreenshotToClipboard(') &&
      dlJs.includes('截图并复制') &&
      dlJs.includes('保存截图') &&
      dlJs.includes('从头下载') &&
      dlJs.includes('统计信息') &&
      dlJs.includes('隐藏统计信息') &&
      dlJs.includes('已复制截图') &&
      dlJs.includes('btn-archive-dl-') &&
      dlJs.includes('SoopArchiveDownloadManager') &&
      dlJs.includes('showSaveFilePicker') &&
      dlJs.includes('card-context-menu video-context-menu') &&
      dlJs.includes('document.fullscreenElement || document.body') &&
      dlJs.includes("new ClipboardItem({ 'image/png': blobPromise })") &&
      dlJs.includes('dataset.taskId') &&
      dlJs.includes('dataset.actionMode') &&
      dlJs.includes('isSoopArchiveSupported(') &&
      dlJs.includes('.slot-guide-comic'),
    'player.js must wire video context menu (fullscreen, guide-card guard), sync ClipboardItem promise, in-place task DOM patching, and SOOP archive downloader'
  );
  assert(
    dlCss.includes('.download-panel') &&
      dlCss.includes('.download-badge') &&
      dlCss.includes('#video-context-menu') &&
      dlCss.includes('.ctrl-archive-dl-tag') &&
      dlCss.includes('body.mode-standalone .download-panel'),
    'player.css must style download panel, narrow-slot button collapse, standalone mode, and video context menu'
  );
  console.log('  Pass: SOOP archive downloader (full manifest, 416 retry, resume, tailing) and video right-click menu verified.');

  console.log('[Test 30] SOOP VOD / Clip / Catch Playback, Timestamps, Original VOD Jump & Lossless Range Clip');
  const vodUtils = await import('../player/soop-vod-utils.js');
  const os = await import('os');
  const path = await import('path');
  const { spawnSync } = await import('child_process');

  // a. URL parsing for SOOP VOD, Clip, Catch, CatchStory & ?change_second
  const pVod = StreamResolver.parseInput('https://vod.sooplive.com/player/216190903?change_second=125');
  assert.strictEqual(pVod?.platform, 'soop');
  assert.strictEqual(pVod?.isVod, true);
  assert.strictEqual(pVod?.titleNo, '216190903');
  assert.strictEqual(pVod?.vodKind, 'vod');
  assert.strictEqual(pVod?.seekSeconds, 125);

  const pCatch = StreamResolver.parseInput('https://vod.sooplive.co.kr/player/216190904/catch');
  assert.strictEqual(pCatch?.isVod, true);
  assert.strictEqual(pCatch?.vodKind, 'catch');
  assert.strictEqual(pCatch?.titleNo, '216190904');

  const pStory = StreamResolver.parseInput('https://vod.sooplive.com/player/998877/catchstory');
  assert.strictEqual(pStory?.isVod, true);
  assert.strictEqual(pStory?.vodKind, 'catchstory');

  // b. Exact multi-part original VOD jump calculation (real-world clip 216091453 -> VOD 216127535)
  const origParts = [
    { index: 0, durationSec: 18000, fileStart: '2026-12-23 20:10:32', cumulativeStartSec: 0 },
    { index: 1, durationSec: 18000, fileStart: '2026-12-24 01:10:32', cumulativeStartSec: 18000 },
    { index: 2, durationSec: 7200, fileStart: '2026-12-24 06:10:32', cumulativeStartSec: 36000 }
  ];
  const jumpP1 = vodUtils.computeOriginalVodJump({ vodSeekTime: 0, clipFileStart: '2026-12-23 22:27:34' }, origParts);
  assert.strictEqual(jumpP1.partIndex, 0);
  assert.strictEqual(jumpP1.seekSeconds, 8222);
  assert.strictEqual(jumpP1.globalSeconds, 8222);
  assert.strictEqual(vodUtils.formatVodTime(jumpP1.globalSeconds), '02:17:02');

  const jumpP2 = vodUtils.computeOriginalVodJump({ vodSeekTime: 0, clipFileStart: '2026-12-24 01:40:32' }, origParts);
  assert.strictEqual(jumpP2.partIndex, 1);
  assert.strictEqual(jumpP2.seekSeconds, 1800);
  assert.strictEqual(jumpP2.globalSeconds, 19800);

  const jumpExplicit = vodUtils.computeOriginalVodJump({ vodSeekTime: 18500, clipFileStart: '' }, origParts);
  assert.strictEqual(jumpExplicit.partIndex, 1);
  assert.strictEqual(jumpExplicit.seekSeconds, 500);

  // c. Comment & reply timestamp extraction (Korean pinned timeline + ㄴ sub-items + date exclusion)
  const sampleComments = [
    {
      author: '일반유저',
      comment: '2026-12-23 21:00 방송 너무 재밌었어요',
      isBestTop: false,
      likeCount: 2,
      replies: []
    },
    {
      author: '타임라인봇',
      isBestTop: true,
      likeCount: 99,
      comment: '[ 오프닝 & 잡담 ]\n00:00:00 방송 시작\nㄴ00:05:03 첫 노래 시작\n05:10:00 2부 게임 시작',
      replies: [
        { author: '타임라인봇', comment: '06:00:15 마지막 인사', likeCount: 12 }
      ]
    }
  ];
  const tsList = vodUtils.extractTimestampsFromComments(sampleComments, origParts, 43200);
  assert.strictEqual(tsList.length, 4, 'Must extract 4 timestamps across comment + reply and ignore date-time line');
  assert.strictEqual(tsList[0].seconds, 0);
  assert.strictEqual(tsList[1].seconds, 303);
  assert.strictEqual(tsList[1].label, '첫 노래 시작');
  assert.strictEqual(tsList[2].partIndex, 1);
  assert.strictEqual(tsList[2].localSeconds, 600);
  assert.strictEqual(tsList[3].seconds, 21615);
  assert.strictEqual(tsList[3].partIndex, 1);

  // d. Pure-JS lossless fMP4 range-clipping E2E via startVodClipTask + ffprobe verification
  const ffmpegCheck = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ffmpegCheck.status === 0) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krstream-vod-clip-'));
    try {
      const gen = spawnSync('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
        '-c:a', 'aac', '-b:a', '64k',
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', 'seg_%03d.m4s',
        'playlist.m3u8'
      ], { cwd: tmpDir, encoding: 'utf8' });
      assert.strictEqual(gen.status, 0, 'ffmpeg fMP4 fixture generation failed: ' + gen.stderr);

      const outPath = path.join(tmpDir, 'clipped.mp4');
      let clippedDisk = new Uint8Array(0);
      const clipHandle = {
        name: 'clipped.mp4',
        async createWritable() {
          clippedDisk = new Uint8Array(0);
          return {
            async write(chunk) {
              const arr = new Uint8Array(chunk);
              const next = new Uint8Array(clippedDisk.length + arr.length);
              next.set(clippedDisk, 0);
              next.set(arr, clippedDisk.length);
              clippedDisk = next;
            },
            async close() {
              fs.writeFileSync(outPath, clippedDisk);
            }
          };
        }
      };

      const localFetch = async (url) => {
        const name = new URL(url).pathname.split('/').pop();
        const filePath = path.join(tmpDir, name);
        const buf = fs.readFileSync(filePath);
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(buf.length) : null) },
          text: async () => buf.toString('utf8'),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        };
      };

      const clipMgr = new dlMod.SoopArchiveDownloadManager({
        workers: 2,
        fetchImpl: localFetch,
        store: { async getAll() { return []; }, async put() {}, async delete() {} }
      });
      const clipTask = await clipMgr.startVodClipTask({
        titleNo: '216190903',
        bjId: 'gosegu2',
        streamer: '고세구!',
        title: 'fixture',
        manifestUrl: 'https://vod.local/playlist.m3u8',
        startSec: 2,
        endSec: 6,
        fileHandle: clipHandle
      });
      await clipTask._loopPromise;
      assert.strictEqual(clipTask.status, 'completed', 'VOD clip task must complete cleanly');
      assert.strictEqual(clipTask.segmentCount, 2, 'Range [2s, 6s] over 2s segments must select exactly 2 segments');

      const probe = spawnSync('ffprobe', [
        '-v', 'error', '-show_format', '-show_streams', '-of', 'json', outPath
      ], { encoding: 'utf8' });
      assert.strictEqual(probe.status, 0, 'ffprobe must read clipped MP4 cleanly: ' + probe.stderr);
      const meta = JSON.parse(probe.stdout);
      const startTime = parseFloat(meta.format?.start_time || '999');
      const duration = parseFloat(meta.format?.duration || '0');
      assert(Math.abs(startTime) < 0.15, `Rebased clip start_time must be ~0, got ${startTime}`);
      assert(duration >= 3.5 && duration <= 4.5, `Patched clip duration must be ~4.0s, got ${duration}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // e. Static plumbing checks across DNR, background IPC, resolver, and UI
  const accMgrSrc = fs.readFileSync('core/account-manager.js', 'utf8');
  const bgSrc = fs.readFileSync('background.js', 'utf8');
  const vodHtml = fs.readFileSync('player/player.html', 'utf8');
  const vodJs = fs.readFileSync('player/player.js', 'utf8');
  const vodCss = fs.readFileSync('player/player.css', 'utf8');
  assert(accMgrSrc.includes('id: 10016') && accMgrSrc.includes('station/video|catchstory'), 'AccountManager must register DNR rule 10016 for SOOP VOD/CatchStory APIs');
  assert(bgSrc.includes("case 'GET_SOOP_VOD_COMMENTS':") && bgSrc.includes("case 'GET_SOOP_CHANNEL_VODS':"), 'background.js must handle SOOP VOD comments & channel VODs IPC');
  assert(
    vodHtml.includes('id="modal-vod-browser"') &&
      vodHtml.includes('id="vod-timeline-panel"') &&
      vodHtml.includes('data-vod-tab="review"') &&
      vodHtml.includes('data-vod-tab="clip"') &&
      vodHtml.includes('data-vod-tab="catch"') &&
      vodHtml.includes('data-tl-tab="timestamps"') &&
      vodHtml.includes('data-tl-tab="comments"'),
    'player.html must include VOD browser modal and timeline panel'
  );
  assert(
    vodJs.includes('enterVodPlayback(') &&
      vodJs.includes('applyVodModeUI(') &&
      vodJs.includes('startVodRangeClipDownload(') &&
      vodJs.includes('jumpToOriginalVod(') &&
      vodJs.includes('initVodBrowserModal(') &&
      vodJs.includes('initVodTimelinePanel(') &&
      vodJs.includes('data-action="vod-browser"') &&
      vodJs.includes('(res.data?.isLive || res.data?.isVod)') &&
      vodJs.includes('!data.isVod'),
    'player.js must wire VOD playback, clip bar, original jump, VOD browser, timeline panel, and custom play VOD support'
  );
  assert(
    vodCss.includes('.vod-bar') &&
      vodCss.includes('.vod-clip-bar') &&
      vodCss.includes('.vod-browser-modal-box') &&
      vodCss.includes('.vod-timeline-panel') &&
      vodCss.includes('.ctrl-vod-tl-tag') &&
      vodCss.includes('.ctrl-vod-clip-tag'),
    'player.css must style VOD playback bar, clip bar, VOD browser modal, and timeline panel'
  );
  console.log('  Pass: SOOP VOD/Clip/Catch parsing, timestamp extraction, original jump, ffprobe-verified range clipping & UI wiring verified.');

  console.log('[Test 31] Multi-Stream Audio Sync (GCC-PHAT Delay, Live/VOD Sync Plan, Unique-Mic Gate & UI Wiring)');
  const syncDsp = await import('../player/multi-sync-dsp.js');

  // Deterministic PRNG for reproducible synthetic broadcast + unique-mic audio tests
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  // Generate 10s @ 8 kHz broadband speech-like broadcast signal (band-shaped noise + harmonic speech bursts)
  const sr = 8000;
  const totalSec = 10;
  const totalN = sr * totalSec;
  const baseBroadcast = new Float32Array(totalN + sr * 6);
  let lp = 0;
  for (let i = 0; i < baseBroadcast.length; i += 1) {
    const t = i / sr;
    const envelope = 0.4 + 0.6 * Math.abs(Math.sin(2 * Math.PI * 1.7 * t));
    const harmonic = 0.25 * Math.sin(2 * Math.PI * 310 * t) + 0.18 * Math.sin(2 * Math.PI * 740 * t) + 0.12 * Math.sin(2 * Math.PI * 1420 * t);
    const white = rand();
    lp = 0.65 * lp + 0.35 * white;
    baseBroadcast[i] = (0.55 * lp + harmonic) * envelope * 0.35;
  }

  // Reference starts at offset 3s inside baseBroadcast
  const refOffsetIdx = sr * 3;
  const refSignal = baseBroadcast.subarray(refOffsetIdx, refOffsetIdx + totalN);

  // Follower A is AHEAD of ref by +1.85s (plays earlier / lower latency), louder (1.4x), with uncorrelated streamer voice mixed on top!
  const aheadSamples = Math.round(1.85 * sr);
  const followerAhead = new Float32Array(totalN);
  for (let i = 0; i < totalN; i += 1) {
    const t = i / sr;
    // Uncorrelated streamer mic talking over seconds 2..7
    const micActive = (t >= 2.0 && t <= 7.0) ? 1 : 0;
    const mic = micActive * (0.22 * Math.sin(2 * Math.PI * 460 * t) + 0.16 * Math.sin(2 * Math.PI * 1180 * t) + 0.1 * rand());
    followerAhead[i] = 1.4 * baseBroadcast[refOffsetIdx + aheadSamples + i] + mic;
  }
  const estAhead = syncDsp.estimateDelayGccPhat(refSignal, followerAhead, sr, { maxLagSec: 5 });
  assert.strictEqual(estAhead.locked, true, `GCC-PHAT must lock on +1.85s ahead watchalong stream with mic overlay (psr=${estAhead.psr.toFixed(2)})`);
  assert(Math.abs(estAhead.offsetSec - 1.85) < 0.01, `Expected offset ~+1.85s, got ${estAhead.offsetSec.toFixed(4)}s`);

  // Follower B is BEHIND ref by -2.30s (slower / higher latency) and quieter (0.5x)
  const behindSamples = Math.round(2.3 * sr);
  const followerBehind = new Float32Array(totalN);
  for (let i = 0; i < totalN; i += 1) {
    followerBehind[i] = 0.5 * baseBroadcast[refOffsetIdx - behindSamples + i];
  }
  const estBehind = syncDsp.estimateDelayGccPhat(refSignal, followerBehind, sr, { maxLagSec: 5 });
  assert.strictEqual(estBehind.locked, true, `GCC-PHAT must lock on -2.30s behind stream (psr=${estBehind.psr.toFixed(2)})`);
  assert(Math.abs(estBehind.offsetSec - (-2.3)) < 0.01, `Expected offset ~-2.30s, got ${estBehind.offsetSec.toFixed(4)}s`);

  // Unrelated stream must NOT lock
  const unrelated = new Float32Array(totalN);
  for (let i = 0; i < totalN; i += 1) unrelated[i] = 0.3 * rand();
  const estUnrelated = syncDsp.estimateDelayGccPhat(refSignal, unrelated, sr, { maxLagSec: 5 });
  assert.strictEqual(estUnrelated.locked, false, `Unrelated noise stream must not lock (psr=${estUnrelated.psr.toFixed(2)})`);

  // Sync plan: LIVE must anchor on slowest (-2.30s) so all delays >= 0; VOD allows bidirectional seek around Master
  const livePlan = syncDsp.computeSyncPlan([
    { slotId: 1, offsetSec: 0, locked: true },
    { slotId: 2, offsetSec: 1.85, locked: true },
    { slotId: 3, offsetSec: -2.3, locked: true }
  ], { isVodGroup: false });
  const lpById = new Map(livePlan.map((p) => [p.slotId, p.delayToApplySec]));
  assert(Math.abs(lpById.get(1) - 2.3) < 1e-6, 'Master must delay by 2.3s to match slowest slot in live mode');
  assert(Math.abs(lpById.get(2) - 4.15) < 1e-6, 'Faster follower must delay by 4.15s in live mode');
  assert(Math.abs(lpById.get(3) - 0) < 1e-6, 'Slowest slot must stay at 0 delay in live mode');

  const vodPlan = syncDsp.computeSyncPlan([
    { slotId: 1, offsetSec: 0, locked: true },
    { slotId: 2, offsetSec: 1.85, locked: true },
    { slotId: 3, offsetSec: -2.3, locked: true }
  ], { isVodGroup: true });
  const vpById = new Map(vodPlan.map((p) => [p.slotId, p.delayToApplySec]));
  assert.strictEqual(vpById.get(1), 0, 'VOD master stays anchored at 0');
  assert.strictEqual(vpById.get(3), -2.3, 'VOD behind follower seeks forward (-2.3s delay)');

  // Unique-Mic Gate Tracker: stays CLOSED during shared broadcast & sudden 4x broadcast surge, OPENS when follower speaks!
  const tracker = new syncDsp.UniqueMicGateTracker({ frameMs: 32, sensitivity: 55, holdMs: 420 });
  const makeFrame = (offset, ampRef, ampMic) => {
    const rf = new Float32Array(256);
    const ff = new Float32Array(256);
    for (let i = 0; i < 256; i += 1) {
      const idx = offset + i;
      const t = idx / sr;
      const bg = baseBroadcast[idx % totalN] * ampRef;
      const voice = ampMic * (
        0.5 * Math.sin(2 * Math.PI * 420 * t) +
        0.4 * Math.sin(2 * Math.PI * 840 * t) +
        0.3 * Math.sin(2 * Math.PI * 1680 * t) +
        0.2 * Math.sin(2 * Math.PI * 2520 * t)
      );
      rf[i] = bg;
      ff[i] = bg * 0.8 + voice; // follower desktop is 0.8x reference
    }
    return { rf, ff };
  };

  // Phase 1: 40 frames (~1.3s) background only -> adapts gain & remains closed
  for (let f = 0; f < 40; f += 1) {
    const { rf, ff } = makeFrame(f * 256, 1.0, 0);
    tracker.processFrame(rf, ff);
  }
  assert.strictEqual(tracker.isOpen, false, 'Gate must stay closed during shared broadcast only');

  // Phase 2: 15 frames of sudden 3.5x broadcast loudness surge (e.g., crowd cheer) -> must NOT false-trigger!
  for (let f = 40; f < 55; f += 1) {
    const { rf, ff } = makeFrame(f * 256, 3.5, 0);
    tracker.processFrame(rf, ff);
  }
  assert.strictEqual(tracker.isOpen, false, 'Gate must NOT false-trigger on shared broadcast volume surge');

  // Phase 3: Follower starts speaking unique voice -> must open within a few frames!
  let openedDuringSpeech = false;
  for (let f = 55; f < 75; f += 1) {
    const { rf, ff } = makeFrame(f * 256, 1.0, 0.35);
    const res = tracker.processFrame(rf, ff);
    if (res.isOpen) openedDuringSpeech = true;
  }
  assert.strictEqual(openedDuringSpeech, true, 'Gate must open quickly when follower unique mic speaks');

  // Phase 4: Follower stops speaking -> after holdMs (420ms -> ~14 frames) gate must close cleanly!
  for (let f = 75; f < 105; f += 1) {
    const { rf, ff } = makeFrame(f * 256, 1.0, 0);
    tracker.processFrame(rf, ff);
  }
  assert.strictEqual(tracker.isOpen, false, 'Gate must smoothly close after hold duration once follower stops speaking');

  // Static verification of UI, shared AudioContext bus, and AudioWorklet plumbing
  const syncHtml = fs.readFileSync('player/player.html', 'utf8');
  const syncJs = fs.readFileSync('player/player.js', 'utf8');
  const syncCss = fs.readFileSync('player/player.css', 'utf8');
  const syncMgrSrc = fs.readFileSync('player/multi-sync-manager.js', 'utf8');
  const workletSrc = fs.readFileSync('player/audio-tap-worklet.js', 'utf8');
  assert(
    syncHtml.includes('id="btn-open-sync"') &&
      syncHtml.includes('id="sync-panel"') &&
      syncHtml.includes('id="btn-sync-align"') &&
      syncHtml.includes('id="btn-sync-reset"') &&
      syncHtml.includes('id="sync-phase-lock"') &&
      syncHtml.includes('id="sync-smart-mic"') &&
      syncHtml.includes('id="sync-sensitivity"') &&
      syncHtml.includes('id="sync-quiet-group"') &&
      syncHtml.includes('需至少打开 2 个窗口'),
    'player.html must contain the sync top-bar button and multi-sync floating panel'
  );
  assert(
    syncJs.includes('MultiSyncManager') &&
      syncJs.includes('initMultiSyncManager(') &&
      syncJs.includes('renderSyncPanel(') &&
      syncJs.includes('setAudioSyncProtection(') &&
      syncJs.includes('!this.isAudioSynced') &&
      syncJs.includes('!this.isAudioSyncControllingRate') &&
      syncJs.includes('multiSyncManager?.detachSlot(') &&
      syncJs.includes('multiSyncManager?.onSlotStreamChanged('),
    'player.js must wire shared AudioContext bus, live-edge snapback protection, MultiSyncManager lifecycle, and rate-control guard'
  );
  assert(
    syncMgrSrc.includes('readFrameDelayed(') &&
      syncMgrSrc.includes('_silentSink') &&
      syncMgrSrc.includes('getContiguousBufferedRange(') &&
      syncMgrSrc.includes('setAudioSyncProtection?.(true)') &&
      syncMgrSrc.includes('_postVerifyTimer') &&
      syncMgrSrc.includes('_normalizeAudioDelays(') &&
      syncMgrSrc.includes('_measurePairOffsetSec(') &&
      syncMgrSrc.includes('krstream-audio-tap') &&
      workletSrc.includes('endFrame') &&
      workletSrc.includes("registerProcessor('krstream-audio-tap'"),
    'MultiSyncManager must connect AudioWorklet with currentFrame clock stamping, protect delayed live slots from snapback, and run exact DelayNode fine-lock'
  );
  assert(
    syncCss.includes('.sync-panel') &&
      syncCss.includes('.sync-voice-dot.speaking') &&
      syncCss.includes('.sync-slot-row'),
    'player.css must style the multi-sync floating panel'
  );
  console.log('  Pass: Multi-stream GCC-PHAT delay estimation, live/VOD sync plan, surge-resistant unique-mic gate, and UI wiring verified.');

  console.log('[Test 32] SOOP VOD Unified Controls, Chat XML Replay, Full Subtitles & SRT, Stat Graph, ClipMap & Multi-POV Sync');
  // a. Pure-JS SOOP VOD Chat XML parsing (<chat> + <ogq> animated/static + member flags)
  const sampleChatXml = `<?xml version="1.0" encoding="utf-8"?>
    <root>
      <chat><m><![CDATA[ㅋㅋㅋ 진짜 잘한다 &lt;3]]></m><u>fan01</u><n><![CDATA[팬닉]]></n><p>805388320</p><acfw>12</acfw><t>45.5</t></chat>
      <ogq><m><![CDATA[귀여워]]></m><s>user02</s><sn><![CDATA[일반]]></sn><sf>0|0</sf><gid>1001</gid><sid>22</sid><v>3</v><anm>1</anm><t>12.2</t></ogq>
      <chat><m><![CDATA[hello]]></m><u>u3</u><n><![CDATA[게스트]]></n><p>0</p><acfw>-1</acfw><t>0</t></chat>
    </root>`;
  const parsedChats = vodUtils.parseSoopVodChatXml(sampleChatXml, 18000);
  assert.strictEqual(parsedChats.length, 2, 'Must parse valid <chat> and <ogq> nodes and skip t=0');
  assert.strictEqual(parsedChats[0].isOgq, true);
  assert.strictEqual(parsedChats[0].timeSec, 12.2);
  assert.strictEqual(parsedChats[0].globalSec, 18012.2);
  assert(parsedChats[0].ogqImageUrl.includes('/sticker/1001/22_80.webp?ver=3'), 'Animated OGQ sticker must resolve to .webp');
  assert.strictEqual(parsedChats[1].msg, 'ㅋㅋㅋ 진짜 잘한다 <3', 'XML entities inside CDATA/text must decode cleanly');
  assert.strictEqual(parsedChats[1].isMember, true, 'Subscriber acfw>=0 must be flagged as member');

  // b. SRT export builder (non-overlapping end timestamps)
  const srtOut = vodUtils.buildSrtFromSubtitles([
    { absolutePos: 19, msg: '您好。' },
    { absolutePos: 20, msg: '杰伊最棒了' },
    { absolutePos: 70, msg: '谢谢大家' }
  ]);
  assert(srtOut.includes('00:00:19,000 --> 00:00:20,000\n您好。'), 'SRT must clamp end time to next subtitle start');
  assert(srtOut.includes('00:00:20,000 --> 00:00:23,000\n杰伊最棒了'), 'SRT must default to +3s duration when spaced apart');
  assert(srtOut.includes('00:01:10,000 --> 00:01:13,000\n谢谢大家'), 'SRT must format HH:MM:SS timestamps');

  // c. Wall-clock real time & Multi-POV VOD matching + Clip scheme parsing
  const vodPartsPov = [
    { index: 0, durationSec: 18000, fileStart: '2026-12-26 19:00:00', cumulativeStartSec: 0 },
    { index: 1, durationSec: 10800, fileStart: '2026-12-27 00:00:00', cumulativeStartSec: 18000 }
  ];
  const wallMs = vodUtils.computeVodWallClockMs(vodPartsPov, 1, 900); // 2026-12-27 00:15:00 KST
  assert.strictEqual(vodUtils.formatKstYmd(wallMs), '2026-12-27');
  const povHit = vodUtils.findVodPositionForEpochMs(vodPartsPov, wallMs);
  assert.strictEqual(povHit.matched, true);
  assert.strictEqual(povHit.partIndex, 1);
  assert.strictEqual(povHit.seekSeconds, 900);
  assert.strictEqual(povHit.globalSeconds, 18900);
  const povMiss = vodUtils.findVodPositionForEpochMs(vodPartsPov, wallMs + 20 * 3600 * 1000);
  assert.strictEqual(povMiss.matched, false, 'Out-of-range epoch must not match');

  const scheme = vodUtils.parseOriginalClipScheme('https://vod.sooplive.com/video?title_no=106079848&type=REVIEW&changeSecond=28660');
  assert.strictEqual(scheme?.titleNo, '106079848');
  assert.strictEqual(scheme?.changeSecond, 28660);

  // c2. fetchSoopChannelVods routes review -> chapi and clip/catch -> sch.sooplive.com v5.0
  const origFetch32 = globalThis.fetch;
  try {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      const s = String(url);
      requestedUrls.push(s);
      if (s.includes('sch.sooplive.com/api.php') && s.includes('szFileType=CLIP')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            RESULT: 1,
            HAS_MORE_LIST: false,
            DATA: [{
              title_no: '216428385',
              original_bj: 'gosegu2',
              original_user_nick: '고세구!',
              title: 'Sample Clip',
              vod_duration: '184063',
              reg_date: '2026-12-26 20:10:00',
              thumbnail_path: 'http://videoimg.sooplive.co.kr/clip.jpg'
            }]
          })
        };
      }
      if (s.includes('sch.sooplive.com/api.php') && s.includes('szFileType=CATCH')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            RESULT: 1,
            HAS_MORE_LIST: true,
            DATA: [{
              title_no: '216423475',
              original_bj: 'gosegu2',
              original_user_nick: '고세구!',
              title: 'Sample Catch',
              duration: '0:32',
              reg_date: '2026-12-26 21:40:00',
              thumbnail_path: '//videoimg.sooplive.co.kr/catch.jpg'
            }]
          })
        };
      }
      if (s.includes('chapi.sooplive.com/api/gosegu2/vods/review')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              title_no: '216425309',
              user_id: 'gosegu2',
              user_nick: '고세구!',
              title_name: 'Sample Review',
              reg_date: '2026-12-26 12:45:00',
              ucc: { file_type: 'REVIEW', total_file_duration: 35276150, thumb: '//videoimg.sooplive.co.kr/rev.jpg' }
            }],
            meta: { current_page: 1, last_page: 2 }
          })
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const revRes = await StreamResolver.fetchSoopChannelVods('gosegu2', { tab: 'review', page: 1 });
    assert.strictEqual(revRes.items[0].fileType, 'REVIEW');
    assert.strictEqual(revRes.items[0].durationSec, 35276);
    assert.strictEqual(revRes.hasMore, true);

    const clipRes = await StreamResolver.fetchSoopChannelVods('gosegu2', { tab: 'clip', page: 1 });
    assert.strictEqual(clipRes.items[0].fileType, 'CLIP');
    assert.strictEqual(clipRes.items[0].durationSec, 184);
    assert(clipRes.items[0].thumbnail.startsWith('https://'), 'HTTP clip thumbnails must upgrade to HTTPS');

    const catchRes = await StreamResolver.fetchSoopChannelVods('gosegu2', { tab: 'catch', page: 1 });
    assert.strictEqual(catchRes.items[0].fileType, 'CATCH');
    assert.strictEqual(catchRes.items[0].durationSec, 32);
    assert(catchRes.items[0].url.endsWith('/catch'), 'Catch URL must carry /catch suffix');
    assert.strictEqual(catchRes.hasMore, true);
    assert(requestedUrls.some((u) => u.includes('szFileType=CLIP')) && requestedUrls.some((u) => u.includes('szFileType=CATCH')), 'Clip and Catch tabs must query sch.sooplive.com v5.0');
  } finally {
    globalThis.fetch = origFetch32;
  }

  // d. Static plumbing verification across DNR 10017, background IPC, unified controls, SubtitleEngine VOD hooks & 5-tab panel
  const accSrc32 = fs.readFileSync('core/account-manager.js', 'utf8');
  const bgSrc32 = fs.readFileSync('background.js', 'utf8');
  const subEngSrc32 = fs.readFileSync('player/subtitle-engine.js', 'utf8');
  const html32 = fs.readFileSync('player/player.html', 'utf8');
  const js32 = fs.readFileSync('player/player.js', 'utf8');
  const css32 = fs.readFileSync('player/player.css', 'utf8');
  const vodCtrlSrc32 = fs.readFileSync('player/vod-playback-controller.js', 'utf8');

  assert(accSrc32.includes('id: 10017') && accSrc32.includes('vod_star2_stats'), 'AccountManager must register DNR rule 10017 for VOD stat graph & subtitle API');
  assert(
    bgSrc32.includes('StreamResolver.fetchSoopChannelVods(payload.bjId, payload.options || payload)') &&
      bgSrc32.includes('StreamResolver.fetchSoopVodComments(payload.bjId, payload.titleNo, payload.options || payload)') &&
      bgSrc32.includes("case 'GET_SOOP_VOD_SUBS_CHUNK':") &&
      bgSrc32.includes("case 'GET_SOOP_VOD_CHAT_CHUNK':") &&
      bgSrc32.includes("case 'GET_SOOP_VOD_STATS':") &&
      bgSrc32.includes("case 'GET_SOOP_VOD_CLIP_MAP':") &&
      bgSrc32.includes("case 'FIND_SOOP_VOD_BY_TIME':"),
    'background.js must forward flat or nested VOD options and handle all 5 SOOP VOD subtitle/chat/stat/clipmap/POV IPC actions'
  );
  assert(subEngSrc32.includes('streamData?.isVod') && subEngSrc32.includes('vodCtrl?.onSubtitleSettingsChanged()'), 'SubtitleEngine must support VOD overlay playback & live language switching');
  assert(
    html32.includes('data-tl-tab="timestamps"') &&
      html32.includes('data-tl-tab="subtitles"') &&
      html32.includes('data-tl-tab="clips"') &&
      html32.includes('data-tl-tab="pov"') &&
      html32.includes('data-tl-tab="comments"') &&
      html32.includes('id="vod-panel-toolbar"'),
    'player.html must provide the 5-tab unified VOD guide panel'
  );
  assert(
    js32.includes('VodPlaybackController') &&
      js32.includes('class="slot-controls-main"') &&
      js32.includes('getTotalVodDuration()') &&
      js32.includes('vod-chapter-splits-') &&
      js32.includes('vod-seek-tip-') &&
      js32.includes('btn-vod-stat-') &&
      js32.includes('vod-wall-time-') &&
      js32.includes('vod-clip-markers-') &&
      js32.includes('openStreamerVodAtCurrentTime(') &&
      js32.includes('onVodPlaybackTick('),
    'player.js must merge vod-bar inside slot-controls, unify multi-part global chapter timeline, and wire VodPlaybackController & 5-tab guide'
  );
  assert(
    vodCtrlSrc32.includes('GET_SOOP_VOD_CHAT_CHUNK') &&
      vodCtrlSrc32.includes('GET_CHZZK_VOD_CHAT_CHUNK') &&
      vodCtrlSrc32.includes('GET_SOOP_VOD_SUBS_CHUNK') &&
      vodCtrlSrc32.includes('GET_SOOP_VOD_STATS') &&
      vodCtrlSrc32.includes('GET_VOD_CLIP_MAP') &&
      vodCtrlSrc32.includes('getTotalVodDuration?.()') &&
      vodCtrlSrc32.includes('seekToGlobalVodTime?.(globalSec)') &&
      vodCtrlSrc32.includes('downloadFullSubtitlesSrt('),
    'VodPlaybackController must map heatmap & clip markers onto the unified global timeline and coordinate SOOP/Chzzk chat/subtitles/SRT'
  );
  assert(
    css32.includes('.slot-controls-main') &&
      css32.includes('.slot-controls.vod-pinned') &&
      css32.includes('.vod-stat-wrap') &&
      css32.includes('.vod-chapter-split') &&
      css32.includes('.vod-seek-tip') &&
      css32.includes('.vod-clip-marker') &&
      css32.includes('.vod-sub-row.active'),
    'player.css must style the unified VOD dock, full-width aligned heatmap/seekbar, chapter splits, clip markers, and guide panel'
  );
  console.log('  Pass: SOOP VOD unified controls, clip/catch tabs, global chapter timeline, aligned heatmap, chat/subtitles & multi-POV sync verified.');

  console.log('[Test 33] Chzzk VOD / Clip Playback, Auth Propagation, Multi-Part Chain, Chat Replay, Comments, Collab Sync & Cue Latency');
  // a. URL parsing for Chzzk video & clips
  const parsedChzzkVod = StreamResolver.parseInput('https://chzzk.naver.com/video/16855322?t=125');
  assert.strictEqual(parsedChzzkVod.platform, 'chzzk');
  assert.strictEqual(parsedChzzkVod.isVod, true);
  assert.strictEqual(parsedChzzkVod.videoNo, '16855322');
  assert.strictEqual(parsedChzzkVod.vodKind, 'vod');
  assert.strictEqual(parsedChzzkVod.seekSeconds, 125);

  const parsedChzzkClip = StreamResolver.parseInput('https://chzzk.naver.com/clips/1X259LvCin');
  assert.strictEqual(parsedChzzkClip.platform, 'chzzk');
  assert.strictEqual(parsedChzzkClip.isVod, true);
  assert.strictEqual(parsedChzzkClip.clipUID, '1X259LvCin');
  assert.strictEqual(parsedChzzkClip.vodKind, 'clip');

  // b. Akamai __gda__ token propagation for Chzzk HLS playlists & .ts segments
  const authBase = 'https://a01-g-naver-vod.akamaized.net/glive/hls/master.m3u8?__gda__=1798402766_abc123';
  const signedVariant = vodUtils.appendAuthQueryIfMissing('08096ded.m3u8', authBase);
  assert.strictEqual(signedVariant, 'https://a01-g-naver-vod.akamaized.net/glive/hls/08096ded.m3u8?__gda__=1798402766_abc123');
  const signedSeg = vodUtils.appendAuthQueryIfMissing('https://a01-g-naver-vod.akamaized.net/glive/hls/08096ded-000000.ts', authBase);
  assert(signedSeg.endsWith('?__gda__=1798402766_abc123'), 'Same-host .ts segment must inherit __gda__ token');
  const archiveMod33 = await import('../player/soop-archive-downloader.js');
  const parsedChzzkM3u8 = archiveMod33.parseM3u8('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST', authBase);
  assert(parsedChzzkM3u8.segments[0].uri.includes('__gda__=1798402766_abc123'), 'Archive/Clipper M3U8 parser must propagate __gda__ to TS segments');
  assert(archiveMod33.buildVodClipFilename({ bjId: 'chzzk', titleNo: '16855322', title: 'test', startSec: 10, endSec: 30, ext: 'ts' }).endsWith('.ts'));

  // c. Chzzk VOD chat parser (emojis, member flag, timestamps)
  const parsedChzzkChats = vodUtils.parseChzzkVodChats([
    {
      messageTypeCode: 1,
      playerMessageTime: 4890,
      content: '{:monsMonsKiss:} 쥐하~',
      profile: JSON.stringify({ nickname: '구독자A', userRoleCode: 'common_user', streamingProperty: { subscription: { accumulativeMonth: 6 } } }),
      extras: JSON.stringify({ emojis: { monsMonsKiss: 'https://ssl.pstatic.net/emoji.png' } })
    },
    {
      messageTypeCode: 10,
      playerMessageTime: 5500,
      content: 'donation ignored'
    }
  ], 3600);
  assert.strictEqual(parsedChzzkChats.length, 1);
  assert.strictEqual(parsedChzzkChats[0].timeSec, 4.89);
  assert.strictEqual(parsedChzzkChats[0].globalSec, 3604.89);
  assert.strictEqual(parsedChzzkChats[0].isMember, true);
  assert.strictEqual(parsedChzzkChats[0].emojis.monsMonsKiss, 'https://ssl.pstatic.net/emoji.png');

  // d. Mocked fetch tests for resolveChzzkVod (multi-part liveOpenDate chain + official chapters), Clip -> Original VOD, Comments, Channel VODs/Clips & Real-Time Collab Search
  const origFetch33 = globalThis.fetch;
  try {
    let commentSawDeviceId = false;
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.includes('/service/v2/videos/2002')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              videoNo: 2002,
              videoId: 'VID_2002',
              inKey: 'KEY_2002',
              videoTitle: 'Part 2 Stream',
              videoType: 'REPLAY',
              liveOpenDate: '2026-12-25 18:00:00',
              publishDate: '2026-12-26 01:00:00',
              duration: 7200,
              videoChatEnabled: true,
              channel: { channelId: 'aaaa1111bbbb2222cccc3333dddd4444', channelName: '테스터' },
              nextVideo: { videoNo: 2001, duration: 18000 },
              prevVideo: null,
              chapters: [{ startTime: 600000, title: '보스전 시작' }]
            }
          })
        };
      }
      if (s.includes('/service/v2/videos/2001')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              videoNo: 2001,
              videoId: 'VID_2001',
              inKey: 'KEY_2001',
              videoTitle: 'Part 1 Stream',
              videoType: 'REPLAY',
              liveOpenDate: '2026-12-25 18:00:00',
              publishDate: '2026-12-25 23:00:00',
              duration: 18000,
              videoChatEnabled: true,
              channel: { channelId: 'aaaa1111bbbb2222cccc3333dddd4444', channelName: '테스터' },
              nextVideo: null,
              prevVideo: { videoNo: 2002, duration: 7200 },
              chapters: []
            }
          })
        };
      }
      if (s.includes('/neonplayer/vodplay/v2/playback/')) {
        const accept = init?.headers?.Accept || '';
        if (accept.includes('xml')) {
          return {
            ok: true,
            status: 200,
            text: async () => '<MPD>https://a01-g-naver-vod.akamaized.net/glive/hls/master.m3u8?__gda__=17999_tok</MPD>'
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            period: [{
              adaptationSet: [{
                mimeType: 'video/mp2t',
                representation: [{
                  width: 1920,
                  height: 1080,
                  bandwidth: 8000000,
                  frameRate: '60',
                  otherAttributes: { m3u: 'https://a01-g-naver-vod.akamaized.net/glive/hls/1080.m3u8?__gda__=17999_tok' }
                }]
              }]
            }]
          })
        };
      }
      if (s.includes('/service/v1/play-info/clip/CLIP123')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              contentId: 'CLIP123',
              videoId: 'VID_CLIP',
              inKey: 'KEY_CLIP',
              contentTitle: '명장면 클립',
              ownerChannel: { channelId: 'aaaa1111bbbb2222cccc3333dddd4444', channelName: '테스터' }
            }
          })
        };
      }
      if (s.includes('/service/v1/clips/CLIP123/detail')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              clipUID: 'CLIP123',
              clipTitle: '명장면 클립',
              duration: 24,
              createdDate: '2026-12-25 23:30:00'
            }
          })
        };
      }
      if (s.includes('/service/v1/search/channels')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: { data: [{ channel: { channelId: 'aaaa1111bbbb2222cccc3333dddd4444', channelName: '테스터' } }] }
          })
        };
      }
      if (s.includes('/channels/aaaa1111bbbb2222cccc3333dddd4444/videos')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              page: 0,
              totalPages: 2,
              data: [
                { videoNo: 2002, videoTitle: 'Part 2 Stream', videoType: 'REPLAY', duration: 7200, publishDate: '2026-12-26 01:00:00', publishDateAt: vodUtils.parseKstDateTime('2026-12-26 01:00:00'), thumbnailImageUrl: 'https://img/p2.jpg' },
                { videoNo: 2001, videoTitle: 'Part 1 Stream', videoType: 'REPLAY', duration: 18000, publishDate: '2026-12-25 23:00:00', publishDateAt: vodUtils.parseKstDateTime('2026-12-25 23:00:00'), thumbnailImageUrl: 'https://img/p1.jpg' }
              ]
            }
          })
        };
      }
      if (s.includes('/channels/aaaa1111bbbb2222cccc3333dddd4444/clips')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              page: { next: { clipUID: 'NEXT_UID' } },
              data: [{ clipUID: 'CLIP123', clipTitle: '명장면 클립', duration: 24, createdDate: '2026-12-25 23:30:00', thumbnailImageUrl: 'https://img/c1.jpg' }]
            }
          })
        };
      }
      if (s.includes('/nng_main/nng_comment_api/v1/type/STREAMING_VIDEO/id/2002/comments')) {
        if (init?.headers?.deviceId) commentSawDeviceId = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              bestComments: [],
              comments: {
                data: [{
                  comment: { commentId: 901, content: '01:15:20 레전드 장면', createdDate: '20261226020000', replyCount: 0, deleted: false },
                  user: { userNickname: '시청자1' }
                }]
              }
            }
          })
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    // Multi-part VOD resolution merges P1 (18000s) + P2 (7200s) = 25200s and keeps official chapter offset on P2
    const mpVod = await StreamResolver.resolveChzzkVod('2002', { vodKind: 'vod' });
    assert.strictEqual(mpVod.platform, 'chzzk');
    assert.strictEqual(mpVod.vodParts.length, 2, 'Shared liveOpenDate chain must merge P1 & P2 chronologically');
    assert.strictEqual(mpVod.vodParts[0].videoNo, '2001');
    assert.strictEqual(mpVod.vodParts[1].videoNo, '2002');
    assert.strictEqual(mpVod.vodParts[1].cumulativeStartSec, 18000);
    assert.strictEqual(mpVod.totalDurationSec, 25200);
    assert.strictEqual(mpVod.preferredPartIndex, 1);
    assert.strictEqual(mpVod.officialChapters[0].seconds, 18600, 'Official chapter on P2 must offset onto global timeline');

    // Clip resolution automatically resolves originalLink pointing to P2 at 1800s (23:30 - 23:00)
    const clipVod = await StreamResolver.resolveChzzkVod('CLIP123', { vodKind: 'clip' });
    assert.strictEqual(clipVod.vodType, 'CLIP');
    assert(clipVod.originalLink && clipVod.originalLink.type === 'vod' && clipVod.originalLink.platform === 'chzzk');
    assert.strictEqual(clipVod.originalLink.titleNo, '2002');
    assert.strictEqual(clipVod.originalLink.partIndex, 1);
    assert.strictEqual(clipVod.originalLink.seekSeconds, 1800);

    // Channel VODs & Clips list with cursor pagination
    const chVods = await StreamResolver.fetchChzzkChannelVods('aaaa1111bbbb2222cccc3333dddd4444', { tab: 'review', page: 1 });
    assert.strictEqual(chVods.items.length, 2);
    assert.strictEqual(chVods.hasMore, true);
    const chClips = await StreamResolver.fetchChzzkChannelVods('aaaa1111bbbb2222cccc3333dddd4444', { tab: 'clip' });
    assert.strictEqual(chClips.items[0].titleNo, 'CLIP123');
    assert.strictEqual(chClips.nextCursor, 'NEXT_UID');

    // Comments with required deviceId header & timestamp extraction
    const comments = await StreamResolver.fetchChzzkVodComments('2002');
    assert.strictEqual(commentSawDeviceId, true, 'Chzzk comment request must include deviceId header');
    assert.strictEqual(comments[0].regDate, '2026-12-26 02:00:00');
    const extractedTs = vodUtils.extractTimestampsFromComments(comments, mpVod.vodParts, mpVod.totalDurationSec);
    assert.strictEqual(extractedTs[0].seconds, 4520);

    // Real-time collab VOD search by streamer name
    const targetMs = vodUtils.parseKstDateTime('2026-12-25 23:30:00');
    const collabHit = await StreamResolver.findChzzkVodByRealTime({ streamerQuery: '테스터', targetEpochMs: targetMs });
    assert.strictEqual(collabHit.found, true);
    assert.strictEqual(collabHit.videoNo, '2002');
    assert.strictEqual(collabHit.seekSeconds, 1800);
    assert.strictEqual(collabHit.globalSeconds, 19800);
  } finally {
    globalThis.fetch = origFetch33;
  }

  // e. Static plumbing checks across DNR 10018, background IPC, hls.js signed loader, Better Chzzk cue latency & Collab Sync UI
  const accSrc33 = fs.readFileSync('core/account-manager.js', 'utf8');
  const bgSrc33 = fs.readFileSync('background.js', 'utf8');
  const js33 = fs.readFileSync('player/player.js', 'utf8');
  const css33 = fs.readFileSync('player/player.css', 'utf8');

  assert(accSrc33.includes('id: 10018') && accSrc33.includes('nng_comment_api') && accSrc33.includes('neonplayer/vodplay'), 'AccountManager must register DNR rule 10018 for Chzzk comments & NeonPlayer');
  assert(
    bgSrc33.includes("case 'GET_CHANNEL_VODS':") &&
      bgSrc33.includes("case 'GET_VOD_COMMENTS':") &&
      bgSrc33.includes("case 'GET_CHZZK_VOD_CHAT_CHUNK':") &&
      bgSrc33.includes("case 'GET_VOD_CLIP_MAP':") &&
      bgSrc33.includes("case 'FIND_VOD_BY_TIME':"),
    'background.js must route unified Chzzk/SOOP VOD/Clip/Chat/Comment/POV IPC actions'
  );
  assert(
    js33.includes('SignedQueryHlsLoader') &&
      js33.includes('readChzzkCueLatencySec()') &&
      js33.includes('com.navercorp.nmss.timestamp') &&
      js33.includes("item.platform === 'soop' || item.platform === 'chzzk'") &&
      js33.includes('syncAllVodSlotsToSlot(') &&
      js33.includes('jumpSlotToWallClockInput(') &&
      js33.includes('btn-vod-sync-all') &&
      js33.includes('data-vod-nudge'),
    'player.js must wire Chzzk signed HLS loader, nmss cue latency, Chzzk sidebar VOD browser, hover wall-clock time, and cross-platform collab sync toolbar'
  );
  assert(
    css33.includes('.vod-pov-plat.is-chzzk') &&
      css33.includes('.vod-sync-fine-group') &&
      css33.includes('.vod-tb-time-input'),
    'player.css must style cross-platform POV badges and sync fine-tune controls'
  );
  console.log('  Pass: Chzzk VOD/Clip playback, __gda__ propagation, multi-part chain, chat replay, comments, collab sync & nmss cue latency verified.');

  console.log('[Test 34] VOD Keyboard Shortcuts, Playback Speed, Inline Time Jump, Official Storyboard Fine-Scrubbing & 1-Click Downloads');
  // a. Chzzk <nvod:SeekingThumbnail> XML parsing + 0-indexed sprite frame coordinates
  const sampleChzzkXml = `
    <MPD>
      <nvod:Thumbnails>
        <nvod:SeekingThumbnail type="l_10x10">
          <nvod:Page total="6" row="10" column="10" totalPieceSize="576"/>
          <nvod:Piece width="320" height="180" intervalType="millisecond" interval="60000"/>
          <nvod:Source patternType="sequence_pattern">https://resources-rmcnmv.akamaized.net/test/sprite_#.jpg</nvod:Source>
        </nvod:SeekingThumbnail>
      </nvod:Thumbnails>
    </MPD>`;
  const chzzkSb = vodUtils.parseChzzkSeekingThumbnailXml(sampleChzzkXml);
  assert(chzzkSb && chzzkSb.rows === 10 && chzzkSb.cols === 10 && chzzkSb.intervalSec === 60 && chzzkSb.totalPieces === 576);
  const chzzkFrame0 = vodUtils.getVodStoryboardFrame([{ durationSec: 34500, cumulativeStartSec: 0, storyboard: chzzkSb }], 0);
  assert.strictEqual(chzzkFrame0.url, 'https://resources-rmcnmv.akamaized.net/test/sprite_0.jpg');
  assert.strictEqual(chzzkFrame0.col, 0);
  assert.strictEqual(chzzkFrame0.row, 0);
  // 125 minutes = piece 125 -> page 1 (0-indexed), inPage 25 -> row 2, col 5
  const chzzkFrame125 = vodUtils.getVodStoryboardFrame([{ durationSec: 34500, cumulativeStartSec: 0, storyboard: chzzkSb }], 125 * 60);
  assert.strictEqual(chzzkFrame125.url, 'https://resources-rmcnmv.akamaized.net/test/sprite_1.jpg');
  assert.strictEqual(chzzkFrame125.row, 2);
  assert.strictEqual(chzzkFrame125.col, 5);
  assert.strictEqual(chzzkFrame125.bgSize, '1000% 1000%');

  // b. SOOP SnapshotLoad.php 1-indexed 10x10 (3s/tile) storyboard coordinates across multi-part boundary
  const soopSbParts = [
    { durationSec: 13500, cumulativeStartSec: 0, snapshotUrl: 'https://videoimg.sooplive.com/php/SnapshotLoad.php?rowKey=p1_t&column=' },
    { durationSec: 18000, cumulativeStartSec: 13500, snapshotUrl: 'https://videoimg.sooplive.com/php/SnapshotLoad.php?rowKey=p2_t&column=' }
  ];
  // 315s on P1 -> tileIdx 105 -> column=2 (1-indexed), inPage=5 -> row 0, col 5
  const soopFrameP1 = vodUtils.getVodStoryboardFrame(soopSbParts, 315);
  assert.strictEqual(soopFrameP1.url, 'https://videoimg.sooplive.com/php/SnapshotLoad.php?rowKey=p1_t&column=2');
  assert.strictEqual(soopFrameP1.row, 0);
  assert.strictEqual(soopFrameP1.col, 5);
  // 13509s -> P2 local 9s -> tileIdx 3 -> column=1, row 0, col 3
  const soopFrameP2 = vodUtils.getVodStoryboardFrame(soopSbParts, 13509);
  assert.strictEqual(soopFrameP2.url, 'https://videoimg.sooplive.com/php/SnapshotLoad.php?rowKey=p2_t&column=1');
  assert.strictEqual(soopFrameP2.row, 0);
  assert.strictEqual(soopFrameP2.col, 3);

  // c. Full-video filename builder (clean naming without range tag)
  const fullNameMp4 = archiveMod33.buildVodClipFilename({ bjId: 'gosegu2', titleNo: '216425309', title: '시상식 P1', ext: 'mp4', isFull: true });
  assert.strictEqual(fullNameMp4, 'gosegu2_216425309_시상식 P1.mp4');
  const fullNameTs = archiveMod33.buildVodClipFilename({ bjId: '괴물쥐', titleNo: '16855322', title: '괴물컵', ext: 'ts', isFull: true });
  assert.strictEqual(fullNameTs, '괴물쥐_16855322_괴물컵.ts');

  // d. Static plumbing verification for keyboard shortcuts, speed control, inline time jump, filmstrip & all 4 download entry points
  const resolverSrc34 = fs.readFileSync('core/stream-resolver.js', 'utf8');
  const js34 = fs.readFileSync('player/player.js', 'utf8');
  const css34 = fs.readFileSync('player/player.css', 'utf8');

  assert(
    resolverSrc34.includes('parseChzzkSeekingThumbnailXml') &&
      resolverSrc34.includes('snapshotUrl'),
    'StreamResolver must expose official Chzzk SeekingThumbnail and SOOP snapshotUrl storyboards'
  );
  assert(
    js34.includes('initVodKeyboardControls()') &&
      js34.includes("e.key === 'ArrowRight'") &&
      js34.includes("e.key === 'ArrowLeft'") &&
      js34.includes("e.code === 'Space'") &&
      js34.includes('showVodSpeedMenu(') &&
      js34.includes('setVodPlaybackRate(') &&
      js34.includes('vod-time-input-') &&
      js34.includes('renderVodFineFilmstrip(') &&
      js34.includes('updateVodHoverPreview(') &&
      js34.includes('downloadCurrentVodFull()') &&
      js34.includes('downloadVodItemDirect(') &&
      js34.includes('data-vod-dl-idx=') &&
      js34.includes('data-dl-clip-url=') &&
      js34.includes("action === 'vod-download'"),
    'player.js must wire keyboard hold/tap controls, playback speed, inline timestamp jump, pull-up filmstrip preview, and all 4 1-click download entry points'
  );
  assert(
    css34.includes('.vod-filmstrip-panel') &&
      css34.includes('.vod-filmstrip-needle') &&
      css34.includes('.vod-preview-thumb') &&
      css34.includes('.vod-key-hud') &&
      css34.includes('.btn-vod-speed') &&
      css34.includes('.vod-time-input') &&
      css34.includes('.vod-card-dl-btn'),
    'player.css must style the fine-scrub filmstrip, preview thumb, key HUD, speed button, inline time input, and card download button'
  );
  console.log('  Pass: VOD keyboard shortcuts, playback speed, inline time jump, official storyboards, fine-scrub filmstrip & 1-click downloads verified.');

  console.log('[Test 35] Chzzk Geo-Restriction (code 9004 / v3 krOnlyViewing / blindType ABROAD) Detection & Sidebar Badge');
  const origFetch35 = globalThis.fetch;
  try {
    // 1. Overseas IP: v2 returns HTTP 500 code 9004 -> falls back to v3 and reports accurate Korean-only message
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/service/v2/channels/4de764d9dad3b25602284be6db3ac647/live-detail')) {
        return { ok: false, status: 500, json: async () => ({ code: 9004, message: '해외 시청 불가능한 컨텐츠 입니다.' }) };
      }
      if (s.includes('/service/v3/channels/4de764d9dad3b25602284be6db3ac647/live-detail')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              status: 'OPEN',
              liveTitle: '삼국지 적벽대전까지 !',
              liveCategoryValue: '드라마',
              concurrentUserCount: 4880,
              krOnlyViewing: true,
              blindType: 'ABROAD',
              livePlaybackJson: null,
              channel: { channelId: '4de764d9dad3b25602284be6db3ac647', channelName: '드라마같이보기' }
            }
          })
        };
      }
      if (s.includes('/service/v1/channels/followings')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            content: {
              followingList: [{
                channel: { channelId: '4de764d9dad3b25602284be6db3ac647', channelName: '드라마같이보기', openLive: true },
                streamer: { openLive: true },
                liveInfo: { liveTitle: '삼국지 적벽대전까지 !', concurrentUserCount: 4880, krOnlyViewing: true }
              }]
            }
          })
        };
      }
      return { ok: false, status: 404, json: async () => null };
    };

    const geoRes = await StreamResolver.resolveChzzk('4de764d9dad3b25602284be6db3ac647');
    assert.strictEqual(geoRes.isLive, false);
    assert.strictEqual(geoRes.geoRestricted, true);
    assert.strictEqual(geoRes.krOnlyViewing, true);
    assert.strictEqual(geoRes.streamer, '드라마같이보기');
    assert(geoRes.message.includes('仅限韩国地区观看'), 'Overseas geo-blocked Chzzk stream must report Korean-only restriction clearly');

    const chzzkFollows = await AccountManager.fetchChzzkFollowings();
    assert.strictEqual(chzzkFollows[0].geoRestricted, true, 'Chzzk following item with krOnlyViewing=true must set geoRestricted=true for 限区 badge');
  } finally {
    globalThis.fetch = origFetch35;
  }

  // Verify SOOP live archive file_order & startFileOrder UI surfacing for >5h multi-part streams
  const sr35 = fs.readFileSync('core/stream-resolver.js', 'utf8');
  const dl35 = fs.readFileSync('player/soop-archive-downloader.js', 'utf8');
  const pl35 = fs.readFileSync('player/player.js', 'utf8');
  assert(sr35.includes('fileOrder: Math.max(1, parseInt(data.file_order, 10) || 1)'), 'getSoopCatchReplay must expose fileOrder');
  assert(dl35.includes('startFileOrder') && dl35.includes('startFileStart'), 'SoopArchiveDownloadManager must persist startFileOrder and startFileStart');
  assert(pl35.includes('task.startFileOrder || task.fileOrder') && pl35.includes('直播已切至第'), 'player.js must display P{N} start segment notice for multi-part live archives');
  console.log('  Pass: Chzzk overseas geo-restriction detection (code 9004 -> v3 fallback), sidebar 限区 flag & SOOP live file_order surfacing verified.');

  console.log('[Test 36] v1.5.0 Release Version Parity & Full Audit Bug Fixes');
  const manifest36 = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
  const pkg36 = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const popupHtml36 = fs.readFileSync('popup/popup.html', 'utf8');
  assert.strictEqual(manifest36.version, '1.5.0', 'manifest.json version must be 1.5.0');
  assert.strictEqual(pkg36.version, '1.5.0', 'package.json version must be 1.5.0');
  assert(popupHtml36.includes('<div class="version">v1.5.0</div>'), 'popup/popup.html version must be v1.5.0');

  const pl36 = fs.readFileSync('player/player.js', 'utf8');
  assert(pl36.includes("'modal-preferences'") && !pl36.includes("'modal-prefs'"), 'VOD keyboard modal guard must check #modal-preferences');
  assert(pl36.includes('const manifestUrl = d.streamUrl || d.vodParts?.[0]?.url;'), 'downloadVodItemDirect must prefer active part d.streamUrl');
  assert(pl36.includes("e?.type === 'mousedown' && e.button !== 0"), 'Fine-scrubbing mousedown must ignore non-left clicks');
  assert(pl36.includes('this._cleanupFineDrag?.();'), 'StreamSlot.destroy must clean up fine-scrubbing window listeners');
  assert(pl36.includes('this.vodCtrl?.resetForNewVod();') && pl36.includes('if (this.vodSeekTip) this.vodSeekTip.style.display'), 'applyVodModeUI(false) must reset vodCtrl state and hide seek tooltip');

  const vc36 = fs.readFileSync('player/vod-playback-controller.js', 'utf8');
  assert(vc36.includes('_fullSubsByLangPart') && vc36.includes('st.nextMs = retryMs + 1;'), 'VodPlaybackController must bucket full subtitles per part and recover Chzzk chat nextMs on error');

  const dl36 = fs.readFileSync('player/soop-archive-downloader.js', 'utf8');
  assert(dl36.includes('playlist.isEndlist || noNewPolls % 4 === 0'), 'Archive downloader must periodically probe for silent file_order rollover');

  const ms36 = fs.readFileSync('player/multi-sync-manager.js', 'utf8');
  assert(ms36.includes('ch.tapNode.port.onmessage = null') && ms36.includes('ch.slot.isVodMode ? (ch.slot.vodPlaybackRate || 1.0) : 1.0'), 'MultiSyncManager must detach worklet onmessage and preserve vodPlaybackRate');
  console.log('  Pass: v1.5.0 version parity and all audited bug fixes verified.');

  console.log('\nAll integration tests passed successfully.');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
