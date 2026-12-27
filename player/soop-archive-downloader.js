/**
 * KRStream Native SOOP Full-Length Archive Downloader
 * Streams SOOP Catch/fVOD fMP4 segments from 00:00:00 directly to disk via File System Access API.
 * Compatible with Chrome MV3 pages and Node.js unit tests (no top-level DOM/window assumptions).
 */

import {
  patchFmp4InitDuration,
  rebaseFmp4Segment,
  selectSegmentsForRange,
  formatVodTime,
  appendAuthQueryIfMissing
} from './soop-vod-utils.js';

const SOOP_URL_RE = /https?:\/\/(?:(?:play|ch|www)\.)?(?:sooplive\.(?:com|co\.kr)|afreecatv\.com)\/([a-zA-Z0-9_]+)(?:\/([0-9]+))?/i;
const BARE_ID_RE = /^[a-zA-Z0-9_-]{2,30}$/;
const RESERVED_PATHS = new Set(['watch', 'vod', 'video', 'live', 'station', 'player', 'vodclip']);
const ATTR_RE = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;

const DB_NAME = 'krstream_archive_downloads';
const DB_VERSION = 1;
const STORE_NAME = 'tasks';

export class TokenExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TokenExpiredError';
  }
}

export class PlaylistError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlaylistError';
  }
}

export function parseSoopTarget(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  const match = raw.match(SOOP_URL_RE);
  if (match && match[1]) {
    const bjId = match[1];
    if (RESERVED_PATHS.has(bjId.toLowerCase())) return null;
    return { bjId, broadNo: match[2] || null };
  }
  if (BARE_ID_RE.test(raw)) {
    return { bjId: raw, broadNo: null };
  }
  return null;
}

export function canonicalizeUri(uri) {
  try {
    const parsed = new URL(uri);
    return parsed.pathname.replace(/\/{2,}/g, '/');
  } catch {
    return String(uri || '').split('?')[0].replace(/\/{2,}/g, '/');
  }
}

export function makeSegmentKey(uri, byteRange) {
  const brKey = byteRange ? `${byteRange.length}@${byteRange.offset}` : 'full';
  return `${canonicalizeUri(uri)}|${brKey}`;
}

export function withCacheBuster(url, salt = '') {
  const sep = url.includes('?') ? '&' : '?';
  const suffix = salt !== '' ? `${Date.now()}_${salt}` : `${Date.now()}`;
  return `${url}${sep}_=${suffix}`;
}

function parseAttributeList(raw) {
  const attrs = {};
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    attrs[match[1]] = match[3] !== undefined ? match[3] : match[2].trim();
  }
  return attrs;
}

function parseByteRange(raw, previousEnd) {
  const cleaned = String(raw || '').trim().replace(/^"|"$/g, '');
  if (cleaned.includes('@')) {
    const [lenS, offS] = cleaned.split('@', 2);
    return { length: parseInt(lenS, 10), offset: parseInt(offS, 10) };
  }
  const length = parseInt(cleaned, 10);
  const offset = previousEnd == null ? 0 : previousEnd;
  return { length, offset };
}

function resolveUrl(baseUrl, rel) {
  try {
    const resolved = new URL(rel, baseUrl).toString();
    return appendAuthQueryIfMissing(resolved, baseUrl);
  } catch {
    return rel;
  }
}

export function parseM3u8(text, baseUrl) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map((l) => l.trim());
  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const variants = [];
    let pendingInf = null;
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        pendingInf = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
      } else if (!line.startsWith('#') && pendingInf) {
        const bwRaw = pendingInf.BANDWIDTH || pendingInf['AVERAGE-BANDWIDTH'] || '0';
        const bandwidth = parseInt(bwRaw, 10) || 0;
        variants.push({
          uri: resolveUrl(baseUrl, line),
          bandwidth,
          resolution: pendingInf.RESOLUTION || '',
          name: pendingInf.NAME || '',
          codecs: pendingInf.CODECS || ''
        });
        pendingInf = null;
      }
    }
    return {
      isMaster: true,
      baseUrl,
      variants,
      segments: [],
      isEndlist: false,
      targetDuration: 0,
      mediaSequence: 0,
      totalDuration: 0
    };
  }

  const segments = [];
  let isEndlist = false;
  let targetDuration = 0;
  let mediaSequence = 0;
  let totalDuration = 0;

  let currentMap = null;
  let pendingDuration = null;
  let pendingBrRaw = null;
  let pendingDiscontinuity = false;
  let epochId = 0;
  let epochHasSegments = false;
  const lastEndByCanonicalUri = new Map();
  let lastUriCanonical = null;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-ENDLIST')) {
      isEndlist = true;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
    } else if (line.startsWith('#EXT-X-TOTAL_DURATION:')) {
      totalDuration = parseFloat(line.slice('#EXT-X-TOTAL_DURATION:'.length)) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method !== 'NONE') {
        throw new PlaylistError(`暂不支持加密的 HLS 流 (METHOD=${method})`);
      }
    } else if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (!attrs.URI) continue;
      const mapUri = resolveUrl(baseUrl, attrs.URI);
      const mapBr = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null;
      const mapKey = makeSegmentKey(mapUri, mapBr);
      if (currentMap && mapKey !== currentMap.canonicalKey && epochHasSegments) {
        pendingDiscontinuity = true;
      }
      currentMap = { uri: mapUri, canonicalKey: mapKey, byteRange: mapBr };
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingBrRaw = line.slice('#EXT-X-BYTERANGE:'.length).trim();
    } else if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice('#EXTINF:'.length).split(',', 1)[0].trim();
      pendingDuration = parseFloat(rawDur);
      if (Number.isNaN(pendingDuration)) pendingDuration = 0;
    } else if (!line.startsWith('#')) {
      if (pendingDuration === null) continue;
      const segUri = resolveUrl(baseUrl, line);
      const segCanonicalUri = canonicalizeUri(segUri);
      let segBr = null;
      if (pendingBrRaw !== null) {
        const prevEnd = segCanonicalUri === lastUriCanonical ? lastEndByCanonicalUri.get(segCanonicalUri) : null;
        segBr = parseByteRange(pendingBrRaw, prevEnd);
        lastEndByCanonicalUri.set(segCanonicalUri, segBr.offset + segBr.length);
      }
      lastUriCanonical = segCanonicalUri;

      let isDisc = false;
      if (pendingDiscontinuity && epochHasSegments) {
        epochId += 1;
        isDisc = true;
      }
      pendingDiscontinuity = false;

      segments.push({
        index: mediaSequence + segments.length,
        uri: segUri,
        canonicalKey: makeSegmentKey(segUri, segBr),
        duration: pendingDuration,
        byteRange: segBr,
        initMap: currentMap,
        discontinuity: isDisc,
        epochId
      });
      epochHasSegments = true;
      pendingDuration = null;
      pendingBrRaw = null;
    }
  }

  if (totalDuration <= 0 && segments.length > 0) {
    totalDuration = segments.reduce((sum, s) => sum + s.duration, 0);
  }

  return {
    isMaster: false,
    baseUrl,
    variants: [],
    segments,
    isEndlist,
    targetDuration,
    mediaSequence,
    totalDuration
  };
}

function resolutionHeight(resolution) {
  const parts = String(resolution || '').toLowerCase().split('x');
  return parts.length === 2 ? (parseInt(parts[1], 10) || 0) : 0;
}

export function selectVariant(variants, quality = 'best') {
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new PlaylistError('播放列表中没有可用清晰度');
  }
  const q = String(quality || 'best').trim().toLowerCase();
  const sorted = [...variants].sort((a, b) => {
    const hDiff = resolutionHeight(b.resolution) - resolutionHeight(a.resolution);
    return hDiff !== 0 ? hDiff : b.bandwidth - a.bandwidth;
  });

  if (q === 'best' || q === 'original' || q === 'max' || q === '') {
    return sorted.find((v) => String(v.name || '').toLowerCase() === 'original') || sorted[0];
  }

  const byName = variants.find((v) => String(v.name || '').toLowerCase() === q);
  if (byName) return byName;

  const resMatch = q.match(/^(\d{3,4})p?$/);
  if (resMatch) {
    const targetH = parseInt(resMatch[1], 10);
    const exact = sorted.find((v) => resolutionHeight(v.resolution) === targetH);
    if (exact) return exact;
    const lower = sorted.find((v) => {
      const h = resolutionHeight(v.resolution);
      return h > 0 && h <= targetH;
    });
    if (lower) return lower;
  }

  return sorted[0];
}

export function sanitizeFilename(name, maxLen = 64) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ ._]+|[ ._]+$/g, '');
  const clamped = cleaned.length > maxLen ? cleaned.slice(0, maxLen).replace(/[ ._]+$/g, '') : cleaned;
  return clamped || 'stream';
}

export function buildArchiveFilename({ bjId, broadNo, title, fileStart } = {}) {
  let datePrefix = '';
  const m = String(fileStart || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    datePrefix = `${m[1]}${m[2]}${m[3]}`;
  } else {
    const kst = new Date(Date.now() + 9 * 3600 * 1000);
    datePrefix = kst.toISOString().slice(0, 10).replace(/-/g, '');
  }
  const safeBj = sanitizeFilename(bjId || 'soop', 32);
  const safeBno = sanitizeFilename(broadNo || 'live', 24);
  const safeTitle = sanitizeFilename(title || 'stream', 56);
  return `${datePrefix}_${safeBj}_${safeBno}_${safeTitle}.mp4`;
}

export function formatArchiveDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

export function formatArchiveBytes(numBytes) {
  let value = Math.max(0, Number(numBytes) || 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  for (let i = 0; i < units.length; i += 1) {
    if (value < 1024 || i === units.length - 1) {
      return i === 0 ? `${Math.round(value)} B` : `${value.toFixed(2)} ${units[i]}`;
    }
    value /= 1024;
  }
  return `${value.toFixed(2)} TB`;
}

export class ArchiveTaskStore {
  constructor() {
    this._dbPromise = null;
  }

  _available() {
    return typeof indexedDB !== 'undefined';
  }

  _open() {
    if (!this._available()) return Promise.resolve(null);
    if (this._dbPromise) return this._dbPromise;
    this._dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this._dbPromise;
  }

  async getAll() {
    const db = await this._open();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  async put(record) {
    const db = await this._open();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async delete(id) {
    const db = await this._open();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

function sleepInterruptible(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildVodClipFilename({ bjId, titleNo, title, startSec, endSec, ext = 'mp4', isFull = false } = {}) {
  const safeBj = sanitizeFilename(bjId || 'soop', 28);
  const safeNo = sanitizeFilename(titleNo || 'vod', 20);
  const safeTitle = sanitizeFilename(title || 'clip', 44);
  const cleanExt = String(ext || 'mp4').replace(/^\.+/, '').toLowerCase() || 'mp4';
  if (isFull) {
    return `${safeBj}_${safeNo}_${safeTitle}.${cleanExt}`;
  }
  const rangeTag = Number.isFinite(endSec)
    ? `${formatVodTime(startSec).replace(/:/g, '')}-${formatVodTime(endSec).replace(/:/g, '')}`
    : `${formatVodTime(startSec).replace(/:/g, '')}-end`;
  return `${safeBj}_${safeNo}_${rangeTag}_${safeTitle}.${cleanExt}`;
}

function serializeTask(task) {
  return {
    id: task.id,
    mode: task.mode || 'live_archive',
    bjId: task.bjId,
    broadNo: task.broadNo,
    titleNo: task.titleNo || '',
    streamer: task.streamer,
    title: task.title,
    filename: task.filename,
    fileStart: task.fileStart,
    fileOrder: task.fileOrder || 1,
    startFileOrder: task.startFileOrder || task.fileOrder || 1,
    startFileStart: task.startFileStart || task.fileStart || '',
    quality: task.quality,
    status: task.status,
    error: task.error || '',
    bytesWritten: task.bytesWritten,
    segmentCount: task.segmentCount,
    totalSegments: task.totalSegments,
    duration: task.duration,
    totalDuration: task.totalDuration,
    initWritten: task.initWritten,
    initMapKey: task.initMapKey,
    downloadedKeys: Array.from(task.downloadedKeys),
    manifestUrl: task.manifestUrl,
    replayUrl: task.replayUrl,
    activeMediaUrl: task.activeMediaUrl,
    endStatus: task.endStatus,
    clipStartSec: task.clipStartSec ?? 0,
    clipEndSec: Number.isFinite(task.clipEndSec) ? task.clipEndSec : null,
    firstTfdtEntries: task._firstTfdtByTrack
      ? Array.from(task._firstTfdtByTrack.entries()).map(([k, v]) => [k, String(v)])
      : [],
    fileHandle: task.fileHandle || null,
    updatedAt: Date.now()
  };
}

export class SoopArchiveDownloadManager {
  constructor(options = {}) {
    this.fetchCatchReplay = options.fetchCatchReplay;
    this.fetchBroadcastStatus = options.fetchBroadcastStatus || null;
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
    this.store = options.store || new ArchiveTaskStore();
    this.onChange = options.onChange || (() => {});
    this.workers = Math.max(1, options.workers || 12);
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 10000);
    this.reconnectBackoffMaxMs = Math.max(100, options.reconnectBackoffMaxMs ?? 30000);
    this.idleTimeoutMs = Math.max(500, options.idleTimeoutMs ?? 600000);

    this.tasks = new Map();
    this._lastEmitAt = 0;
    this._emitTimer = null;
  }

  getTaskByBroadcast(bjId, broadNo) {
    if (!bjId || !broadNo) return null;
    return this.tasks.get(`${String(bjId).trim()}_${String(broadNo).trim()}`) || null;
  }

  getTasks() {
    return Array.from(this.tasks.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  getActiveCount() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === 'catching' || task.status === 'tailing' || task.status === 'reconnecting') {
        count += 1;
      }
    }
    return count;
  }

  getPendingCount() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== 'completed') {
        count += 1;
      }
    }
    return count;
  }

  _emit(force = false) {
    const now = Date.now();
    if (force || now - this._lastEmitAt >= 180) {
      if (this._emitTimer) {
        clearTimeout(this._emitTimer);
        this._emitTimer = null;
      }
      this._lastEmitAt = now;
      this.onChange(this.getTasks());
      return;
    }
    if (!this._emitTimer) {
      this._emitTimer = setTimeout(() => {
        this._emitTimer = null;
        this._lastEmitAt = Date.now();
        this.onChange(this.getTasks());
      }, 180);
    }
  }

  async _persist(task) {
    await this.store.put(serializeTask(task));
  }

  async loadPersistedTasks() {
    const rows = await this.store.getAll();
    for (const row of rows) {
      if (!row || !row.id) continue;
      if (this.tasks.has(row.id)) continue;
      const restoredStatus = (row.status === 'catching' || row.status === 'tailing' || row.status === 'reconnecting')
        ? 'paused'
        : (row.status || 'paused');
      this.tasks.set(row.id, {
        id: row.id,
        mode: row.mode || 'live_archive',
        bjId: row.bjId || '',
        broadNo: row.broadNo || '',
        titleNo: row.titleNo || '',
        streamer: row.streamer || row.bjId || '',
        title: row.title || '',
        filename: row.filename || '',
        fileStart: row.fileStart || '',
        fileOrder: Number(row.fileOrder) || 1,
        startFileOrder: Number(row.startFileOrder || row.fileOrder) || 1,
        startFileStart: row.startFileStart || row.fileStart || '',
        quality: row.quality || 'best',
        status: restoredStatus,
        error: row.error || '',
        bytesWritten: Number(row.bytesWritten) || 0,
        segmentCount: Number(row.segmentCount) || 0,
        totalSegments: Number(row.totalSegments) || 0,
        duration: Number(row.duration) || 0,
        totalDuration: Number(row.totalDuration) || 0,
        speedBps: 0,
        initWritten: Boolean(row.initWritten),
        initMapKey: row.initMapKey || null,
        downloadedKeys: new Set(Array.isArray(row.downloadedKeys) ? row.downloadedKeys : []),
        manifestUrl: row.manifestUrl || '',
        replayUrl: row.replayUrl || '',
        activeMediaUrl: row.activeMediaUrl || '',
        endStatus: row.endStatus || null,
        clipStartSec: Number(row.clipStartSec) || 0,
        clipEndSec: row.clipEndSec == null ? Infinity : Number(row.clipEndSec),
        fileHandle: row.fileHandle || null,
        writable: null,
        abortController: null,
        pauseRequested: false,
        finishRequested: false,
        createdAt: row.updatedAt || Date.now(),
        _speedWindowStart: Date.now(),
        _speedWindowBytes: 0,
        _initCache: new Map(),
        _firstTfdtByTrack: new Map(
          Array.isArray(row.firstTfdtEntries)
            ? row.firstTfdtEntries.map(([k, v]) => [Number(k), BigInt(v)])
            : []
        ),
        _loopPromise: null,
        _roomPassword: '',
        _transitioning: false
      });
    }
    this._emit(true);
  }

  async startTask({ bjId, broadNo, streamer, title, fileHandle, initialCatch, quality = 'best', roomPassword = '' }) {
    const resolvedBj = String(initialCatch?.bjId || bjId || '').trim();
    const resolvedBno = String(initialCatch?.broadNo || broadNo || '').trim();
    if (!resolvedBj || !resolvedBno) {
      throw new Error('缺少主播 ID 或场次编号');
    }
    if (!fileHandle) {
      throw new Error('缺少本地保存文件句柄');
    }

    const id = `${resolvedBj}_${resolvedBno}`;
    const existing = this.tasks.get(id);
    if (existing && (existing.status === 'catching' || existing.status === 'tailing' || existing.status === 'reconnecting')) {
      return existing;
    }

    const writable = await fileHandle.createWritable({ keepExistingData: false });
    const filename = fileHandle.name || buildArchiveFilename({
      bjId: resolvedBj,
      broadNo: resolvedBno,
      title,
      fileStart: initialCatch?.fileStart
    });

    const initFileOrder = Math.max(1, Number(initialCatch?.fileOrder) || 1);
    const initFileStart = initialCatch?.fileStart || '';
    const task = {
      id,
      mode: 'live_archive',
      bjId: resolvedBj,
      broadNo: resolvedBno,
      titleNo: '',
      streamer: streamer || resolvedBj,
      title: title || '',
      filename,
      fileStart: initFileStart,
      fileOrder: initFileOrder,
      startFileOrder: initFileOrder,
      startFileStart: initFileStart,
      quality,
      status: 'catching',
      error: '',
      bytesWritten: 0,
      segmentCount: 0,
      totalSegments: 0,
      duration: 0,
      totalDuration: Number(initialCatch?.totalDuration) || 0,
      speedBps: 0,
      initWritten: false,
      initMapKey: null,
      downloadedKeys: new Set(),
      manifestUrl: initialCatch?.manifestUrl || '',
      replayUrl: initialCatch?.replayUrl || '',
      activeMediaUrl: '',
      endStatus: initialCatch?.endStatus || null,
      clipStartSec: 0,
      clipEndSec: Infinity,
      fileHandle,
      writable,
      abortController: new AbortController(),
      pauseRequested: false,
      finishRequested: false,
      createdAt: Date.now(),
      _speedWindowStart: Date.now(),
      _speedWindowBytes: 0,
      _initCache: new Map(),
      _firstTfdtByTrack: new Map(),
      _loopPromise: null,
      _roomPassword: String(roomPassword || ''),
      _transitioning: false
    };

    this.tasks.set(id, task);
    await this._persist(task);
    this._emit(true);

    task._loopPromise = this._runTaskLoop(task);
    return task;
  }

  /**
   * Losslessly download a selected [startSec, endSec] range from a SOOP VOD/Clip/Catch HLS stream.
   * Strips `sidx`, rebases `tfdt` to 00:00:00, and patches `init.m4s` duration boxes in pure JS.
   */
  async startVodClipTask({
    titleNo,
    bjId = '',
    streamer = '',
    title = '',
    manifestUrl,
    quality = 'best',
    startSec = 0,
    endSec = Infinity,
    isFull = false,
    fileHandle
  }) {
    if (!manifestUrl) throw new Error('缺少录像流地址');
    if (!fileHandle) throw new Error('缺少本地保存文件句柄');

    const safeStart = Math.max(0, Number(startSec) || 0);
    const safeEnd = Number.isFinite(endSec) ? Math.max(safeStart, Number(endSec)) : Infinity;
    const rangeTag = isFull ? 'full' : (Number.isFinite(safeEnd) ? `${Math.floor(safeStart)}_${Math.floor(safeEnd)}` : `${Math.floor(safeStart)}_end`);
    const id = `vod_${titleNo || Date.now()}_${rangeTag}_${Date.now()}`;
    const writable = await fileHandle.createWritable({ keepExistingData: false });
    const filename = fileHandle.name || buildVodClipFilename({
      bjId,
      titleNo,
      title,
      startSec: safeStart,
      endSec: safeEnd,
      isFull
    });

    const task = {
      id,
      mode: 'vod_clip',
      bjId: String(bjId || ''),
      broadNo: '',
      titleNo: String(titleNo || ''),
      streamer: streamer || bjId || 'SOOP',
      title: isFull
        ? `${title || `VOD #${titleNo}`}`
        : `${title || `VOD #${titleNo}`} (${formatVodTime(safeStart)}-${Number.isFinite(safeEnd) ? formatVodTime(safeEnd) : '结尾'})`,
      filename,
      fileStart: '',
      quality,
      status: 'catching',
      error: '',
      bytesWritten: 0,
      segmentCount: 0,
      totalSegments: 0,
      duration: 0,
      totalDuration: Number.isFinite(safeEnd) ? Math.max(0, safeEnd - safeStart) : 0,
      speedBps: 0,
      initWritten: false,
      initMapKey: null,
      downloadedKeys: new Set(),
      manifestUrl,
      replayUrl: manifestUrl,
      activeMediaUrl: '',
      endStatus: 'vod',
      clipStartSec: safeStart,
      clipEndSec: safeEnd,
      fileHandle,
      writable,
      abortController: new AbortController(),
      pauseRequested: false,
      finishRequested: false,
      createdAt: Date.now(),
      _speedWindowStart: Date.now(),
      _speedWindowBytes: 0,
      _initCache: new Map(),
      _firstTfdtByTrack: new Map(),
      _loopPromise: null,
      _roomPassword: '',
      _transitioning: false
    };

    this.tasks.set(id, task);
    await this._persist(task);
    this._emit(true);

    task._loopPromise = this._runVodClipLoop(task);
    return task;
  }

  async pauseTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task || task._transitioning || task.status === 'paused' || task.status === 'completed') return;
    task._transitioning = true;
    try {
      task.pauseRequested = true;
      task.abortController?.abort();
      if (task._loopPromise) {
        await task._loopPromise.catch(() => {});
      }
    } finally {
      task._transitioning = false;
    }
  }

  async finishTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task || task._transitioning || task.status === 'completed') return;
    task._transitioning = true;
    try {
      task.finishRequested = true;
      task.abortController?.abort();
      if (task._loopPromise) {
        await task._loopPromise.catch(() => {});
      } else if (task.writable) {
        try {
          await task.writable.close();
        } catch {}
        task.writable = null;
        task.status = 'completed';
        await this._persist(task);
        this._emit(true);
      } else if (task.status !== 'completed') {
        task.status = 'completed';
        await this._persist(task);
        this._emit(true);
      }
    } finally {
      task._transitioning = false;
    }
  }

  async resumeTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task || task._transitioning) return;
    if (task.status === 'catching' || task.status === 'tailing' || task.status === 'reconnecting') return;
    if (!task.fileHandle) {
      task.status = 'error';
      task.error = '缺少文件句柄，请重新发起下载';
      this._emit(true);
      return;
    }

    task._transitioning = true;
    try {
      if (typeof task.fileHandle.requestPermission === 'function') {
        const perm = await task.fileHandle.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') {
          throw new Error('未获得本地文件写入权限');
        }
      }

      const writable = await task.fileHandle.createWritable({ keepExistingData: true });
      if (typeof writable.truncate === 'function') {
        await writable.truncate(task.bytesWritten);
      }
      if (typeof writable.seek === 'function') {
        await writable.seek(task.bytesWritten);
      }

      task.writable = writable;
      task.pauseRequested = false;
      task.finishRequested = false;
      task.error = '';
      task.status = 'catching';
      task.speedBps = 0;
      task._speedWindowStart = Date.now();
      task._speedWindowBytes = 0;
      task.abortController = new AbortController();
      await this._persist(task);
      this._emit(true);

      task._loopPromise = task.mode === 'vod_clip'
        ? this._runVodClipLoop(task)
        : this._runTaskLoop(task);
    } finally {
      task._transitioning = false;
    }
  }

  async removeTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.pauseRequested = true;
    task.abortController?.abort();
    if (task._loopPromise) {
      await task._loopPromise.catch(() => {});
    }
    if (task.writable) {
      try {
        await task.writable.close();
      } catch {}
      task.writable = null;
    }
    this.tasks.delete(taskId);
    await this.store.delete(taskId);
    this._emit(true);
  }

  _recordSpeed(task, bytes) {
    task._speedWindowBytes += bytes;
    const elapsed = (Date.now() - task._speedWindowStart) / 1000;
    if (elapsed >= 0.8) {
      task.speedBps = task._speedWindowBytes / elapsed;
      task._speedWindowStart = Date.now();
      task._speedWindowBytes = 0;
    }
  }

  async _fetchText(url, signal) {
    const resp = await this.fetchImpl(url, { method: 'GET', cache: 'no-store', signal });
    if (resp.status === 401 || resp.status === 403 || resp.status === 410) {
      throw new TokenExpiredError(`播放列表鉴权失效 (HTTP ${resp.status})`);
    }
    if (!resp.ok) {
      throw new Error(`播放列表请求失败 (HTTP ${resp.status})`);
    }
    return await resp.text();
  }

  async _resolvePlaylist(task, signal) {
    if (task.activeMediaUrl) {
      try {
        const text = await this._fetchText(task.activeMediaUrl, signal);
        const parsed = parseM3u8(text, task.activeMediaUrl);
        if (!parsed.isMaster) return parsed;
        const variant = selectVariant(parsed.variants, task.quality);
        const subText = await this._fetchText(variant.uri, signal);
        task.activeMediaUrl = variant.uri;
        return parseM3u8(subText, variant.uri);
      } catch (err) {
        if (signal?.aborted) throw err;
        task.activeMediaUrl = '';
      }
    }

    // Prefer media_manifest_path (full broadcast from 00:00:00) over temp replayUrl (last ~25 min).
    const candidates = [];
    if (task.manifestUrl) candidates.push(task.manifestUrl);
    if (task.replayUrl && !candidates.includes(task.replayUrl)) candidates.push(task.replayUrl);

    let lastErr = null;
    let playlist = null;
    let resolvedUrl = '';
    for (const url of candidates) {
      try {
        const text = await this._fetchText(url, signal);
        playlist = parseM3u8(text, url);
        resolvedUrl = url;
        break;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
      }
    }

    if (!playlist) {
      throw lastErr || new PlaylistError('无法读取 Catch HLS 播放列表');
    }

    if (playlist.isMaster) {
      const variant = selectVariant(playlist.variants, task.quality);
      const subText = await this._fetchText(variant.uri, signal);
      task.activeMediaUrl = variant.uri;
      return parseM3u8(subText, variant.uri);
    }

    task.activeMediaUrl = resolvedUrl;
    return playlist;
  }

  async _downloadBytes(url, byteRange, signal, maxRetries = 5) {
    let requestUrl = url;
    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      if (signal?.aborted) {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      try {
        const headers = {};
        if (byteRange) {
          headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
        }
        const resp = await this.fetchImpl(requestUrl, { method: 'GET', headers, cache: 'no-store', signal });
        if (resp.status === 401 || resp.status === 403 || resp.status === 410) {
          throw new TokenExpiredError(`分片鉴权失效 (HTTP ${resp.status})`);
        }
        if (resp.status === 416 && byteRange) {
          requestUrl = withCacheBuster(url, attempt + 1);
          throw new Error('HTTP 416 (CDN 缓存过期)');
        }
        if (resp.status === 429 || resp.status >= 500) {
          throw new Error(`HTTP ${resp.status}`);
        }
        if (!resp.ok && resp.status !== 206) {
          throw new Error(`HTTP ${resp.status}`);
        }

        const buf = new Uint8Array(await resp.arrayBuffer());
        if (byteRange) {
          if (resp.status === 206) {
            if (buf.byteLength !== byteRange.length) {
              throw new Error(`Byte-range 长度不匹配: 期望 ${byteRange.length}, 实际 ${buf.byteLength}`);
            }
            return buf;
          }
          if (buf.byteLength === byteRange.length) return buf;
          if (buf.byteLength >= byteRange.offset + byteRange.length) {
            return buf.subarray(byteRange.offset, byteRange.offset + byteRange.length);
          }
          throw new Error(`Range 响应长度不足: ${buf.byteLength}`);
        }

        const clHeader = resp.headers?.get?.('content-length');
        const ceHeader = resp.headers?.get?.('content-encoding');
        if (clHeader && !ceHeader) {
          const expectedLen = parseInt(clHeader, 10);
          if (expectedLen > 0 && buf.byteLength !== expectedLen) {
            throw new Error(`响应长度不完整: 期望 ${expectedLen}, 实际 ${buf.byteLength}`);
          }
        }
        return buf;
      } catch (err) {
        if (err instanceof TokenExpiredError) throw err;
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        lastErr = err;
        if (attempt + 1 < maxRetries) {
          const delay = Math.min(8000, 500 * (2 ** attempt));
          await sleepInterruptible(delay, signal);
        }
      }
    }
    throw lastErr || new Error(`分片下载失败: ${url}`);
  }

  async _getInitBytes(task, initMap, signal) {
    const cached = task._initCache.get(initMap.canonicalKey);
    if (cached) return cached;
    const data = await this._downloadBytes(initMap.uri, initMap.byteRange, signal);
    task._initCache.set(initMap.canonicalKey, data);
    return data;
  }

  async _flushSegment(task, seg, data, signal) {
    if (seg.initMap && (!task.initWritten || seg.initMap.canonicalKey !== task.initMapKey)) {
      let initBytes = await this._getInitBytes(task, seg.initMap, signal);
      if (task.mode === 'vod_clip' && task.totalDuration > 0) {
        initBytes = patchFmp4InitDuration(initBytes, task.totalDuration);
      }
      await task.writable.write(initBytes);
      task.initWritten = true;
      task.initMapKey = seg.initMap.canonicalKey;
      task.bytesWritten += initBytes.byteLength;
      this._recordSpeed(task, initBytes.byteLength);
    }
    const payload = (task.mode === 'vod_clip' && seg.initMap)
      ? rebaseFmp4Segment(data, task._firstTfdtByTrack)
      : data;
    await task.writable.write(payload);
    task.bytesWritten += payload.byteLength;
    task.segmentCount += 1;
    task.duration += seg.duration;
    task.downloadedKeys.add(seg.canonicalKey);
    this._recordSpeed(task, payload.byteLength);
  }

  async _downloadSegmentsOrdered(task, segments, signal) {
    const maxInFlight = Math.max(this.workers * 3, 36);
    const maxBuffer = maxInFlight * 2;
    let nextSubmit = 0;
    let nextFlush = 0;
    let flushedCount = 0;
    let flushedSinceSave = 0;
    let lastSaveAt = Date.now();
    let status = 'ok';
    let errorOut = null;

    // Per-batch child AbortController: aborts remaining stuck fetches immediately on first failure.
    const batchAc = new AbortController();
    const onParentAbort = () => batchAc.abort();
    if (signal.aborted) {
      batchAc.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const completed = new Map();
    const inFlight = new Set();
    let notify = null;
    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    try {
      while (nextFlush < segments.length) {
        while (
          status === 'ok' &&
          !batchAc.signal.aborted &&
          nextSubmit < segments.length &&
          inFlight.size < maxInFlight &&
          (nextSubmit - nextFlush) < maxBuffer
        ) {
          const idx = nextSubmit;
          const seg = segments[idx];
          nextSubmit += 1;
          const promise = this._downloadBytes(seg.uri, seg.byteRange, batchAc.signal)
            .then((data) => {
              completed.set(idx, data);
            })
            .catch((err) => {
              if (batchAc.signal.aborted || err?.name === 'AbortError') return;
              if (status === 'ok') {
                status = err instanceof TokenExpiredError ? 'token_expired' : 'network_error';
                errorOut = err;
                batchAc.abort();
              }
            })
            .finally(() => {
              inFlight.delete(promise);
              wake();
            });
          inFlight.add(promise);
        }

        if (inFlight.size === 0 && !completed.has(nextFlush)) break;

        if (!completed.has(nextFlush) && inFlight.size > 0) {
          await new Promise((resolve) => {
            notify = resolve;
          });
        }

        while (completed.has(nextFlush)) {
          const seg = segments[nextFlush];
          const data = completed.get(nextFlush);
          completed.delete(nextFlush);
          nextFlush += 1;
          if (task.downloadedKeys.has(seg.canonicalKey)) continue;
          try {
            await this._flushSegment(task, seg, data, signal);
            flushedCount += 1;
            flushedSinceSave += 1;
            this._emit(false);
          } catch (err) {
            if (signal.aborted || err?.name === 'AbortError') break;
            status = err instanceof TokenExpiredError ? 'token_expired' : 'network_error';
            errorOut = err;
            batchAc.abort();
            break;
          }
        }

        const now = Date.now();
        if (flushedSinceSave > 0 && (flushedSinceSave >= 8 || now - lastSaveAt >= 2000)) {
          await this._persist(task);
          flushedSinceSave = 0;
          lastSaveAt = now;
        }

        if ((status !== 'ok' || batchAc.signal.aborted) && inFlight.size === 0) break;
      }

      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      if (flushedSinceSave > 0) {
        await this._persist(task);
      }
    } finally {
      signal.removeEventListener('abort', onParentAbort);
    }

    return { status, error: errorOut, flushedCount };
  }

  async _runVodClipLoop(task) {
    const signal = task.abortController.signal;
    let reconnectAttempts = 0;

    try {
      while (!task.pauseRequested && !task.finishRequested && !signal.aborted) {
        let playlist;
        try {
          playlist = await this._resolvePlaylist(task, signal);
        } catch (err) {
          if (task.pauseRequested || task.finishRequested || signal.aborted) break;
          reconnectAttempts += 1;
          if (reconnectAttempts > 5) throw err;
          task.status = 'reconnecting';
          task.error = err?.message || '拉取录像清单异常';
          this._emit(true);
          await sleepInterruptible(Math.min(this.reconnectBackoffMaxMs, 1500 * (2 ** (reconnectAttempts - 1))), signal);
          continue;
        }

        const selection = selectSegmentsForRange(playlist.segments, task.clipStartSec, task.clipEndSec);
        if (selection.segments.length === 0) {
          throw new Error('选定时间范围内没有可用视频分片');
        }
        task.totalSegments = selection.segments.length;
        task.totalDuration = selection.actualDurationSec || task.totalDuration;

        const pending = selection.segments.filter((s) => !task.downloadedKeys.has(s.canonicalKey));
        if (pending.length === 0) {
          break;
        }

        task.status = 'catching';
        task.error = '';
        this._emit(true);

        const res = await this._downloadSegmentsOrdered(task, pending, signal);
        if (res.flushedCount > 0) {
          reconnectAttempts = 0;
        }
        if (task.pauseRequested || task.finishRequested || signal.aborted) break;

        if (res.status === 'ok') {
          break;
        }

        reconnectAttempts += 1;
        if (reconnectAttempts > 6) {
          throw res.error || new Error('剪辑分片下载失败');
        }
        task.status = 'reconnecting';
        task.error = res.error?.message || '网络波动重连中';
        this._emit(true);
        await sleepInterruptible(Math.min(this.reconnectBackoffMaxMs, 1500 * (2 ** Math.min(reconnectAttempts - 1, 4))), signal);
      }

      if (task.writable) {
        await task.writable.close();
        task.writable = null;
      }

      task.status = task.pauseRequested ? 'paused' : 'completed';
      task.speedBps = 0;
      await this._persist(task);
      this._emit(true);
    } catch (err) {
      if (task.writable) {
        try {
          await task.writable.close();
        } catch {}
        task.writable = null;
      }
      if (task.pauseRequested) {
        task.status = 'paused';
      } else if (task.finishRequested) {
        task.status = 'completed';
      } else {
        task.status = 'error';
        task.error = err?.message || '剪辑下载失败';
      }
      task.speedBps = 0;
      await this._persist(task);
      this._emit(true);
    } finally {
      task._loopPromise = null;
    }
  }

  async _runTaskLoop(task) {
    const signal = task.abortController.signal;
    let needCatchRefresh = !task.manifestUrl && !task.replayUrl;
    let reconnectAttempts = 0;
    let tokenRefreshRetries = 0;
    let noNewPolls = 0;
    let endedConfirmPolls = 0;
    let graceTailRemaining = null;
    let idleSince = null;

    try {
      while (!task.pauseRequested && !task.finishRequested && !signal.aborted) {
        if (needCatchRefresh) {
          try {
            const refreshed = await this.fetchCatchReplay(task.bjId, task.broadNo);
            if (!refreshed || (!refreshed.manifestUrl && !refreshed.replayUrl)) {
              throw new Error('Catch 归档不可用');
            }
            const oldPath = canonicalizeUri(task.manifestUrl || '');
            const newPath = canonicalizeUri(refreshed.manifestUrl || '');
            if (newPath && oldPath && newPath !== oldPath) {
              task.activeMediaUrl = '';
            }
            task.manifestUrl = refreshed.manifestUrl || task.manifestUrl;
            task.replayUrl = refreshed.replayUrl || task.replayUrl;
            task.endStatus = refreshed.endStatus ?? task.endStatus;
            task.fileOrder = Math.max(task.fileOrder || 1, Number(refreshed.fileOrder) || 1);
            task.fileStart = refreshed.fileStart || task.fileStart;
            needCatchRefresh = false;
          } catch (err) {
            if (task.pauseRequested || task.finishRequested || signal.aborted) break;
            reconnectAttempts += 1;
            task.status = 'reconnecting';
            task.error = err?.message || '刷新归档失败';
            this._emit(true);
            if (idleSince === null) idleSince = Date.now();
            if (Date.now() - idleSince >= this.idleTimeoutMs) {
              task.error = '';
              break;
            }
            const delay = Math.min(this.reconnectBackoffMaxMs, 2000 * (2 ** Math.min(reconnectAttempts - 1, 4)));
            await sleepInterruptible(delay, signal);
            continue;
          }
        }

        let playlist;
        try {
          playlist = await this._resolvePlaylist(task, signal);
        } catch (err) {
          if (task.pauseRequested || task.finishRequested || signal.aborted) break;
          if (err instanceof TokenExpiredError) {
            tokenRefreshRetries += 1;
            if (tokenRefreshRetries > 5) throw new Error('播放列表鉴权连续失效');
            task.activeMediaUrl = '';
            needCatchRefresh = true;
            await sleepInterruptible(1000, signal);
            continue;
          }
          reconnectAttempts += 1;
          task.status = 'reconnecting';
          task.error = err?.message || '拉取播放列表异常';
          task.activeMediaUrl = '';
          needCatchRefresh = true;
          this._emit(true);
          if (idleSince === null) idleSince = Date.now();
          if (Date.now() - idleSince >= this.idleTimeoutMs) {
            task.error = '';
            break;
          }
          const delay = Math.min(this.reconnectBackoffMaxMs, 2000 * (2 ** Math.min(reconnectAttempts - 1, 4)));
          await sleepInterruptible(delay, signal);
          continue;
        }

        tokenRefreshRetries = 0;
        const pending = playlist.segments.filter((s) => !task.downloadedKeys.has(s.canonicalKey));
        task.totalSegments = Math.max(task.segmentCount, playlist.segments.length);
        task.totalDuration = Math.max(task.duration, playlist.totalDuration || task.totalDuration);

        if (pending.length > 0) {
          task.status = pending.length > 4 ? 'catching' : 'tailing';
          task.error = '';
          this._emit(true);

          const res = await this._downloadSegmentsOrdered(task, pending, signal);
          if (res.flushedCount > 0) {
            noNewPolls = 0;
            endedConfirmPolls = 0;
            idleSince = null;
            reconnectAttempts = 0;
          }
          if (task.pauseRequested || task.finishRequested || signal.aborted) break;

          if (res.status === 'token_expired') {
            task.activeMediaUrl = '';
            needCatchRefresh = true;
            continue;
          }
          if (res.status === 'network_error') {
            reconnectAttempts += 1;
            task.status = 'reconnecting';
            task.error = res.error?.message || '连接中断';
            this._emit(true);
            if (idleSince === null) idleSince = Date.now();
            if (Date.now() - idleSince >= this.idleTimeoutMs) {
              task.error = '';
              break;
            }
            const delay = Math.min(this.reconnectBackoffMaxMs, 2000 * (2 ** Math.min(reconnectAttempts - 1, 4)));
            await sleepInterruptible(delay, signal);
            continue;
          }
          continue;
        }

        // No pending segments
        noNewPolls += 1;
        reconnectAttempts = 0;
        task.status = 'tailing';
        task.error = '';
        task.speedBps = 0;
        task._speedWindowBytes = 0;
        task._speedWindowStart = Date.now();
        if (idleSince === null) idleSince = Date.now();
        this._emit(true);

        if (playlist.isEndlist || noNewPolls % 4 === 0) {
          try {
            const refreshed = await this.fetchCatchReplay(task.bjId, task.broadNo);
            const oldPath = canonicalizeUri(task.manifestUrl || '');
            const newPath = canonicalizeUri(refreshed?.manifestUrl || '');
            if (refreshed) {
              task.endStatus = refreshed.endStatus ?? task.endStatus;
              if (newPath && oldPath && newPath !== oldPath) {
                task.manifestUrl = refreshed.manifestUrl;
                task.replayUrl = refreshed.replayUrl || task.replayUrl;
                task.fileOrder = Math.max(task.fileOrder || 1, Number(refreshed.fileOrder) || 1);
                task.fileStart = refreshed.fileStart || task.fileStart;
                task.activeMediaUrl = '';
                noNewPolls = 0;
                continue;
              }
            }
          } catch {}
        }

        if (task.endStatus) {
          endedConfirmPolls += 1;
          if (endedConfirmPolls >= 2) break;
          await sleepInterruptible(Math.min(this.pollIntervalMs, 5000), signal);
          continue;
        }

        if (graceTailRemaining !== null) {
          graceTailRemaining -= 1;
          if (graceTailRemaining <= 0) break;
          await sleepInterruptible(this.pollIntervalMs, signal);
          continue;
        }

        if (noNewPolls % 2 === 0 && typeof this.fetchBroadcastStatus === 'function') {
          try {
            const liveCheck = await this.fetchBroadcastStatus(task.bjId, task.broadNo, task._roomPassword || '');
            if (
              liveCheck &&
              !liveCheck.requiresPassword &&
              (!liveCheck.isLive || (liveCheck.broadNo && String(liveCheck.broadNo) !== task.broadNo))
            ) {
              graceTailRemaining = 3;
              await sleepInterruptible(this.pollIntervalMs, signal);
              continue;
            }
          } catch {}
        }

        if (Date.now() - idleSince >= this.idleTimeoutMs) {
          break;
        }

        await sleepInterruptible(this.pollIntervalMs, signal);
      }

      if (task.writable) {
        await task.writable.close();
        task.writable = null;
      }

      if (task.pauseRequested) {
        task.status = 'paused';
      } else {
        task.status = 'completed';
      }
      task.speedBps = 0;
      await this._persist(task);
      this._emit(true);
    } catch (err) {
      if (task.writable) {
        try {
          await task.writable.close();
        } catch {}
        task.writable = null;
      }
      if (task.pauseRequested) {
        task.status = 'paused';
      } else if (task.finishRequested) {
        task.status = 'completed';
      } else {
        task.status = 'error';
        task.error = err?.message || '下载异常';
      }
      task.speedBps = 0;
      await this._persist(task);
      this._emit(true);
    } finally {
      task._loopPromise = null;
    }
  }
}
