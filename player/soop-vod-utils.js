/**
 * KRStream SOOP VOD / Clip / Catch Utilities
 * - Timestamp extraction from SOOP comments & child replies
 * - Clip/Catch -> Original VOD part & seek offset calculation
 * - Pure-JS lossless fMP4 range-clipping (sidx strip, tfdt rebase, init duration patch)
 * Compatible with Chrome MV3 and Node.js unit tests.
 */

const TIMESTAMP_TOKEN_RE = /(?:^|[\s[\]("'`•▷▶\-–—~·ㄴ])(\d{1,2}:\d{2}(?::\d{2})?)(?=$|[\s[\])"'`,.!?:;~·\-–—/]|[^\d:])/g;
const DATE_TIME_LINE_RE = /\d{4}[-./]\d{1,2}[-./]\d{1,2}\s+\d{1,2}:\d{2}/;

/**
 * Parse KST datetime string "YYYY-MM-DD HH:MM:SS" to UTC epoch milliseconds.
 * Returns NaN for empty or zeroed dates like "0000-00-00 00:00:00".
 */
export function parseKstDateTime(str) {
  const m = String(str || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return NaN;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);
  return Date.UTC(year, month - 1, day, hour - 9, minute, second);
}

/**
 * Parse user time input ("HH:MM:SS", "MM:SS", or raw seconds) to seconds.
 */
export function parseTimeInput(str) {
  const raw = String(str ?? '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const val = parseFloat(raw);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = raw.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || !Number.isInteger(n))) return null;
  if (parts.length === 2) {
    const [m, s] = nums;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  const [h, m, s] = nums;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}

export function formatVodTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

/**
 * Map a global VOD timestamp (seconds from Part 1 start) to { partIndex, localSeconds }.
 */
export function mapGlobalSecondsToPart(globalSeconds, parts = []) {
  const target = Math.max(0, Number(globalSeconds) || 0);
  if (!Array.isArray(parts) || parts.length <= 1) {
    return { partIndex: 0, localSeconds: target };
  }
  let acc = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const dur = Math.max(0, Number(parts[i]?.durationSec) || 0);
    if (i === parts.length - 1 || target < acc + dur) {
      return { partIndex: i, localSeconds: Math.max(0, target - acc) };
    }
    acc += dur;
  }
  return { partIndex: 0, localSeconds: target };
}

/**
 * Compute exact jump target in an original multi-part Replay VOD for a CLIP or CATCH.
 * Prefers explicit `vodSeekTime` when > 0, otherwise computes exact diff via KST `fileStart`.
 */
export function computeOriginalVodJump({ vodSeekTime = 0, clipFileStart = '' }, origParts = []) {
  const explicitSeek = Number(vodSeekTime) || 0;
  if (explicitSeek > 0) {
    const mapped = mapGlobalSecondsToPart(explicitSeek, origParts);
    return {
      partIndex: mapped.partIndex,
      seekSeconds: Math.floor(mapped.localSeconds),
      globalSeconds: Math.floor(explicitSeek)
    };
  }

  const clipMs = parseKstDateTime(clipFileStart);
  if (!Number.isFinite(clipMs) || !Array.isArray(origParts) || origParts.length === 0) {
    return { partIndex: 0, seekSeconds: 0, globalSeconds: 0 };
  }

  let accSec = 0;
  for (let i = 0; i < origParts.length; i += 1) {
    const p = origParts[i];
    const partStartMs = parseKstDateTime(p.fileStart);
    const partDurSec = Math.max(0, Number(p.durationSec) || 0);
    if (Number.isFinite(partStartMs)) {
      const diffSec = Math.round((clipMs - partStartMs) / 1000);
      // Allow small clock skew (up to 60s past nominal end) on matching part
      if (diffSec >= 0 && (partDurSec === 0 || diffSec <= partDurSec + 60)) {
        const clampedLocal = partDurSec > 0 ? Math.min(diffSec, Math.max(0, Math.floor(partDurSec - 1))) : diffSec;
        return {
          partIndex: i,
          seekSeconds: clampedLocal,
          globalSeconds: Math.floor(accSec + clampedLocal)
        };
      }
    }
    accSec += partDurSec;
  }

  // Fallback: offset from Part 1 start if within total duration
  const firstMs = parseKstDateTime(origParts[0]?.fileStart);
  if (Number.isFinite(firstMs) && clipMs >= firstMs) {
    const totalDur = origParts.reduce((s, p) => s + (Number(p.durationSec) || 0), 0);
    const diffSec = Math.round((clipMs - firstMs) / 1000);
    if (totalDur <= 0 || diffSec <= totalDur + 300) {
      const clampedGlobal = totalDur > 0 ? Math.min(diffSec, Math.max(0, Math.floor(totalDur - 1))) : diffSec;
      const mapped = mapGlobalSecondsToPart(clampedGlobal, origParts);
      return {
        partIndex: mapped.partIndex,
        seekSeconds: Math.floor(mapped.localSeconds),
        globalSeconds: clampedGlobal
      };
    }
  }

  return { partIndex: 0, seekSeconds: 0, globalSeconds: 0 };
}

/**
 * Extract structured timestamps from SOOP VOD comments & child replies.
 * Prioritizes pinned timeline comments (`isBestTop`) and preserves chapter context.
 */
export function extractTimestampsFromComments(comments = [], parts = [], totalDurationSec = 0) {
  if (!Array.isArray(comments) || comments.length === 0) return [];

  const maxAllowed = totalDurationSec > 0 ? totalDurationSec + 120 : 48 * 3600;
  const ordered = [...comments].sort((a, b) => {
    const pinDiff = (b.isBestTop ? 1 : 0) - (a.isBestTop ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0);
  });

  const entries = [];
  const seen = new Set();

  const scanText = (text, meta) => {
    const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    let currentSection = '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      // Capture section headers like "[ 쇠구컵 준비와 황족 서폿론 ]" or "￭【1】 ..."
      if (/^\[[^\]\d][^\]]{1,48}\]$/.test(line) || /^[￭■◆【]/.test(line)) {
        if (!/\d{1,2}:\d{2}/.test(line)) {
          currentSection = line.replace(/^[\[\s￭■◆【]+|[\]\s】]+$/g, '').trim();
          continue;
        }
      }

      if (DATE_TIME_LINE_RE.test(line)) continue;

      TIMESTAMP_TOKEN_RE.lastIndex = 0;
      const match = TIMESTAMP_TOKEN_RE.exec(line);
      if (!match) continue;

      const token = match[1];
      const sec = parseTimeInput(token);
      if (sec === null || sec > maxAllowed) continue;

      const tokenPos = match.index + match[0].indexOf(token);
      const before = line.slice(0, tokenPos).replace(/^[ㄴ└├•▷▶\-–—~·[\]()\s]+/, '').trim();
      const after = line.slice(tokenPos + token.length).replace(/^[\])\-–—:：~·\s]+/, '').trim();
      const label = after || before || currentSection || '时间节点';

      const dedupKey = `${sec}|${label.slice(0, 32)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const mapped = mapGlobalSecondsToPart(sec, parts);
      entries.push({
        seconds: sec,
        timeText: formatVodTime(sec),
        label,
        section: currentSection,
        partIndex: mapped.partIndex,
        localSeconds: mapped.localSeconds,
        author: meta.author || '',
        isBestTop: Boolean(meta.isBestTop),
        likeCount: Number(meta.likeCount) || 0
      });
    }
  };

  for (const c of ordered) {
    scanText(c.comment, c);
    if (Array.isArray(c.replies)) {
      for (const r of c.replies) {
        scanText(r.comment, { ...r, isBestTop: c.isBestTop });
      }
    }
  }

  entries.sort((a, b) => a.seconds - b.seconds);
  return entries;
}

/* =========================================================================
 * Pure-JS ISO-BMFF Lossless fMP4 Range-Clipping Helpers
 * ========================================================================= */

function readU32BE(buf, offset) {
  return (
    ((buf[offset] << 24) >>> 0) +
    ((buf[offset + 1] << 16) >>> 0) +
    ((buf[offset + 2] << 8) >>> 0) +
    buf[offset + 3]
  ) >>> 0;
}

function writeU32BE(buf, offset, value) {
  const v = Math.max(0, Math.min(0xffffffff, Math.floor(Number(value) || 0))) >>> 0;
  buf[offset] = (v >>> 24) & 0xff;
  buf[offset + 1] = (v >>> 16) & 0xff;
  buf[offset + 2] = (v >>> 8) & 0xff;
  buf[offset + 3] = v & 0xff;
}

function readU64BE(buf, offset) {
  const hi = BigInt(readU32BE(buf, offset));
  const lo = BigInt(readU32BE(buf, offset + 4));
  return (hi << 32n) | lo;
}

function writeU64BE(buf, offset, bigVal) {
  const v = bigVal < 0n ? 0n : bigVal;
  writeU32BE(buf, offset, Number((v >> 32n) & 0xffffffffn));
  writeU32BE(buf, offset + 4, Number(v & 0xffffffffn));
}

function boxTypeStr(buf, offset) {
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
}

/**
 * Patch mvhd / tkhd / mdhd / mehd durations inside an fMP4 init segment so players
 * display the exact clipped duration rather than the full original VOD length.
 */
export function patchFmp4InitDuration(initBytes, clipDurationSec) {
  const out = new Uint8Array(initBytes);
  const durSec = Math.max(0, Number(clipDurationSec) || 0);
  let movieTimescale = 1000;

  const walk = (start, end) => {
    let pos = start;
    while (pos + 8 <= end) {
      let size = readU32BE(out, pos);
      const btype = boxTypeStr(out, pos + 4);
      if (size === 0) size = end - pos;
      if (size < 8 || pos + size > end) break;

      if (btype === 'moov' || btype === 'trak' || btype === 'mdia' || btype === 'mvex') {
        walk(pos + 8, pos + size);
      } else if (btype === 'mvhd') {
        const ver = out[pos + 8];
        if (ver === 0 && size >= 28) {
          movieTimescale = readU32BE(out, pos + 20) || 1000;
          writeU32BE(out, pos + 24, Math.round(durSec * movieTimescale));
        } else if (ver === 1 && size >= 40) {
          movieTimescale = readU32BE(out, pos + 28) || 1000;
          writeU64BE(out, pos + 32, BigInt(Math.round(durSec * movieTimescale)));
        }
      } else if (btype === 'tkhd') {
        const ver = out[pos + 8];
        if (ver === 0 && size >= 32) {
          writeU32BE(out, pos + 28, Math.round(durSec * movieTimescale));
        } else if (ver === 1 && size >= 44) {
          writeU64BE(out, pos + 36, BigInt(Math.round(durSec * movieTimescale)));
        }
      } else if (btype === 'mdhd') {
        const ver = out[pos + 8];
        if (ver === 0 && size >= 28) {
          const ts = readU32BE(out, pos + 20) || 1000;
          writeU32BE(out, pos + 24, Math.round(durSec * ts));
        } else if (ver === 1 && size >= 40) {
          const ts = readU32BE(out, pos + 28) || 1000;
          writeU64BE(out, pos + 32, BigInt(Math.round(durSec * ts)));
        }
      } else if (btype === 'mehd') {
        const ver = out[pos + 8];
        if (ver === 0 && size >= 16) {
          writeU32BE(out, pos + 12, Math.round(durSec * movieTimescale));
        } else if (ver === 1 && size >= 20) {
          writeU64BE(out, pos + 12, BigInt(Math.round(durSec * movieTimescale)));
        }
      }

      pos += size;
    }
  };

  walk(0, out.length);
  return out;
}

/**
 * Strip top-level `sidx` boxes and rebase `moof -> traf -> tfdt.baseMediaDecodeTime`
 * to start at 0 per track_ID so mid-VOD slices play seamlessly from 00:00:00.
 */
export function rebaseFmp4Segment(segBytes, firstTfdtByTrack) {
  const input = segBytes instanceof Uint8Array ? segBytes : new Uint8Array(segBytes);
  const keptChunks = [];
  let totalLen = 0;
  let pos = 0;

  while (pos + 8 <= input.length) {
    let size = readU32BE(input, pos);
    const btype = boxTypeStr(input, pos + 4);
    if (size === 0) size = input.length - pos;
    if (size < 8 || pos + size > input.length) {
      // Preserve trailing bytes if non-ISOBMFF (e.g., MPEG-TS)
      if (pos === 0) return input;
      break;
    }

    if (btype === 'sidx') {
      pos += size;
      continue;
    }

    const box = input.slice(pos, pos + size);
    if (btype === 'moof') {
      let sp = 8;
      while (sp + 8 <= box.length) {
        let ss = readU32BE(box, sp);
        const st = boxTypeStr(box, sp + 4);
        if (ss === 0) ss = box.length - sp;
        if (ss < 8 || sp + ss > box.length) break;

        if (st === 'traf') {
          let tp = sp + 8;
          const te = sp + ss;
          let trackId = null;
          while (tp + 8 <= te) {
            let ts = readU32BE(box, tp);
            const tt = boxTypeStr(box, tp + 4);
            if (ts === 0) ts = te - tp;
            if (ts < 8 || tp + ts > te) break;

            if (tt === 'tfhd' && ts >= 16) {
              trackId = readU32BE(box, tp + 12);
            } else if (tt === 'tfdt' && trackId !== null) {
              const ver = box[tp + 8];
              if (ver === 1 && ts >= 20) {
                const val = readU64BE(box, tp + 12);
                if (!firstTfdtByTrack.has(trackId)) firstTfdtByTrack.set(trackId, val);
                const base = firstTfdtByTrack.get(trackId);
                writeU64BE(box, tp + 12, val >= base ? val - base : 0n);
              } else if (ver === 0 && ts >= 16) {
                const val = BigInt(readU32BE(box, tp + 12));
                if (!firstTfdtByTrack.has(trackId)) firstTfdtByTrack.set(trackId, val);
                const base = firstTfdtByTrack.get(trackId);
                const rebased = val >= base ? val - base : 0n;
                writeU32BE(box, tp + 12, Number(rebased));
              }
            }
            tp += ts;
          }
        }
        sp += ss;
      }
    }

    keptChunks.push(box);
    totalLen += box.length;
    pos += size;
  }

  if (keptChunks.length === 1 && keptChunks[0].length === input.length) {
    return keptChunks[0];
  }
  const merged = new Uint8Array(totalLen);
  let cursor = 0;
  for (const chunk of keptChunks) {
    merged.set(chunk, cursor);
    cursor += chunk.length;
  }
  return merged;
}

/**
 * Select HLS segments covering [startSec, endSec].
 */
export function selectSegmentsForRange(segments = [], startSec = 0, endSec = Infinity) {
  const s0 = Math.max(0, Number(startSec) || 0);
  const s1 = Number.isFinite(endSec) ? Math.max(s0, Number(endSec)) : Infinity;
  const selected = [];
  let acc = 0;
  let actualStart = null;
  let actualDuration = 0;

  for (const seg of segments) {
    const dur = Math.max(0, Number(seg.duration) || 0);
    const segStart = acc;
    const segEnd = acc + dur;
    acc = segEnd;

    if (segEnd > s0 + 0.05 && segStart < s1 - 0.05) {
      if (actualStart === null) actualStart = segStart;
      selected.push(seg);
      actualDuration += dur;
    }
  }

  // Fallback to at least 1 nearest segment if selection fell inside a single segment boundary
  if (selected.length === 0 && segments.length > 0) {
    let best = segments[0];
    let cursor = 0;
    for (const seg of segments) {
      const dur = Math.max(0, Number(seg.duration) || 0);
      if (cursor + dur >= s0) {
        best = seg;
        break;
      }
      cursor += dur;
    }
    selected.push(best);
    actualStart = cursor;
    actualDuration = Number(best.duration) || 0;
  }

  return {
    segments: selected,
    actualStartSec: actualStart ?? 0,
    actualDurationSec: actualDuration
  };
}

/* =========================================================================
 * VOD Wall-Clock Time, Multi-POV Matching, Clip Scheme, Chat XML & SRT Helpers
 * ========================================================================= */

export function formatKstYmd(epochMs) {
  if (!Number.isFinite(epochMs)) return '';
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatWallClockTime(epochMs) {
  if (!Number.isFinite(epochMs)) return '';
  const dt = new Date(epochMs);
  const y = dt.getFullYear();
  const mo = String(dt.getMonth() + 1).padStart(2, '0');
  const da = String(dt.getDate()).padStart(2, '0');
  const h = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const s = String(dt.getSeconds()).padStart(2, '0');
  return `${y}-${mo}-${da} ${h}:${mi}:${s}`;
}

export function computeVodWallClockMs(parts = [], partIndex = 0, localSeconds = 0) {
  if (!Array.isArray(parts) || parts.length === 0) return NaN;
  const part = parts[partIndex] || parts[0];
  const partStartMs = parseKstDateTime(part?.fileStart);
  if (Number.isFinite(partStartMs)) {
    return partStartMs + Math.max(0, Number(localSeconds) || 0) * 1000;
  }
  const firstStartMs = parseKstDateTime(parts[0]?.fileStart);
  if (Number.isFinite(firstStartMs)) {
    const cum = Number(part?.cumulativeStartSec) || 0;
    return firstStartMs + (cum + Math.max(0, Number(localSeconds) || 0)) * 1000;
  }
  return NaN;
}

/**
 * Given a candidate VOD's normalized parts[] and optional write_tm ("YYYY-MM-DD HH:MM:SS ~ YYYY-MM-DD HH:MM:SS"),
 * determine if `targetEpochMs` falls within this VOD and return exact { matched, partIndex, seekSeconds, globalSeconds }.
 */
export function findVodPositionForEpochMs(parts = [], targetEpochMs, writeTm = '') {
  if (!Number.isFinite(targetEpochMs)) return { matched: false };

  let accSec = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    const startMs = parseKstDateTime(p?.fileStart);
    const durSec = Math.max(0, Number(p?.durationSec) || 0);
    if (Number.isFinite(startMs) && durSec > 0) {
      const endMs = startMs + durSec * 1000;
      if (targetEpochMs >= startMs - 5000 && targetEpochMs <= endMs + 5000) {
        const local = Math.max(0, Math.min(Math.floor(durSec - 1), Math.round((targetEpochMs - startMs) / 1000)));
        return {
          matched: true,
          partIndex: i,
          seekSeconds: local,
          globalSeconds: Math.floor(accSec + local)
        };
      }
    }
    accSec += durSec;
  }

  // Fallback using write_tm range if per-part fileStart was missing
  if (writeTm && writeTm.includes('~')) {
    const [sStr, eStr] = writeTm.split('~').map((x) => x.trim());
    const startMs = parseKstDateTime(sStr);
    const endMs = parseKstDateTime(eStr);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && targetEpochMs >= startMs - 5000 && targetEpochMs <= endMs + 5000) {
      const globalSec = Math.max(0, Math.round((targetEpochMs - startMs) / 1000));
      const mapped = mapGlobalSecondsToPart(globalSec, parts);
      return {
        matched: true,
        partIndex: mapped.partIndex,
        seekSeconds: Math.floor(mapped.localSeconds),
        globalSeconds: globalSec
      };
    }
  }

  return { matched: false };
}

export function parseOriginalClipScheme(scheme = '') {
  const s = String(scheme || '').trim();
  if (!s) return null;
  const titleMatch = s.match(/(?:title_no|nTitleNo)=(\d+)/i);
  const secMatch = s.match(/(?:changeSecond|change_second)=(\d+)/i);
  if (!titleMatch) return null;
  return {
    titleNo: titleMatch[1],
    changeSecond: secMatch ? Math.max(0, parseInt(secMatch[1], 10) || 0) : 0
  };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(block, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

/**
 * Pure-JS parser for SOOP VOD ChatLoadSplit XML (<chat> and <ogq> nodes).
 * Works identically in Chrome MV3 pages and Node.js unit tests.
 */
export function parseSoopVodChatXml(xmlText, fileOffsetSec = 0) {
  const raw = String(xmlText || '');
  if (!raw) return [];
  const items = [];
  const nodeRe = /<(chat|ogq)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;

  while ((m = nodeRe.exec(raw)) !== null) {
    const isOgq = m[1].toLowerCase() === 'ogq';
    const body = m[2];
    const tStr = extractXmlTag(body, 't');
    const relSec = parseFloat(tStr);
    if (!Number.isFinite(relSec) || relSec <= 0) continue;

    const msg = extractXmlTag(body, 'm');
    const userId = isOgq ? extractXmlTag(body, 's') : extractXmlTag(body, 'u');
    const userNick = isOgq ? extractXmlTag(body, 'sn') : extractXmlTag(body, 'n');
    const pRaw = isOgq ? (extractXmlTag(body, 'sf').split('|')[0] || '0') : extractXmlTag(body, 'p');
    const pNum = parseInt(pRaw, 10) || 0;
    const subMonths = parseInt(extractXmlTag(body, 'acfw') || '-1', 10);
    // Fan club / subscriber / manager flags in SOOP chat bitmask
    const isMember = subMonths >= 0 || (pNum & 0x20) !== 0 || (pNum & 0x10) !== 0 || (pNum & 0x80) !== 0;

    let ogqImageUrl = '';
    if (isOgq) {
      const gid = extractXmlTag(body, 'gid');
      const sid = extractXmlTag(body, 'sid');
      const ver = extractXmlTag(body, 'v') || '1';
      const anm = extractXmlTag(body, 'anm');
      if (gid && sid) {
        const ext = anm === '1' ? 'webp' : 'png';
        ogqImageUrl = `https://ogq-sticker-global-cdn-z01.sooplive.com/sticker/${gid}/${sid}_80.${ext}?ver=${ver}`;
      }
    }

    if (!msg && !ogqImageUrl) continue;

    items.push({
      timeSec: relSec,
      globalSec: fileOffsetSec + relSec,
      msg,
      userId,
      userNick: userNick || userId || '观众',
      isMember,
      isOgq,
      ogqImageUrl
    });
  }

  items.sort((a, b) => a.timeSec - b.timeSec);
  return items;
}

export function buildSrtFromSubtitles(subtitles = []) {
  if (!Array.isArray(subtitles) || subtitles.length === 0) return '';
  const sorted = [...subtitles].sort((a, b) => (a.absolutePos || 0) - (b.absolutePos || 0));
  const lines = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const st = Math.max(0, Math.floor(Number(sorted[i].absolutePos) || 0));
    let et = st + 3;
    if (i < sorted.length - 1) {
      const nextSt = Math.floor(Number(sorted[i + 1].absolutePos) || 0);
      if (nextSt > st && nextSt < et) et = nextSt;
    }
    if (et <= st) et = st + 1;
    lines.push(`${i + 1}\n${formatVodTime(st)},000 --> ${formatVodTime(et)},000\n${sorted[i].msg || ''}\n`);
  }
  return lines.join('\n');
}

/* =========================================================================
 * Chzzk / Cross-Platform VOD Auth Query, KST Formatting & Chat Replay Helpers
 * ========================================================================= */

/**
 * Propagate signed CDN query params (e.g., Akamai `__gda__` on Chzzk VOD HLS)
 * from `authSourceUrl` onto a relative/child `targetUrl` on the same host when missing.
 */
export function appendAuthQueryIfMissing(targetUrl, authSourceUrl) {
  const rawTarget = String(targetUrl || '').trim();
  const rawAuth = String(authSourceUrl || '').trim();
  if (!rawTarget || !rawAuth || !rawAuth.includes('__gda__=')) return rawTarget;
  try {
    const authU = new URL(rawAuth);
    const token = authU.searchParams.get('__gda__');
    if (!token) return rawTarget;
    const targetU = new URL(rawTarget, authU);
    if (targetU.hostname !== authU.hostname) return targetU.toString();
    if (!targetU.searchParams.has('__gda__')) {
      targetU.searchParams.set('__gda__', token);
    }
    return targetU.toString();
  } catch {
    return rawTarget;
  }
}

/**
 * Format UTC epoch milliseconds as "YYYY-MM-DD HH:MM:SS" in KST (UTC+9).
 */
export function formatKstIsoDateTime(epochMs) {
  if (!Number.isFinite(epochMs)) return '';
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const mo = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const da = String(kst.getUTCDate()).padStart(2, '0');
  const h = String(kst.getUTCHours()).padStart(2, '0');
  const mi = String(kst.getUTCMinutes()).padStart(2, '0');
  const s = String(kst.getUTCSeconds()).padStart(2, '0');
  return `${y}-${mo}-${da} ${h}:${mi}:${s}`;
}

/**
 * Format UTC epoch milliseconds as compact "MM/DD HH:MM:SS" in local time (or KST when `useKst=true`).
 */
export function formatShortWallClockTime(epochMs, useKst = false) {
  if (!Number.isFinite(epochMs)) return '';
  const dt = useKst ? new Date(epochMs + 9 * 3600 * 1000) : new Date(epochMs);
  const mo = String((useKst ? dt.getUTCMonth() : dt.getMonth()) + 1).padStart(2, '0');
  const da = String(useKst ? dt.getUTCDate() : dt.getDate()).padStart(2, '0');
  const h = String(useKst ? dt.getUTCHours() : dt.getHours()).padStart(2, '0');
  const mi = String(useKst ? dt.getUTCMinutes() : dt.getMinutes()).padStart(2, '0');
  const s = String(useKst ? dt.getUTCSeconds() : dt.getSeconds()).padStart(2, '0');
  return `${mo}/${da} ${h}:${mi}:${s}`;
}

/**
 * Normalize Chzzk `v1/videos/{videoNo}/chats` videoChats array for DanmakuEngine replay.
 */
export function parseChzzkVodChats(videoChats = [], fileOffsetSec = 0) {
  if (!Array.isArray(videoChats) || videoChats.length === 0) return [];
  const items = [];
  for (const row of videoChats) {
    if (!row || Number(row.messageTypeCode || 1) !== 1) continue;
    const msg = String(row.content || '').trim();
    if (!msg) continue;
    const pMs = Number(row.playerMessageTime);
    if (!Number.isFinite(pMs) || pMs < 0) continue;
    const relSec = pMs / 1000;

    let prof = null;
    try {
      prof = typeof row.profile === 'string' ? JSON.parse(row.profile) : (row.profile || null);
    } catch (_) {}

    let extras = null;
    try {
      extras = typeof row.extras === 'string' ? JSON.parse(row.extras) : (row.extras || null);
    } catch (_) {}

    const userNick = prof?.nickname || '观众';
    let isMember = false;
    if (prof) {
      const isManager = Boolean(prof.userRoleCode && prof.userRoleCode !== 'common_user');
      const hasSubProp = Boolean(prof.streamingProperty?.subscription || extras?.streamingProperty?.subscription);
      const hasSubBadge = Boolean(
        prof.activityBadges?.some((b) => {
          const bid = String(b?.badgeId || '').toLowerCase();
          const img = String(b?.imageUrl || '').toLowerCase();
          return bid.includes('sub') || bid.includes('fan') || bid.includes('donation') || img.includes('fan_') || img.includes('sub_');
        }) ||
        prof.viewerBadges?.some((vb) => {
          const bid = String(vb?.badge?.badgeId || '').toLowerCase();
          const img = String(vb?.badge?.imageUrl || '').toLowerCase();
          return (vb?.badge?.scope === 'CHANNEL' && (bid.includes('fan') || bid.includes('sub') || bid.includes('donation'))) ||
            img.includes('fan_') || img.includes('sub_');
        })
      );
      isMember = Boolean(isManager || hasSubProp || hasSubBadge);
    }

    let emojis = {};
    if (extras?.emojis) {
      if (typeof extras.emojis === 'string') {
        try { emojis = JSON.parse(extras.emojis) || {}; } catch (_) {}
      } else if (typeof extras.emojis === 'object') {
        emojis = extras.emojis;
      }
    }

    items.push({
      timeSec: relSec,
      globalSec: fileOffsetSec + relSec,
      msg,
      userNick,
      isMember,
      emojis
    });
  }
  items.sort((a, b) => a.timeSec - b.timeSec);
  return items;
}

/* =========================================================================
 * Official Preview Storyboard / Seeking Thumbnail Sprite Helpers (SOOP & Chzzk)
 * ========================================================================= */

/**
 * Parse Chzzk NeonPlayer XML `<nvod:SeekingThumbnail>` block into a normalized storyboard descriptor.
 */
export function parseChzzkSeekingThumbnailXml(xmlText = '') {
  const raw = String(xmlText || '');
  const blockMatch = raw.match(/<nvod:SeekingThumbnail\b[^>]*>([\s\S]*?)<\/nvod:SeekingThumbnail>/i);
  if (!blockMatch) return null;
  const block = blockMatch[1];

  const srcMatch = block.match(/<nvod:Source\b[^>]*>([^<]+)<\/nvod:Source>/i);
  if (!srcMatch) return null;
  let urlTemplate = srcMatch[1].replace(/&amp;/g, '&').trim();
  if (!urlTemplate) return null;
  if (urlTemplate.startsWith('http://')) urlTemplate = `https://${urlTemplate.slice(7)}`;

  const readAttr = (tag, attr, fallback = 0) => {
    const tm = block.match(new RegExp(`<nvod:${tag}\\b([^>]*)>`, 'i'));
    if (!tm) return fallback;
    const am = tm[1].match(new RegExp(`\\b${attr}=["']([^"']+)["']`, 'i'));
    if (!am) return fallback;
    const n = Number(am[1]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const rows = readAttr('Page', 'row', 10);
  const cols = readAttr('Page', 'column', 10);
  const totalPages = readAttr('Page', 'total', 1);
  const totalPieces = readAttr('Page', 'totalPieceSize', rows * cols * totalPages);
  const width = readAttr('Piece', 'width', 320);
  const height = readAttr('Piece', 'height', 180);
  const intervalRaw = readAttr('Piece', 'interval', 10000);
  const isSec = /intervalType=["']second["']/i.test(block);
  const intervalSec = isSec ? intervalRaw : Math.max(1, intervalRaw / 1000);

  return {
    type: 'chzzk',
    urlTemplate,
    rows,
    cols,
    totalPages,
    totalPieces,
    width,
    height,
    intervalSec
  };
}

/**
 * Resolve the official preview thumbnail sprite frame for any global VOD timestamp.
 * - Chzzk: 0-indexed `#` in NeonPlayer `<nvod:SeekingThumbnail>` sprite sheet
 * - SOOP: 1-indexed `column=` on `files[].snapshot`, 10x10 tiles @ 3s/tile (192x108)
 */
export function getVodStoryboardFrame(parts = [], globalSec = 0) {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const mapped = mapGlobalSecondsToPart(globalSec, parts);
  const part = parts[mapped.partIndex] || parts[0];
  if (!part) return null;
  const localSec = Math.max(0, Number(mapped.localSeconds) || 0);

  // 1. Chzzk NeonPlayer SeekingThumbnail
  const sb = part.storyboard;
  if (sb && sb.urlTemplate && sb.rows > 0 && sb.cols > 0 && sb.intervalSec > 0) {
    const perPage = sb.rows * sb.cols;
    const maxIdx = Math.max(0, (Number(sb.totalPieces) || perPage) - 1);
    const pieceIdx = Math.max(0, Math.min(maxIdx, Math.floor(localSec / sb.intervalSec)));
    const pageIdx = Math.floor(pieceIdx / perPage);
    const inPage = pieceIdx % perPage;
    const row = Math.floor(inPage / sb.cols);
    const col = inPage % sb.cols;
    const xPct = sb.cols > 1 ? (col / (sb.cols - 1)) * 100 : 0;
    const yPct = sb.rows > 1 ? (row / (sb.rows - 1)) * 100 : 0;
    return {
      url: sb.urlTemplate.replace('#', String(pageIdx)),
      cols: sb.cols,
      rows: sb.rows,
      col,
      row,
      bgSize: `${sb.cols * 100}% ${sb.rows * 100}%`,
      bgPos: `${xPct.toFixed(4)}% ${yPct.toFixed(4)}%`,
      intervalSec: sb.intervalSec,
      tileW: sb.width || 320,
      tileH: sb.height || 180
    };
  }

  // 2. SOOP SnapshotLoad.php (10x10 grid, 3s/tile, 1-indexed column=1..N)
  const snapBase = String(part.snapshotUrl || '').trim();
  if (snapBase) {
    const cols = 10;
    const rows = 10;
    const perPage = 100;
    const intervalSec = 3;
    const durSec = Math.max(0, Number(part.durationSec) || 0);
    const maxIdx = durSec > 0 ? Math.max(0, Math.ceil(durSec / intervalSec) - 1) : Number.MAX_SAFE_INTEGER;
    const tileIdx = Math.max(0, Math.min(maxIdx, Math.floor(localSec / intervalSec)));
    const pageNum = Math.floor(tileIdx / perPage) + 1;
    const inPage = tileIdx % perPage;
    const row = Math.floor(inPage / cols);
    const col = inPage % cols;
    const xPct = (col / (cols - 1)) * 100;
    const yPct = (row / (rows - 1)) * 100;
    const safeBase = snapBase.startsWith('http://') ? `https://${snapBase.slice(7)}` : snapBase;
    return {
      url: `${safeBase}${pageNum}`,
      cols,
      rows,
      col,
      row,
      bgSize: `${cols * 100}% ${rows * 100}%`,
      bgPos: `${xPct.toFixed(4)}% ${yPct.toFixed(4)}%`,
      intervalSec,
      tileW: 192,
      tileH: 108
    };
  }

  return null;
}
