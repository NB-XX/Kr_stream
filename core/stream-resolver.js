/**
 * KRStream Direct & Enhancer
 * Unified Stream Resolver for SOOP, Chzzk, and CI.ME
 */

import { AccountManager } from './account-manager.js';
import { SOOP_CATEGORY_MAP } from './soop-categories.js';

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

    // 1. SOOP 匹配 (支持 play.sooplive.com/id, play.sooplive.com/id/12345678, sooplive.co.kr/id 等格式)
    const soopMatch = str.match(/(?:play\.)?(?:sooplive\.(?:com|co\.kr)|afreecatv\.com)\/([a-zA-Z0-9_]+)(?:\/([0-9]+))?/i);
    if (soopMatch && soopMatch[1] && !['watch', 'vod', 'video'].includes(soopMatch[1].toLowerCase())) {
      return {
        platform: 'soop',
        id: soopMatch[1],
        broadNo: soopMatch[2] || undefined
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
              totalDuration: parseFloat(data.nTotalDuration || 0) || 0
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

    const res = await fetch(detailUrl, {
      headers: {
        'front-client-platform-type': 'PC',
        'Origin': 'https://chzzk.naver.com',
        'Referer': 'https://chzzk.naver.com/',
        'Accept': 'application/json'
      },
      credentials: 'include'
    });

    const data = await res.json();
    const content = data?.content;

    if (!content) {
      throw new Error('未能获取 Chzzk 频道信息，请检查频道 ID 是否正确');
    }

    const streamer = content.channel?.channelName || cleanId;
    const avatar = content.channel?.channelImageUrl || '';
    const title = content.liveTitle || '';
    const viewers = content.concurrentUserCount || 0;
    const category = content.liveCategoryValue || 'Live';
    const isLive = content.status === 'OPEN';

    if (!isLive) {
      return {
        platform: 'chzzk',
        channelId: cleanId,
        streamer: streamer,
        title: title,
        isLive: false,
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
