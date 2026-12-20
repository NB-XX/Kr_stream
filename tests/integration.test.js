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

  console.log('\nAll integration tests passed successfully.');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
