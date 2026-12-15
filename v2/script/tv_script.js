/* ---------- Configuration ---------- */

const SHARE_URL = "https://n3xt.unlog.ca/index.php/s/qRGEPqya2AsAGjf";
const TEXT_URL = "https://n3xt.unlog.ca/public.php/dav/files/zotHBYH8S5Fwde5"; // tv.md (about)
const VIDEO_EXTS = ['.mp4', '.m4v', '.webm', '.ogv', '.mov'];

const TARGET_LUFS = -16;     // loudness normalization target for the soundtrack
const MAX_BOOST_DB = 9;
const MAX_CUT_DB = -14;
const CROSSFADE_S = 1.5;     // natural transition at the end of a video
const SKIP_FADE_S = 0.4;     // manual skip transition
const PRIME_DELAY_MS = 4000; // max wait before buffering the next video (current one has priority)
const FPS = 50;

// Video streams from Nextcloud's public WebDAV endpoint (no login, supports seeking).
// Web Audio can only process the soundtrack on the same origin, or if the server sends CORS headers.
const SAME_ORIGIN = location.origin === new URL(SHARE_URL).origin;

/* ---------- DOM ---------- */

const container = document.getElementById('tv-container');
const vizWrapper = document.getElementById('viz-wrapper');
const canvas = document.getElementById('viz');
const ctx = canvas.getContext('2d');
const startScreen = document.getElementById('start-screen');
const startBtn = document.getElementById('start-btn');
const statusMsg = document.getElementById('status-msg');
const sidebar = document.getElementById('sidebar');
const toggleSidebarBtn = document.getElementById('toggle-sidebar');
const nextBtn = document.getElementById('next-btn');
const pauseBtn = document.getElementById('pause-btn');
const muteBtn = document.getElementById('mute-btn');

const metaTitle = document.getElementById('meta-title');
const metaDate = document.getElementById('meta-date');
const metaDescription = document.getElementById('meta-description');
const metaKeywords = document.getElementById('meta-keywords');
const metaCredits = document.getElementById('meta-credits');
const metaSpecs = document.getElementById('meta-specs');
const metaLibrary = document.getElementById('meta-library');

/* ---------- State ---------- */

let playlist = [];
let queue = [];
let currentIdx = -1;
let currentTrack = null;
let currentMeta = null;
let tuning = false;
let consecutiveErrors = 0;
let preloadFailures = 0;
const badTracks = new Set();
let primeTimer = null;
let lastNormDb = 0;
let toast = null;
const metaCache = new Map();

let audioCtx = null;
let analyser = null;
let limiter = null;
let muteGain = null;
let staticBuffer = null;
let isMuted = false;

const decks = [makeDeck(), makeDeck()];
let active = 0;
const activeEl = () => decks[active].el;

/* ---------- UI helpers ---------- */

function toggleSidebar() {
  sidebar.classList.toggle('collapsed');
  toggleSidebarBtn.setAttribute('aria-expanded', String(!sidebar.classList.contains('collapsed')));
  toggleSidebarBtn.textContent = sidebar.classList.contains('collapsed') ? 'SHOW INFO' : 'HIDE INFO';
}
toggleSidebarBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleSidebar(); });

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    container.requestFullscreen().catch(err => console.error('Fullscreen error:', err));
  } else {
    document.exitFullscreen();
  }
}

function togglePause() {
  if (!currentTrack) return;
  const deck = decks[active];
  if (deck.el.paused) {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    deck.el.play().catch(err => handlePlayError(deck, err));
  } else {
    deck.el.pause();
    const other = decks[1 - active];
    if (other.fadingOut) finishFadeOut(other);
  }
}

function toggleMute() {
  isMuted = !isMuted;
  // Mute after the analyser so the glitches keep reacting while muted
  if (muteGain) muteGain.gain.setTargetAtTime(isMuted ? 0 : 1, audioCtx.currentTime, 0.02);
  muteBtn.textContent = isMuted ? 'unmute' : 'mute';
  showToast(isMuted ? 'MUTED' : 'UNMUTED');
}

function toggleMono() {
  vizWrapper.classList.toggle('mono');
  showToast(vizWrapper.classList.contains('mono') ? 'MONO' : 'COLOUR');
}

function showToast(text, ms = 2200) {
  toast = { text, until: performance.now() + ms };
}

function linkifyText(text) {
  if (!text || text === '-') return '-';
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return escaped.replace(/(https?:\/\/[^\s<"]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

function formatBytes(bytes) {
  if (!bytes) return 'Unknown';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB';
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  return h ? h + ':' + mm : mm;
}

function inferDateFromFilename(filename) {
  const match = filename.match(/^(\d{2})(0[1-9]|1[0-2])/);
  if (!match) return null;
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return months[parseInt(match[2], 10) - 1] + ' ' + (2000 + parseInt(match[1], 10));
}

function extOf(name) {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}

// Only reveal the immediate parent folder, never the whole tree
function displayName(track) {
  return track ? track.path.split('/').slice(-2).join('/') : '';
}

function baseTitle(track) {
  return track.name.replace(/\.[^.]+$/, '');
}

function updateSpecsDisplay() {
  if (!currentTrack) return;
  const el = activeEl();
  const m = currentMeta || {};
  const parts = [extOf(currentTrack.name).toUpperCase()];
  if (el.videoWidth) parts.push(el.videoWidth + '×' + el.videoHeight);
  if (m.fps) parts.push(m.fps + ' fps');
  parts.push(formatDuration(el.duration));
  if (currentTrack.size) parts.push(formatBytes(currentTrack.size));
  metaSpecs.textContent = parts.join(' • ');
}

function renderMeta() {
  if (!currentTrack) return;
  const m = currentMeta || {};
  const pending = currentMeta === null;
  metaTitle.textContent = baseTitle(currentTrack);
  metaDate.textContent = inferDateFromFilename(currentTrack.name) || '-';
  if (pending) {
    metaDescription.textContent = metaKeywords.textContent = metaCredits.textContent = 'Scanning...';
  } else {
    metaDescription.innerHTML = linkifyText(m.description || '-');
    metaKeywords.textContent = m.keywords || '-';
    metaCredits.innerHTML = linkifyText(m.credits || '-');
  }
  updateSpecsDisplay();
}

/* ---------- Nextcloud library scan (recursive, parallel) ---------- */

async function scanLibrary(shareUrl, exts, onFiles) {
  const urlObj = new URL(shareUrl);
  const pathParts = urlObj.pathname.split('/s/');
  if (pathParts.length < 2) throw new Error('Invalid share URL: ' + shareUrl);
  let basePath = pathParts[0];
  if (basePath.endsWith('/index.php')) basePath = basePath.slice(0, -10);
  const baseUrl = urlObj.origin + basePath;
  const token = pathParts[1].replace(/\/+$/, '');
  const webdavUrl = baseUrl + '/public.php/webdav/';
  const publicDavUrl = baseUrl + '/public.php/dav/files/' + encodeURIComponent(token) + '/';
  const authHeader = 'Basic ' + btoa(token + ':');
  const MAX_DEPTH = 10;
  const CONCURRENCY = 4;
  const encodePath = segs => segs.map(encodeURIComponent).join('/');

  function hrefToSegments(href) {
    const marker = '/public.php/webdav/';
    const path = new URL(href, webdavUrl).pathname;
    const idx = path.indexOf(marker);
    const rel = idx >= 0 ? path.slice(idx + marker.length) : '';
    return rel.split('/').filter(Boolean).map(decodeURIComponent);
  }

  async function listFolder(folderSegs) {
    const key = folderSegs.join('/');
    const folderUrl = webdavUrl + (folderSegs.length ? encodePath(folderSegs) + '/' : '');
    const response = await fetch(folderUrl, {
      method: 'PROPFIND',
      headers: { 'Authorization': authHeader, 'Depth': '1' }
    });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' while listing the share');
    const xmlDoc = new DOMParser().parseFromString(await response.text(), 'text/xml');
    const files = [];
    const subfolders = [];
    for (const r of xmlDoc.getElementsByTagNameNS('DAV:', 'response')) {
      const href = r.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent;
      if (!href) continue;
      const segs = hrefToSegments(href);
      if (segs.join('/') === key) continue;
      if (r.getElementsByTagNameNS('DAV:', 'collection').length > 0) {
        subfolders.push(segs);
        continue;
      }
      const filename = segs[segs.length - 1];
      if (!filename || !exts.some(ext => filename.toLowerCase().endsWith(ext))) continue;
      const sizeEl = r.getElementsByTagNameNS('DAV:', 'getcontentlength')[0];
      files.push({
        name: filename,
        path: segs.join('/'),
        size: sizeEl ? parseInt(sizeEl.textContent, 10) : 0,
        duration: null,
        streamUrl: publicDavUrl + encodePath(segs)
      });
    }
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { files, subfolders };
  }

  const pending = [[]];
  const seen = new Set(['']);
  await new Promise((resolve, reject) => {
    let busy = 0;
    let failed = false;
    const pump = () => {
      while (!failed && busy < CONCURRENCY && pending.length) {
        const segs = pending.shift();
        busy++;
        listFolder(segs).then(({ files, subfolders }) => {
          busy--;
          for (const s of subfolders) {
            const k = s.join('/');
            if (!seen.has(k) && s.length <= MAX_DEPTH) { seen.add(k); pending.push(s); }
          }
          if (files.length) onFiles(files);
          if (!busy && !pending.length) resolve(); else pump();
        }, err => { failed = true; reject(err); });
      }
    };
    pump();
  });
}

/* ---------- Library size & duration ---------- */

let scanning = false;
const BYTES_PER_SEC = { mp4: 600000, m4v: 600000, mov: 1500000, webm: 400000, ogv: 400000 };
const learnedRate = {};

function trackSeconds(t) {
  if (t.duration) return t.duration;
  const ext = extOf(t.name);
  return t.size / (learnedRate[ext] || BYTES_PER_SEC[ext] || 600000);
}

function formatTotal(sec) {
  if (sec < 60) return Math.round(sec) + 's';
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? h + 'h ' + String(m).padStart(2, '0') + 'm' : m + 'm';
}

function updateLibraryInfo() {
  const total = playlist.reduce((s, t) => s + trackSeconds(t), 0);
  const exact = playlist.every(t => t.duration);
  metaLibrary.textContent = playlist.length + (playlist.length === 1 ? ' video · ' : ' videos · ') +
    (exact ? '' : '~') + formatTotal(total) + (scanning ? ' (scanning...)' : '');
}

function learnDuration(track, seconds) {
  if (!track || !Number.isFinite(seconds) || seconds <= 0) return;
  track.duration = seconds;
  if (track.size) {
    const ext = extOf(track.name);
    const rate = track.size / seconds;
    learnedRate[ext] = learnedRate[ext] ? learnedRate[ext] * 0.7 + rate * 0.3 : rate;
  }
  updateLibraryInfo();
}

function insertIntoQueue(indices) {
  for (const i of indices) {
    if (!queue.length) { queue.push(i); continue; }
    queue.splice(1 + Math.floor(Math.random() * queue.length), 0, i);
  }
}

/* ---------- MP4 / MOV metadata (description, keywords, credits, frame rate) ---------- */

async function extractVideoMetadata(url) {
  const res = await fetch(url, { headers: { 'Range': 'bytes=0-524287' } });
  if (!res.ok) return {};
  const buffer = await res.arrayBuffer();
  const view = new DataView(buffer);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const result = {};

  function readIlstString(offset, end) {
    let pos = offset;
    while (pos + 8 <= end) {
      const size = view.getUint32(pos);
      if (size < 8 || pos + size > end) break;
      const type = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7));
      if (type === 'data' && size > 16) {
        return decoder.decode(new Uint8Array(buffer, pos + 16, size - 16)).replace(/\0/g, '').trim();
      }
      pos += size;
    }
    return null;
  }

  let videoTimescale = null;
  for (let i = 0; i < buffer.byteLength - 16; i++) {
    const b0 = view.getUint8(i + 4);
    if (b0 !== 0xa9 && b0 !== 0x64 && b0 !== 0x6b && b0 !== 0x6d && b0 !== 0x73) continue; // ©, d, k, m, s
    const atomSize = view.getUint32(i);
    if (atomSize < 8 || i + atomSize > buffer.byteLength) continue;
    const name = String.fromCharCode(view.getUint8(i + 5), view.getUint8(i + 6), view.getUint8(i + 7));
    if ((b0 === 0xa9 && (name === 'des' || name === 'cmt')) || (b0 === 0x64 && name === 'esc')) {
      result.description ??= readIlstString(i + 8, i + atomSize);
    } else if ((b0 === 0x6b && name === 'eyw') || (b0 === 0xa9 && name === 'key')) {
      result.keywords ??= readIlstString(i + 8, i + atomSize);
    } else if (b0 === 0xa9 && ['ART', 'art', 'aut', 'wrt'].includes(name)) {
      result.credits ??= readIlstString(i + 8, i + atomSize);
    } else if (b0 === 0x6d && name === 'dhd' && atomSize >= 24) {
      const version = view.getUint8(i + 8);
      const ts = version === 1 ? view.getUint32(i + 28) : view.getUint32(i + 20);
      if (ts > 1000) videoTimescale = ts;
    } else if (b0 === 0x73 && name === 'tts' && atomSize >= 24 && videoTimescale && !result.fps) {
      const sampleDelta = view.getUint32(i + 20);
      if (view.getUint32(i + 12) >= 1 && sampleDelta > 0) {
        const fps = videoTimescale / sampleDelta;
        if (fps >= 1 && fps <= 240) result.fps = Number.isInteger(fps) ? fps : fps.toFixed(2);
      }
    }
  }
  return result;
}

function getMeta(idx) {
  if (!metaCache.has(idx)) {
    const t = playlist[idx];
    const p = /\.(mp4|m4v|mov)$/i.test(t.name) ? extractVideoMetadata(t.streamUrl) : Promise.resolve({});
    metaCache.set(idx, p.catch(err => {
      console.warn('Metadata read failed:', displayName(t), err);
      return {};
    }));
  }
  return metaCache.get(idx);
}

/* ---------- Decks & soundtrack: per-video normalization -> crossfade -> limiter ---------- */

function makeDeck() {
  const el = document.createElement('video');
  el.preload = 'auto';
  el.playsInline = true;
  el.setAttribute('playsinline', '');
  el.disablePictureInPicture = true;
  if (!SAME_ORIGIN) el.crossOrigin = 'anonymous';
  document.getElementById('viz-wrapper').insertBefore(el, document.getElementById('viz'));
  const deck = { el, idx: -1, ready: false, failed: false, handedOff: false, fadingOut: false,
    fadeTimer: null, fade: null, norm: null, measL: null, measR: null, buf: null,
    energy: 0, blocks: 0, normDb: 0, shortTerm: null, stQ: [], shownAt: null, showMs: 0 };
  el.addEventListener('canplay', () => { deck.ready = true; preloadFailures = 0; });
  el.addEventListener('canplaythrough', () => { if (deck === decks[active]) schedulePrime(0); });
  el.addEventListener('playing', () => {
    if (deck !== decks[active]) return;
    tuning = false;
    consecutiveErrors = 0;
    if (deck.shownAt === null) showDeck(deck, deck.showMs / 1000);
    pauseBtn.textContent = '||';
  });
  el.addEventListener('pause', () => { if (deck === decks[active]) pauseBtn.textContent = '>'; });
  el.addEventListener('loadedmetadata', () => {
    if (deck.idx >= 0) learnDuration(playlist[deck.idx], el.duration);
    if (deck === decks[active]) updateSpecsDisplay();
  });
  el.addEventListener('timeupdate', () => onTimeUpdate(deck));
  el.addEventListener('ended', () => { if (deck === decks[active] && !deck.handedOff) advance(false); });
  el.addEventListener('error', () => { if (el.error) onDeckError(deck); });
  return deck;
}

// Picture crossfade: the incoming deck fades in on top once it has frames
function showDeck(deck, seconds) {
  for (const d of decks) d.el.style.zIndex = d === deck ? 2 : 1;
  deck.el.style.transition = 'opacity ' + seconds + 's linear';
  deck.el.style.opacity = 1;
  deck.shownAt = performance.now();
  deck.showMs = seconds * 1000;
}

function hideDeck(deck) {
  deck.el.style.transition = 'none';
  deck.el.style.opacity = 0;
  deck.shownAt = null;
}

function ensureAudioGraph() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();

  limiter = audioCtx.createDynamicsCompressor();
  limiter.threshold.value = -1.5;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.6;
  muteGain = audioCtx.createGain();
  limiter.connect(analyser);
  analyser.connect(muteGain);
  muteGain.connect(audioCtx.destination);

  const sink = audioCtx.createGain();
  sink.gain.value = 0;
  sink.connect(audioCtx.destination);

  for (const deck of decks) {
    const src = audioCtx.createMediaElementSource(deck.el);
    deck.norm = audioCtx.createGain();
    deck.fade = audioCtx.createGain();
    deck.fade.gain.value = 0;
    src.connect(deck.norm);
    deck.norm.connect(deck.fade);
    deck.fade.connect(limiter);

    // Loudness measurement on the raw soundtrack (approximate ITU-R BS.1770 K-weighting)
    const hp = audioCtx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 60; hp.Q.value = 0.5;
    const shelf = audioCtx.createBiquadFilter();
    shelf.type = 'highshelf'; shelf.frequency.value = 1500; shelf.gain.value = 4;
    const split = audioCtx.createChannelSplitter(2);
    deck.measL = audioCtx.createAnalyser();
    deck.measR = audioCtx.createAnalyser();
    deck.measL.fftSize = deck.measR.fftSize = 8192;
    deck.buf = new Float32Array(8192);
    src.connect(hp); hp.connect(shelf); shelf.connect(split);
    split.connect(deck.measL, 0); split.connect(deck.measR, 1);
    deck.measL.connect(sink); deck.measR.connect(sink);
  }

  staticBuffer = audioCtx.createBuffer(1, audioCtx.sampleRate * 2, audioCtx.sampleRate);
  const data = staticBuffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

  setInterval(updateLoudness, 100);
}

const dbToGain = db => Math.pow(10, db / 20);
const clampDb = db => Math.max(MAX_CUT_DB, Math.min(MAX_BOOST_DB, db));

function resetLoudness(deck) {
  deck.energy = 0;
  deck.blocks = 0;
  deck.shortTerm = null;
  deck.stQ = [];
  deck.normDb = lastNormDb;
  deck.norm.gain.cancelScheduledValues(0);
  deck.norm.gain.value = dbToGain(deck.normDb);
}

// Gated integrated loudness, applied as a slow gain (silent videos keep the previous gain)
function updateLoudness() {
  for (const deck of decks) {
    if (deck.idx < 0 || deck.el.paused) continue;
    let energy = 0;
    for (const meas of [deck.measL, deck.measR]) {
      meas.getFloatTimeDomainData(deck.buf);
      let s = 0;
      for (let i = 0; i < deck.buf.length; i++) s += deck.buf[i] * deck.buf[i];
      energy += s / deck.buf.length;
    }
    const blockLufs = -0.691 + 10 * Math.log10(energy + 1e-12);
    deck.stQ.push(energy);
    if (deck.stQ.length > 30) deck.stQ.shift();
    deck.shortTerm = -0.691 + 10 * Math.log10(deck.stQ.reduce((a, b) => a + b, 0) / deck.stQ.length + 1e-12);
    if (blockLufs < -50) continue;
    if (deck.blocks > 10 && blockLufs < -0.691 + 10 * Math.log10(deck.energy) - 10) continue;
    deck.blocks++;
    deck.energy += (energy - deck.energy) / deck.blocks;
    if (deck.blocks < 5) continue;
    deck.normDb = clampDb(TARGET_LUFS - (-0.691 + 10 * Math.log10(deck.energy)));
    deck.norm.gain.setTargetAtTime(dbToGain(deck.normDb), audioCtx.currentTime, deck.blocks < 40 ? 0.4 : 2);
    if (deck === decks[active]) lastNormDb = deck.normDb;
  }
}

function playStatic(duration = 0.4) {
  if (!audioCtx || !staticBuffer) return;
  const t = audioCtx.currentTime;
  const src = audioCtx.createBufferSource();
  src.buffer = staticBuffer;
  const band = audioCtx.createBiquadFilter();
  band.type = 'bandpass'; band.frequency.value = 2200; band.Q.value = 0.6;
  const env = audioCtx.createGain();
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(0.05, t + 0.04);
  env.gain.exponentialRampToValueAtTime(0.0008, t + duration);
  src.connect(band); band.connect(env); env.connect(limiter);
  src.start(t, Math.random());
  src.stop(t + duration + 0.05);
}

function ramp(param, value, seconds) {
  const t = audioCtx.currentTime;
  param.cancelScheduledValues(t);
  param.setValueAtTime(param.value, t);
  param.linearRampToValueAtTime(value, t + seconds);
}

/* ---------- Queue, preloading and transitions ---------- */

function appendShuffled() {
  let order = playlist.map((_, i) => i).filter(i => !badTracks.has(i));
  if (!order.length) order = playlist.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const last = queue.length ? queue[queue.length - 1] : currentIdx;
  if (order.length > 1 && order[0] === last) order.push(order.shift());
  queue.push(...order);
}

function peekQueue(n) {
  while (queue.length <= n) appendShuffled();
  return queue[n];
}

function takeNext() {
  peekQueue(0);
  return queue.shift();
}

function schedulePrime(delay) {
  clearTimeout(primeTimer);
  primeTimer = setTimeout(primeNext, delay);
}

// Buffer the next video on the idle deck (only once the current one is well under way)
function primeNext() {
  if (!playlist.length) return;
  const deck = decks[1 - active];
  if (deck.fadingOut) return;
  const idx = peekQueue(0);
  if (deck.idx !== idx || deck.failed) loadDeck(deck, idx);
  else rewindDeck(deck);
  getMeta(idx);
}

function loadDeck(deck, idx) {
  deck.idx = idx;
  deck.ready = false;
  deck.failed = false;
  deck.handedOff = false;
  deck.fade.gain.cancelScheduledValues(0);
  deck.fade.gain.value = 0;
  resetLoudness(deck);
  deck.el.src = playlist[idx].streamUrl;
  deck.el.load();
}

function rewindDeck(deck) {
  deck.handedOff = false;
  if (deck.el.currentTime > 0) deck.el.currentTime = 0;
}

function stopDeck(deck) {
  deck.el.pause();
  deck.fade.gain.cancelScheduledValues(0);
  deck.fade.gain.value = 0;
}

function fadeOutDeck(deck, seconds) {
  deck.fadingOut = true;
  ramp(deck.fade.gain, 0, seconds);
  clearTimeout(deck.fadeTimer);
  deck.fadeTimer = setTimeout(() => finishFadeOut(deck), seconds * 1000 + 60);
}

function finishFadeOut(deck) {
  clearTimeout(deck.fadeTimer);
  deck.fadingOut = false;
  stopDeck(deck);
  if (deck !== decks[active]) {
    // Keep the last frame under the incoming picture until that one is fully visible
    const inc = decks[active];
    if (inc.shownAt !== null) setTimeout(() => { if (deck !== decks[active] && !deck.fadingOut) hideDeck(deck); },
      Math.max(0, inc.shownAt + inc.showMs - performance.now()) + 50);
    schedulePrime(activeEl().readyState >= 4 ? 0 : PRIME_DELAY_MS);
  }
}

function advance(manual) {
  if (!playlist.length) return;
  const outgoing = decks[active];
  const incoming = decks[1 - active];
  outgoing.handedOff = true;

  const idx = takeNext();
  if (incoming.fadingOut) finishFadeOut(incoming);
  hideDeck(incoming);
  if (incoming.idx !== idx || incoming.failed) loadDeck(incoming, idx);
  else rewindDeck(incoming);

  active = 1 - active;
  currentIdx = idx;
  currentTrack = playlist[idx];
  currentMeta = null;
  tuning = incoming.el.readyState < 3;
  nextBtn.disabled = pauseBtn.disabled = muteBtn.disabled = false;

  const fadeS = manual ? SKIP_FADE_S : CROSSFADE_S;
  incoming.showMs = fadeS * 1000; // picture fades in when frames arrive ('playing')
  if (manual) {
    glitch = 1;
    playStatic();
  } else {
    glitch = Math.max(glitch, 0.5);
  }

  ramp(incoming.fade.gain, 1, manual ? SKIP_FADE_S * 0.7 : CROSSFADE_S);
  if (audioCtx.state === 'suspended') audioCtx.resume();
  incoming.el.play().catch(err => handlePlayError(incoming, err));

  if (outgoing.idx >= 0 && !outgoing.el.paused) fadeOutDeck(outgoing, fadeS);
  else stopDeck(outgoing);

  renderMeta();
  getMeta(idx).then(meta => {
    if (currentIdx !== idx || decks[active] !== incoming) return;
    currentMeta = meta;
    renderMeta();
  });
  schedulePrime(PRIME_DELAY_MS);
}

function onTimeUpdate(deck) {
  if (deck !== decks[active] || deck.handedOff || deck.el.paused) return;
  const d = deck.el.duration;
  if (!Number.isFinite(d) || d < CROSSFADE_S * 4) return;
  if (d - deck.el.currentTime <= CROSSFADE_S) advance(false);
}

function handlePlayError(deck, err) {
  if (err.name === 'AbortError') return;
  if (err.name === 'NotAllowedError') {
    tuning = false;
    showToast('CLICK TO RESUME', 60000);
    return;
  }
  if (deck.el.error) onDeckError(deck);
}

function onDeckError(deck) {
  if (deck.idx < 0 || deck.failed) return;
  deck.failed = true;
  badTracks.add(deck.idx);
  if (badTracks.size < playlist.length) queue = queue.filter(i => !badTracks.has(i));
  console.error('Video failed:', displayName(playlist[deck.idx]), deck.el.error);
  if (deck === decks[active]) {
    consecutiveErrors++;
    if (consecutiveErrors < playlist.length) {
      advance(true);
    } else {
      tuning = false;
      currentTrack = null;
      metaTitle.textContent = 'All videos failed to play';
    }
  } else {
    if (queue[0] === deck.idx) queue.shift();
    deck.idx = -1;
    if (++preloadFailures < playlist.length) schedulePrime(500);
  }
}

/* ---------- Start & controls ---------- */

startBtn.addEventListener('click', async () => {
  startBtn.disabled = true;
  statusMsg.textContent = 'Tuning in to ivopa_tv...';
  let started = false;
  try {
    ensureAudioGraph(); // inside the click so the browser allows sound
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    scanning = true;
    // Playback starts with the first folder that holds videos; the scan continues behind it
    await scanLibrary(SHARE_URL, VIDEO_EXTS, files => {
      const first = playlist.length;
      playlist.push(...files);
      const fresh = files.map((_, i) => first + i);
      if (!started) {
        started = true;
        queue = [fresh[Math.floor(Math.random() * fresh.length)]];
        startScreen.style.display = 'none';
        advance(true);
        insertIntoQueue(fresh.filter(i => i !== currentIdx));
      } else {
        insertIntoQueue(fresh);
      }
      updateLibraryInfo();
    });
    scanning = false;
    updateLibraryInfo();
    if (!playlist.length) throw new Error('No videos found in the shared folder.');
  } catch (err) {
    scanning = false;
    console.error(err);
    if (started) {
      updateLibraryInfo();
      showToast('LIBRARY SCAN INCOMPLETE', 4000);
      return;
    }
    statusMsg.textContent = err instanceof TypeError && !SAME_ORIGIN
      ? 'Error: the share could not be reached from this site (CORS). Host this page on ' + new URL(SHARE_URL).host + '.'
      : 'Error: ' + err.message;
    startBtn.disabled = false;
  }
});

// Tapping the picture changes video, like [Space] (or resumes when autoplay was blocked)
vizWrapper.addEventListener('click', (e) => {
  if (startScreen.style.display !== 'none' || e.target !== canvas) return;
  if (toast && toast.text === 'CLICK TO RESUME') { toast = null; togglePause(); return; }
  if (currentTrack) advance(true);
});

// About: tv.md received over the picture like a teleprinter
const explainBtn = document.getElementById('explain-btn');
let explainOn = false;
function toggleExplain() {
  explainOn = !explainOn;
  if (explainOn) { textTyped = 0; textHoldUntil = 0; }
  explainBtn.classList.toggle('on', explainOn);
  explainBtn.setAttribute('aria-pressed', String(explainOn));
  glitch = Math.max(glitch, 0.8);
  showToast(explainOn ? 'ABOUT' : 'PICTURE');
}
explainBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleExplain(); });

// Touch controls: each button replays its keyboard shortcut
document.querySelectorAll('[data-key]').forEach(b => b.addEventListener('click', (e) => {
  e.stopPropagation();
  window.dispatchEvent(new KeyboardEvent('keydown', { code: b.dataset.key }));
}));
nextBtn.addEventListener('click', () => advance(true));
pauseBtn.addEventListener('click', togglePause);
muteBtn.addEventListener('click', toggleMute);

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.code === 'Space' || e.code === 'Enter') && e.target.closest?.('button, a, input, select, textarea')) return; // let focused controls work
  if (e.code === 'KeyT') { location.href = 'radio.html'; return; }
  // These work before power-on too (and when the share cannot be reached)
  if (e.code === 'KeyF') { e.preventDefault(); toggleFullscreen(); return; }
  if (e.code === 'KeyI') { e.preventDefault(); toggleSidebar(); return; }
  if (e.code === 'KeyA') { e.preventDefault(); toggleExplain(); return; }
  if (startScreen.style.display !== 'none') return;
  const el = activeEl();
  switch (e.code) {
    case 'Space': e.preventDefault(); advance(true); break;
    case 'KeyP': e.preventDefault(); togglePause(); break;
    case 'KeyF': e.preventDefault(); toggleFullscreen(); break;
    case 'KeyI': e.preventDefault(); toggleSidebar(); break;
    case 'KeyM': toggleMute(); break;
    case 'KeyH': e.preventDefault(); toggleHiRes(); break;
    case 'KeyB': e.preventDefault(); toggleMono(); break;
    case 'KeyA': e.preventDefault(); toggleExplain(); break;
    case 'ArrowRight':
      if (Number.isFinite(el.duration)) el.currentTime = Math.min(el.duration - 0.5, el.currentTime + 10);
      break;
    case 'ArrowLeft':
      el.currentTime = Math.max(0, el.currentTime - 10);
      break;
  }
});

/* ---------- Overlay: OSD, grain, glitch slices; low-res mode redraws the picture at 270 lines ---------- */

const BASE_H = 270;
const FONT = '"Source Code Pro", monospace';
const FRAME_MS = 1000 / FPS;

const scene = document.createElement('canvas');
const sctx = scene.getContext('2d', { alpha: false });
let W = 480, H = BASE_H, u = 1;
let loRes = false; // native picture by default; [H] switches to the 270-line rendering
let freqData = null;
let glitch = 0;
let bassAvg = 0;
let lastBeat = 0;
let lastInvert = 0;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)'); // no inverted flashes when motion is reduced

let lastFrameAt = 0;

const grain = document.createElement('canvas');
grain.width = grain.height = 128;
(() => {
  const g = grain.getContext('2d');
  const img = g.createImageData(128, 128);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.random() * 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
})();
const grainPattern = ctx.createPattern(grain, 'repeat');

function resize() {
  const rect = vizWrapper.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  H = loRes ? BASE_H : Math.max(BASE_H, Math.min(1080, Math.round(rect.height * (window.devicePixelRatio || 1))));
  u = H / BASE_H;
  W = Math.max(160, Math.round(H * rect.width / rect.height));
  canvas.width = scene.width = W;
  canvas.height = scene.height = H;
}
new ResizeObserver(resize).observe(vizWrapper);
resize();

function toggleHiRes() {
  loRes = !loRes;
  resize();
  showToast(loRes ? 'LOW RES' : 'HIGH RES');
}

// Draw a deck's current frame, letterboxed like object-fit: contain
function drawVideo(c, deck, alpha) {
  const el = deck.el;
  if (alpha <= 0 || el.readyState < 2 || !el.videoWidth) return;
  const s = Math.min(W / el.videoWidth, H / el.videoHeight);
  const dw = el.videoWidth * s, dh = el.videoHeight * s;
  c.globalAlpha = alpha;
  c.drawImage(el, (W - dw) / 2, (H - dh) / 2, dw, dh);
  c.globalAlpha = 1;
}

function deckAlpha(deck, now) {
  if (deck.shownAt === null) return 0;
  return Math.min(1, (now - deck.shownAt) / Math.max(1, deck.showMs));
}

function composeScene(now) {
  sctx.fillStyle = '#000';
  sctx.fillRect(0, 0, W, H);
  const inc = decks[active], out = decks[1 - active];
  drawVideo(sctx, out, deckAlpha(out, now) > 0 ? 1 : 0);
  drawVideo(sctx, inc, deckAlpha(inc, now));
}

function truncate(c, text, maxW) {
  if (c.measureText(text).width <= maxW) return text;
  while (text.length > 1 && c.measureText(text + '…').width > maxW) text = text.slice(0, -1);
  return text + '…';
}

function drawOsd(now) {
  const el = activeEl();
  const px = v => Math.round(v * u);
  const font = (weight, size) => `${weight} ${Math.round(size * u * 0.88)}px ${FONT}`;
  ctx.fillStyle = '#e8e8e8';
  ctx.textBaseline = 'top';
  ctx.font = font(600, 9);
  ctx.textAlign = 'left';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
  ctx.shadowBlur = px(3); // keeps the text readable over bright footage

  let state;
  if (tuning) state = 'TUNING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (!currentTrack) state = 'NO SIGNAL';
  else if (el.paused) state = '‖ PAUSED';
  else state = (Math.floor(now / 600) % 2 ? '●' : '○') + ' ON AIR';
  ctx.fillText('ivopa_tv', px(10), px(9));
  ctx.globalAlpha = 0.7;
  ctx.fillText(state + (isMuted ? '  [MUTED]' : ''), px(10), px(21));
  ctx.globalAlpha = 1;

  if (currentTrack) {
    const deck = decks[active];
    ctx.textAlign = 'right';
    ctx.globalAlpha = 0.5;
    const st = deck.shortTerm;
    ctx.fillText('LVL ' + (st === null ? '--' : st < -60 ? 'silent' : st.toFixed(1) + ' LUFS'), W - px(10), px(26));
    ctx.fillText('NORM ' + (deck.normDb >= 0 ? '+' : '') + deck.normDb.toFixed(1) + 'dB', W - px(10), px(38));
    if (el.videoWidth) ctx.fillText(el.videoWidth + '×' + el.videoHeight, W - px(10), px(50));
    ctx.globalAlpha = 1;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const time = formatDuration(el.currentTime) + ' / ' + formatDuration(el.duration);
    const timeW = ctx.measureText(time).width;
    ctx.fillText(truncate(ctx, baseTitle(currentTrack), W - timeW - px(34)), px(10), H - px(9));
    ctx.textAlign = 'right';
    ctx.globalAlpha = 0.7;
    ctx.fillText(time, W - px(10), H - px(9));
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
    const prog = Number.isFinite(el.duration) && el.duration > 0 ? el.currentTime / el.duration : 0;
    ctx.fillStyle = 'rgba(232, 232, 232, 0.18)';
    ctx.fillRect(px(10), H - px(6), W - px(20), Math.max(1, px(1)));
    ctx.fillStyle = '#e8e8e8';
    ctx.fillRect(px(10), H - px(6), (W - px(20)) * prog, Math.max(1, px(1)));
  }
  ctx.shadowBlur = 0;

  let msg = null;
  if (tuning) msg = 'TUNING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (toast && now < toast.until) msg = toast.text;
  if (msg) {
    ctx.font = font(600, 8);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(msg).width + px(12);
    ctx.fillStyle = '#000';
    ctx.fillRect(Math.round(W / 2 - w / 2), Math.round(H / 2 - px(7)), Math.round(w), px(14));
    ctx.fillStyle = '#e8e8e8';
    ctx.fillText(msg, W / 2, H / 2 + px(1));
  }
}

function render(now) {
  /* ---------- About: tv.md from Nextcloud (same parser as the radio's transmission visual) ---------- */

let textBlocks = null, textError = false, textFetchedAt = 0, textBytes = 0;
let textLines = [], textTotal = 0, textWrapKey = '', textTyped = 0, textHoldUntil = 0;

function parseMarkdown(md) {
  const blocks = [];
  for (const raw of md.replace(/\r/g, '').split(/\n\s*\n/)) {
    for (let b of raw.split('\n').reduce((acc, ln) => {
      // keep list items as separate blocks
      if (/^\s*[-*+]\s+/.test(ln) || !acc.length) acc.push(ln); else acc[acc.length - 1] += ' ' + ln;
      return acc;
    }, [])) {
      b = b.trim();
      if (!b || /^#+\s*$/.test(b)) continue;
      let kind = 'p';
      if (/^#{1,6}\s+/.test(b)) { kind = 'h'; b = b.replace(/^#{1,6}\s+/, ''); }
      else if (/^[-*+]\s+/.test(b)) { kind = 'li'; b = b.replace(/^[-*+]\s+/, ''); }
      b = b.replace(/!\[[^\]]*\]\([^)]*\)/g, '')          // images
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')          // links -> text
        .replace(/\\(.)/g, '$1')                          // escapes
        .replace(/\*+|__|`/g, '')                         // emphasis / code marks
        .replace(/\s+:/g, ':')
        .replace(/\s+/g, ' ').trim();
      if (b) blocks.push({ kind, text: kind === 'h' ? b.toUpperCase() : b });
    }
  }
  return blocks;
}

async function loadText() {
  textFetchedAt = Date.now();
  try {
    const res = await fetch(TEXT_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const md = await res.text();
    textBytes = new TextEncoder().encode(md).length;
    textBlocks = parseMarkdown(md);
    textError = false;
    textWrapKey = '';
  } catch (err) {
    console.warn('Text feed unavailable:', err);
    textError = true;
  }
}

function wrapText(cols) {
  const out = [];
  for (const b of textBlocks) {
    const first = b.kind === 'li' ? '· ' : '', cont = b.kind === 'li' ? '  ' : '';
    let line = first;
    for (const w of b.text.split(' ')) {
      if (line.length + w.length > cols && line.trim()) { out.push({ kind: b.kind, text: line.trimEnd() }); line = cont; }
      line += w + ' ';
    }
    out.push({ kind: b.kind, text: line.trimEnd() });
    if (b.kind !== 'li') out.push({ kind: 'gap', text: '' });
  }
  out.push({ kind: 'end', text: '-- end of transmission --' });
  return out;
}

function drawTransmission(now, live) {
  if (Date.now() - textFetchedAt > 10 * 60 * 1000) loadText(); // refresh every 10 min
  const px = v => Math.round(v * u);
  const font = (weight) => `${weight} ${Math.round(8 * u * 0.88)}px ${FONT}`;
  const top = px(66), bottom = H - px(26);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
  ctx.fillRect(0, 0, W, H);
  ctx.font = font(400);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  if (!textBlocks) {
    ctx.textAlign = 'center';
    ctx.fillStyle = `rgba(232, 232, 232, ${Math.floor(now / 500) % 2 ? 0.8 : 0.4})`;
    ctx.fillText(textError ? 'NO CARRIER' : 'RECEIVING...', W / 2, H / 2 - px(4));
    return;
  }
  const cw = ctx.measureText('M').width;
  const x0 = px(12);
  const cols = Math.max(20, Math.floor((W - 2 * x0) / cw));
  const key = cols + '|' + textBytes;
  if (key !== textWrapKey) {
    textLines = wrapText(cols);
    textTotal = textLines.reduce((s, l) => s + l.text.length + 1, 0);
    textWrapKey = key;
    textTyped = Math.min(textTyped, textTotal);
  }
  if (textTyped >= textTotal) {
    if (!textHoldUntil) textHoldUntil = now + 6000;
    else if (now > textHoldUntil) { textTyped = 0; textHoldUntil = 0; }
  } else {
    textTyped += live ? 0.35 + Math.min(1, bassAvg * 3) * 1.2 : 0.25;
  }
  const lineH = px(10);
  const visible = Math.max(1, Math.floor((bottom - top) / lineH) - 2);
  const shown = [];
  let budget = Math.floor(textTyped);
  for (const ln of textLines) {
    if (budget <= 0) break;
    shown.push({ kind: ln.kind, text: ln.text.slice(0, budget) });
    budget -= ln.text.length + 1;
  }
  const view = shown.slice(-visible);
  ctx.fillStyle = 'rgba(232, 232, 232, 0.45)';
  ctx.fillText('RX ' + textBytes + ' B · LINE ' + shown.length + '/' + textLines.length, x0, top);
  view.forEach((ln, k) => {
    const y = top + lineH * (k + 2);
    ctx.font = font(ln.kind === 'h' ? 700 : 400);
    ctx.fillStyle = `rgba(232, 232, 232, ${ln.kind === 'h' ? 1 : ln.kind === 'end' ? 0.4 : 0.78})`;
    ctx.fillText(ln.text, x0, y);
    if (k === view.length - 1 && Math.floor(now / 400) % 2) {
      ctx.fillRect(Math.round(x0 + ctx.measureText(ln.text).width + u), y, Math.ceil(4 * u), px(7));
    }
  });
}

requestAnimationFrame(render);
  const elapsed = now - lastFrameAt;
  const frameMs = !currentTrack || activeEl().paused ? 40 : FRAME_MS; // 25 fps when nothing plays
  if (elapsed < frameMs - 1) return;
  lastFrameAt = elapsed > frameMs * 5 ? now : lastFrameAt + frameMs * Math.max(1, Math.floor(elapsed / frameMs));
  drawFrame(now);
}

function drawFrame(now) {
  const el = activeEl();
  const live = !!currentTrack && !el.paused && !tuning;

  // Soundtrack transients drive the glitches (silent videos only get the rare random slice)
  if (analyser) {
    if (!freqData) freqData = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(freqData);
    const top = Math.max(2, Math.round(150 / (audioCtx.sampleRate / analyser.fftSize)));
    let s = 0;
    for (let i = 1; i <= top; i++) s += freqData[i];
    const bass = s / (top * 255);
    bassAvg = bassAvg * 0.96 + bass * 0.04;
    if (live && bass > 0.4 && bass > bassAvg * 1.25 && now - lastBeat > 220) {
      glitch = Math.min(1, glitch + 0.45);
      lastBeat = now;
    }
  }
  glitch *= 0.9;
  if (tuning) glitch = Math.max(glitch, 0.35);

  const slices = Math.floor(glitch * 7) + (live && Math.random() < 0.02 ? 1 : 0);
  const needScene = loRes || slices > 0 || glitch > 0.45;
  if (needScene) composeScene(now);

  if (loRes) {
    ctx.globalAlpha = 1;
    ctx.drawImage(scene, 0, 0);
  } else {
    ctx.clearRect(0, 0, W, H);
  }

  for (let i = 0; i < slices; i++) {
    const y = Math.floor(Math.random() * H);
    const h = Math.round(u * (1 + Math.floor(Math.random() * (4 + glitch * 16))));
    const dx = Math.round(u * (Math.random() - 0.5) * (6 + glitch * 46));
    ctx.drawImage(scene, 0, y, W, h, dx, y, W, h);
  }

  if (glitch > 0.45) {
    ctx.globalAlpha = 0.18 * glitch;
    ctx.drawImage(scene, Math.round(glitch * 5 * u), 0);
    ctx.globalAlpha = 1;
  }

  if (!reduceMotion.matches && glitch > 0.8 && now - lastInvert > 1800 && Math.random() < 0.35) {
    lastInvert = now;
    const y = Math.floor(Math.random() * H * 0.8);
    const h = Math.round(u * (6 + Math.random() * 30));
    ctx.drawImage(scene, 0, y, W, h, 0, y, W, h);
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, y, W, h);
    ctx.globalCompositeOperation = 'source-over';
  }

  // Tuning: picture drowns in static until the next video has frames
  if (tuning) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillRect(0, 0, W, H);
  }
  ctx.save();
  ctx.globalAlpha = tuning ? 0.3 : 0.05 + glitch * 0.06;
  ctx.scale(u, u);
  ctx.translate(-Math.random() * 128, -Math.random() * 128);
  ctx.fillStyle = grainPattern;
  ctx.fillRect(0, 0, W / u + 128, H / u + 128);
  ctx.restore();

  if (explainOn) drawTransmission(now, live);
  drawOsd(now);
}

/* ---------- About: tv.md from Nextcloud (same parser as the radio's transmission visual) ---------- */

let textBlocks = null, textError = false, textFetchedAt = 0, textBytes = 0;
let textLines = [], textTotal = 0, textWrapKey = '', textTyped = 0, textHoldUntil = 0;

function parseMarkdown(md) {
  const blocks = [];
  for (const raw of md.replace(/\r/g, '').split(/\n\s*\n/)) {
    for (let b of raw.split('\n').reduce((acc, ln) => {
      // keep list items as separate blocks
      if (/^\s*[-*+]\s+/.test(ln) || !acc.length) acc.push(ln); else acc[acc.length - 1] += ' ' + ln;
      return acc;
    }, [])) {
      b = b.trim();
      if (!b || /^#+\s*$/.test(b)) continue;
      let kind = 'p';
      if (/^#{1,6}\s+/.test(b)) { kind = 'h'; b = b.replace(/^#{1,6}\s+/, ''); }
      else if (/^[-*+]\s+/.test(b)) { kind = 'li'; b = b.replace(/^[-*+]\s+/, ''); }
      b = b.replace(/!\[[^\]]*\]\([^)]*\)/g, '')          // images
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')          // links -> text
        .replace(/\\(.)/g, '$1')                          // escapes
        .replace(/\*+|__|`/g, '')                         // emphasis / code marks
        .replace(/\s+:/g, ':')
        .replace(/\s+/g, ' ').trim();
      if (b) blocks.push({ kind, text: kind === 'h' ? b.toUpperCase() : b });
    }
  }
  return blocks;
}

async function loadText() {
  textFetchedAt = Date.now();
  try {
    const res = await fetch(TEXT_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const md = await res.text();
    textBytes = new TextEncoder().encode(md).length;
    textBlocks = parseMarkdown(md);
    textError = false;
    textWrapKey = '';
  } catch (err) {
    console.warn('Text feed unavailable:', err);
    textError = true;
  }
}

function wrapText(cols) {
  const out = [];
  for (const b of textBlocks) {
    const first = b.kind === 'li' ? '· ' : '', cont = b.kind === 'li' ? '  ' : '';
    let line = first;
    for (const w of b.text.split(' ')) {
      if (line.length + w.length > cols && line.trim()) { out.push({ kind: b.kind, text: line.trimEnd() }); line = cont; }
      line += w + ' ';
    }
    out.push({ kind: b.kind, text: line.trimEnd() });
    if (b.kind !== 'li') out.push({ kind: 'gap', text: '' });
  }
  out.push({ kind: 'end', text: '-- end of transmission --' });
  return out;
}

function drawTransmission(now, live) {
  if (Date.now() - textFetchedAt > 10 * 60 * 1000) loadText(); // refresh every 10 min
  const px = v => Math.round(v * u);
  const font = (weight) => `${weight} ${Math.round(8 * u * 0.88)}px ${FONT}`;
  const top = px(66), bottom = H - px(26);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
  ctx.fillRect(0, 0, W, H);
  ctx.font = font(400);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  if (!textBlocks) {
    ctx.textAlign = 'center';
    ctx.fillStyle = `rgba(232, 232, 232, ${Math.floor(now / 500) % 2 ? 0.8 : 0.4})`;
    ctx.fillText(textError ? 'NO CARRIER' : 'RECEIVING...', W / 2, H / 2 - px(4));
    return;
  }
  const cw = ctx.measureText('M').width;
  const x0 = px(12);
  const cols = Math.max(20, Math.floor((W - 2 * x0) / cw));
  const key = cols + '|' + textBytes;
  if (key !== textWrapKey) {
    textLines = wrapText(cols);
    textTotal = textLines.reduce((s, l) => s + l.text.length + 1, 0);
    textWrapKey = key;
    textTyped = Math.min(textTyped, textTotal);
  }
  if (textTyped >= textTotal) {
    if (!textHoldUntil) textHoldUntil = now + 6000;
    else if (now > textHoldUntil) { textTyped = 0; textHoldUntil = 0; }
  } else {
    textTyped += live ? 0.35 + Math.min(1, bassAvg * 3) * 1.2 : 0.25;
  }
  const lineH = px(10);
  const visible = Math.max(1, Math.floor((bottom - top) / lineH) - 2);
  const shown = [];
  let budget = Math.floor(textTyped);
  for (const ln of textLines) {
    if (budget <= 0) break;
    shown.push({ kind: ln.kind, text: ln.text.slice(0, budget) });
    budget -= ln.text.length + 1;
  }
  const view = shown.slice(-visible);
  ctx.fillStyle = 'rgba(232, 232, 232, 0.45)';
  ctx.fillText('RX ' + textBytes + ' B · LINE ' + shown.length + '/' + textLines.length, x0, top);
  view.forEach((ln, k) => {
    const y = top + lineH * (k + 2);
    ctx.font = font(ln.kind === 'h' ? 700 : 400);
    ctx.fillStyle = `rgba(232, 232, 232, ${ln.kind === 'h' ? 1 : ln.kind === 'end' ? 0.4 : 0.78})`;
    ctx.fillText(ln.text, x0, y);
    if (k === view.length - 1 && Math.floor(now / 400) % 2) {
      ctx.fillRect(Math.round(x0 + ctx.measureText(ln.text).width + u), y, Math.ceil(4 * u), px(7));
    }
  });
}

requestAnimationFrame(render);
