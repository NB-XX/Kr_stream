/**
 * KRStream Direct & Enhancer
 * Unified Stream Resolver for SOOP, Chzzk, and CI.ME
 */

import { AccountManager } from './account-manager.js';
import { SOOP_CATEGORY_MAP } from './soop-categories.js';
import {
  computeOriginalVodJump,
  formatKstYmd,
  formatKstIsoDateTime,
  parseKstDateTime,
  parseTimeInput,
  findVodPositionForEpochMs,
  parseOriginalClipScheme,
  parseChzzkSeekingThumbnailXml
} from '../player/soop-vod-utils.js';

let dynamicSoopCategories = null;

export const PLATFORM_CDNS = {
  soop: [
    { key: 'global', name: 'Global 1', host: 'live-global-cdn-v02.sooplive.com' },
    { key: 'global_kr', name: 'Global KR', host: 'live-global-cdn-v02.sooplive.co.kr' },
    { key: 'kr_zone', name: '韩国本地', host: 'live-pcweb-kr-cdn-z02.sooplive.com' },
    { key: 'original', name: '默认', host: null }
  ],
  chzzk: [
    { key: 'default', name: '默认', host: null },
    { key: 'akamai', name: 'Akamai', host: 'livecloud.akamaized.net' },
    { key: 'pstatic', name: 'LiveCloud', host: 'livecloud.pstatic.net' },
    { key: 'naver_edge', name: 'Naver Edge', host: 'gcdn.navercdn.com' }
  ],
  cime: [
    { key: 'default', name: '默认', host: null },
    { key: 'cloudfront', name: 'CloudFront', host: 'cloudfront' }
  ]
};

const CDN_MAPPING = {
  gs_cdn: 'gs_cdn_pc_web',
  lg_cdn: 'lg_cdn_pc_web'
};

export class StreamResolver {
  /**
   * 针对指定平台和流地址动态切换或重写 CDN
   */
  static applyCdn(streamUrl, platform, cdnKey) {
    if (!streamUrl || !cdnKey || cdnKey === 'default' || cdnKey === 'original' || cdnKey === 'none') {
      return streamUrl;
    }
    try {
      const u = new URL(streamUrl);
      if (platform === 'soop') {
        const item = PLATFORM_CDNS.soop.find((c) => c.key === cdnKey);
        if (item && item.host) {
          u.hostname = item.host;
        }
      } else if (platform === 'chzzk') {
        const item = PLATFORM_CDNS.chzzk.find((c) => c.key === cdnKey);
        if (item && item.host) {
          u.hostname = item.host;
        }
      } else if (platform === 'cime') {
        if (cdnKey === 'cloudfront' && u.hostname.includes('playback.live-video.net')) {
          u.hostname = u.hostname.replace('playback.live-video.net', 'j.cloudfront.hls.live-video.net');
        }
      }
      return u.toString();
    } catch (e) {
      return streamUrl;
    }
  }
  /**
   * 刷新并获取最新的 SOOP 官方中文分类字典 (zh_CN)
   */
  static async refreshSoopCategories() {
    if (dynamicSoopCategories) return dynamicSoopCategories;
    try {
      const res = await fetch('https://live.sooplive.com/script/locale/zh_CN/broad_category.js');
      if (res.ok) {
        const text = await res.text();
        const jsonStr = text.replace(/^\s*var\s+szBroadCategory\s*=\s*/, '').replace(/;\s*$/, '');
        const data = JSON.parse(jsonStr);
        const list = data?.CHANNEL?.BROAD_CATEGORY || [];
        const map = { ...SOOP_CATEGORY_MAP };
        function traverse(arr) {
          if (!Array.isArray(arr)) return;
          for (const item of arr) {
            if (item.cate_no && item.cate_name) {
              map[item.cate_no] = item.cate_name;
            }
            if (item.child && Array.isArray(item.child)) {
              traverse(item.child);
            }
          }
        }
        traverse(list);
        dynamicSoopCategories = map;
        return dynamicSoopCategories;
      }
    } catch (_) {}
    return SOOP_CATEGORY_MAP;
  }

  /**
   * 根据 SOOP 分类编号解析标准中文分类名称
   */
  static getSoopCategoryName(cateNo, fallbackTags = '') {
    if (!cateNo) return fallbackTags || '综合直播';
    const cleanNo = String(cateNo).trim();
    if (dynamicSoopCategories && dynamicSoopCategories[cleanNo]) {
      return dynamicSoopCategories[cleanNo];
    }
    if (SOOP_CATEGORY_MAP[cleanNo]) {
      return SOOP_CATEGORY_MAP[cleanNo];
    }
    // 异步触发增量更新
    this.refreshSoopCategories().catch(() => {});
    return fallbackTags || '综合直播';
  }

  /**
   * 解析任意输入的 URL 或 ID，自动识别平台并获取直播源
   */
  static async resolve(input, options = {}) {
    const parsed = this.parseInput(input);
    if (!parsed) {
      throw new Error('无法识别输入内容，请输入正确的直播间链接或主播ID');
    }

    if (parsed.isDirectHls && parsed.streamUrl) {
      return {
        platform: parsed.platform || 'soop',
        channelId: 'custom',
        streamer: parsed.platform === 'soop' ? 'SOOP 独立直播流' : '自定义直播流',
        title: 'M3U8 直链播放',
        isLive: true,
        hasTimeMachine: false,
        streamUrl: parsed.streamUrl,
        originalStreamUrl: parsed.streamUrl,
        selectedCdn: 'original',
        availableCdns: [],
        openTime: Date.now()
      };
    }

    if (parsed.isVod && parsed.platform === 'soop') {
      return await this.resolveSoopVod(parsed.titleNo, {
        vodKind: parsed.vodKind,
        seekSeconds: parsed.seekSeconds,
        ...options
      });
    }

    if (parsed.isVod && parsed.platform === 'chzzk') {
      return await this.resolveChzzkVod(parsed.videoNo || parsed.clipUID, {
        vodKind: parsed.vodKind,
        seekSeconds: parsed.seekSeconds,
        ...options
      });
    }

    const mergedOptions = { ...options };
    if (parsed.broadNo && !mergedOptions.broadNo) {
      mergedOptions.broadNo = parsed.broadNo;
    }

    switch (parsed.platform) {
      case 'soop':
        return await this.resolveSoop(parsed.id, mergedOptions);
      case 'chzzk':
        return await this.resolveChzzk(parsed.id, mergedOptions);
      case 'cime':
        return await this.resolveCime(parsed.id, mergedOptions);
      default:
        throw new Error(`暂不支持该平台: ${parsed.platform}`);
    }
  }

  static parseInput(input) {
    if (!input || typeof input !== 'string') return null;
    const str = input.trim();

    // 0. 直接 M3U8 直链匹配 (支持直接输入 HLS 直播流或回放流地址播放)
    if (/^https?:\/\/.*\.m3u8(?:\?.*)?$/i.test(str)) {
      const isSoop = str.includes('sooplive') || str.includes('afreecatv');
      const isChzzk = str.includes('chzzk') || str.includes('naver');
      const isCime = str.includes('live-video.net') || str.includes('ci.me');
      const platform = isSoop ? 'soop' : isChzzk ? 'chzzk' : isCime ? 'cime' : 'soop';
      return {
        platform: platform,
        id: 'Direct Stream',
        streamUrl: str,
        isDirectHls: true
      };
    }

    // 0.5 SOOP VOD / 切片 / Catch / CatchStory 链接匹配
    const soopVodMatch = str.match(
      /https?:\/\/vod\.(?:sooplive\.(?:com|co\.kr)|afreecatv\.com)\/(?:player|PLAYER\/STATION)\/([0-9]+)(?:\/(catchstory|catch))?/i
    );
    if (soopVodMatch && soopVodMatch[1]) {
      let seekSeconds = 0;
      try {
        const u = new URL(str);
        const cs = u.searchParams.get('change_second') || u.searchParams.get('second') || u.searchParams.get('t');
        if (cs) seekSeconds = Math.max(0, parseInt(cs, 10) || 0);
      } catch (_) {}
      return {
        platform: 'soop',
        isVod: true,
        titleNo: soopVodMatch[1],
        vodKind: (soopVodMatch[2] || 'vod').toLowerCase(),
        seekSeconds
      };
    }

    // 1. SOOP 匹配 (支持 play.sooplive.com/id, play.sooplive.com/id/12345678, sooplive.co.kr/id 等格式)
    const soopMatch = str.match(/(?:play\.)?(?:sooplive\.(?:com|co\.kr)|afreecatv\.com)\/([a-zA-Z0-9_]+)(?:\/([0-9]+))?/i);
    if (soopMatch && soopMatch[1] && !['watch', 'vod', 'video'].includes(soopMatch[1].toLowerCase())) {
      return {
        platform: 'soop',
        id: soopMatch[1],
        broadNo: soopMatch[2] || undefined
      };
    }

    // 1.5 Chzzk VOD & Clip 链接匹配 (chzzk.naver.com/video/{videoNo}, chzzk.naver.com/clips/{clipUID})
    const chzzkVideoMatch = str.match(/chzzk\.naver\.com\/video\/([0-9]+)/i);
    if (chzzkVideoMatch && chzzkVideoMatch[1]) {
      let seekSeconds = 0;
      try {
        const u = new URL(str);
        const ts = u.searchParams.get('t') || u.searchParams.get('change_second') || u.searchParams.get('second');
        if (ts) seekSeconds = Math.max(0, parseInt(ts, 10) || 0);
      } catch (_) {}
      return {
        platform: 'chzzk',
        isVod: true,
        videoNo: chzzkVideoMatch[1],
        vodKind: 'vod',
        seekSeconds
      };
    }

    const chzzkClipMatch = str.match(/chzzk\.naver\.com\/(?:embed\/clip|clips)\/([a-zA-Z0-9_-]+)/i);
    if (chzzkClipMatch && chzzkClipMatch[1]) {
      return {
        platform: 'chzzk',
        isVod: true,
        clipUID: chzzkClipMatch[1],
        vodKind: 'clip',
        seekSeconds: 0
      };
    }

    // 2. Chzzk 匹配
    const chzzkMatch = str.match(/chzzk\.naver\.com\/(?:live\/)?([a-f0-9]{32})/i);
    if (chzzkMatch) {
      return { platform: 'chzzk', id: chzzkMatch[1] };
    }

    // 3. CI.ME 匹配
    const cimeMatch = str.match(/ci\.me\/(?:@)?([a-zA-Z0-9_-]+)/i);
    if (cimeMatch) {
      return { platform: 'cime', id: cimeMatch[1] };
    }

    // 4. 智能推断
    if (/^[a-f0-9]{32}$/i.test(str)) {
      return { platform: 'chzzk', id: str };
    }
    if (str.startsWith('@')) {
      return { platform: 'cime', id: str.slice(1) };
    }
    if (/^[a-zA-Z0-9_-]{2,30}$/.test(str)) {
      return { platform: 'soop', id: str };
    }

    return null;
  }

  /**
   * ==========================================
   * 1. SOOP (AfreecaTV) 直播解析
   * ==========================================
   */
  static async resolveSoop(channelId, options = {}) {
    const cleanId = channelId.trim();
    const pwd = typeof options.password === 'string' ? options.password : '';

    // 先通过 Station API 快速确认开播状态与广播编号 (防超时)
    let bnoFromStation = options.broadNo || '';
    let titleFromStation = '';
    let streamerFromStation = cleanId;
    let btimeFromStation = 0;
    let subscriptionOnlyFromStation = false;
    let isPasswordFromStation = false;

    try {
      const stRes = await fetch(`https://chapi.sooplive.co.kr/api/${cleanId}/station`, {
        headers: {
          'Origin': 'https://ch.sooplive.co.kr',
          'Referer': `https://ch.sooplive.co.kr/${cleanId}`
        },
        credentials: 'omit'
      });
      if (stRes.ok) {
        const stData = await stRes.json();
        streamerFromStation = stData.station?.user_nick || cleanId;
        if (stData.broad?.broad_no) {
          bnoFromStation = String(stData.broad.broad_no);
          titleFromStation = stData.broad.broad_title || '';
          subscriptionOnlyFromStation = Number(stData.broad.subscription_only || 0) > 0;
          isPasswordFromStation = Boolean(stData.broad.is_password);
        } else if (!stData.broad && !options.broadNo) {
          return {
            platform: 'soop',
            channelId: cleanId,
            streamer: streamerFromStation,
            title: '',
            isLive: false,
            message: '主播当前未开播'
          };
        }
      }
    } catch (e) {
      console.warn('[SOOP] 查询 Station API 降级:', e);
    }

    // 第一步: 查询 live API (默认采用海外/全局纯净模式，直连 GCP CDN 解锁 1080p/1440p)
    // 关键机制: SOOP 对韩国本土 IP 强制推行 P2P 网格策略，若未安装 P2P 插件则严厉限速 540P；
    // 反之，海外/全局请求免除 P2P 限制，直接下发完整 1080p/1440p 全画质。
    // 仅当遭遇极少数特定频道的版权海外锁 (RESULT=-2) 时，才使用韩国住宅 IP 破限重试。
    const endpoints = [
      `https://live.sooplive.co.kr/afreeca/player_live_api.php?bjid=${encodeURIComponent(cleanId)}`,
      `https://live.sooplive.com/afreeca/player_live_api.php?bjid=${encodeURIComponent(cleanId)}`
    ];

    let channel = null;
    let activeEndpoint = endpoints[0];
    let lastErr = null;

    for (const ep of endpoints) {
      try {
        const body1 = new URLSearchParams({
          bid: cleanId,
          bno: bnoFromStation,
          type: 'live',
          pwd: pwd,
          player_type: 'html5',
          stream_type: 'common',
          quality: 'original',
          mode: 'landing',
          from_api: '0',
          is_revive: 'false'
        });

        const res1 = await fetch(ep, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': 'https://play.sooplive.com',
            'Referer': `https://play.sooplive.com/${cleanId}`
          },
          body: body1.toString(),
          credentials: 'omit'
        });

        const data1 = await res1.json();
        if (data1?.CHANNEL) {
          if (data1.CHANNEL.RESULT === 1) {
            channel = data1.CHANNEL;
            activeEndpoint = ep;
            break;
          } else if (data1.CHANNEL.RESULT === -2) {
            // 遭遇海外地区限制，仅针对此房间使用韩国节点 IP 进行破限重试
            console.warn(`[SOOP] 频道 ${cleanId} 遭遇海外地区限制 (RESULT=-2)，切换至韩国住宅 IP 破限重试...`);
            const geoCandidateIps = ['211.234.118.1', '121.134.0.1', '118.235.0.1'];
            for (const ip of geoCandidateIps) {
              try {
                const bodyKr = new URLSearchParams({
                  bid: cleanId,
                  bno: bnoFromStation,
                  type: 'live',
                  pwd: pwd,
                  player_type: 'html5',
                  stream_type: 'common',
                  quality: 'HD',
                  mode: 'landing',
                  from_api: '0',
                  is_revive: 'false',
                  geo_cc: 'KR',
                  acpt_lang: 'ko_KR',
                  svc_lang: 'ko_KR'
                });
                const resKr = await fetch(ep, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Origin': 'https://play.sooplive.com',
                    'Referer': `https://play.sooplive.com/${cleanId}`,
                    'X-Forwarded-For': ip,
                    'Client-IP': ip,
                    'X-Real-IP': ip
                  },
                  body: bodyKr.toString(),
                  credentials: 'omit'
                });
                const dataKr = await resKr.json();
                if (dataKr?.CHANNEL?.RESULT === 1) {
                  channel = dataKr.CHANNEL;
                  activeEndpoint = ep;
                  break;
                }
              } catch (_) {}
            }
            if (channel) break;
          } else {
            channel = data1.CHANNEL;
            activeEndpoint = ep;
            break;
          }
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!channel) {
      throw new Error('SOOP API 请求超时或受阻，请检查网络/节点连接: ' + (lastErr?.message || ''));
    }

    if (channel.RESULT !== 1) {
      if (channel.RESULT === -14) {
        return {
          platform: 'soop',
          channelId: cleanId,
          streamer: channel.BJNICK || streamerFromStation,
          title: channel.TITLE || titleFromStation,
          isLive: false,
          subscriptionOnly: true,
          message: '该直播为会员订阅限定直播'
        };
      }
      if (channel.RESULT === -6) {
        if (channel.BPWD === 'Y' || isPasswordFromStation || pwd) {
          return {
            platform: 'soop',
            channelId: cleanId,
            broadNo: bnoFromStation,
            bno: bnoFromStation,
            streamer: channel.BJNICK || streamerFromStation,
            title: channel.TITLE || titleFromStation,
            isLive: false,
            isPassword: true,
            requiresPassword: true,
            passwordError: Boolean(pwd),
            message: pwd ? '密码错误，请重新输入' : '该直播间需要密码访问'
          };
        }
        throw new Error('该 SOOP 直播需要登录或有年龄/订阅限制，请在浏览器中登录 SOOP 账号后重试');
      }
      if (channel.RESULT === -2) {
        throw new Error('该 SOOP 直播间受主播海外区域锁严格限制，已尝试多路韩国节点调度');
      }
      return {
        platform: 'soop',
        channelId: cleanId,
        streamer: channel.BJNICK || streamerFromStation,
        title: channel.TITLE || titleFromStation,
        isLive: false,
        message: '主播当前未开播'
      };
    }

    const bno = channel.BNO || bnoFromStation;
    const bjNick = channel.BJNICK || streamerFromStation;
    const title = channel.TITLE || titleFromStation;
    const rmd = channel.RMD || 'https://livestream-manager.sooplive.com';
    const btime = parseInt(channel.BTIME || '0', 10);
    const isPasswordRoom = Boolean(channel.BPWD === 'Y' || isPasswordFromStation);

    if (isPasswordRoom && !pwd) {
      return {
        platform: 'soop',
        channelId: cleanId,
        broadNo: bno,
        bno: bno,
        streamer: bjNick,
        title: title,
        isLive: false,
        isPassword: true,
        requiresPassword: true,
        passwordError: false,
        message: '该直播间需要密码访问'
      };
    }

    // 检测主播是否支持 1440p (QHD / 2560x1440)
    const is1440p = Boolean(
      channel.S1440P === 1 ||
      channel.RESOLUTION === '2560x1440' ||
      (Array.isArray(channel.VIEWPRESET) && channel.VIEWPRESET.some((p) => p.label_resolution === '1440'))
    );

    // 确定 CDN 偏好与调度类型: 海外/大陆用户默认优先 Global 1 (gcp_cdn)，彻底解决首尔本地节点 403 阻断
    const prefCdn = (options.cdnPreference && options.cdnPreference !== 'default') ? options.cdnPreference : 'global';
    const cdnKey = prefCdn === 'kr_zone' ? 'lg_cdn_pc_web' : 'gcp_cdn';

    // 确定请求画质: 优先遵循 options.quality; 若未指定且为 1440p 直播，因 SOOP Web 端对 1440p 原画限制需专属 P2P 插件，默认调度 1080p (hd8k) 实现直接点击开播免手动切换
    // 标准直播默认直接查询 common-original-hls
    let targetQuality = options.quality || '';
    if (!targetQuality) {
      targetQuality = is1440p ? 'hd8k' : 'original';
    }

    // 第二步: 获取播放鉴权 Token
    // 纯净海外模式下，SOOP Web 端请求 quality=original 即可签发包含 1080p/1440p 的全局 AID 凭证。
    // 同时保留 Chromecast / OTT 移动端作为强力双重保障。
    let aid = null;
    let ccAuth = null;
    let webAid = null;

    // 2.1 优先请求全局 Web AID (无韩国 IP 污染，SOOP 分配 GCP CDN 全清晰度权限)
    const aidEndpoints = [activeEndpoint, ...endpoints.filter((ep) => ep !== activeEndpoint)];
    for (const aidEp of aidEndpoints) {
      try {
        const body2 = new URLSearchParams({
          bid: cleanId,
          bno: bno,
          type: 'aid',
          pwd: pwd,
          player_type: 'html5',
          stream_type: 'common',
          quality: 'original',
          mode: 'landing',
          from_api: '0',
          is_revive: 'false'
        });

        const res2 = await fetch(aidEp, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': 'https://play.sooplive.com',
            'Referer': `https://play.sooplive.com/${cleanId}`
          },
          body: body2.toString(),
          credentials: 'omit'
        });

        const data2 = await res2.json().catch(() => null);
        if (data2?.CHANNEL?.RESULT === 1 && data2?.CHANNEL?.AID) {
          webAid = data2.CHANNEL.AID;
          break;
        }
      } catch (_) {}
    }

    // 2.2 若 Web AID 未获取到，备用请求 OTT/Chromecast 鉴权 Key
    if (!webAid) {
      const watchEndpoints = [
        'https://api.m.sooplive.com/broad/a/watch',
        'https://api.m.sooplive.co.kr/broad/a/watch'
      ];

      for (const wep of watchEndpoints) {
        try {
          const watchParams = {
            broad_no: bno,
            bj_id: cleanId,
            type: 'aid',
            stream_type: 'common',
            quality: 'original'
          };
          if (pwd) {
            watchParams.broad_pwd = pwd;
            watchParams.pwd = pwd;
          }
          const watchBody = new URLSearchParams(watchParams);
          const resWatch = await fetch(wep, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Origin': 'https://play.sooplive.com',
              'Referer': `https://play.sooplive.com/${cleanId}`,
              'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15'
            },
            body: watchBody.toString(),
            credentials: 'omit'
          });
          if (resWatch.ok) {
            const wdata = await resWatch.json().catch(() => null);
            const key = wdata?.data?.chromecast_authentication_key || wdata?.data?.hls_authentication_key;
            if (key) {
              ccAuth = key;
              break;
            }
          }
        } catch (_) {}
      }
    }

    aid = webAid || ccAuth;
    if (!aid) {
      if (isPasswordRoom || Boolean(pwd)) {
        return {
          platform: 'soop',
          channelId: cleanId,
          broadNo: bno,
          bno: bno,
          streamer: bjNick,
          title: title,
          isLive: false,
          isPassword: true,
          requiresPassword: true,
          passwordError: Boolean(pwd),
          message: pwd ? '密码错误，请重新输入' : '该直播间需要密码访问'
        };
      }
      throw new Error('未能获取 SOOP 播放凭证 AID');
    }

    // 第三步: 调度直播分流服务器，获取真实的 HLS 直播流
    // 优先请求 master 聚合播放列表 (包含 1080p/720p/540p/360p 全清晰度)，实现原画起播与无缝平滑多清晰度切换
    let viewUrl = null;
    if (!options.quality || options.quality === 'original' || options.quality === 'master') {
      try {
        const masterAssignUrl = `${rmd}/broad_stream_assign.html?return_type=${encodeURIComponent(cdnKey)}&use_cors=true&broad_key=${bno}-common-master-hls&player_mode=landing`;
        const resMaster = await fetch(masterAssignUrl, {
          headers: {
            'Origin': 'https://play.sooplive.com',
            'Referer': `https://play.sooplive.com/${cleanId}`
          },
          credentials: 'omit'
        });
        const masterData = await resMaster.json().catch(() => null);
        if (masterData?.view_url) {
          viewUrl = masterData.view_url;
        }
      } catch (_) {}
    }

    // 若未获取到 master 聚合流或指定了单清晰度，请求对应单流 (如 common-original-hls, hd8k, hd4k, hd)
    if (!viewUrl) {
      const qKey = targetQuality === 'original' ? 'common-original-hls' : `common-${targetQuality}-hls`;
      let assignUrl = `${rmd}/broad_stream_assign.html?return_type=${encodeURIComponent(cdnKey)}&use_cors=true&broad_key=${bno}-${qKey}&player_mode=landing`;
      let res3 = await fetch(assignUrl, {
        headers: {
          'Origin': 'https://play.sooplive.com',
          'Referer': `https://play.sooplive.com/${cleanId}`
        },
        credentials: 'omit'
      });
      let assignData = await res3.json().catch(() => null);
      viewUrl = assignData?.view_url;

      // 容灾机制: 若以 original 请求 1440p 流未分配，自动降级调度 1080p (hd8k)
      if (!viewUrl && targetQuality === 'original' && is1440p) {
        console.warn(`[SOOP] 频道 ${cleanId} 1440p 原画调度未响应，自动降级至 1080p (hd8k)...`);
        targetQuality = 'hd8k';
        assignUrl = `${rmd}/broad_stream_assign.html?return_type=${encodeURIComponent(cdnKey)}&use_cors=true&broad_key=${bno}-common-${targetQuality}-hls&player_mode=landing`;
        res3 = await fetch(assignUrl, {
          headers: {
            'Origin': 'https://play.sooplive.com',
            'Referer': `https://play.sooplive.com/${cleanId}`
          },
          credentials: 'omit'
        });
        assignData = await res3.json().catch(() => null);
        viewUrl = assignData?.view_url;
      }
    }

    if (!viewUrl) {
      throw new Error('SOOP 未分配到有效直播流地址，可能正在转码或流未就绪');
    }

    // 第四步: CDN 优化与重写
    const rawStreamUrl = `${viewUrl}?aid=${aid}`;
    const finalStreamUrl = this.applyCdn(rawStreamUrl, 'soop', prefCdn);

    const openTime = btime > 0 ? (Date.now() - btime * 1000) : 0;
    const cateNo = channel.CATE || channel.CATE_NO || '';
    const category = this.getSoopCategoryName(cateNo, channel.CATE_NAME || channel.CATEGORY_NAME || channel.CATEGORY_TAGS || channel.CATEGORY || '');

    return {
      platform: 'soop',
      channelId: cleanId,
      streamer: bjNick,
      title: title,
      isLive: true,
      hasTimeMachine: true,
      bno: bno,
      btime: btime,
      openTime: openTime,
      openDate: openTime > 0 ? new Date(openTime).toISOString() : '',
      streamUrl: finalStreamUrl,
      originalStreamUrl: rawStreamUrl,
      selectedCdn: prefCdn,
      availableCdns: PLATFORM_CDNS.soop,
      chatDomain: channel.CHDOMAIN || '',
      chatPort: channel.CHPT ? parseInt(channel.CHPT, 10) : 8040,
      chatNo: channel.CHATNO || '',
      isSubtitle: !!channel.IS_SUBTITLE || !!channel.SUBTITLE_FLAG,
      subscriptionOnly: Boolean(subscriptionOnlyFromStation || Number(channel.P_MIN_TIER || 0) > 0),
      isPassword: isPasswordRoom,
      fanTicket: channel.FTK || '',
      password: pwd || '',
      thumbnail: `https://liveimg.sooplive.co.kr/m/${bno}`,
      category: category,
      cateNo: cateNo,
      is1440p: is1440p,
      resolution: channel.RESOLUTION || (is1440p ? '2560x1440' : '1920x1080'),
      viewPreset: channel.VIEWPRESET || [],
      selectedQuality: targetQuality,
      qualities: is1440p ? ['original', 'hd8k', 'hd4k', 'hd', 'sd'] : ['original', 'hd4k', 'hd', 'sd']
    };
  }

  /**
   * 获取 SOOP 实时回看 (Catch 归档伪时光机)
   */
  static async getSoopCatchReplay(bjId, broadNo) {
    if (typeof AccountManager !== 'undefined') {
      await AccountManager.setupAllDynamicRules().catch(() => {});
    }

    let cleanBroadNo = broadNo ? String(broadNo).trim() : '';
    const cleanBjId = (bjId || '').trim();

    // 如果未传入 broadNo，自动通过 Station 接口查询当前活跃的 broad_no
    if (!cleanBroadNo && cleanBjId) {
      try {
        const stRes = await fetch(`https://chapi.sooplive.co.kr/api/${cleanBjId}/station`, {
          headers: {
            'Origin': 'https://ch.sooplive.co.kr',
            'Referer': `https://ch.sooplive.co.kr/${cleanBjId}`,
            'Accept': 'application/json'
          },
          credentials: 'include'
        });
        if (stRes.ok) {
          const stData = await stRes.json();
          if (stData.broad?.broad_no) {
            cleanBroadNo = String(stData.broad.broad_no);
          }
        }
      } catch (_) {}
    }

    if (!cleanBroadNo) {
      throw new Error('未检测到正在直播的广播编号 (broad_no)，主播可能未开播');
    }

    const body = new URLSearchParams({
      broad_no: cleanBroadNo,
      bj_id: cleanBjId,
      nCheck: 'CHK',
      szMediaFile: '',
      idx: '-1',
      nTotalDuration: '0',
      file_order: '-1'
    });

    const endpoints = [
      'https://stbbs.sooplive.com/api/video/get_clip_video_info.php',
      'https://stbbs.sooplive.co.kr/api/video/get_clip_video_info.php'
    ];

    let lastError = null;

    for (const ep of endpoints) {
      try {
        const isKr = ep.includes('.co.kr');
        const origin = isKr ? 'https://stbbs.sooplive.co.kr' : 'https://stbbs.sooplive.com';
        const referer = `${origin}/vodclip/index.php/?bj_id=${cleanBjId}&broad_no=${cleanBroadNo}&type=catch&system=html5&second=0&midroll=0`;

        const res = await fetch(ep, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'Origin': origin,
            'Referer': referer,
            'x-requested-with': 'XMLHttpRequest',
            'Accept': 'application/json, text/javascript, */*; q=0.01'
          },
          body: body.toString(),
          credentials: 'include'
        });

        if (res.ok) {
          const data = await res.json();
          if (data && data.url) {
            return {
              success: true,
              replayUrl: data.url,
              tempUrl: data.url,
              manifestUrl: data.media_manifest_path ? (new URL(data.url).origin + data.media_manifest_path) : data.url,
              totalDuration: parseFloat(data.nTotalDuration || 0) || 0,
              fileStart: data.file_start || '',
              fileOrder: Math.max(1, parseInt(data.file_order, 10) || 1),
              startStatus: data.start_status ?? null,
              endStatus: data.end_status ?? null,
              broadNo: String(data.broad_no || cleanBroadNo),
              bjId: String(data.bj_id || cleanBjId)
            };
          } else if (data && data.result === 0) {
            lastError = new Error(data.msg || 'SOOP 实时回看需要登录，请确认已在网页端登录 SOOP');
          } else {
            lastError = new Error(data?.msg || 'SOOP 实时回放流尚未就绪或暂无 Catch 归档');
          }
        } else {
          lastError = new Error(`HTTP ${res.status}`);
        }
      } catch (e) {
        lastError = e;
      }
    }

    throw new Error(lastError?.message || '未能获取 SOOP 实时回放 (Catch 归档) 流地址');
  }

  /**
   * 内部辅助: 请求 SOOP VOD 元数据 (station/video/a/view)
   */
  static async _fetchSoopVodViewRaw(titleNo) {
    const cleanNo = String(titleNo || '').trim();
    if (!cleanNo) throw new Error('缺少录像编号 (title_no)');

    const body = new URLSearchParams({
      nTitleNo: cleanNo,
      nApiLevel: '11',
      nPlaylistIdx: '0'
    });
    const endpoints = [
      'https://api.m.sooplive.com/station/video/a/view',
      'https://api.m.sooplive.co.kr/station/video/a/view'
    ];
    let lastErr = null;
    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'Origin': 'https://vod.sooplive.com',
            'Referer': `https://vod.sooplive.com/player/${cleanNo}`
          },
          body: body.toString(),
          credentials: 'include'
        });
        if (res.ok) {
          const json = await res.json();
          if (json && json.data) return json.data;
        } else {
          lastErr = new Error(`HTTP ${res.status}`);
        }
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(lastErr?.message || '无法获取 SOOP 录像信息');
  }

  static _normalizeSoopVodFiles(files = []) {
    const parts = [];
    let accSec = 0;
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      if (!f || !f.file) continue;
      const durationSec = (Number(f.duration) || 0) / 1000;
      const rawSnap = String(f.snapshot || '').trim();
      const snapshotUrl = rawSnap.startsWith('http://') ? `https://${rawSnap.slice(7)}` : rawSnap;
      parts.push({
        index: parts.length,
        fileOrder: Number(f.file_order) || (parts.length + 1),
        url: String(f.file),
        durationSec,
        fileStart: String(f.file_start || ''),
        fileKey: String(f.file_key || f.file_info_key || ''),
        fileInfoKey: String(f.file_info_key || f.file_key || ''),
        chatUrl: String(f.chat || ''),
        snapshotUrl,
        cumulativeStartSec: accSec
      });
      accSec += durationSec;
    }
    return parts;
  }

  /**
   * 解析 SOOP 录像 (REVIEW / NORMAL)、切片 (CLIP)、Catch 与 CatchStory
   */
  static async resolveSoopVod(titleNo, options = {}) {
    if (typeof AccountManager !== 'undefined') {
      await AccountManager.setupAllDynamicRules().catch(() => {});
    }

    const cleanNo = String(titleNo || '').trim();
    const vodKind = (options.vodKind || 'vod').toLowerCase();

    if (vodKind === 'catchstory') {
      const url = `https://api.m.sooplive.com/catchstory/a/view?aStoryListIdx=&nStoryIdx=${encodeURIComponent(cleanNo)}`;
      const res = await fetch(url, {
        headers: {
          'Origin': 'https://vod.sooplive.com',
          'Referer': `https://vod.sooplive.com/player/${cleanNo}/catchstory`
        },
        credentials: 'include'
      });
      if (!res.ok) throw new Error(`获取 Catch Story 失败 (HTTP ${res.status})`);
      const json = await res.json();
      const blocks = Array.isArray(json?.data) ? json.data : [];
      const parts = [];
      let accSec = 0;
      let firstItem = null;
      for (const block of blocks) {
        if (block?.story_type !== 'catch' || !Array.isArray(block.catch_list)) continue;
        for (const item of block.catch_list) {
          const f0 = item?.files?.[0];
          if (!f0?.file) continue;
          if (!firstItem) firstItem = item;
          const durSec = (Number(f0.duration) || 0) / 1000;
          const rawSnap = String(f0.snapshot || '').trim();
          const snapshotUrl = rawSnap.startsWith('http://') ? `https://${rawSnap.slice(7)}` : rawSnap;
          parts.push({
            index: parts.length,
            fileOrder: parts.length + 1,
            url: String(f0.file),
            durationSec: durSec,
            fileStart: String(f0.file_start || ''),
            fileKey: String(f0.file_info_key || ''),
            fileInfoKey: String(f0.file_info_key || ''),
            chatUrl: String(f0.chat || ''),
            snapshotUrl,
            title: item.title || '',
            titleNo: String(item.title_no || ''),
            cumulativeStartSec: accSec
          });
          accSec += durSec;
        }
      }
      if (parts.length === 0) {
        throw new Error('该 Catch Story 暂无可播放内容');
      }
      return {
        platform: 'soop',
        isVod: true,
        isLive: false,
        vodType: 'CATCHSTORY',
        titleNo: cleanNo,
        channelId: firstItem?.writer_id || firstItem?.bj_id || '',
        streamer: firstItem?.writer_nick || firstItem?.bj_id || 'SOOP Catch',
        title: firstItem?.title || `Catch Story #${cleanNo}`,
        streamUrl: parts[0].url,
        originalStreamUrl: parts[0].url,
        vodParts: parts,
        totalDurationSec: accSec,
        seekSeconds: Math.max(0, Number(options.seekSeconds) || 0),
        originalLink: null,
        thumbnail: firstItem?.thumb ? (firstItem.thumb.startsWith('//') ? `https:${firstItem.thumb}` : firstItem.thumb) : '',
        selectedCdn: 'original',
        availableCdns: []
      };
    }

    const data = await this._fetchSoopVodViewRaw(cleanNo);
    const errCode = Number(data.code || 0);
    if (errCode === -6221) throw new Error('该录像不存在或已被删除');
    if (errCode === -6205) throw new Error('该录像为私密内容，无法访问');

    const parts = this._normalizeSoopVodFiles(Array.isArray(data.files) ? data.files : []);
    if (parts.length === 0) {
      if (data.sub_upload_type) {
        throw new Error('该录像为会员限定内容，请先在浏览器中登录对应会员账号');
      }
      throw new Error('未解析到可播放的录像视频流');
    }

    const fileType = String(data.file_type || (vodKind === 'catch' ? 'CATCH' : 'REVIEW')).toUpperCase();
    const bjId = String(data.bj_id || data.writer_id || '');
    const streamer = String(data.bj_nick || data.writer_nick || bjId || 'SOOP');
    const totalDurationSec = parts.reduce((s, p) => s + p.durationSec, 0) || ((Number(data.total_file_duration) || 0) / 1000);
    const broadNo = data.broad_no ? String(data.broad_no) : '';
    const originalVodNo = data.original_vod ? String(data.original_vod) : '';
    const vodSeekTime = Number(data.vod_seek_time) || 0;

    // Auto-link CLIP / CATCH back to original Replay VOD (with exact part & seek seconds) or live room
    let originalLink = null;
    if (originalVodNo && originalVodNo !== cleanNo) {
      originalLink = {
        type: 'vod',
        titleNo: originalVodNo,
        bjId,
        partIndex: 0,
        seekSeconds: vodSeekTime,
        globalSeconds: vodSeekTime
      };
      try {
        const origRaw = await this._fetchSoopVodViewRaw(originalVodNo);
        const origParts = this._normalizeSoopVodFiles(Array.isArray(origRaw?.files) ? origRaw.files : []);
        const jump = computeOriginalVodJump(
          { vodSeekTime, clipFileStart: parts[0]?.fileStart || data.broad_start || '' },
          origParts
        );
        originalLink = {
          type: 'vod',
          titleNo: originalVodNo,
          bjId: String(origRaw?.bj_id || bjId),
          title: String(origRaw?.title || ''),
          partIndex: jump.partIndex,
          seekSeconds: jump.seekSeconds,
          globalSeconds: jump.globalSeconds
        };
      } catch (_) {}
    } else if ((fileType === 'CATCH' || fileType === 'CLIP' || Number(data.fullbtn_case) === 2) && broadNo && bjId) {
      originalLink = {
        type: 'live',
        bjId,
        broadNo
      };
    }

    const thumbRaw = String(data.thumb || '');
    const thumbnail = thumbRaw.startsWith('//') ? `https:${thumbRaw}` : thumbRaw;

    return {
      platform: 'soop',
      isVod: true,
      isLive: false,
      vodType: fileType,
      titleNo: cleanNo,
      channelId: bjId,
      streamer,
      title: String(data.title || data.full_title || `VOD #${cleanNo}`),
      broadNo,
      broadStart: String(data.broad_start || parts[0]?.fileStart || ''),
      writeTm: String(data.write_tm || ''),
      stationNo: String(data.station_no || ''),
      bbsNo: String(data.bbs_no || ''),
      chatDuration: Number(data.chat_duration) || 300,
      originalClipScheme: String(data.original_clip_scheme || ''),
      streamUrl: parts[0].url,
      originalStreamUrl: parts[0].url,
      vodParts: parts,
      totalDurationSec,
      seekSeconds: Math.max(0, Number(options.seekSeconds) || 0),
      originalLink,
      thumbnail,
      selectedCdn: 'original',
      availableCdns: []
    };
  }

  /**
   * 获取 SOOP 录像/切片评论列表（含置顶时间轴评论的子回复）
   */
  static async fetchSoopVodComments(bjId, titleNo, options = {}) {
    const cleanBj = String(bjId || '').trim();
    const cleanNo = String(titleNo || '').trim();
    if (!cleanBj || !cleanNo) return [];

    const maxPages = Math.max(1, Math.min(5, Number(options.maxPages) || 2));
    const collected = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const url = `https://chapi.sooplive.com/api/${encodeURIComponent(cleanBj)}/title/${encodeURIComponent(cleanNo)}/comment?page=${page}&orderby=reg_date`;
      try {
        const res = await fetch(url, {
          headers: {
            'Origin': 'https://vod.sooplive.com',
            'Referer': `https://vod.sooplive.com/player/${cleanNo}`,
            'Accept': 'application/json'
          },
          credentials: 'omit'
        });
        if (!res.ok) break;
        const json = await res.json();
        const rows = Array.isArray(json?.data) ? json.data : [];
        if (rows.length === 0) break;

        for (const row of rows) {
          const item = {
            id: String(row.p_comment_no || ''),
            author: String(row.user_nick || row.user_id || ''),
            userId: String(row.user_id || ''),
            comment: String(row.comment || ''),
            regDate: String(row.reg_date || ''),
            likeCount: Number(row.like_cnt) || 0,
            replyCount: Number(row.c_comment_cnt) || 0,
            isBestTop: Boolean(row.is_best_top),
            replies: []
          };
          collected.push(item);
        }

        const lastPage = Number(json?.meta?.last_page || 1);
        if (page >= lastPage) break;
      } catch (_) {
        break;
      }
    }

    // Fetch child replies for pinned or timestamp-containing comments (Korean timelines often continue in replies)
    const replyTargets = collected
      .filter((c) => c.id && c.replyCount > 0 && (c.isBestTop || /\d{1,2}:\d{2}/.test(c.comment)))
      .slice(0, 4);

    for (const parent of replyTargets) {
      try {
        const rUrl = `https://chapi.sooplive.com/api/${encodeURIComponent(cleanBj)}/title/${encodeURIComponent(cleanNo)}/comment/${encodeURIComponent(parent.id)}/reply?page=1`;
        const rRes = await fetch(rUrl, {
          headers: {
            'Origin': 'https://vod.sooplive.com',
            'Referer': `https://vod.sooplive.com/player/${cleanNo}`,
            'Accept': 'application/json'
          },
          credentials: 'omit'
        });
        if (rRes.ok) {
          const rJson = await rRes.json();
          const rRows = Array.isArray(rJson?.data) ? rJson.data : [];
          parent.replies = rRows
            .filter((r) => r && r.comment)
            .map((r) => ({
              id: String(r.c_comment_no || ''),
              author: String(r.user_nick || r.user_id || ''),
              comment: String(r.comment || ''),
              regDate: String(r.reg_date || ''),
              likeCount: Number(r.like_cnt) || 0
            }));
        }
      } catch (_) {}
    }

    return collected;
  }

  /**
   * 获取 SOOP 主播频道的录像 (review) / 切片 (clip) / Catch (catch) 列表
   */
  static async fetchSoopChannelVods(bjId, options = {}) {
    const cleanBj = String(bjId || '').trim();
    if (!cleanBj) return { items: [], hasMore: false };

    const tab = (options.tab || 'review').toLowerCase();
    const keyword = String(options.keyword || '').trim();
    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.max(1, Math.min(30, Number(options.perPage) || 20));

    const normalizeThumb = (t) => {
      const s = String(t || '').trim();
      if (!s) return '';
      if (s.startsWith('//')) return `https:${s}`;
      if (s.startsWith('http://')) return `https://${s.slice(7)}`;
      return s;
    };

    const parseDurSec = (row) => {
      const ms = Number(row.vod_duration || row.total_file_duration || row.ucc?.total_file_duration || 0);
      if (ms > 0) return Math.round(ms / 1000);
      if (typeof row.duration === 'string' && row.duration.includes(':')) {
        const parsed = parseTimeInput(row.duration);
        if (parsed !== null) return Math.round(parsed);
      }
      const rawNum = Number(row.duration || 0);
      return rawNum > 10000 ? Math.round(rawNum / 1000) : Math.round(rawNum);
    };

    // SOOP's chapi /vods/clip and /vods/catch endpoints now return REVIEW VODs;
    // sch.sooplive.com v5.0 vodSearch returns authentic CLIP and CATCH lists for the streamer.
    if (tab === 'clip' || tab === 'catch') {
      const fileType = tab === 'catch' ? 'CATCH' : 'CLIP';
      const q = new URLSearchParams({
        l: 'DF',
        m: 'vodSearch',
        w: 'webk',
        isMobile: '0',
        szType: 'json',
        c: 'UTF-8',
        v: '5.0',
        szKeyword: keyword ? `${cleanBj} ${keyword}` : cleanBj,
        nPageNo: String(page),
        nListCnt: String(tab === 'catch' ? 30 : perPage),
        szOrder: 'reg_date',
        szSearchScope: keyword ? 'all' : 'id',
        szContentAttr: 'all',
        nIncludeTranslationMatch: '1',
        szFileType: fileType,
        tab: 'vod',
        location: 'total_search',
        isHashSearch: '0'
      });
      const url = `https://sch.sooplive.com/api.php?${q.toString()}`;
      const res = await fetch(url, {
        headers: { 'Origin': 'https://www.sooplive.com', 'Referer': 'https://www.sooplive.com/', 'Accept': 'application/json' },
        credentials: 'include'
      });
      if (!res.ok) throw new Error(`获取${tab === 'catch' ? ' Catch ' : '切片'}列表失败 (HTTP ${res.status})`);
      const json = await res.json();
      const rows = Array.isArray(json?.DATA) ? json.DATA : [];
      const target = cleanBj.toLowerCase();
      const filtered = rows.filter((r) => {
        if (!r || !r.title_no) return false;
        if (keyword) {
          const origBj = String(r.original_bj || r.bj_id || '').toLowerCase();
          const uId = String(r.user_id || '').toLowerCase();
          if (origBj && origBj !== target && uId !== target) return false;
        }
        return true;
      });
      const items = filtered.map((r) => ({
        titleNo: String(r.title_no),
        bjId: String(r.original_bj || r.bj_id || r.user_id || cleanBj),
        streamer: String(r.original_user_nick || r.bj_nick || r.user_nick || cleanBj),
        title: String(r.title || r.b_title || r.title_name || ''),
        fileType,
        durationSec: parseDurSec(r),
        regDate: String(r.reg_date || '').slice(0, 10),
        thumbnail: normalizeThumb(r.thumbnail_path || r.mobile_thumbnail_path || r.thumb || r.ucc?.thumb),
        url: fileType === 'CATCH'
          ? `https://vod.sooplive.com/player/${r.title_no}/catch`
          : `https://vod.sooplive.com/player/${r.title_no}`
      }));
      return {
        items,
        hasMore: Boolean(json?.HAS_MORE_LIST === true || json?.HAS_MORE_LIST === 'Y')
      };
    }

    const params = new URLSearchParams({
      keyword,
      orderby: 'reg_date',
      page: String(page),
      per_page: String(perPage),
      field: 'title,contents,user_nick,user_id'
    });
    const url = `https://chapi.sooplive.com/api/${encodeURIComponent(cleanBj)}/vods/review?${params.toString()}`;
    const res = await fetch(url, {
      headers: {
        'Origin': 'https://ch.sooplive.com',
        'Referer': `https://ch.sooplive.com/${cleanBj}`,
        'Accept': 'application/json'
      },
      credentials: 'omit'
    });
    if (!res.ok) throw new Error(`获取录像列表失败 (HTTP ${res.status})`);
    const json = await res.json();
    const rows = Array.isArray(json?.data) ? json.data : [];

    const items = rows
      .filter((r) => r && r.title_no)
      .map((r) => {
        const ft = String(r.ucc?.file_type || r.file_type || 'REVIEW').toUpperCase();
        return {
          titleNo: String(r.title_no),
          bjId: String(r.user_id || cleanBj),
          streamer: String(r.user_nick || cleanBj),
          title: String(r.title_name || r.title || ''),
          fileType: ft,
          durationSec: parseDurSec(r),
          regDate: String(r.reg_date || '').slice(0, 10),
          thumbnail: normalizeThumb(r.ucc?.thumb || r.thumbnail_path),
          url: `https://vod.sooplive.com/player/${r.title_no}`
        };
      });

    const currentPage = Number(json?.meta?.current_page || page);
    const lastPage = Number(json?.meta?.last_page || page);
    return {
      items,
      hasMore: currentPage < lastPage
    };
  }

  /**
   * 拉取单个 30 分钟分片的 SOOP 录播字幕
   */
  static async fetchSoopVodSubtitlesChunk({ titleNo, fileInfoKey, lang = 'zh_CN', startTime = 0 }) {
    const cleanNo = String(titleNo || '').trim();
    const cleanKey = String(fileInfoKey || '').trim();
    if (!cleanNo || !cleanKey) return { list: [] };

    const url = `https://translate-api.sooplive.co.kr/subtitle/vod/${encodeURIComponent(cleanNo)}?lang=${encodeURIComponent(lang)}&fileInfoKey=${encodeURIComponent(cleanKey)}&startTime=${Math.max(0, Math.floor(Number(startTime) || 0))}`;
    try {
      const res = await fetch(url, {
        headers: {
          'Origin': 'https://vod.sooplive.com',
          'Referer': `https://vod.sooplive.com/player/${cleanNo}`,
          'Accept': 'application/json'
        },
        credentials: 'omit'
      });
      if (!res.ok) return { list: [] };
      const json = await res.json();
      const list = Array.isArray(json?.list)
        ? json.list.map((it) => ({ msg: String(it.msg || ''), pos: Number(it.pos) || 0 }))
        : [];
      return { list };
    } catch (_) {
      return { list: [] };
    }
  }

  /**
   * 拉取单个 5 分钟分片的 SOOP 录播聊天 XML (ChatLoadSplit.php)
   */
  static async fetchSoopVodChatChunk({ chatUrl, startTime = 0 }) {
    const base = String(chatUrl || '').trim();
    if (!base) return { xml: '' };
    try {
      const u = new URL(base);
      u.searchParams.set('startTime', String(Math.max(0, Math.floor(Number(startTime) || 0))));
      const res = await fetch(u.toString(), {
        headers: {
          'Origin': 'https://vod.sooplive.com',
          'Referer': 'https://vod.sooplive.com/'
        },
        credentials: 'omit'
      });
      if (!res.ok) return { xml: '' };
      return { xml: await res.text() };
    } catch (_) {
      return { xml: '' };
    }
  }

  /**
   * 拉取 SOOP 录播热度统计曲线 (聊天 / 观众 / UP)
   */
  static async fetchSoopVodStats({ titleNo, stationNo, bbsNo, mode = 'chat' }) {
    const cleanNo = String(titleNo || '').trim();
    const cleanSt = String(stationNo || '').trim();
    const cleanBbs = String(bbsNo || '').trim();
    if (!cleanNo || !cleanSt || !cleanBbs) {
      throw new Error('该视频无统计曲线数据');
    }

    const modeMap = {
      chat: { module: 'BjChatCnt', nIdx: '3' },
      viewer: { module: 'BjViewCnt', nIdx: '1' },
      up: { module: 'BjUpCnt', nIdx: '5' }
    };
    const cfg = modeMap[mode] || modeMap.chat;
    const body = new URLSearchParams({
      szAction: 'view',
      nDeviceType: '1',
      nTitleNo: cleanNo,
      szLang: 'ko_KR',
      nStationNo: cleanSt,
      nBbsNo: cleanBbs,
      szType: 'bj',
      szModule: cfg.module,
      szSysType: 'html5',
      szLoginId: '',
      nIdx: cfg.nIdx
    });

    const res = await fetch('https://apisabana.sooplive.com/service/vod_star2_stats.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Origin': 'https://vod.sooplive.com',
        'Referer': `https://vod.sooplive.com/player/${cleanNo}`,
        'Accept': 'application/json, text/plain, */*'
      },
      body: body.toString(),
      credentials: 'include'
    });
    if (!res.ok) throw new Error(`获取热度曲线失败 (HTTP ${res.status})`);
    const json = await res.json();
    const cnt = json?.result === 1 && Array.isArray(json.data?.cnt) ? json.data.cnt : null;
    if (!cnt || cnt.length === 0) throw new Error('暂无热度统计数据');
    return {
      mode,
      cnt,
      text: String(json.data?.text || '%s')
    };
  }

  /**
   * 扫描本录播衍生的所有用户切片 (CLIP) 与 Catch，并解析各自在原录播中的时间位置
   */
  static async fetchSoopVodClipMap({ bjId, titleNo, broadStart = '', vodParts = [] }) {
    const cleanBj = String(bjId || '').trim();
    const cleanNo = String(titleNo || '').trim();
    if (!cleanBj || !cleanNo) return { items: [] };

    const startMs = parseKstDateTime(broadStart) || (Date.now() - 14 * 86400 * 1000);
    const startYmd = formatKstYmd(startMs - 86400 * 1000);
    const endYmd = formatKstYmd(Math.min(Date.now(), startMs + 30 * 86400 * 1000));

    const searchKind = async (fileType) => {
      const collected = [];
      for (let page = 1; page <= 3; page += 1) {
        const q = new URLSearchParams({
          l: 'DF', m: 'vodSearch', w: 'webk', isMobile: '0', szType: 'json', c: 'UTF-8', v: '5.0',
          szKeyword: cleanBj,
          nPageNo: String(page),
          nListCnt: '30',
          szOrder: 'reg_date',
          szSearchScope: 'id',
          szContentAttr: 'all',
          nIncludeTranslationMatch: '1',
          szFileType: fileType,
          szTerm: 'period_select',
          szStartDate: startYmd,
          szEndDate: endYmd,
          tab: 'vod',
          location: 'total_search',
          isHashSearch: '0'
        });
        const res = await fetch(`https://sch.sooplive.com/api.php?${q.toString()}`, {
          headers: { 'Accept': 'application/json, text/plain, */*' },
          credentials: 'include'
        });
        if (!res.ok) break;
        const json = await res.json();
        if (!json || json.RESULT !== 1 || !Array.isArray(json.DATA)) break;
        for (const row of json.DATA) {
          if (row && String(row.org_title_no || '') === cleanNo && row.title_no) {
            collected.push({ ...row, _kind: fileType });
          }
        }
        if (!json.HAS_MORE_LIST || json.DATA.length < 30) break;
      }
      return collected;
    };

    const [clips, catches] = await Promise.all([
      searchKind('CLIP').catch(() => []),
      searchKind('CATCH').catch(() => [])
    ]);

    const seen = new Set();
    const candidates = [...clips, ...catches].filter((r) => {
      const id = String(r.title_no);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0, 36);

    // Resolve exact start seconds in parent VOD (concurrency 6)
    const items = [];
    const concurrency = 6;
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const row = candidates[cursor++];
        const id = String(row.title_no);
        try {
          const info = await this._fetchSoopVodViewRaw(id);
          const scheme = parseOriginalClipScheme(info?.original_clip_scheme || '');
          let globalSeconds = scheme && scheme.titleNo === cleanNo ? scheme.changeSecond : 0;
          if (!globalSeconds) {
            const jump = computeOriginalVodJump(
              {
                vodSeekTime: Number(info?.vod_seek_time) || 0,
                clipFileStart: info?.files?.[0]?.file_start || info?.broad_start || ''
              },
              vodParts
            );
            globalSeconds = jump.globalSeconds;
          }
          const thumbRaw = String(row.thumbnail_path || row.mobile_thumbnail_path || row.thumb || info?.thumb || '');
          const kind = row._kind === 'CATCH' ? 'CATCH' : 'CLIP';
          items.push({
            titleNo: id,
            kind,
            title: String(row.title || info?.title || `${kind} #${id}`),
            seconds: Math.max(0, Math.floor(globalSeconds || 0)),
            durationSec: Math.round((Number(row.vod_duration || row.total_file_duration || info?.total_file_duration || 0)) / 1000),
            thumbnail: thumbRaw.startsWith('//') ? `https:${thumbRaw}` : (thumbRaw.startsWith('http://') ? `https://${thumbRaw.slice(7)}` : thumbRaw),
            url: kind === 'CATCH'
              ? `https://vod.sooplive.com/player/${id}/catch`
              : `https://vod.sooplive.com/player/${id}`
          });
        } catch (_) {}
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));
    items.sort((a, b) => a.seconds - b.seconds);
    return { items };
  }

  /**
   * VOD Master 同时间点多视角检索：按真实时刻查找指定主播覆盖该时刻的录播及精确跳转位置
   */
  static async findSoopVodByRealTime({ streamerQuery = '', bjId = '', targetEpochMs }) {
    if (!Number.isFinite(Number(targetEpochMs))) {
      throw new Error('缺少当前播放真实时间');
    }
    const targetMs = Number(targetEpochMs);
    let resolvedBj = String(bjId || '').trim();
    let resolvedNick = String(streamerQuery || resolvedBj).trim();

    if (!resolvedBj && streamerQuery) {
      const q = String(streamerQuery).trim();
      try {
        const searchUrl = `https://sch.sooplive.com/api.php?m=bjSearch&v=3.0&szOrder=score&szKeyword=${encodeURIComponent(q)}`;
        const res = await fetch(searchUrl, { headers: { 'Accept': 'application/json' }, credentials: 'omit' });
        if (res.ok) {
          const json = await res.json();
          const hit = Array.isArray(json?.DATA) && json.DATA[0];
          if (hit?.user_id) {
            resolvedBj = String(hit.user_id);
            resolvedNick = String(hit.user_nick || resolvedBj);
          }
        }
      } catch (_) {}
      if (!resolvedBj && /^[a-zA-Z0-9_]{2,30}$/.test(q)) {
        resolvedBj = q;
      }
    }

    if (!resolvedBj) {
      return { found: false, reason: '未找到该主播' };
    }

    const startYmd = formatKstYmd(targetMs - 3 * 86400 * 1000);
    const endYmd = formatKstYmd(targetMs + 3 * 86400 * 1000);

    // Search review VODs around targetMs ± 3 days via sch.sooplive.com v5.0
    let candidates = [];
    try {
      const q = new URLSearchParams({
        l: 'DF', m: 'vodSearch', w: 'webk', isMobile: '0', szType: 'json', c: 'UTF-8', v: '5.0',
        szKeyword: resolvedBj,
        nPageNo: '1',
        nListCnt: '30',
        szOrder: 'reg_date',
        szSearchScope: 'id',
        szContentAttr: 'all',
        szFileType: 'REVIEW',
        szTerm: 'period_select',
        szStartDate: startYmd,
        szEndDate: endYmd,
        tab: 'vod'
      });
      const res = await fetch(`https://sch.sooplive.com/api.php?${q.toString()}`, {
        headers: { 'Accept': 'application/json' },
        credentials: 'include'
      });
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.DATA)) {
          candidates = json.DATA
            .filter((r) => r && r.title_no)
            .map((r) => ({ titleNo: String(r.title_no), title: String(r.title || '') }));
        }
      }
    } catch (_) {}

    // Fallback to chapi latest reviews if sch returned empty
    if (candidates.length === 0) {
      try {
        const fallback = await this.fetchSoopChannelVods(resolvedBj, { tab: 'review', page: 1, perPage: 20 });
        candidates = (fallback.items || []).map((it) => ({ titleNo: it.titleNo, title: it.title }));
      } catch (_) {}
    }

    for (const cand of candidates.slice(0, 15)) {
      try {
        const info = await this._fetchSoopVodViewRaw(cand.titleNo);
        const parts = this._normalizeSoopVodFiles(Array.isArray(info?.files) ? info.files : []);
        const pos = findVodPositionForEpochMs(parts, targetMs, String(info?.write_tm || ''));
        if (pos.matched) {
          return {
            found: true,
            titleNo: cand.titleNo,
            bjId: resolvedBj,
            streamer: String(info?.bj_nick || info?.writer_nick || resolvedNick || resolvedBj),
            title: String(info?.title || cand.title || `VOD #${cand.titleNo}`),
            partIndex: pos.partIndex,
            seekSeconds: pos.seekSeconds,
            globalSeconds: pos.globalSeconds,
            url: `https://vod.sooplive.com/player/${cand.titleNo}?change_second=${pos.globalSeconds}`
          };
        }
      } catch (_) {}
    }

    return { found: false, bjId: resolvedBj, streamer: resolvedNick };
  }

  /**
   * ==========================================
   * 1.5 CHZZK 录播 / 切片 / 评论 / 弹幕回放 / 合播时间同步
   * ==========================================
   */
  static async _getChzzkHeaders(extra = {}) {
    let deviceId = '00000000-0000-4000-8000-000000000001';
    if (typeof chrome !== 'undefined' && chrome.cookies) {
      try {
        const cookieStr = await AccountManager.getCookieString(['naver.com', 'chzzk.naver.com']);
        const m = cookieStr.match(/ba\.uuid=([^;]+)/);
        if (m && m[1]) deviceId = m[1].trim();
      } catch (_) {}
    }
    return {
      'Origin': 'https://chzzk.naver.com',
      'Referer': 'https://chzzk.naver.com/',
      'Accept': 'application/json, text/plain, */*',
      'Front-Client-Platform-Type': 'PC',
      'Front-Client-Product-Type': 'web',
      'deviceId': deviceId,
      ...extra
    };
  }

  static async _fetchChzzkVideoDetail(videoNo) {
    const cleanNo = String(videoNo || '').trim();
    if (!cleanNo) throw new Error('缺少 Chzzk 视频编号 (videoNo)');
    const headers = await this._getChzzkHeaders();
    const res = await fetch(`https://api.chzzk.naver.com/service/v2/videos/${encodeURIComponent(cleanNo)}`, {
      headers,
      credentials: 'include'
    });
    if (!res.ok) throw new Error(`获取 Chzzk 录播信息失败 (HTTP ${res.status})`);
    const json = await res.json();
    if (!json?.content) throw new Error(json?.message || 'Chzzk 录播不存在或不可访问');
    return json.content;
  }

  static async _fetchChzzkVodPlayback(videoId, inKey) {
    const cleanVid = String(videoId || '').trim();
    const cleanKey = String(inKey || '').trim();
    if (!cleanVid || !cleanKey) {
      throw new Error('该 Chzzk 录播需要登录验证或暂不可播放');
    }

    const baseUrl = `https://apis.naver.com/neonplayer/vodplay/v2/playback/${encodeURIComponent(cleanVid)}?key=${encodeURIComponent(cleanKey)}`;
    const headers = await this._getChzzkHeaders({ Accept: 'application/json' });
    const res = await fetch(baseUrl, { headers, credentials: 'include' });
    if (!res.ok) throw new Error(`获取 Chzzk 播放清单失败 (HTTP ${res.status})`);
    const pb = await res.json();
    const period = Array.isArray(pb?.period) ? pb.period[0] : null;
    const adaptSets = Array.isArray(period?.adaptationSet) ? period.adaptationSet : [];

    const hlsSet = adaptSets.find((a) => a?.mimeType === 'video/mp2t') ||
      adaptSets.find((a) => Array.isArray(a?.representation) && a.representation.some((r) => r?.otherAttributes?.m3u));

    const variants = [];
    if (hlsSet && Array.isArray(hlsSet.representation)) {
      for (const rep of hlsSet.representation) {
        const m3u = rep?.otherAttributes?.m3u || '';
        if (!m3u) continue;
        variants.push({
          url: String(m3u),
          width: Number(rep.width) || 0,
          height: Number(rep.height) || 0,
          bandwidth: Number(rep.bandwidth) || 0,
          fps: Number(rep.frameRate) || 0
        });
      }
    }
    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

    // Also probe XML master m3u8 & official SeekingThumbnail storyboard sprite sheet
    let masterUrl = '';
    let storyboard = null;
    try {
      const xmlRes = await fetch(baseUrl, {
        headers: await this._getChzzkHeaders({ Accept: 'application/xml, text/xml, */*' }),
        credentials: 'include'
      });
      if (xmlRes.ok) {
        const xmlText = await xmlRes.text();
        storyboard = parseChzzkSeekingThumbnailXml(xmlText);
        const m3uMatches = xmlText.match(/https?:\/\/[^\s"<>]+?\.m3u8[^\s"<>]*/g) || [];
        if (m3uMatches.length > 0) {
          const decoded = m3uMatches.map((u) => u.replace(/&amp;/g, '&'));
          // Master m3u8 is the first /hls/*.m3u8 entry that isn't one of the per-representation URLs
          const variantPaths = new Set(variants.map((v) => v.url.split('?')[0]));
          masterUrl = decoded.find((u) => u.includes('/hls/') && !variantPaths.has(u.split('?')[0])) || decoded[0] || '';
        }
      }
    } catch (_) {}

    const streamUrl = masterUrl || variants[0]?.url || '';
    if (!streamUrl) {
      throw new Error('未能从 Chzzk NeonPlayer 解析出有效的 HLS 流地址');
    }

    return {
      streamUrl,
      masterUrl,
      variants,
      storyboard,
      isTs: true
    };
  }

  /**
   * 沿 Chzzk 同场直播的 liveOpenDate 链表（nextVideo 往前、prevVideo 往后）收集全部同播分段，
   * 按真实开播时间升序合并为与 SOOP 一致的连续多段 vodParts[]。
   */
  static async _resolveChzzkMultipartChain(initialDetail) {
    const sharedOpen = String(initialDetail?.liveOpenDate || '').trim();
    const initNo = String(initialDetail?.videoNo || '');
    const earlier = [];
    const later = [];
    const visited = new Set([initNo]);

    if (sharedOpen) {
      // nextVideo points backwards in time (older videos in newest-first channel list)
      let curRef = initialDetail.nextVideo;
      let guard = 0;
      while (curRef?.videoNo && guard < 12) {
        guard += 1;
        const refNo = String(curRef.videoNo);
        if (visited.has(refNo)) break;
        visited.add(refNo);
        try {
          const det = await this._fetchChzzkVideoDetail(refNo);
          if (String(det?.liveOpenDate || '').trim() !== sharedOpen) break;
          earlier.unshift(det);
          curRef = det.nextVideo;
        } catch (_) {
          break;
        }
      }

      // prevVideo points forwards in time (newer videos in newest-first channel list)
      curRef = initialDetail.prevVideo;
      guard = 0;
      while (curRef?.videoNo && guard < 12) {
        guard += 1;
        const refNo = String(curRef.videoNo);
        if (visited.has(refNo)) break;
        visited.add(refNo);
        try {
          const det = await this._fetchChzzkVideoDetail(refNo);
          if (String(det?.liveOpenDate || '').trim() !== sharedOpen) break;
          later.push(det);
          curRef = det.prevVideo;
        } catch (_) {
          break;
        }
      }
    }

    const chain = [...earlier, initialDetail, ...later];
    const baseOpenMs = parseKstDateTime(sharedOpen);
    const activeIndex = earlier.length;
    const parts = [];
    let accSec = 0;

    for (let i = 0; i < chain.length; i += 1) {
      const det = chain[i];
      const durSec = Math.max(0, Number(det.duration) || 0);
      const partStartStr = Number.isFinite(baseOpenMs)
        ? formatKstIsoDateTime(baseOpenMs + accSec * 1000)
        : '';
      parts.push({
        index: i,
        fileOrder: i + 1,
        videoNo: String(det.videoNo || ''),
        titleNo: String(det.videoNo || ''),
        videoId: String(det.videoId || ''),
        inKey: String(det.inKey || ''),
        url: '',
        durationSec: durSec,
        fileStart: partStartStr,
        videoChatEnabled: Boolean(det.videoChatEnabled),
        title: String(det.videoTitle || ''),
        cumulativeStartSec: accSec
      });
      accSec += durSec;
    }

    return { parts, activeIndex, totalDurationSec: accSec };
  }

  static async _resolveChzzkClipOriginalLink(channelId, createdDate) {
    const cleanCh = String(channelId || '').trim();
    const clipMs = parseKstDateTime(createdDate);
    if (!cleanCh) return null;

    if (Number.isFinite(clipMs)) {
      try {
        const hit = await this.findChzzkVodByRealTime({ channelId: cleanCh, targetEpochMs: clipMs });
        if (hit?.found && hit.videoNo) {
          return {
            type: 'vod',
            platform: 'chzzk',
            titleNo: String(hit.videoNo),
            channelId: cleanCh,
            title: hit.title || '',
            partIndex: hit.partIndex || 0,
            seekSeconds: hit.seekSeconds || 0,
            globalSeconds: hit.globalSeconds || 0
          };
        }
      } catch (_) {}
    }

    // Fallback: check if streamer is currently live (clip cut from ongoing live)
    try {
      const liveInfo = await this.resolveChzzk(cleanCh);
      if (liveInfo?.isLive) {
        return {
          type: 'live',
          platform: 'chzzk',
          channelId: cleanCh
        };
      }
    } catch (_) {}

    return null;
  }

  /**
   * 解析 Chzzk 录播 (REPLAY / UPLOAD) 与切片 (CLIP)
   */
  static async resolveChzzkVod(idOrUid, options = {}) {
    if (typeof AccountManager !== 'undefined') {
      await AccountManager.setupAllDynamicRules().catch(() => {});
    }

    const cleanId = String(idOrUid || '').trim();
    const vodKind = (options.vodKind || 'vod').toLowerCase();
    const headers = await this._getChzzkHeaders();

    if (vodKind === 'clip') {
      const [playRes, detRes] = await Promise.all([
        fetch(`https://api.chzzk.naver.com/service/v1/play-info/clip/${encodeURIComponent(cleanId)}`, { headers, credentials: 'include' }),
        fetch(`https://api.chzzk.naver.com/service/v1/clips/${encodeURIComponent(cleanId)}/detail`, { headers, credentials: 'include' }).catch(() => null)
      ]);
      if (!playRes.ok) throw new Error(`获取 Chzzk 切片失败 (HTTP ${playRes.status})`);
      const playJson = await playRes.json();
      const info = playJson?.content;
      if (!info) throw new Error(playJson?.message || 'Chzzk 切片不存在或不可访问');
      const detJson = detRes && detRes.ok ? await detRes.json().catch(() => null) : null;
      const det = detJson?.content || {};

      const pb = await this._fetchChzzkVodPlayback(info.videoId, info.inKey);
      const chId = String(info.ownerChannel?.channelId || det.ownerChannelId || '');
      const streamer = String(info.ownerChannel?.channelName || chId || 'Chzzk');
      const durSec = Math.max(0, Number(det.duration || info.duration) || 0);
      const createdDate = String(det.createdDate || '');
      const originalLink = await this._resolveChzzkClipOriginalLink(chId, createdDate);

      const parts = [{
        index: 0,
        fileOrder: 1,
        videoNo: cleanId,
        titleNo: cleanId,
        videoId: String(info.videoId || ''),
        inKey: String(info.inKey || ''),
        url: pb.streamUrl,
        storyboard: pb.storyboard || null,
        durationSec: durSec,
        fileStart: createdDate,
        videoChatEnabled: false,
        cumulativeStartSec: 0
      }];

      return {
        platform: 'chzzk',
        isVod: true,
        isLive: false,
        isTsVod: true,
        vodType: 'CLIP',
        titleNo: cleanId,
        clipUID: cleanId,
        channelId: chId,
        streamer,
        title: String(info.contentTitle || det.clipTitle || `Clip #${cleanId}`),
        category: String(info.categoryValue || det.clipCategory || '切片'),
        thumbnail: String(det.thumbnailImageUrl || info.ownerChannel?.channelImageUrl || ''),
        streamUrl: pb.streamUrl,
        originalStreamUrl: pb.streamUrl,
        selectedCdn: 'default',
        availableCdns: [],
        vodParts: parts,
        officialChapters: [],
        totalDurationSec: durSec,
        broadStart: createdDate,
        videoChatEnabled: false,
        originalLink,
        seekSeconds: 0,
        subtitlesSupported: false
      };
    }

    // Standard Chzzk VOD (REPLAY or UPLOAD)
    const detail = await this._fetchChzzkVideoDetail(cleanId);
    const { parts, activeIndex, totalDurationSec } = await this._resolveChzzkMultipartChain(detail);

    // Resolve HLS URLs & preview storyboards for all parts in the chain (typically 1-3 segments)
    await Promise.all(parts.map(async (p) => {
      if (!p.videoId || !p.inKey) return;
      try {
        const pb = await this._fetchChzzkVodPlayback(p.videoId, p.inKey);
        p.url = pb.streamUrl;
        p.storyboard = pb.storyboard || null;
      } catch (_) {}
    }));

    const activePart = parts[activeIndex] || parts[0];
    if (!activePart?.url) {
      throw new Error(detail.adult ? '该 Chzzk 录播受年龄限制，请先在浏览器登录 Naver 账号后重试' : '未能获取 Chzzk 录播播放流');
    }

    // Normalize Chzzk official AI chapters (if present) onto the active part's global timeline
    const activeCumSec = Number(activePart.cumulativeStartSec) || 0;
    const officialChapters = Array.isArray(detail.chapters)
      ? detail.chapters
          .filter((c) => c && Number.isFinite(Number(c.startTime)))
          .map((c) => {
            const localSec = Math.max(0, Math.floor(Number(c.startTime) / 1000));
            return {
              seconds: activeCumSec + localSec,
              label: String(c.title || c.chapterTitle || '章节'),
              partIndex: activeIndex,
              localSeconds: localSec,
              isOfficialChapter: true
            };
          })
      : [];

    const reqSeek = Math.max(0, Number(options.seekSeconds) || 0);
    const preferredPartIndex = options.preferredPartIndex !== undefined
      ? options.preferredPartIndex
      : (reqSeek > 0 && parts.length === 1 ? 0 : activeIndex);
    const preferredLocalSeek = options.preferredLocalSeek !== undefined
      ? options.preferredLocalSeek
      : (reqSeek > 0 ? reqSeek : 0);

    return {
      platform: 'chzzk',
      isVod: true,
      isLive: false,
      isTsVod: true,
      vodType: String(detail.videoType || 'REPLAY').toUpperCase(),
      titleNo: String(detail.videoNo || cleanId),
      channelId: String(detail.channel?.channelId || ''),
      streamer: String(detail.channel?.channelName || detail.channel?.channelId || 'Chzzk'),
      title: String(detail.videoTitle || `VOD #${cleanId}`),
      category: String(detail.videoCategoryValue || '录像'),
      thumbnail: String(detail.thumbnailImageUrl || detail.channel?.channelImageUrl || ''),
      streamUrl: activePart.url,
      originalStreamUrl: activePart.url,
      selectedCdn: 'default',
      availableCdns: [],
      vodParts: parts,
      officialChapters,
      totalDurationSec,
      broadStart: String(detail.liveOpenDate || ''),
      videoChatEnabled: parts.some((p) => p.videoChatEnabled),
      originalLink: null,
      seekSeconds: reqSeek > 0 ? (activeCumSec + reqSeek) : activeCumSec,
      preferredPartIndex,
      preferredLocalSeek,
      subtitlesSupported: false
    };
  }

  /**
   * 获取 Chzzk 主播频道的录像 (review) / 切片 (clip) 列表
   */
  static async fetchChzzkChannelVods(channelId, options = {}) {
    const cleanCh = String(channelId || '').trim();
    if (!cleanCh) return { items: [], hasMore: false, nextCursor: '' };

    const tab = (options.tab || 'review').toLowerCase();
    const keyword = String(options.keyword || '').trim();
    const page = Math.max(1, Number(options.page) || 1);
    const perPage = Math.max(1, Math.min(30, Number(options.perPage) || 20));
    const cursor = String(options.cursor || '').trim();
    const headers = await this._getChzzkHeaders();

    if (tab === 'clip') {
      const q = new URLSearchParams({
        filterType: 'ALL',
        orderType: 'RECENT',
        size: String(keyword ? 50 : perPage)
      });
      if (cursor) q.set('clipUID', cursor);
      const url = `https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(cleanCh)}/clips?${q.toString()}`;
      const res = await fetch(url, { headers, credentials: 'include' });
      if (!res.ok) throw new Error(`获取 Chzzk 切片列表失败 (HTTP ${res.status})`);
      const json = await res.json();
      const content = json?.content || {};
      const rows = Array.isArray(content.data) ? content.data : [];
      const kwLower = keyword.toLowerCase();
      const filtered = kwLower
        ? rows.filter((r) => String(r?.clipTitle || '').toLowerCase().includes(kwLower))
        : rows;
      const nextCursor = String(content.page?.next?.clipUID || '');
      const items = filtered
        .filter((r) => r && r.clipUID)
        .map((r) => ({
          platform: 'chzzk',
          titleNo: String(r.clipUID),
          bjId: cleanCh,
          streamer: String(r.ownerChannel?.channelName || options.streamer || cleanCh),
          title: String(r.clipTitle || `Clip #${r.clipUID}`),
          fileType: 'CLIP',
          durationSec: Math.max(0, Number(r.duration) || 0),
          regDate: String(r.createdDate || '').slice(0, 10),
          thumbnail: String(r.thumbnailImageUrl || ''),
          url: `https://chzzk.naver.com/clips/${r.clipUID}`
        }));
      return {
        items,
        hasMore: Boolean(nextCursor),
        nextCursor
      };
    }

    // Channel VODs (review)
    if (keyword) {
      const kwLower = keyword.toLowerCase();
      const matched = [];
      let currentPage = page - 1;
      let totalPages = 1;
      // Scan up to 3 pages of channel videos to find matching titles
      for (let step = 0; step < 3; step += 1) {
        const url = `https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(cleanCh)}/videos?sortType=LATEST&pagingType=PAGE&page=${currentPage}&size=30`;
        const res = await fetch(url, { headers, credentials: 'include' });
        if (!res.ok) break;
        const json = await res.json();
        const content = json?.content || {};
        totalPages = Math.max(1, Number(content.totalPages) || 1);
        const rows = Array.isArray(content.data) ? content.data : [];
        for (const r of rows) {
          if (r && r.videoNo && String(r.videoTitle || '').toLowerCase().includes(kwLower)) {
            matched.push(r);
          }
        }
        currentPage += 1;
        if (currentPage >= totalPages || matched.length >= perPage) break;
      }
      const items = matched.map((r) => ({
        platform: 'chzzk',
        titleNo: String(r.videoNo),
        bjId: cleanCh,
        streamer: String(r.channel?.channelName || options.streamer || cleanCh),
        title: String(r.videoTitle || `VOD #${r.videoNo}`),
        fileType: String(r.videoType || 'REPLAY').toUpperCase(),
        durationSec: Math.max(0, Number(r.duration) || 0),
        regDate: String(r.publishDate || '').slice(0, 10),
        thumbnail: String(r.thumbnailImageUrl || ''),
        url: `https://chzzk.naver.com/video/${r.videoNo}`
      }));
      return { items, hasMore: currentPage < totalPages, nextCursor: '' };
    }

    const url = `https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(cleanCh)}/videos?sortType=LATEST&pagingType=PAGE&page=${page - 1}&size=${perPage}`;
    const res = await fetch(url, { headers, credentials: 'include' });
    if (!res.ok) throw new Error(`获取 Chzzk 录像列表失败 (HTTP ${res.status})`);
    const json = await res.json();
    const content = json?.content || {};
    const rows = Array.isArray(content.data) ? content.data : [];
    const totalPages = Math.max(1, Number(content.totalPages) || 1);
    const items = rows
      .filter((r) => r && r.videoNo)
      .map((r) => ({
        platform: 'chzzk',
        titleNo: String(r.videoNo),
        bjId: cleanCh,
        streamer: String(r.channel?.channelName || options.streamer || cleanCh),
        title: String(r.videoTitle || `VOD #${r.videoNo}`),
        fileType: String(r.videoType || 'REPLAY').toUpperCase(),
        durationSec: Math.max(0, Number(r.duration) || 0),
        regDate: String(r.publishDate || '').slice(0, 10),
        thumbnail: String(r.thumbnailImageUrl || ''),
        url: `https://chzzk.naver.com/video/${r.videoNo}`
      }));
    return {
      items,
      hasMore: page < totalPages,
      nextCursor: ''
    };
  }

  /**
   * 获取 Chzzk 录播 / 切片评论区及时间戳回复 (apis.naver.com/nng_main/nng_comment_api/v1)
   */
  static async fetchChzzkVodComments(objectId, options = {}) {
    const cleanId = String(objectId || '').trim();
    if (!cleanId) return [];
    const objectType = String(options.objectType || 'STREAMING_VIDEO').toUpperCase();
    const maxPages = Math.max(1, Math.min(3, Number(options.maxPages) || 2));
    const pageSize = 30;
    const headers = await this._getChzzkHeaders();

    const formatChzzkDate = (raw) => {
      const s = String(raw || '').trim();
      const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
      if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
      return s;
    };

    const collected = [];
    const seen = new Set();

    const pushRow = (row, isBestTop = false) => {
      const cm = row?.comment;
      const u = row?.user;
      if (!cm || cm.deleted || !cm.content) return;
      const cid = String(cm.commentId || '');
      if (cid && seen.has(cid)) return;
      if (cid) seen.add(cid);
      collected.push({
        id: cid,
        author: String(u?.userNickname || '观众'),
        comment: String(cm.content || ''),
        regDate: formatChzzkDate(cm.createdDate),
        likeCount: Number(cm.attaches?.likeCount || row?.likeCount || 0),
        isBestTop: Boolean(isBestTop),
        replyCount: Number(cm.replyCount) || 0,
        replies: []
      });
    };

    for (let p = 0; p < maxPages; p += 1) {
      const url = `https://apis.naver.com/nng_main/nng_comment_api/v1/type/${encodeURIComponent(objectType)}/id/${encodeURIComponent(cleanId)}/comments?limit=${pageSize}&offset=${p * pageSize}&orderType=DESC&pagingType=PAGE`;
      const res = await fetch(url, { headers, credentials: 'include' });
      if (!res.ok) break;
      const json = await res.json();
      const content = json?.content;
      if (!content) break;

      if (p === 0 && Array.isArray(content.bestComments)) {
        for (const row of content.bestComments) pushRow(row, true);
      }
      const rows = Array.isArray(content.comments?.data) ? content.comments.data : [];
      if (rows.length === 0) break;
      for (const row of rows) pushRow(row, false);
      if (rows.length < pageSize) break;
    }

    // Fetch child replies for pinned or timestamp-containing comments
    const replyTargets = collected
      .filter((c) => c.id && c.replyCount > 0 && (c.isBestTop || /\d{1,2}:\d{2}/.test(c.comment)))
      .slice(0, 4);

    for (const parent of replyTargets) {
      try {
        const rUrl = `https://apis.naver.com/nng_main/nng_comment_api/v1/type/${encodeURIComponent(objectType)}/id/${encodeURIComponent(cleanId)}/comments/${encodeURIComponent(parent.id)}/replyComments?limit=30&offset=0`;
        const rRes = await fetch(rUrl, { headers, credentials: 'include' });
        if (rRes.ok) {
          const rJson = await rRes.json();
          const rRows = Array.isArray(rJson?.content?.comments?.data) ? rJson.content.comments.data : [];
          parent.replies = rRows
            .filter((r) => r?.comment && !r.comment.deleted && r.comment.content)
            .map((r) => ({
              id: String(r.comment.commentId || ''),
              author: String(r.user?.userNickname || '观众'),
              comment: String(r.comment.content || ''),
              regDate: formatChzzkDate(r.comment.createdDate),
              likeCount: 0
            }));
        }
      } catch (_) {}
    }

    return collected;
  }

  /**
   * 拉取 Chzzk 录播弹幕回放分片 (v1/videos/{videoNo}/chats?playerMessageTime=ms)
   */
  static async fetchChzzkVodChatChunk({ videoNo, playerMessageTime = 0 }) {
    const cleanNo = String(videoNo || '').trim();
    if (!cleanNo) return { nextPlayerMessageTime: null, videoChats: [] };
    const tMs = Math.max(0, Math.floor(Number(playerMessageTime) || 0));
    const headers = await this._getChzzkHeaders();
    try {
      const url = `https://api.chzzk.naver.com/service/v1/videos/${encodeURIComponent(cleanNo)}/chats?playerMessageTime=${tMs}`;
      const res = await fetch(url, { headers, credentials: 'include' });
      if (!res.ok) return { nextPlayerMessageTime: null, videoChats: [] };
      const json = await res.json();
      const content = json?.content || {};
      return {
        nextPlayerMessageTime: Number.isFinite(Number(content.nextPlayerMessageTime)) ? Number(content.nextPlayerMessageTime) : null,
        videoChats: Array.isArray(content.videoChats) ? content.videoChats : []
      };
    } catch (_) {
      return { nextPlayerMessageTime: null, videoChats: [] };
    }
  }

  /**
   * 扫描 Chzzk 频道切片并按创建时间匹配落在当前录播时间区间内的关联切片
   */
  static async fetchChzzkVodClipMap({ channelId, vodParts = [], broadStart = '' }) {
    const cleanCh = String(channelId || '').trim();
    if (!cleanCh) return { items: [] };

    const firstStartMs = parseKstDateTime(vodParts[0]?.fileStart || broadStart);
    const totalDurSec = vodParts.reduce((s, p) => s + (Number(p?.durationSec) || 0), 0);
    if (!Number.isFinite(firstStartMs) || totalDurSec <= 0) {
      return { items: [] };
    }
    const endMs = firstStartMs + totalDurSec * 1000;
    const headers = await this._getChzzkHeaders();
    const matched = [];
    let cursor = '';

    for (let page = 0; page < 6; page += 1) {
      const q = new URLSearchParams({ filterType: 'ALL', orderType: 'RECENT', size: '50' });
      if (cursor) q.set('clipUID', cursor);
      const res = await fetch(`https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(cleanCh)}/clips?${q.toString()}`, {
        headers,
        credentials: 'include'
      });
      if (!res.ok) break;
      const json = await res.json();
      const content = json?.content || {};
      const rows = Array.isArray(content.data) ? content.data : [];
      if (rows.length === 0) break;

      let reachedTooOld = false;
      for (const r of rows) {
        if (!r || !r.clipUID) continue;
        const cMs = parseKstDateTime(r.createdDate);
        if (!Number.isFinite(cMs)) continue;
        if (cMs < firstStartMs - 3600 * 1000) {
          reachedTooOld = true;
          break;
        }
        // Clip is created shortly after the moment it captures
        if (cMs >= firstStartMs - 60 * 1000 && cMs <= endMs + 30 * 60 * 1000) {
          const clipDur = Math.max(0, Number(r.duration) || 0);
          const pos = findVodPositionForEpochMs(vodParts, Math.max(firstStartMs, cMs - clipDur * 1000));
          const seconds = pos.matched
            ? pos.globalSeconds
            : Math.max(0, Math.min(Math.floor(totalDurSec - 1), Math.round((cMs - firstStartMs) / 1000)));
          matched.push({
            titleNo: String(r.clipUID),
            kind: 'CLIP',
            title: String(r.clipTitle || `Clip #${r.clipUID}`),
            seconds,
            durationSec: clipDur,
            thumbnail: String(r.thumbnailImageUrl || ''),
            url: `https://chzzk.naver.com/clips/${r.clipUID}`
          });
        }
      }

      cursor = String(content.page?.next?.clipUID || '');
      if (reachedTooOld || !cursor) break;
    }

    matched.sort((a, b) => a.seconds - b.seconds);
    return { items: matched.slice(0, 60) };
  }

  /**
   * Chzzk 合播同时间点多视角检索（参考脚本 589657）：
   * 按真实时刻查找指定 Chzzk 频道覆盖该时刻的录播及精确跳转位置
   */
  static async findChzzkVodByRealTime({ streamerQuery = '', channelId = '', targetEpochMs }) {
    if (!Number.isFinite(Number(targetEpochMs))) {
      throw new Error('缺少当前播放真实时间');
    }
    const targetMs = Number(targetEpochMs);
    const headers = await this._getChzzkHeaders();
    let resolvedCh = String(channelId || '').trim();
    let resolvedNick = String(streamerQuery || resolvedCh).trim();

    if (!resolvedCh && streamerQuery) {
      const q = String(streamerQuery).trim();
      if (/^[a-f0-9]{32}$/i.test(q)) {
        resolvedCh = q;
      } else {
        try {
          const searchRes = await fetch(
            `https://api.chzzk.naver.com/service/v1/search/channels?keyword=${encodeURIComponent(q)}&offset=0&size=5`,
            { headers, credentials: 'include' }
          );
          if (searchRes.ok) {
            const searchJson = await searchRes.json();
            const rows = Array.isArray(searchJson?.content?.data) ? searchJson.content.data : [];
            const exact = rows.find((c) => c?.channel?.channelName === q) || rows[0];
            if (exact?.channel?.channelId) {
              resolvedCh = String(exact.channel.channelId);
              resolvedNick = String(exact.channel.channelName || resolvedCh);
            }
          }
        } catch (_) {}
      }
    }

    if (!resolvedCh) {
      return { found: false, platform: 'chzzk', reason: '未找到该 Chzzk 主播' };
    }

    const searchWindowMs = 24 * 60 * 60 * 1000;
    const candidates = [];
    let reachedTooOld = false;

    for (let page = 0; page < 5 && !reachedTooOld; page += 1) {
      const res = await fetch(
        `https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(resolvedCh)}/videos?sortType=LATEST&pagingType=PAGE&page=${page}&size=20`,
        { headers, credentials: 'include' }
      );
      if (!res.ok) break;
      const json = await res.json();
      const list = Array.isArray(json?.content?.data) ? json.content.data : [];
      if (list.length === 0) break;

      for (const v of list) {
        const pubMs = Number(v.publishDateAt) || parseKstDateTime(v.publishDate);
        if (!Number.isFinite(pubMs)) continue;
        if (pubMs < targetMs - searchWindowMs) {
          reachedTooOld = true;
          break;
        }
        // publishDateAt is when VOD finished/published; it must be >= targetMs (allow small clock skew)
        if (pubMs < targetMs - 5 * 60 * 1000) continue;
        candidates.push(v);
      }
      if (list.length < 20) break;
    }

    for (const v of candidates.slice(0, 15)) {
      try {
        const det = await this._fetchChzzkVideoDetail(v.videoNo);
        const { parts } = await this._resolveChzzkMultipartChain(det);
        const pos = findVodPositionForEpochMs(parts, targetMs);
        if (pos.matched) {
          const hitPart = parts[pos.partIndex] || parts[0];
          const hitNo = hitPart?.videoNo || String(v.videoNo);
          return {
            found: true,
            platform: 'chzzk',
            videoNo: hitNo,
            titleNo: hitNo,
            channelId: resolvedCh,
            streamer: String(det.channel?.channelName || resolvedNick || resolvedCh),
            title: String(det.videoTitle || v.videoTitle || `VOD #${hitNo}`),
            partIndex: pos.partIndex,
            seekSeconds: pos.seekSeconds,
            globalSeconds: pos.globalSeconds,
            url: `https://chzzk.naver.com/video/${hitNo}?t=${pos.seekSeconds}`
          };
        }
      } catch (_) {}
    }

    return { found: false, platform: 'chzzk', channelId: resolvedCh, streamer: resolvedNick };
  }

  /**
   * 跨平台同时间点录播检索调度器（支持 chzzk / soop / auto 自动跨平台回退）
   */
  static async findVodByRealTime({ platform = 'auto', streamerQuery = '', channelId = '', bjId = '', targetEpochMs }) {
    const cleanPlatform = String(platform || 'auto').toLowerCase();
    const targetId = String(channelId || bjId || '').trim();
    if (cleanPlatform === 'chzzk') {
      return await this.findChzzkVodByRealTime({ streamerQuery, channelId: targetId, targetEpochMs });
    }
    if (cleanPlatform === 'soop') {
      return await this.findSoopVodByRealTime({ streamerQuery, bjId: targetId, targetEpochMs });
    }
    // Auto mode: infer by 32-hex ID or try Chzzk + SOOP
    if (/^[a-f0-9]{32}$/i.test(targetId || streamerQuery)) {
      return await this.findChzzkVodByRealTime({ streamerQuery, channelId: targetId, targetEpochMs });
    }
    const chzzkHit = await this.findChzzkVodByRealTime({ streamerQuery, channelId: '', targetEpochMs }).catch(() => ({ found: false }));
    if (chzzkHit?.found) return chzzkHit;
    const soopHit = await this.findSoopVodByRealTime({ streamerQuery, bjId: targetId, targetEpochMs }).catch(() => ({ found: false }));
    if (soopHit?.found) return soopHit;
    return { found: false, reason: '未在 Chzzk / SOOP 找到该时刻录播' };
  }

  /**
   * 获取 CHZZK 实时回看 (时光机 Time Machine)
   */
  static async getChzzkTimeMachine(channelId, options = {}) {
    const cleanId = channelId.trim();

    // 1. 检验 Naver 登录态并配置动态 DNR 鉴权规则
    let deviceId = '';
    if (typeof chrome !== 'undefined' && chrome.cookies) {
      const cookieStr = await AccountManager.getCookieString(['naver.com', 'chzzk.naver.com']);
      if (!cookieStr || (!cookieStr.includes('NID_AUT') && !cookieStr.includes('NID_SES'))) {
        throw new Error('Chzzk 时光机回看为 Naver 登录专享功能。检测到您尚未在浏览器中登录 Naver 账号，请先在网页端登录 chzzk.naver.com 后重试');
      }
      const matchUuid = cookieStr.match(/ba\.uuid=([^;]+)/);
      if (matchUuid) deviceId = matchUuid[1].trim();

      await AccountManager.setupChzzkTimeMachineDnrRule().catch(() => {});
    }

    const url = `https://api.chzzk.naver.com/service/v1.1/channels/${cleanId}/clip-time-machine-info`;

    const fetchHeaders = {
      'front-client-platform-type': 'PC',
      'front-client-product-type': 'web',
      'Origin': 'https://chzzk.naver.com',
      'Referer': 'https://chzzk.naver.com/',
      'Accept': 'application/json'
    };
    if (deviceId) {
      fetchHeaders['deviceid'] = deviceId;
    }

    const res = await fetch(url, {
      headers: fetchHeaders,
      credentials: 'include'
    });

    const data = await res.json();
    if (data?.code === 401) {
      throw new Error('Naver 登录态已过期 (HTTP 401)，请在浏览器中重新打开 chzzk.naver.com 登录');
    }

    if (data?.code !== 200 || !data?.content) {
      throw new Error(data?.message || '该主播当前未开启时光机或暂无可用回看流');
    }

    let tmPlayback = data.content.timeMachinePlayback;
    if (typeof tmPlayback === 'string') {
      try {
        tmPlayback = JSON.parse(tmPlayback);
      } catch (e) {
        console.warn('[Chzzk] 解析 timeMachinePlayback JSON 失败:', e);
      }
    }

    if (!tmPlayback) {
      throw new Error('未获取到有效时光机回看流数据 (timeMachinePlayback 为空)');
    }

    const mediaList = tmPlayback.media || [];
    // 优先采用标准 HLS，滑动回退窗口更完整
    const targetMedia = mediaList.find((m) => m.mediaId === 'HLS') ||
                        mediaList.find((m) => m.mediaId === 'LLHLS') ||
                        mediaList[0];

    let replayUrl = targetMedia?.path;
    if (!replayUrl) {
      throw new Error('未找到 Chzzk 时光机 HLS 播放流地址');
    }

    const prefCdn = options.cdnPreference || 'default';
    replayUrl = this.applyCdn(replayUrl, 'chzzk', prefCdn);

    const durationSec = data.content.timeMachineDurationMs ? (data.content.timeMachineDurationMs / 1000) : 600;

    return {
      success: true,
      replayUrl: replayUrl,
      totalDuration: durationSec,
      liveOpenDate: data.content.liveOpenDate || ''
    };
  }

  /**
   * 统一调度获取时光机 / 实时回看流 (SOOP / CHZZK)
   */
  static async getStreamReplay(platform, channelId, extra = {}) {
    if (platform === 'soop') {
      return await this.getSoopCatchReplay(channelId, extra.bno || extra.broadNo);
    } else if (platform === 'chzzk') {
      return await this.getChzzkTimeMachine(channelId, extra);
    } else {
      throw new Error(`平台 [${platform}] 暂不支持实时回看时光机功能`);
    }
  }

  /**
   * ==========================================
   * 2. CHZZK (Naver) 直播解析
   * ==========================================
   */
  static async resolveChzzk(channelId, options = {}) {
    const cleanId = channelId.trim();
    const detailUrl = `https://api.chzzk.naver.com/service/v2/channels/${cleanId}/live-detail`;
    const commonHeaders = {
      'front-client-platform-type': 'PC',
      'Origin': 'https://chzzk.naver.com',
      'Referer': 'https://chzzk.naver.com/',
      'Accept': 'application/json'
    };

    const res = await fetch(detailUrl, {
      headers: commonHeaders,
      credentials: 'include'
    });

    const data = await res.json().catch(() => null);
    let content = data?.content || null;
    const isCodeGeoBlocked = data?.code === 9004 || data?.code === 7016;

    // 当海外 IP 访问 krOnlyViewing (限区/WatchParty) 直播时，v2/live-detail 会返回 HTTP 500 code:9004 且 content 为空；
    // 回退查询 v3/live-detail 可拿到完整频道元数据与 krOnlyViewing / blindType:"ABROAD" 标记，避免误报「频道 ID 不正确」。
    if (!content && (isCodeGeoBlocked || !res.ok)) {
      try {
        const v3Res = await fetch(`https://api.chzzk.naver.com/service/v3/channels/${cleanId}/live-detail`, {
          headers: commonHeaders,
          credentials: 'include'
        });
        if (v3Res.ok) {
          const v3Data = await v3Res.json().catch(() => null);
          if (v3Data?.content) {
            content = v3Data.content;
          }
        }
      } catch (_) {}
    }

    if (!content) {
      if (isCodeGeoBlocked) {
        return {
          platform: 'chzzk',
          channelId: cleanId,
          streamer: cleanId,
          title: '',
          isLive: false,
          geoRestricted: true,
          krOnlyViewing: true,
          viewers: 0,
          thumbnail: '',
          message: '该 Chzzk 直播仅限韩国地区观看（海外版权/限区限制）'
        };
      }
      throw new Error('未能获取 Chzzk 频道信息，请检查频道 ID 是否正确');
    }

    const streamer = content.channel?.channelName || cleanId;
    const avatar = content.channel?.channelImageUrl || '';
    const title = content.liveTitle || '';
    const viewers = content.concurrentUserCount || 0;
    const category = content.liveCategoryValue || 'Live';
    const isLive = content.status === 'OPEN';
    const isKrOnly = Boolean(content.krOnlyViewing || content.blindType === 'ABROAD' || isCodeGeoBlocked);

    if (!isLive) {
      return {
        platform: 'chzzk',
        channelId: cleanId,
        streamer: streamer,
        title: title,
        isLive: false,
        geoRestricted: false,
        viewers: 0,
        thumbnail: avatar,
        message: '主播当前未开播'
      };
    }

    let playbackObj = null;
    try {
      if (typeof content.livePlaybackJson === 'string') {
        playbackObj = JSON.parse(content.livePlaybackJson);
      } else {
        playbackObj = content.livePlaybackJson;
      }
    } catch (e) {
      console.warn('[Chzzk] 解析 livePlaybackJson 失败:', e);
    }

    const hasTimeMachine = Boolean(playbackObj?.live?.timeMachine || content.timeMachine);

    const mediaList = playbackObj?.media || [];
    // 直播优先采用 LLHLS (Low Latency HLS)，延迟在 1.5s~3s，避免标准 HLS (10s targetduration) 出现 20s 延迟
    const targetMedia = mediaList.find((m) => m.mediaId === 'LLHLS') ||
                        mediaList.find((m) => m.mediaId === 'HLS') ||
                        mediaList[0];

    const streamUrl = targetMedia?.path;
    if (!streamUrl) {
      if (isKrOnly) {
        return {
          platform: 'chzzk',
          channelId: cleanId,
          chatChannelId: content.chatChannelId || '',
          streamer: streamer,
          title: title,
          category: category,
          isLive: false,
          geoRestricted: true,
          krOnlyViewing: true,
          viewers: viewers,
          thumbnail: content.liveImageUrl ? content.liveImageUrl.replace('{type}', '720') : avatar,
          message: '该 Chzzk 直播仅限韩国地区观看（海外版权/限区限制）'
        };
      }
      throw new Error('Chzzk 直播流已开启，但未找到有效的 HLS 播放地址');
    }

    const prefCdn = options.cdnPreference || 'default';
    const finalStreamUrl = this.applyCdn(streamUrl, 'chzzk', prefCdn);

    const rawOpenDate = content.openDate || content.liveOpenDate || playbackObj?.live?.start || playbackObj?.live?.open || '';
    let openTime = 0;
    if (rawOpenDate) {
      if (typeof rawOpenDate === 'number') {
        openTime = rawOpenDate > 1e11 ? rawOpenDate : rawOpenDate * 1000;
      } else if (typeof rawOpenDate === 'string') {
        const isoStr = rawOpenDate.includes('T') ? rawOpenDate : rawOpenDate.replace(' ', 'T');
        const withTz = isoStr.includes('+') || isoStr.includes('Z') ? isoStr : `${isoStr}+09:00`;
        const t = new Date(withTz).getTime();
        openTime = (!isNaN(t) && t > 0) ? t : (Date.parse(rawOpenDate) || 0);
      }
    }

    return {
      platform: 'chzzk',
      channelId: cleanId,
      chatChannelId: content.chatChannelId || '',
      streamer: streamer,
      title: title,
      isLive: true,
      geoRestricted: isKrOnly,
      krOnlyViewing: Boolean(content.krOnlyViewing),
      hasTimeMachine: hasTimeMachine,
      isSubtitle: false,
      subtitlesSupported: false,
      streamUrl: finalStreamUrl,
      originalStreamUrl: streamUrl,
      selectedCdn: prefCdn,
      availableCdns: PLATFORM_CDNS.chzzk,
      viewers: viewers,
      category: category,
      openTime: openTime,
      openDate: rawOpenDate || '',
      thumbnail: content.liveImageUrl ? content.liveImageUrl.replace('{type}', '720') : avatar
    };
  }

  /**
   * 解析 HLS Master Playlist 中的多码率清晰度变体 (#EXT-X-STREAM-INF)
   * 同高度去重保留最高码率，按高度降序排列
   */
  static parseHlsVariants(m3u8Text) {
    if (!m3u8Text || typeof m3u8Text !== 'string') return [];
    const byHeight = new Map();
    const lines = m3u8Text.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
      const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
      if (!resMatch) continue;
      const width = parseInt(resMatch[1], 10);
      const height = parseInt(resMatch[2], 10);
      if (!height || height <= 0) continue;

      const bwMatch = attrs.match(/(?:^|,)BANDWIDTH=(\d+)/i);
      const bitrate = bwMatch ? parseInt(bwMatch[1], 10) : 0;
      const fpsMatch = attrs.match(/FRAME-RATE=([0-9.]+)/i);
      const frameRate = fpsMatch ? Math.round(parseFloat(fpsMatch[1])) : 0;

      const prev = byHeight.get(height);
      if (!prev || bitrate > prev.bitrate) {
        byHeight.set(height, { width, height, bitrate, frameRate });
      }
    }

    return [...byHeight.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
  }

  /**
   * 申请或续期 CI.ME 4K UHD 播放签名 Cookie (POST /api/app/streams/sign-cookie)
   */
  static async signCimeUhdCookie(channelId) {
    const cleanChannelId = String(channelId ?? '').trim();
    if (!cleanChannelId) {
      throw new Error('缺少 CI.ME 频道 ID');
    }

    await AccountManager.setupAllDynamicRules().catch(() => {});

    const res = await fetch('https://ci.me/api/app/streams/sign-cookie', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://ci.me',
        'Referer': 'https://ci.me/',
        'Accept': 'application/json'
      },
      credentials: 'include',
      body: JSON.stringify({
        type: 'UHD',
        channelId: cleanChannelId
      })
    });

    if (!res.ok) {
      throw new Error(`CI.ME 4K 鉴权失败: HTTP ${res.status}`);
    }

    const json = await res.json().catch(() => null);
    if (!json || json.code !== 200 || !json.data) {
      throw new Error(`CI.ME 4K 鉴权异常: code ${json?.code ?? 'unknown'}`);
    }

    return {
      cookiePath: json.data.cookiePath || '',
      expiresAt: json.data.expiresAt || '',
      refreshAfterSec: Number(json.data.refreshAfterSec) || 0
    };
  }

  /**
   * ==========================================
   * 3. CI.ME (씨미) 直播解析
   * ==========================================
   */
  static async resolveCime(slug, options = {}) {
    const cleanSlug = slug.replace(/^@/, '').trim();
    const liveApiUrl = `https://ci.me/api/app/channels/${cleanSlug}/live`;

    await AccountManager.setupAllDynamicRules().catch(() => {});

    const res = await fetch(liveApiUrl, {
      headers: {
        'Origin': 'https://ci.me',
        'Referer': 'https://ci.me/',
        'Accept': 'application/json'
      },
      credentials: 'include'
    });

    if (!res.ok) {
      if (res.status === 404) {
        throw new Error(`CI.ME 频道不存在: ${cleanSlug}`);
      }
      throw new Error(`CI.ME API 请求异常: HTTP ${res.status}`);
    }

    const json = await res.json();
    const liveData = json?.data;

    if (!liveData || liveData.state !== 'ACTIVE') {
      const channelInfo = liveData?.channel;
      return {
        platform: 'cime',
        channelId: cleanSlug,
        streamer: channelInfo?.name || cleanSlug,
        title: liveData?.title || '',
        isLive: false,
        thumbnail: channelInfo?.imageUrl || '',
        message: '主播当前未开播'
      };
    }

    const streamUrl = liveData.playback?.url;
    if (!streamUrl) {
      throw new Error('CI.ME 未返回有效直播流地址 (Amazon IVS)');
    }

    const prefCdn = options.cdnPreference || 'default';
    const finalStreamUrl = this.applyCdn(streamUrl, 'cime', prefCdn);

    const cimeChannelId = liveData.channel?.id != null ? String(liveData.channel.id) : '';
    const uhdStreamUrl = liveData.playback?.urlUhd || '';
    const uhdActive = Boolean(liveData.playback?.uhdActive);
    const canWatchUhd = Boolean(liveData.playback?.canWatchUhd);
    const uhdFps = liveData.playback?.uhdFps ?? null;

    let subtitlesSupported = liveData.channel?.canLiveCaption !== undefined
      ? Boolean(liveData.channel.canLiveCaption)
      : true;
    try {
      const modeRes = await fetch(`https://ci.me/api/app/channels/${cleanSlug}/live-mode`, {
        headers: {
          'Origin': 'https://ci.me',
          'Referer': 'https://ci.me/',
          'Accept': 'application/json'
        },
        credentials: 'include'
      });
      if (modeRes.ok) {
        const modeJson = await modeRes.json().catch(() => null);
        if (modeJson?.code === 200 && modeJson?.data) {
          subtitlesSupported = Boolean(modeJson.data.canLiveCaption && modeJson.data.captionAvailable !== false);
        }
      }
    } catch (_) {}

    return {
      platform: 'cime',
      channelId: cleanSlug,
      cimeChannelId,
      streamer: liveData.channel?.name || cleanSlug,
      title: liveData.title || '',
      isLive: true,
      streamUrl: finalStreamUrl,
      originalStreamUrl: streamUrl,
      uhdStreamUrl,
      uhdActive,
      canWatchUhd,
      uhdFps,
      selectedCdn: prefCdn,
      availableCdns: PLATFORM_CDNS.cime,
      isSubtitle: subtitlesSupported,
      subtitlesSupported: subtitlesSupported,
      viewers: liveData.curViewerCnt || 0,
      category: liveData.category?.name || 'Live',
      openTime: liveData.openedAt ? new Date(liveData.openedAt).getTime() : (liveData.startedAt ? new Date(liveData.startedAt).getTime() : (liveData.createdAt ? new Date(liveData.createdAt).getTime() : 0)),
      openDate: liveData.openedAt || liveData.startedAt || liveData.createdAt || '',
      thumbnail: liveData.imageUrl || liveData.channel?.imageUrl || ''
    };
  }

  static async pingCdn(host, timeoutMs = 3500) {
    const start = performance.now();
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), timeoutMs);
      await fetch(`https://${host}/favicon.ico?_t=${Date.now()}`, {
        mode: 'no-cors',
        signal: controller.signal
      });
      clearTimeout(id);
      return Math.round(performance.now() - start);
    } catch (e) {
      return -1;
    }
  }
}
