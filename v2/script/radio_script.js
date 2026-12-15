/* ---------- Configuration ---------- */

const SHARE_URL = "https://n3xt.unlog.ca/index.php/s/YCZ4acxrKxNt4ZM";
// Markdown shown by the TRANSMISSION visual (single-file public share)
const TEXT_URL = "https://n3xt.unlog.ca/public.php/dav/files/E2BTKc2GotdgFEg";
// Recipient for "Request DL" emails. Leave empty to let the listener fill in the address.
const REQUEST_EMAIL = "";
const AUDIO_EXTS = ['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.wav'];

const TARGET_LUFS = -16;     // loudness normalization target
const MAX_BOOST_DB = 9;      // never boost quiet tracks by more than this
const MAX_CUT_DB = -14;      // never cut loud tracks by more than this
const CROSSFADE_S = 3;       // natural transition at the end of a track
const SKIP_FADE_S = 0.5;     // manual skip transition
const META_AHEAD = 2;        // upcoming tracks whose tags are fetched in advance
const PRIME_DELAY_MS = 4000; // max wait before buffering the next track (current track has priority)
const FPS = 50;

// Audio streams from Nextcloud's public WebDAV endpoint (no login needed, supports seeking).
// Web Audio can only analyse it if the page is on the same origin, or the server sends CORS headers.
const SAME_ORIGIN = location.origin === new URL(SHARE_URL).origin;

/* ---------- DOM ---------- */

const container = document.getElementById('radio-container');
const vizWrapper = document.getElementById('viz-wrapper');
const canvas = document.getElementById('viz');
const ctx = canvas.getContext('2d', { alpha: false });
const startScreen = document.getElementById('start-screen');
const startBtn = document.getElementById('start-btn');
const statusMsg = document.getElementById('status-msg');
const sidebar = document.getElementById('sidebar');
const toggleSidebarBtn = document.getElementById('toggle-sidebar');
const keepBtn = document.getElementById('keep-btn');
const copyBtn = document.getElementById('copy-btn');
const requestBtn = document.getElementById('request-btn');

const metaTitle = document.getElementById('meta-title');
const metaArtist = document.getElementById('meta-artist');
const metaAlbum = document.getElementById('meta-album');
const metaDate = document.getElementById('meta-date');
const metaComment = document.getElementById('meta-comment');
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
const badTracks = new Set(); // tracks that failed to load are left out of future shuffles
let primeTimer = null;
let lastNormDb = 0;
let toast = null;
const metaCache = new Map();

let audioCtx = null;
let analyser = null;
let analyserL = null;
let analyserR = null;
let limiter = null;
let muteGain = null;
let staticBuffer = null;
let isMuted = false;

// Two decks: one plays, the other buffers the next track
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
  // Mute after the analyser so the visualizer keeps reacting while muted
  if (muteGain) muteGain.gain.setTargetAtTime(isMuted ? 0 : 1, audioCtx.currentTime, 0.02);
  showToast(isMuted ? 'MUTED' : 'UNMUTED');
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

function displayTitle() {
  if (!currentTrack) return '';
  const t = currentMeta?.title || baseTitle(currentTrack);
  return currentMeta?.artist ? currentMeta.artist + ' - ' + t : t;
}

function updateSpecsDisplay() {
  if (!currentTrack) return;
  const m = currentMeta || {};
  const el = activeEl();
  const parts = [extOf(currentTrack.name).toUpperCase()];
  if (m.sampleRate) parts.push((m.sampleRate / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz');
  if (m.bits) parts.push(m.bits + '-bit');
  if (m.channels) parts.push(m.channels === 1 ? 'mono' : m.channels === 2 ? 'stereo' : m.channels + 'ch');
  if (currentTrack.size && Number.isFinite(el.duration) && el.duration > 0) {
    parts.push(Math.round(currentTrack.size * 8 / el.duration / 1000) + ' kbps');
  }
  parts.push(formatDuration(el.duration));
  if (currentTrack.size) parts.push(formatBytes(currentTrack.size));
  metaSpecs.textContent = parts.filter(Boolean).join(' • ');
}

function renderMeta() {
  if (!currentTrack) return;
  const m = currentMeta || {};
  const pending = currentMeta === null;
  metaTitle.textContent = m.title || baseTitle(currentTrack);
  metaArtist.textContent = pending ? 'Scanning...' : m.artist || '-';
  metaAlbum.textContent = pending ? 'Scanning...' : m.album || '-';
  const date = m.date || inferDateFromFilename(currentTrack.name);
  metaDate.textContent = pending ? 'Scanning...' : [date, m.genre].filter(Boolean).join(' / ') || '-';
  if (pending) metaComment.textContent = 'Scanning...';
  else metaComment.innerHTML = linkifyText(m.comment || '-');
  updateSpecsDisplay();
}

/* ---------- Nextcloud library scan (recursive, parallel) ---------- */

// Lists the share with several folders in flight at once; reports files folder by folder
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

  // Turn a WebDAV href into path segments relative to the share root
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
      if (segs.join('/') === key) continue; // the folder itself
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
// Typical bytes per second per format, refined from tracks that have actually loaded
const BYTES_PER_SEC = { mp3: 40000, m4a: 32000, aac: 32000, ogg: 24000, oga: 24000, opus: 16000, flac: 110000, wav: 176400 };
const learnedRate = {};

function trackSeconds(t) {
  if (t.duration) return t.duration;
  const ext = extOf(t.name);
  return t.size / (learnedRate[ext] || BYTES_PER_SEC[ext] || 40000);
}

function formatTotal(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? h + 'h ' + String(m).padStart(2, '0') + 'm' : m + 'm';
}

function libraryText() {
  const total = playlist.reduce((s, t) => s + trackSeconds(t), 0);
  const exact = playlist.every(t => t.duration);
  return playlist.length + ' tracks · ' + (exact ? '' : '~') + formatTotal(total);
}

function updateLibraryInfo() {
  metaLibrary.textContent = libraryText() + (scanning ? ' (scanning...)' : '');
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

// New tracks join the current shuffle cycle at random places (never position 0, which may be buffering)
function insertIntoQueue(indices) {
  for (const i of indices) {
    if (!queue.length) { queue.push(i); continue; }
    queue.splice(1 + Math.floor(Math.random() * queue.length), 0, i);
  }
}

/* ---------- Audio tag parsing (ID3v2, MP3 frame, FLAC, Ogg Vorbis/Opus/FLAC, WAV, MP4) ---------- */

function parseAudioMetadata(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const len = buffer.byteLength;
  const out = {};
  const str = (pos, n) => String.fromCharCode(...bytes.subarray(pos, pos + n));
  const set = (k, v) => {
    if (v == null) return;
    v = String(v).replace(/\0+/g, ' / ').replace(/(\s\/\s)+$/, '').trim();
    if (v && !out[k]) out[k] = v;
  };
  const utf8 = new TextDecoder('utf-8');

  function decodeId3Text(enc, data) {
    if (enc === 0) return new TextDecoder('iso-8859-1').decode(data);
    if (enc === 3) return utf8.decode(data);
    if (enc === 2) return new TextDecoder('utf-16be').decode(data);
    // enc 1: UTF-16 with BOM
    if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
    if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
    return new TextDecoder('utf-16le').decode(data);
  }

  function parseVorbisComments(pos, end, u8 = bytes) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const bytes = u8;
    end = Math.min(end, u8.length);
    const vendorLen = view.getUint32(pos, true); pos += 4 + vendorLen;
    if (pos + 4 > end) return;
    const count = view.getUint32(pos, true); pos += 4;
    const map = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', DATE: 'date', YEAR: 'date',
      COMMENT: 'comment', DESCRIPTION: 'comment', GENRE: 'genre', REPLAYGAIN_TRACK_GAIN: 'rg', BPM: 'bpm' };
    for (let i = 0; i < count && pos + 4 <= end; i++) {
      const l = view.getUint32(pos, true); pos += 4;
      if (pos + l > end) break;
      const entry = utf8.decode(bytes.subarray(pos, pos + l)); pos += l;
      const eq = entry.indexOf('=');
      if (eq > 0 && map[entry.slice(0, eq).toUpperCase()]) set(map[entry.slice(0, eq).toUpperCase()], entry.slice(eq + 1));
    }
  }

  let pos = 0;

  // ID3v2 header (MP3, sometimes AAC/FLAC)
  if (len > 10 && str(0, 3) === 'ID3') {
    const ver = bytes[3];
    const flags = bytes[5];
    const synch = p => (bytes[p] << 21) | (bytes[p + 1] << 14) | (bytes[p + 2] << 7) | bytes[p + 3];
    const tagEnd = Math.min(len, 10 + synch(6));
    let p = 10;
    if (flags & 0x40) p += ver === 4 ? synch(10) : view.getUint32(10) + 4;
    const idLen = ver === 2 ? 3 : 4;
    const hdrLen = ver === 2 ? 6 : 10;
    const frameMap = ver === 2
      ? { TT2: 'title', TP1: 'artist', TAL: 'album', TYE: 'date', TCO: 'genre', COM: 'comment', TBP: 'bpm' }
      : { TIT2: 'title', TPE1: 'artist', TALB: 'album', TYER: 'date', TDRC: 'date', TCON: 'genre', COMM: 'comment', TBPM: 'bpm' };
    while (p + hdrLen <= tagEnd) {
      const id = str(p, idLen);
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const size = ver === 2 ? (bytes[p + 3] << 16) | (bytes[p + 4] << 8) | bytes[p + 5]
        : ver === 4 ? synch(p + 4) : view.getUint32(p + 4);
      const dStart = p + hdrLen;
      const dEnd = Math.min(dStart + size, tagEnd);
      const key = frameMap[id];
      if ((id === 'TXXX' || id === 'TXX') && size > 1) {
        // User-defined text: description \0 value (some taggers store comments here)
        const [desc, ...rest] = decodeId3Text(bytes[dStart], bytes.subarray(dStart + 1, dEnd)).split('\0');
        if (/^(comment|description)$/i.test(desc.trim())) set('comment', rest.filter(s => s.trim()).join(' '));
        else if (/^replaygain_track_gain$/i.test(desc.trim())) set('rg', rest.filter(s => s.trim())[0]);
      } else if (key && size > 1) {
        const enc = bytes[dStart];
        if (key === 'comment') {
          // encoding, 3-byte language, short description \0 text
          const parts = decodeId3Text(enc, bytes.subarray(dStart + 4, dEnd)).split('\0').filter(s => s.trim());
          set('comment', parts[parts.length - 1]);
        } else {
          let v = decodeId3Text(enc, bytes.subarray(dStart + 1, dEnd));
          if (key === 'genre') v = v.replace(/^\((\d+)\)/, '').trim() || v; // "(17)Rock" -> "Rock"
          set(key, v);
        }
      }
      p = dStart + size;
    }
    pos = 10 + synch(6) + (bytes[5] & 0x10 ? 10 : 0);
  }

  if (pos + 4 <= len && str(pos, 4) === 'fLaC') {
    // FLAC metadata blocks
    let p = pos + 4;
    while (p + 4 <= len) {
      const hdr = bytes[p];
      const type = hdr & 0x7f;
      const blen = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
      const d = p + 4;
      if (type === 0 && d + 18 <= len) {
        out.sampleRate = (bytes[d + 10] << 12) | (bytes[d + 11] << 4) | (bytes[d + 12] >> 4);
        out.channels = ((bytes[d + 12] >> 1) & 7) + 1;
        out.bits = (((bytes[d + 12] & 1) << 4) | (bytes[d + 13] >> 4)) + 1;
      } else if (type === 4 && d + blen <= len) {
        parseVorbisComments(d, d + blen);
      }
      if (hdr & 0x80) break;
      p = d + blen;
    }
  } else if (len > 12 && str(0, 4) === 'RIFF' && str(8, 4) === 'WAVE') {
    // WAV chunks: fmt + LIST/INFO
    let p = 12;
    const infoMap = { INAM: 'title', IART: 'artist', IPRD: 'album', ICRD: 'date', ICMT: 'comment', IGNR: 'genre' };
    while (p + 8 <= len) {
      const id = str(p, 4);
      const size = view.getUint32(p + 4, true);
      const d = p + 8;
      if (id === 'fmt ' && d + 16 <= len) {
        out.channels = view.getUint16(d + 2, true);
        out.sampleRate = view.getUint32(d + 4, true);
        out.bits = view.getUint16(d + 14, true);
      } else if (id === 'LIST' && d + 4 <= len && str(d, 4) === 'INFO') {
        let q = d + 4;
        const end = Math.min(len, d + size);
        while (q + 8 <= end) {
          const sid = str(q, 4);
          const ssize = view.getUint32(q + 4, true);
          if (infoMap[sid]) set(infoMap[sid], utf8.decode(bytes.subarray(q + 8, Math.min(q + 8 + ssize, end))));
          q += 8 + ssize + (ssize & 1);
        }
      } else if (id === 'data') {
        break;
      }
      p = d + size + (size & 1);
    }
  } else if (len > 4 && str(0, 4) === 'OggS') {
    // Ogg: reassemble the first header packets of the first logical stream from its pages
    const packets = [];
    let serial = null;
    let pending = [];
    let p = 0;
    while (p + 27 <= len && packets.length < 6 && str(p, 4) === 'OggS') {
      const nSegs = bytes[p + 26];
      const pageSerial = view.getUint32(p + 14, true);
      let d = p + 27 + nSegs;
      if (serial === null) serial = pageSerial;
      for (let s = 0; s < nSegs; s++) {
        const segLen = bytes[p + 27 + s];
        if (pageSerial === serial) {
          pending.push(bytes.subarray(d, Math.min(d + segLen, len)));
          if (segLen < 255) {
            const total = pending.reduce((n, a) => n + a.length, 0);
            const pkt = new Uint8Array(total);
            let o = 0;
            for (const a of pending) { pkt.set(a, o); o += a.length; }
            packets.push(pkt);
            pending = [];
          }
        }
        d += segLen;
      }
      p = d;
    }
    const pstr = (pkt, o, n) => String.fromCharCode(...pkt.subarray(o, o + n));
    const flacStreamInfo = (pkt, d) => {
      out.sampleRate = (pkt[d + 10] << 12) | (pkt[d + 11] << 4) | (pkt[d + 12] >> 4);
      out.channels = ((pkt[d + 12] >> 1) & 7) + 1;
      out.bits = (((pkt[d + 12] & 1) << 4) | (pkt[d + 13] >> 4)) + 1;
    };
    const first = packets[0];
    if (first && pstr(first, 0, 7) === '\x01vorbis') {
      out.channels = first[11];
      out.sampleRate = new DataView(first.buffer, first.byteOffset).getUint32(12, true);
      const c = packets.find(pk => pstr(pk, 0, 7) === '\x03vorbis');
      if (c) parseVorbisComments(7, c.length, c);
    } else if (first && pstr(first, 0, 8) === 'OpusHead') {
      out.channels = first[9];
      out.sampleRate = 48000;
      const c = packets.find(pk => pstr(pk, 0, 8) === 'OpusTags');
      if (c) parseVorbisComments(8, c.length, c);
    } else if (first && pstr(first, 0, 5) === '\x7fFLAC' && pstr(first, 9, 4) === 'fLaC') {
      flacStreamInfo(first, 17);
      for (const pk of packets.slice(1)) {
        if ((pk[0] & 0x7f) === 4) parseVorbisComments(4, pk.length, pk);
      }
    }
  } else if (len > 8 && str(4, 4) === 'ftyp') {
    // MP4 / M4A: scan for iTunes-style atoms
    const atomMap = { '\xa9nam': 'title', '\xa9ART': 'artist', '\xa9alb': 'album', '\xa9day': 'date',
      '\xa9cmt': 'comment', '\xa9des': 'comment', '\xa9gen': 'genre' };
    for (let i = 0; i + 24 <= len; i++) {
      const name = str(i + 4, 4);
      const key = atomMap[name];
      if (key) {
        const size = view.getUint32(i);
        if (size >= 24 && i + size <= len && str(i + 12, 4) === 'data') {
          set(key, utf8.decode(bytes.subarray(i + 24, i + size)));
        }
      } else if (name === 'mp4a' && !out.sampleRate && i + 36 <= len) {
        out.channels = view.getUint16(i + 24);
        out.sampleRate = view.getUint16(i + 32);
      }
    }
  }

  // MP3 frame header right after the ID3 tag (only for files that look like MP3)
  if (!out.sampleRate && (pos > 0 || bytes[0] === 0xff)) {
    for (let p = pos; p < Math.min(len - 4, pos + 65536); p++) {
      if (bytes[p] !== 0xff || (bytes[p + 1] & 0xe0) !== 0xe0) continue;
      const verBits = (bytes[p + 1] >> 3) & 3;
      const layer = (bytes[p + 1] >> 1) & 3;
      const srIdx = (bytes[p + 2] >> 2) & 3;
      if (verBits === 1 || layer === 0 || srIdx === 3 || (bytes[p + 2] >> 4) === 15) continue;
      const base = [44100, 48000, 32000][srIdx];
      out.sampleRate = verBits === 3 ? base : verBits === 2 ? base / 2 : base / 4;
      out.channels = (bytes[p + 3] >> 6) === 3 ? 1 : 2;
      break;
    }
  }
  return out;
}

// Read only the first bytes of a file (tags live at the start)
async function fetchHead(url, maxBytes) {
  const res = await fetch(url, { headers: { 'Range': 'bytes=0-' + (maxBytes - 1) } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  if (res.status === 206 || !res.body) return await res.arrayBuffer();
  // Server ignored the Range header: read what we need, then stop the download
  const reader = res.body.getReader();
  const out = new Uint8Array(maxBytes);
  let n = 0;
  while (n < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.length, maxBytes - n);
    out.set(value.subarray(0, take), n);
    n += take;
  }
  reader.cancel().catch(() => {});
  return out.buffer.slice(0, n);
}

async function fetchMeta(track) {
  let buf = await fetchHead(track.streamUrl, 65536);
  const b = new Uint8Array(buf);
  // Large ID3 tags (embedded artwork): fetch exactly as much as the tag needs
  if (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    const tagSize = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
    if (tagSize + 4096 > buf.byteLength && buf.byteLength >= 65536) {
      buf = await fetchHead(track.streamUrl, Math.min(tagSize + 16384, 4 * 1024 * 1024));
    }
  }
  return parseAudioMetadata(buf);
}

function getMeta(idx) {
  if (!metaCache.has(idx)) {
    metaCache.set(idx, fetchMeta(playlist[idx]).catch(err => {
      console.warn('Tag read failed:', displayName(playlist[idx]), err);
      return {};
    }));
  }
  return metaCache.get(idx);
}

/* ---------- Audio graph: decks -> per-track normalization -> crossfade -> limiter ---------- */

function makeDeck() {
  const el = new Audio();
  el.preload = 'auto';
  if (!SAME_ORIGIN) el.crossOrigin = 'anonymous';
  const deck = { el, idx: -1, ready: false, failed: false, handedOff: false, fadingOut: false,
    fadeTimer: null, fade: null, norm: null, measL: null, measR: null, buf: null,
    energy: 0, blocks: 0, rgDb: null, normDb: 0 };
  el.addEventListener('canplay', () => { deck.ready = true; preloadFailures = 0; });
  el.addEventListener('canplaythrough', () => {
    // Current track is buffered: start preparing the next one
    if (deck === decks[active]) schedulePrime(0);
  });
  el.addEventListener('playing', () => {
    if (deck !== decks[active]) return;
    tuning = false;
    consecutiveErrors = 0;
  });
  el.addEventListener('loadedmetadata', () => {
    if (deck.idx >= 0) learnDuration(playlist[deck.idx], el.duration);
    if (deck === decks[active]) updateSpecsDisplay();
  });
  el.addEventListener('timeupdate', () => onTimeUpdate(deck));
  el.addEventListener('ended', () => { if (deck === decks[active] && !deck.handedOff) advance(false); });
  // el.error is reset when a new source loads, so late events from an old source are ignored
  el.addEventListener('error', () => { if (el.error) onDeckError(deck); });
  return deck;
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
  analyser.smoothingTimeConstant = 0.78;
  muteGain = audioCtx.createGain();
  limiter.connect(analyser);
  analyser.connect(muteGain);
  muteGain.connect(audioCtx.destination);

  // Silent sink keeps the measurement analysers running
  const sink = audioCtx.createGain();
  sink.gain.value = 0;
  sink.connect(audioCtx.destination);

  // Separate left/right taps of the final output (goniometer, correlation)
  const outSplit = audioCtx.createChannelSplitter(2);
  limiter.connect(outSplit);
  analyserL = audioCtx.createAnalyser();
  analyserR = audioCtx.createAnalyser();
  analyserL.fftSize = analyserR.fftSize = 8192; // 5.4 Hz bins at 44.1 kHz
  outSplit.connect(analyserL, 0);
  outSplit.connect(analyserR, 1);
  analyserL.connect(sink);
  analyserR.connect(sink);

  for (const deck of decks) {
    const src = audioCtx.createMediaElementSource(deck.el);
    deck.norm = audioCtx.createGain();
    deck.fade = audioCtx.createGain();
    deck.fade.gain.value = 0;
    src.connect(deck.norm);
    deck.norm.connect(deck.fade);
    deck.fade.connect(limiter);

    // Loudness measurement on the raw track (approximate ITU-R BS.1770 K-weighting)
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

  // Two seconds of white noise for the tuning static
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
  deck.rgDb = null;
  deck.momentary = null;
  deck.shortTerm = null;
  deck.stQ = [];
  // Start from the previous track's gain; tracks from one library are usually mastered alike
  deck.normDb = lastNormDb;
  deck.norm.gain.cancelScheduledValues(0);
  deck.norm.gain.value = dbToGain(deck.normDb);
}

function applyReplayGain(deck, rgDb) {
  // ReplayGain 2 references -18 LUFS
  deck.rgDb = rgDb;
  deck.normDb = clampDb(rgDb + (TARGET_LUFS + 18));
  deck.norm.gain.setTargetAtTime(dbToGain(deck.normDb), audioCtx.currentTime, 0.3);
  if (deck === decks[active]) lastNormDb = deck.normDb;
}

// Integrated loudness estimate with silence and relative gating, applied as a slow gain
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
    deck.momentary = blockLufs; // ~186 ms window, before normalization
    // Short-term loudness (EBU: 3 s window) = mean energy of the last 30 blocks
    deck.stQ = deck.stQ || [];
    deck.stQ.push(energy);
    if (deck.stQ.length > 30) deck.stQ.shift();
    deck.shortTerm = -0.691 + 10 * Math.log10(deck.stQ.reduce((a, b) => a + b, 0) / deck.stQ.length + 1e-12);
    if (deck.rgDb !== null) continue; // tagged tracks: measured for display only
    if (blockLufs < -50) continue; // absolute gate (silence)
    if (deck.blocks > 10 && blockLufs < -0.691 + 10 * Math.log10(deck.energy) - 10) continue; // relative gate
    deck.blocks++;
    deck.energy += (energy - deck.energy) / deck.blocks;
    if (deck.blocks < 5) continue;
    const lufs = -0.691 + 10 * Math.log10(deck.energy);
    deck.normDb = clampDb(TARGET_LUFS - lufs);
    // Adapt quickly at the start of a track, then settle
    deck.norm.gain.setTargetAtTime(dbToGain(deck.normDb), audioCtx.currentTime, deck.blocks < 40 ? 0.4 : 2);
    if (deck === decks[active]) lastNormDb = deck.normDb;
  }
}

function playStatic(duration = 0.45) {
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

// Look ahead without consuming: every track plays once before any repeats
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

// Buffer the next track on the idle deck and read tags for the next few
function primeNext() {
  if (!playlist.length) return;
  const deck = decks[1 - active];
  if (deck.fadingOut) return; // finishFadeOut() will call us again
  const idx = peekQueue(0);
  if (deck.idx !== idx || deck.failed) loadDeck(deck, idx);
  else rewindDeck(deck); // same track already loaded from an earlier play
  for (let i = 0; i < Math.min(META_AHEAD, playlist.length); i++) getMeta(peekQueue(i));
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
  getMeta(idx).then(meta => {
    const rg = parseFloat(meta.rg);
    if (deck.idx === idx && Number.isFinite(rg)) applyReplayGain(deck, rg);
  });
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
  if (deck !== decks[active]) schedulePrime(activeEl().readyState >= 4 ? 0 : PRIME_DELAY_MS);
}

function advance(manual) {
  if (!playlist.length) return;
  const hadTrack = !!currentTrack;
  const outgoing = decks[active];
  const incoming = decks[1 - active];
  outgoing.handedOff = true;

  const idx = takeNext();
  if (incoming.fadingOut) finishFadeOut(incoming);
  if (incoming.idx !== idx || incoming.failed) loadDeck(incoming, idx);
  else rewindDeck(incoming);

  active = 1 - active;
  currentIdx = idx;
  currentTrack = playlist[idx];
  currentMeta = null;
  resetBpm();
  if (autoVis && hadTrack) {
    let m;
    do { m = Math.floor(Math.random() * VIS_NAMES.length); } while (m === visMode);
    visMode = m;
  }
  logLine('>> ' + clock() + ' ' + (manual ? 'SKIP' : 'NEXT') + ' ' + baseTitle(currentTrack), 'event');
  tuning = incoming.el.readyState < 3;
  keepBtn.disabled = requestBtn.disabled = false;

  if (manual) {
    glitch = 1;
    playStatic();
  } else {
    glitch = Math.max(glitch, 0.5);
  }

  ramp(incoming.fade.gain, 1, manual ? SKIP_FADE_S * 0.7 : CROSSFADE_S);
  if (audioCtx.state === 'suspended') audioCtx.resume();
  incoming.el.play().catch(err => handlePlayError(incoming, err));

  if (outgoing.idx >= 0 && !outgoing.el.paused) fadeOutDeck(outgoing, manual ? SKIP_FADE_S : CROSSFADE_S);
  else stopDeck(outgoing);

  renderMeta();
  getMeta(idx).then(meta => {
    if (currentIdx !== idx || decks[active] !== incoming) return;
    currentMeta = meta;
    renderMeta();
  });
  schedulePrime(PRIME_DELAY_MS); // brought forward by 'canplaythrough' on the new track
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
  if (deck.el.error) onDeckError(deck); // otherwise the element's 'error' event handles it
}

function onDeckError(deck) {
  if (deck.idx < 0 || deck.failed) return;
  deck.failed = true;
  badTracks.add(deck.idx);
  if (badTracks.size < playlist.length) queue = queue.filter(i => !badTracks.has(i));
  console.error('Track failed:', displayName(playlist[deck.idx]), deck.el.error);
  if (deck === decks[active]) {
    consecutiveErrors++;
    if (consecutiveErrors < playlist.length) {
      advance(true);
    } else {
      tuning = false;
      currentTrack = null;
      metaTitle.textContent = 'All tracks failed to play';
    }
  } else {
    // The buffered next track is broken: drop it and prepare the one after
    if (queue[0] === deck.idx) queue.shift();
    deck.idx = -1;
    if (++preloadFailures < playlist.length) schedulePrime(500);
  }
}

/* ---------- Keep list & download request ---------- */

const KEEP_STORE = 'ivopa_radio_kept';
let kept = [];
try { kept = JSON.parse(localStorage.getItem(KEEP_STORE)) || []; } catch (e) { kept = []; }

// Recipient is assembled only when "request" is used; it never appears in the source or the page
const requestAddress = () => String.fromCharCode(...[111, 105, 46, 97, 116, 117, 116, 64, 97, 112, 111, 118, 105].reverse());

function saveKept() {
  try { localStorage.setItem(KEEP_STORE, JSON.stringify(kept)); } catch (e) { /* private mode: keep in memory */ }
  updateKeepUi();
}

function updateKeepUi() {
  keepBtn.textContent = kept.length ? 'keep (' + kept.length + ')' : 'keep';
  copyBtn.disabled = !kept.length;
}

function trackEntry() {
  const m = currentMeta || {};
  return { title: m.title || baseTitle(currentTrack), artist: m.artist || '', album: m.album || '', file: displayName(currentTrack) };
}

function keepCurrent() {
  if (!currentTrack) return;
  const entry = trackEntry();
  if (kept.some(k => k.file === entry.file)) { showToast('ALREADY KEPT'); return; }
  kept.push(entry);
  saveKept();
  glitch = Math.max(glitch, 0.4);
  showToast('KEPT · ' + kept.length);
}

function clearKept() {
  kept = [];
  saveKept();
  showToast('LIST CLEARED');
}

const entryLine = (e, i) => (i + 1) + '. ' + (e.artist ? e.artist + ' - ' : '') + e.title + (e.album ? ' [' + e.album + ']' : '') + '  (' + e.file + ')';
const keptText = () => kept.map(entryLine).join('\n');

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

async function copyKept() {
  if (!kept.length) return;
  await copyText(keptText());
  showToast('LIST COPIED');
}

function requestDownload() {
  const list = kept.length ? kept : currentTrack ? [trackEntry()] : [];
  if (!list.length) return;
  const subject = 'ivopa_radio download request (' + list.length + (list.length === 1 ? ' track)' : ' tracks)');
  const head = ['Hello,', '', 'I would like to request a download of:', ''];
  const tail = ['', '(why would you like these? a few words: )', '', 'Thanks!'];
  const build = lines => 'mailto:' + requestAddress() + '?subject=' + encodeURIComponent(subject) +
    '&body=' + encodeURIComponent(head.concat(lines, tail).join('\n'));
  const all = list.map(entryLine);
  let url = build(all);
  if (url.length > 1900) {
    // Mail links have practical length limits: shorten the body and put the full list on the clipboard
    let lines = all.slice();
    const more = () => '(+ ' + (all.length - lines.length) + ' more - full list copied to your clipboard, please paste it here)';
    while (lines.length > 1 && build(lines.concat(more())).length > 1900) lines.pop();
    url = build(lines.concat(more()));
    copyText(all.join('\n'));
  }
  const a = document.createElement('a');
  a.href = url;
  a.click();
  showToast('EMAIL OPENED');
}

keepBtn.addEventListener('click', (e) => (e.shiftKey ? clearKept() : keepCurrent()));
copyBtn.addEventListener('click', copyKept);
requestBtn.addEventListener('click', requestDownload);
updateKeepUi();

/* ---------- Start & controls ---------- */

startBtn.addEventListener('click', async () => {
  startBtn.disabled = true;
  statusMsg.textContent = 'Tuning in to ivopa_radio...';
  let started = false;
  try {
    ensureAudioGraph(); // must happen inside the click so the browser allows audio
    loadText();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    scanning = true;
    // Playback starts as soon as the first folder with audio is listed; the scan continues behind it
    await scanLibrary(SHARE_URL, AUDIO_EXTS, files => {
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
    if (!playlist.length) throw new Error('No audio files found in the shared folder.');
  } catch (err) {
    scanning = false;
    console.error(err);
    if (started) {
      // Keep playing what was found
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

// Tapping the picture changes track, like [Space] (or resumes when autoplay was blocked)
vizWrapper.addEventListener('click', (e) => {
  if (startScreen.style.display !== 'none' || e.target !== canvas) return;
  if (toast && toast.text === 'CLICK TO RESUME') { toast = null; togglePause(); return; }
  if (currentTrack) advance(true);
});

// About: switch to the transmission visual (radio.md) and back
const explainBtn = document.getElementById('explain-btn');
let explainPrev = null;
function toggleExplain() {
  if (visMode !== 7) {
    explainPrev = { mode: visMode, auto: autoVis };
    visMode = 7; autoVis = false;
    textTyped = 0; textHoldUntil = 0;
    showToast('ABOUT');
  } else {
    visMode = explainPrev ? explainPrev.mode : 0;
    autoVis = explainPrev ? explainPrev.auto : autoVis;
    explainPrev = null;
    showToast('VIS ' + (visMode + 1) + '/' + VIS_NAMES.length + ' · ' + VIS_NAMES[visMode]);
  }
  glitch = Math.max(glitch, 0.8);
  explainBtn.classList.toggle('on', visMode === 7);
  explainBtn.setAttribute('aria-pressed', String(visMode === 7));
}
explainBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleExplain(); });

// Touch controls: each button replays its keyboard shortcut
document.querySelectorAll('[data-key]').forEach(b => b.addEventListener('click', (e) => {
  e.stopPropagation();
  window.dispatchEvent(new KeyboardEvent('keydown', { code: b.dataset.key, shiftKey: e.shiftKey }));
}));

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.code === 'Space' || e.code === 'Enter') && e.target.closest?.('button, a, input, select, textarea')) return; // let focused controls work
  if (e.code === 'KeyT') { location.href = 'tv.html'; return; }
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
    case 'KeyK': e.preventDefault(); if (e.shiftKey) clearKept(); else keepCurrent(); break;
    case 'KeyC': e.preventDefault(); copyKept(); break;
    case 'KeyR': e.preventDefault(); requestDownload(); break;
    case 'KeyH': e.preventDefault(); toggleHiRes(); break;
    case 'KeyO': e.preventDefault(); cycleVis(); break;
    case 'KeyA': e.preventDefault(); toggleExplain(); break;
    case 'KeyV': e.preventDefault(); autoVis = !autoVis; showToast(autoVis ? 'AUTO VISUAL ON' : 'AUTO VISUAL OFF'); break;
    case 'ArrowRight':
      if (Number.isFinite(el.duration)) el.currentTime = Math.min(el.duration - 0.5, el.currentTime + 10);
      break;
    case 'ArrowLeft':
      el.currentTime = Math.max(0, el.currentTime - 10);
      break;
  }
});

/* ---------- Visualizer: monochrome, 6 modes, low/high res, glitch slices ---------- */

const BASE_H = 270;          // low-res height; all sizes are laid out in units of BASE_H
const BANDS = 48;            // log-spaced frequency bands (mirrored => 96 points per ridge)
const HISTORY = 34;          // number of ridge lines
const FONT = '"Source Code Pro", monospace';
const FRAME_MS = 1000 / FPS;
const VIS_NAMES = ['RIDGES', 'SPECTROGRAPH', 'FLOW FIELD', 'GONIOMETER', 'DEPARTURES', 'DATA LOG', 'DEPTH FIELD', 'TRANSMISSION'];

const scene = document.createElement('canvas');
const sctx = scene.getContext('2d', { alpha: false });
let W = 480, H = BASE_H, u = 1;
let hiRes = true; // high resolution by default; [H] switches to the 270-line look
let visMode = 0; // 0 = ridges (default)
let autoVis = true; // a new visual on every track change

let freqData = null;
let timeData = null;
const history = [];
let frame = 0;
let glitch = 0;
let bassAvg = 0;
let lastBeat = 0;
let lastInvert = 0;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)'); // no inverted flashes when motion is reduced

let lastFrameAt = 0;

// Pre-rendered grain tile, drawn with a random offset each frame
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
  H = hiRes ? Math.max(BASE_H, Math.min(1440, Math.round(rect.height * (window.devicePixelRatio || 1)))) : BASE_H;
  u = H / BASE_H;
  W = Math.max(160, Math.round(H * rect.width / rect.height));
  canvas.width = scene.width = W;
  canvas.height = scene.height = H;
}
new ResizeObserver(resize).observe(vizWrapper);
resize();

function toggleHiRes() {
  hiRes = !hiRes;
  resize();
  showToast(hiRes ? 'HIGH RES' : 'LOW RES');
}

function cycleVis() {
  visMode = (visMode + 1) % VIS_NAMES.length;
  glitch = Math.max(glitch, 0.8);
  showToast('VIS ' + (visMode + 1) + '/' + VIS_NAMES.length + ' · ' + VIS_NAMES[visMode]);
}

/* --- BPM: autocorrelation of a low-frequency onset envelope --- */

const ONSET_LEN = 600;
const onset = new Float32Array(ONSET_LEN);
let onsetCount = 0;
let prevLow = 0;
let bpmEstimate = null;
let lastBpmCalc = 0;
let frameRate = FPS;
let frameDt = FRAME_MS;
let lastDrawAt = 0;

function resetBpm() {
  onsetCount = 0;
  prevLow = 0;
  bpmEstimate = null;
}

function estimateBpm() {
  const n = Math.min(onsetCount, ONSET_LEN);
  if (n < frameRate * 6) return;
  const x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) { x[i] = onset[(onsetCount - n + i) % ONSET_LEN]; mean += x[i]; }
  mean /= n;
  let r0 = 0;
  for (let i = 0; i < n; i++) { x[i] -= mean; r0 += x[i] * x[i]; }
  if (r0 <= 1e-9) return;
  const minLag = Math.max(2, Math.floor(60 * frameRate / 190));
  const maxLag = Math.ceil(60 * frameRate / 60);
  const r = new Float32Array(maxLag + 2);
  let best = -Infinity, bestLag = 0;
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    r[lag] = s / (n - lag);
    if (lag >= minLag && lag <= maxLag && r[lag] > best) { best = r[lag]; bestLag = lag; }
  }
  if (best / (r0 / n) < 0.12) return; // no clear pulse
  const a = r[bestLag - 1], b = r[bestLag], c = r[bestLag + 1];
  const denom = a - 2 * b + c;
  let bpm = 60 * frameRate / (bestLag + (denom ? 0.5 * (a - c) / denom : 0));
  while (bpm < 75) bpm *= 2;
  while (bpm > 165) bpm /= 2;
  bpmEstimate = bpmEstimate && Math.abs(bpm - bpmEstimate) / bpmEstimate < 0.04 ? bpmEstimate * 0.7 + bpm * 0.3 : bpm;
}

function currentBpm() {
  const tagged = parseFloat(currentMeta?.bpm);
  if (Number.isFinite(tagged) && tagged > 0) return Math.round(tagged);
  return bpmEstimate ? Math.round(bpmEstimate) : null;
}

/* --- Spectrum helpers --- */

const bandCache = new Map();
// n log-spaced magnitudes (0..1) from the current FFT frame
function bandsFor(n) {
  const cached = bandCache.get(n);
  if (cached && cached.frame === frame) return cached.data;
  const data = new Float32Array(n);
  if (freqData) {
    const nyquist = audioCtx.sampleRate / 2;
    const binHz = nyquist / freqData.length;
    const fMin = 40, fMax = Math.min(14000, nyquist);
    for (let b = 0; b < n; b++) {
      const i0 = Math.max(1, Math.floor(fMin * Math.pow(fMax / fMin, b / n) / binHz));
      const i1 = Math.max(i0 + 1, Math.ceil(fMin * Math.pow(fMax / fMin, (b + 1) / n) / binHz));
      let sum = 0;
      for (let i = i0; i < i1 && i < freqData.length; i++) sum += freqData[i];
      data[b] = Math.pow(sum / (i1 - i0) / 255, 1.5);
    }
  }
  bandCache.set(n, { frame, data });
  return data;
}

function avg(arr, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s += arr[i];
  return s / (to - from);
}

const ink = a => `rgba(235, 235, 235, ${a})`;

/* --- Mode 1: ridges (receding into depth; left channel spectrum on the left half, right on the right) --- */

const RIDGE_ROWS = 34, RIDGE_EVERY = 2, RIDGE_BANDS = 40;
const RIDGE_PTS = RIDGE_BANDS * 2;
const ridgeHist = [];
const ridgeSmooth = new Float32Array(RIDGE_PTS);
const ridgeY = new Float32Array(RIDGE_PTS);
let byteL = null, byteR = null;

function captureRidgeRow() {
  // [0..PTS) levels, PTS = noise seed, PTS+1 = tear offset, PTS+2 = dropout flag
  const row = new Float32Array(RIDGE_PTS + 3);
  if (analyserL) {
    if (!byteL) { byteL = new Uint8Array(analyserL.frequencyBinCount); byteR = new Uint8Array(analyserR.frequencyBinCount); }
    analyserL.getByteFrequencyData(byteL);
    analyserR.getByteFrequencyData(byteR);
    let sumR = 0;
    for (let i = 0; i < byteR.length; i += 16) sumR += byteR[i];
    const right = sumR ? byteR : byteL; // mono source: mirror
    const binHz = audioCtx.sampleRate / analyserL.fftSize;
    const fMin = 40, fMax = Math.min(12000, audioCtx.sampleRate / 2);
    for (let b = 0; b < RIDGE_BANDS; b++) {
      const i0 = Math.max(1, Math.floor(fMin * Math.pow(fMax / fMin, b / RIDGE_BANDS) / binHz));
      const i1 = Math.max(i0 + 1, Math.ceil(fMin * Math.pow(fMax / fMin, (b + 1) / RIDGE_BANDS) / binHz));
      let sl = 0, sr = 0;
      for (let i = i0; i < i1; i++) { sl += byteL[i]; sr += right[i]; }
      const vl = Math.pow(sl / (i1 - i0) / 255, 1.5), vr = Math.pow(sr / (i1 - i0) / 255, 1.5);
      const li = RIDGE_BANDS - 1 - b, ri = RIDGE_BANDS + b; // bass meets in the centre
      ridgeSmooth[li] = vl > ridgeSmooth[li] ? vl : ridgeSmooth[li] * 0.8 + vl * 0.2;
      ridgeSmooth[ri] = vr > ridgeSmooth[ri] ? vr : ridgeSmooth[ri] * 0.8 + vr * 0.2;
    }
  }
  row.set(ridgeSmooth);
  row[RIDGE_PTS] = Math.random();
  // Corruption grows with the glitch level: torn (shifted) rows and dropped (broken) rows
  row[RIDGE_PTS + 1] = Math.random() < 0.03 + glitch * 0.25 ? (Math.random() - 0.5) * 0.09 : 0;
  row[RIDGE_PTS + 2] = Math.random() < 0.04 + glitch * 0.15 ? 1 : 0;
  ridgeHist.push(row);
  if (ridgeHist.length > RIDGE_ROWS) ridgeHist.shift();
}

function drawRidges() {
  if (frame % RIDGE_EVERY === 0) captureRidgeRow();
  const n = ridgeHist.length;
  if (!n) return;
  const s = (frame % RIDGE_EVERY) / RIDGE_EVERY; // rows drift away between captures
  const horizonY = H * 0.2, baseY = H * 0.8;
  for (let k = 0; k < n; k++) {
    const row = ridgeHist[k];
    const p = Math.max(0, (k + RIDGE_ROWS - n - s) / (RIDGE_ROWS - 1)); // 0 = far, 1 = near
    const y0 = horizonY + (baseY - horizonY) * Math.pow(p, 1.5);
    const scale = 0.4 + 0.6 * p;
    const width = W * 0.74 * scale;
    const x0 = (W - width) / 2 + row[RIDGE_PTS + 1] * W;
    const amp = H * 0.3 * scale;
    const step = width / (RIDGE_PTS - 1);
    const seed = row[RIDGE_PTS];
    for (let i = 0; i < RIDGE_PTS; i++) {
      const taper = Math.pow(Math.sin(Math.PI * (i + 0.5) / RIDGE_PTS), 0.8);
      const noise = (Math.sin((i + 1) * 12.9898 + seed * 78.233) * 43758.5453 % 1 + 1) % 1 * 0.02;
      ridgeY[i] = y0 - (row[i] * taper + noise) * amp;
    }
    const line = new Path2D();
    line.moveTo(x0, y0);
    for (let i = 1; i < RIDGE_PTS - 1; i++) {
      const x = x0 + i * step;
      line.quadraticCurveTo(x, ridgeY[i], x + step / 2, (ridgeY[i] + ridgeY[i + 1]) / 2);
    }
    line.lineTo(x0 + width, y0);
    const area = new Path2D(line);
    area.lineTo(x0 + width, y0 + 2 * u);
    area.lineTo(x0, y0 + 2 * u);
    area.closePath();
    sctx.fillStyle = '#000';
    sctx.fill(area); // occlude the rows behind
    sctx.strokeStyle = ink(0.15 + 0.85 * p); // ghostly fade into the distance
    sctx.lineWidth = Math.max(1, u * (0.6 + 0.4 * p));
    if (row[RIDGE_PTS + 2]) sctx.setLineDash([Math.max(1, 2 * u), Math.max(2, 3 * u)]);
    sctx.stroke(line);
    if (row[RIDGE_PTS + 2]) sctx.setLineDash([]);
  }
}

/* ---------- Instrument modes: shared data collectors (run in every mode, so history survives switching) ---------- */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const pad2 = n => String(n).padStart(2, '0');
const clock = (d = new Date()) => pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
const hhmm = d => pad2(d.getHours()) + ':' + pad2(d.getMinutes());
const SPEC_FMIN = 40, SPEC_FMAX = 16000;
const yOfFreq = (f, top, h) => top + h - Math.log(f / SPEC_FMIN) / Math.log(SPEC_FMAX / SPEC_FMIN) * h;

let floatTime = null, floatFreq = null, floatL = null, floatR = null;
let stereoFrame = -1;

// Fresh L/R sample blocks (once per frame); mono sources are mirrored to both sides
function readStereo() {
  if (stereoFrame === frame || !analyserL) return;
  stereoFrame = frame;
  if (!floatL) { floatL = new Float32Array(analyserL.fftSize); floatR = new Float32Array(analyserR.fftSize); }
  analyserL.getFloatTimeDomainData(floatL);
  analyserR.getFloatTimeDomainData(floatR);
  let eR = 0;
  for (let i = 0; i < floatR.length; i += 8) eR += Math.abs(floatR[i]);
  if (eR === 0) floatR.set(floatL);
}

let floatFreqR = null;
// Spectrum in dBFS taking the louder channel per bin (anti-phase content doesn't cancel)
function stereoSpectrum() {
  if (!floatFreq) { floatFreq = new Float32Array(analyserL.frequencyBinCount); floatFreqR = new Float32Array(analyserR.frequencyBinCount); }
  analyserL.getFloatFrequencyData(floatFreq);
  analyserR.getFloatFrequencyData(floatFreqR);
  for (let i = 0; i < floatFreq.length; i++) if (floatFreqR[i] > floatFreq[i]) floatFreq[i] = floatFreqR[i];
  return floatFreq;
}

function correlation() {
  readStereo();
  if (!floatL) return 0;
  let lr = 0, ll = 0, rr = 0;
  for (let i = 0; i < floatL.length; i++) { lr += floatL[i] * floatR[i]; ll += floatL[i] ** 2; rr += floatR[i] ** 2; }
  return ll > 1e-9 && rr > 1e-9 ? lr / Math.sqrt(ll * rr) : 0;
}

// Strongest spectral peak (parabolic interpolation between FFT bins)
function dominantFrequency() {
  if (!analyserL) return null;
  stereoSpectrum();
  const binHz = audioCtx.sampleRate / analyserL.fftSize;
  let best = 1;
  for (let i = 2; i < floatFreq.length - 1; i++) if (floatFreq[i] > floatFreq[best]) best = i;
  if (floatFreq[best] < -75) return null;
  const a = floatFreq[best - 1], b = floatFreq[best], c = floatFreq[best + 1];
  const denom = a - 2 * b + c;
  return (best + (denom ? 0.5 * (a - c) / denom : 0)) * binHz;
}

function noteName(f) {
  const n = Math.round(12 * Math.log2(f / 440)) + 69;
  return NOTE_NAMES[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
}

/* Peak level for the data log: both channels, read 10x per second over a 186 ms window (no gaps) */
let peakSinceLog = 0;

function collectPeak() {
  if (frame % 5) return;
  readStereo();
  let p = 0;
  for (const ch of [floatL, floatR]) for (let i = 0; i < ch.length; i++) { const a = ch[i] < 0 ? -ch[i] : ch[i]; if (a > p) p = a; }
  peakSinceLog = Math.max(peakSinceLog, p);
}

/* Spectrograph: 4 columns/s, 60 s page, 96 log-spaced rows, dBFS */
const SPEC_COLS = 240, SPEC_ROWS = 96, SPEC_COL_S = 0.25, SPEC_DB_MIN = -95, SPEC_DB_MAX = -25;
const specCanvas = document.createElement('canvas');
specCanvas.width = SPEC_COLS; specCanvas.height = SPEC_ROWS;
const specCtx = specCanvas.getContext('2d');
const specImg = specCtx.createImageData(SPEC_COLS, SPEC_ROWS);
let specCol = 0, specT = null, specPageStart = new Date();

function collectSpectrum(t) {
  if (specT === null || t - specT > 5) specT = t;
  if (t - specT < SPEC_COL_S) return;
  specT += SPEC_COL_S;
  stereoSpectrum();
  const binHz = audioCtx.sampleRate / analyserL.fftSize;
  const d = specImg.data;
  if (specCol === 0) specPageStart = new Date();
  for (let r = 0; r < SPEC_ROWS; r++) {
    const f0 = SPEC_FMIN * Math.pow(SPEC_FMAX / SPEC_FMIN, (SPEC_ROWS - 1 - r) / SPEC_ROWS);
    const f1 = SPEC_FMIN * Math.pow(SPEC_FMAX / SPEC_FMIN, (SPEC_ROWS - r) / SPEC_ROWS);
    const i0 = Math.max(1, Math.round(f0 / binHz)), i1 = Math.max(i0, Math.round(f1 / binHz));
    let db = -Infinity;
    for (let i = i0; i <= i1 && i < floatFreq.length; i++) if (floatFreq[i] > db) db = floatFreq[i];
    const v = Math.max(0, Math.min(1, (db - SPEC_DB_MIN) / (SPEC_DB_MAX - SPEC_DB_MIN)));
    const g = Math.round(Math.round(v * 15) / 15 * 235); // 16 calibrated grey steps
    const p = (r * SPEC_COLS + specCol) * 4;
    d[p] = d[p + 1] = d[p + 2] = g;
    d[p + 3] = 255;
  }
  // Clear the column ahead of the cursor, like a receiver writing a fresh line
  const ahead = (specCol + 1) % SPEC_COLS;
  for (let r = 0; r < SPEC_ROWS; r++) { const p = (r * SPEC_COLS + ahead) * 4; d[p] = d[p + 1] = d[p + 2] = 0; d[p + 3] = 255; }
  specCtx.putImageData(specImg, 0, 0, specCol, 0, 2, SPEC_ROWS);
  specCol = (specCol + 1) % SPEC_COLS;
}

/* Data log: one line per second */
const LOG_MAX = 60;
const logLines = [];
let logT = null, typedChars = 0;

function logLine(text, kind = 'data') {
  logLines.push({ text, kind });
  if (logLines.length > LOG_MAX) logLines.shift();
  typedChars = 0;
}

function collectLog(t) {
  if (logT === null || t - logT > 5) logT = t;
  if (t - logT < 1) return;
  logT += 1;
  const deck = decks[active];
  const playing = currentTrack && !deck.el.paused;
  const lufs = playing && deck.shortTerm != null ? deck.shortTerm + deck.normDb : null;
  const pk = peakSinceLog > 0 ? 20 * Math.log10(peakSinceLog) : null;
  peakSinceLog = 0;
  const f = playing ? dominantFrequency() : null;
  const bpm = currentBpm();
  const num = (v, w, d = 1) => (v == null || !Number.isFinite(v) ? '--' : (v >= 0 ? '+' : '') + v.toFixed(d)).padStart(w);
  logLine(clock() + ' ' + num(lufs, 6) + 'LU ' + num(pk, 5) + 'dB ' +
    (f ? (f.toFixed(0) + 'Hz').padStart(7) + ' ' + noteName(f).padEnd(3) : '     --    ') +
    ' C' + num(playing ? correlation() : null, 5, 2) + ' ' + (bpm ? String(bpm).padStart(3) : ' --') + 'BPM');
}

/* Depth field: 56 rows x 48 bands, one row every 0.25 s (14 s deep) */
const DEPTH_ROWS = 56, DEPTH_ROW_S = 0.25;
const depth = [];
let depthT = null;

function collectDepth(t, bands) {
  if (depthT === null || t - depthT > 5) depthT = t;
  if (t - depthT < DEPTH_ROW_S) return;
  depthT += DEPTH_ROW_S;
  depth.push(Float32Array.from(bands));
  if (depth.length > DEPTH_ROWS) depth.shift();
}

function collectAll(bands) {
  if (!analyser) return;
  const t = audioCtx.currentTime;
  collectPeak();
  collectSpectrum(t);
  collectLog(t);
  collectDepth(t, bands);
}

/* --- Shared plot helpers --- */

function smallFont(size = 7, weight = 400) { sctx.font = `${weight} ${Math.round(size * u * 0.88)}px ${FONT}`; }
const PLOT_TOP = () => Math.round(66 * u);
const PLOT_BOTTOM = () => H - Math.round(26 * u);

/* --- Mode 2: spectrograph --- */

function drawSpectrograph() {
  const x0 = Math.round(34 * u), x1 = W - Math.round(12 * u);
  const top = PLOT_TOP(), bottom = PLOT_BOTTOM() - Math.round(10 * u), h = bottom - top;
  sctx.imageSmoothingEnabled = false;
  sctx.drawImage(specCanvas, x0, top, x1 - x0, h);
  sctx.strokeStyle = ink(0.4);
  sctx.lineWidth = Math.max(1, Math.round(u));
  sctx.strokeRect(x0 - 0.5, top - 0.5, x1 - x0 + 1, h + 1);
  // Cursor
  const cx = x0 + (specCol / SPEC_COLS) * (x1 - x0);
  sctx.fillStyle = ink(0.9);
  sctx.fillRect(Math.round(cx), top, Math.max(1, Math.round(u)), h);
  // Frequency axis
  smallFont(7);
  sctx.textAlign = 'right';
  sctx.textBaseline = 'middle';
  for (const [f, label] of [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']]) {
    const y = Math.round(yOfFreq(f, top, h));
    sctx.fillStyle = ink(0.6);
    sctx.fillText(label, x0 - Math.round(4 * u), y);
    sctx.fillStyle = ink(0.12);
    sctx.fillRect(x0, y, x1 - x0, 1);
  }
  // Time axis: 10 s ticks across the 60 s page
  sctx.textAlign = 'center';
  sctx.textBaseline = 'top';
  for (let s = 0; s <= 60; s += 10) {
    const x = x0 + (s / 60) * (x1 - x0);
    sctx.fillStyle = ink(0.5);
    sctx.fillRect(Math.round(x), bottom, 1, Math.round(3 * u));
    sctx.fillText(s + 's', x, bottom + Math.round(4 * u));
  }
  sctx.textAlign = 'left';
  sctx.fillStyle = ink(0.6);
  sctx.fillText('Hz', Math.round(8 * u), top - Math.round(10 * u));
  // dB legend
  sctx.textAlign = 'right';
  const lw = Math.round(48 * u), lx = x0 + Math.round(26 * u), ly = top - Math.round(10 * u);
  for (let i = 0; i < 16; i++) {
    sctx.fillStyle = `rgb(${Math.round(i / 15 * 235)},${Math.round(i / 15 * 235)},${Math.round(i / 15 * 235)})`;
    sctx.fillRect(lx + Math.round(i * lw / 16), ly, Math.ceil(lw / 16), Math.round(5 * u));
  }
  sctx.fillStyle = ink(0.6);
  sctx.textBaseline = 'middle';
  sctx.fillText(SPEC_DB_MIN + ' ', lx, ly + Math.round(2.5 * u));
  sctx.textAlign = 'left';
  sctx.fillText(' ' + SPEC_DB_MAX + ' dBFS', lx + lw, ly + Math.round(2.5 * u));
}

/* --- Mode 3: flow field (particles advected through a noise field, blurred trails) --- */
// Sound drives the field: loudness = speed, bass = outward pull, spectral flux = turbulence

const PERM = new Uint8Array(512);
const NOISE_V = new Float32Array(256);
(() => {
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
  for (let i = 0; i < 256; i++) NOISE_V[i] = Math.random();
})();

// Smooth 3D value noise, 0..1
function vnoise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const fx = xf * xf * (3 - 2 * xf), fy = yf * yf * (3 - 2 * yf), fz = zf * zf * (3 - 2 * zf);
  const X = xi & 255, Y = yi & 255, Z = zi & 255;
  const h = (a, b, c) => NOISE_V[PERM[PERM[PERM[a] + b] + c]];
  const lerp = (a, b, t) => a + (b - a) * t;
  return lerp(
    lerp(lerp(h(X, Y, Z), h(X + 1, Y, Z), fx), lerp(h(X, Y + 1, Z), h(X + 1, Y + 1, Z), fx), fy),
    lerp(lerp(h(X, Y, Z + 1), h(X + 1, Y, Z + 1), fx), lerp(h(X, Y + 1, Z + 1), h(X + 1, Y + 1, Z + 1), fx), fy), fz);
}

const flow = { tw: 0, th: 0, n: 0, t: 0, flux: 0, prev: null };

function flowSetup() {
  const tw = Math.min(W, 720), th = Math.round(tw * H / W);
  flow.tw = tw; flow.th = th;
  flow.trail = document.createElement('canvas');
  flow.trail.width = tw; flow.trail.height = th;
  flow.tctx = flow.trail.getContext('2d', { alpha: false });
  flow.tctx.fillStyle = '#000';
  flow.tctx.fillRect(0, 0, tw, th);
  flow.blur = document.createElement('canvas');
  flow.blur.width = Math.max(8, Math.round(tw / 6)); flow.blur.height = Math.max(8, Math.round(th / 6));
  flow.bctx = flow.blur.getContext('2d', { alpha: false });
  flow.sharp = document.createElement('canvas');
  flow.sharp.width = tw; flow.sharp.height = th;
  flow.shctx = flow.sharp.getContext('2d');
  // Depth of field: sharp in the centre, only the blurred layer at the edges
  flow.mask = flow.shctx.createRadialGradient(tw / 2, th / 2, 0, tw / 2, th / 2, Math.hypot(tw, th) / 2);
  flow.mask.addColorStop(0, 'rgba(0,0,0,1)');
  flow.mask.addColorStop(0.45, 'rgba(0,0,0,0.6)');
  flow.mask.addColorStop(1, 'rgba(0,0,0,0)');
  flow.n = Math.round(650 * Math.min(2, tw / 340));
  flow.px = new Float32Array(flow.n); flow.py = new Float32Array(flow.n); flow.life = new Float32Array(flow.n);
  for (let i = 0; i < flow.n; i++) flowSpawn(i);
}

function flowSpawn(i) {
  const { tw, th } = flow;
  if (Math.random() < 0.7) { // most particles emerge from the centre, like the reference tunnel
    const a = Math.random() * Math.PI * 2, r = Math.random() * 0.12 * th;
    flow.px[i] = tw / 2 + Math.cos(a) * r; flow.py[i] = th / 2 + Math.sin(a) * r;
  } else {
    flow.px[i] = Math.random() * tw; flow.py[i] = Math.random() * th;
  }
  flow.life[i] = 60 + Math.random() * 160;
}

function drawFlowField(bands, bass) {
  if (!flow.trail || flow.tw !== Math.min(W, 720) || flow.th !== Math.round(Math.min(W, 720) * H / W)) flowSetup();
  const { tw, th, tctx, px, py, life } = flow;
  // spectral flux (sum of rising energy) drives turbulence
  let flux = 0;
  if (flow.prev) for (let b = 0; b < bands.length; b++) flux += Math.max(0, bands[b] - flow.prev[b]);
  flow.prev = bands;
  flow.flux = flow.flux * 0.85 + flux * 0.15;
  const level = Math.min(1, rms() * 4);
  flow.t += 0.003 + flow.flux * 0.02;

  tctx.fillStyle = 'rgba(0, 0, 0, 0.05)';
  tctx.fillRect(0, 0, tw, th);
  tctx.strokeStyle = 'rgba(235, 235, 235, 0.2)';
  tctx.lineWidth = Math.max(1, tw / 400);
  tctx.beginPath();
  const cx = tw / 2, cy = th / 2, scale = 3.2 / tw;
  const speed = 0.25 + level * 1.8, pull = 0.12 + bass * 1.4;
  for (let i = 0; i < flow.n; i++) {
    const x = px[i], y = py[i];
    const dx = x - cx, dy = y - cy, d = Math.sqrt(dx * dx + dy * dy) + 1e-3;
    const ang = vnoise(x * scale, y * scale, flow.t) * Math.PI * 4;
    const persp = 0.4 + d / tw * 2.2; // faster towards the edges, as if travelling through
    const nx = x + (Math.cos(ang) + dx / d * pull) * speed * persp;
    const ny = y + (Math.sin(ang) + dy / d * pull) * speed * persp;
    tctx.moveTo(x, y);
    tctx.lineTo(nx, ny);
    px[i] = nx; py[i] = ny;
    if (--life[i] <= 0 || nx < 0 || ny < 0 || nx > tw || ny > th) flowSpawn(i);
  }
  tctx.stroke(); // one path for all particles

  // Blur = cheap downscale/upscale; sharp copy masked to the centre on top
  flow.bctx.drawImage(flow.trail, 0, 0, flow.blur.width, flow.blur.height);
  const sh = flow.shctx;
  sh.globalCompositeOperation = 'copy';
  sh.drawImage(flow.trail, 0, 0);
  sh.globalCompositeOperation = 'destination-in';
  sh.fillStyle = flow.mask;
  sh.fillRect(0, 0, tw, th);
  sctx.imageSmoothingEnabled = true;
  sctx.globalAlpha = 1;
  sctx.drawImage(flow.blur, 0, 0, W, H);
  sctx.globalCompositeOperation = 'lighter';
  sctx.globalAlpha = 0.85;
  sctx.drawImage(flow.sharp, 0, 0, W, H);
  sctx.globalCompositeOperation = 'source-over';
  sctx.globalAlpha = 1;
  sctx.imageSmoothingEnabled = false;
}

/* --- Mode 4: goniometer (stereo vectorscope) --- */

let corrSmooth = 0;

function drawGoniometer() {
  readStereo();
  const top = PLOT_TOP(), bottom = PLOT_BOTTOM() - Math.round(16 * u);
  const R = (bottom - top) / 2, cx = W / 2, cy = top + R;
  // Graticule: diamond = full scale, L/R diagonals, M vertical, S horizontal
  sctx.strokeStyle = ink(0.22);
  sctx.lineWidth = Math.max(1, u * 0.8);
  sctx.beginPath();
  sctx.moveTo(cx, cy - R); sctx.lineTo(cx + R, cy); sctx.lineTo(cx, cy + R); sctx.lineTo(cx - R, cy); sctx.closePath();
  sctx.moveTo(cx, cy - R); sctx.lineTo(cx, cy + R);
  sctx.moveTo(cx - R, cy); sctx.lineTo(cx + R, cy);
  sctx.moveTo(cx - R / 2, cy - R / 2); sctx.lineTo(cx + R / 2, cy + R / 2);
  sctx.moveTo(cx + R / 2, cy - R / 2); sctx.lineTo(cx - R / 2, cy + R / 2);
  sctx.stroke();
  smallFont(7, 600);
  sctx.fillStyle = ink(0.6);
  sctx.textAlign = 'center';
  sctx.textBaseline = 'bottom';
  sctx.fillText('M', cx, cy - R - Math.round(2 * u));
  sctx.fillText('L', cx - R / 2 - Math.round(5 * u), cy - R / 2);
  sctx.fillText('R', cx + R / 2 + Math.round(5 * u), cy - R / 2);
  sctx.textBaseline = 'middle';
  sctx.fillText('+S', cx - R - Math.round(9 * u), cy);
  sctx.fillText('-S', cx + R + Math.round(9 * u), cy);
  if (!floatL) return;
  // Trace: mid up, side across (L to the left)
  sctx.fillStyle = ink(0.55);
  const k = R * Math.SQRT1_2, dot = Math.max(1, Math.round(u));
  for (let i = floatL.length - 2048; i < floatL.length; i++) { // latest 46 ms
    const l = floatL[i], r = floatR[i];
    sctx.fillRect(Math.round(cx - (l - r) * k), Math.round(cy - (l + r) * k), dot, dot);
  }
  // Correlation meter
  corrSmooth = corrSmooth * 0.85 + correlation() * 0.15;
  const mx0 = cx - R, mw = 2 * R, my = bottom + Math.round(8 * u);
  sctx.fillStyle = ink(0.2);
  sctx.fillRect(mx0, my, mw, Math.max(1, Math.round(u)));
  for (const v of [-1, -0.5, 0, 0.5, 1]) sctx.fillRect(Math.round(mx0 + (v + 1) / 2 * mw), my - Math.round(2 * u), 1, Math.round(5 * u));
  sctx.fillStyle = ink(0.95);
  sctx.fillRect(Math.round(mx0 + (corrSmooth + 1) / 2 * mw) - Math.round(u), my - Math.round(3 * u), Math.ceil(2 * u), Math.round(7 * u));
  smallFont(7);
  sctx.textBaseline = 'top';
  sctx.fillStyle = ink(0.55);
  sctx.textAlign = 'left';
  sctx.fillText('-1', mx0, my + Math.round(5 * u));
  sctx.textAlign = 'right';
  sctx.fillText('+1', mx0 + mw, my + Math.round(5 * u));
  sctx.textAlign = 'center';
  sctx.fillText('CORR ' + (corrSmooth >= 0 ? '+' : '') + corrSmooth.toFixed(2), cx, my + Math.round(5 * u));
}

/* --- Mode 5: departures board (the real queue, real times) --- */

const FLAP_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:-.';
const board = [];
let boardCache = null, boardCacheAt = 0;

function boardRows() {
  const rows = [];
  if (!currentTrack) return rows;
  const el = activeEl();
  const now = Date.now();
  const remaining = Number.isFinite(el.duration) ? Math.max(0, el.duration - el.currentTime) : trackSeconds(currentTrack);
  rows.push({ time: new Date(now - el.currentTime * 1000), title: displayTitle(), dur: formatDuration(el.duration), status: el.paused ? 'HOLD' : 'ON AIR' });
  let start = now + Math.max(0, remaining - CROSSFADE_S) * 1000;
  const idle = decks[1 - active];
  for (let i = 0; i < 7 && playlist.length > 1; i++) {
    const idx = peekQueue(i);
    const t = playlist[idx];
    const secs = trackSeconds(t);
    const cachedTitle = metaTitleIfLoaded(idx) || baseTitle(t);
    rows.push({ time: new Date(start), title: cachedTitle, dur: (t.duration ? '' : '~') + formatDuration(secs),
      status: i === 0 && idle.idx === idx && idle.ready ? 'BUFFERED' : 'QUEUED' });
    start += Math.max(0, secs - CROSSFADE_S) * 1000;
  }
  return rows;
}

const metaResolved = new Map();
function metaTitleIfLoaded(idx) {
  if (!metaCache.has(idx)) return null;
  if (!metaResolved.has(idx)) metaCache.get(idx).then(m => metaResolved.set(idx, m));
  const m = metaResolved.get(idx);
  return m ? (m.artist ? m.artist + ' - ' : '') + (m.title || '') || null : null;
}


function drawDepartures(now) {
  smallFont(8, 600);
  const cw = sctx.measureText('M').width;
  const x0 = Math.round(10 * u), x1 = W - Math.round(10 * u);
  const cols = Math.floor((x1 - x0) / cw);
  const wTime = 5, wDur = 6, wStat = 8;
  const wTitle = Math.max(4, cols - wTime - wDur - wStat - 3);
  const fit = (s, w) => { s = String(s).toUpperCase(); return s.length > w ? s.slice(0, w - 1) + '.' : s.padEnd(w); };
  if (!boardCache || now - boardCacheAt > 500) { boardCache = boardRows(); boardCacheAt = now; }
  const rows = boardCache;
  const lineH = Math.round(12.5 * u), top = PLOT_TOP() + Math.round(4 * u);
  sctx.textBaseline = 'middle';
  sctx.textAlign = 'left';
  sctx.fillStyle = ink(0.5);
  sctx.fillText(fit('TIME', wTime) + ' ' + fit('PROGRAMME', wTitle) + ' ' + fit('DUR', wDur) + ' ' + 'STATUS', x0, top);
  rows.forEach((r, k) => {
    const target = fit(hhmm(r.time), wTime) + ' ' + fit(r.title, wTitle) + ' ' + fit(r.dur, wDur) + ' ' + fit(r.status, wStat);
    let cell = board[k];
    if (!cell || cell.target !== target) {
      const prev = cell ? cell.shown : ''.padEnd(target.length);
      cell = board[k] = { target, shown: prev.padEnd(target.length).slice(0, target.length), flips: Array.from(target, (ch, i) => (prev[i] === ch ? 0 : 3 + Math.floor(Math.random() * 8))) };
    }
    // Split-flap: each changed character rattles through a few flaps before settling
    if (frame % 2 === 0 && cell.flips.some(f => f > 0)) {
      let s = '';
      for (let i = 0; i < cell.target.length; i++) {
        if (cell.flips[i] > 0) { cell.flips[i]--; s += cell.flips[i] ? FLAP_CHARS[Math.floor(Math.random() * FLAP_CHARS.length)] : cell.target[i]; }
        else s += cell.target[i];
      }
      cell.shown = s;
    }
    const y = top + lineH * (k + 1.2);
    sctx.fillStyle = ink(0.07);
    for (let i = 0; i < cell.shown.length; i++) sctx.fillRect(Math.round(x0 + i * cw), Math.round(y - lineH * 0.42), Math.ceil(cw) - 1, Math.round(lineH * 0.84));
    sctx.fillStyle = '#000';
    sctx.fillRect(x0, Math.round(y), Math.round(cell.shown.length * cw), 1); // flap split
    sctx.fillStyle = k === 0 ? ink(Math.floor(now / 700) % 2 ? 1 : 0.8) : ink(0.85);
    sctx.fillText(cell.shown, x0, y);
  });
  board.length = rows.length;
}

/* --- Mode 6: data log (teleprinter) --- */

function drawDataLog(now) {
  smallFont(7.5, 400);
  const x0 = Math.round(10 * u);
  const top = PLOT_TOP(), bottom = PLOT_BOTTOM();
  const lineH = Math.round(9.5 * u);
  const visible = Math.floor((bottom - top) / lineH) - 1;
  sctx.textAlign = 'left';
  sctx.textBaseline = 'top';
  sctx.fillStyle = ink(0.45);
  sctx.fillText('TIME     LOUDNESS  PEAK  DOMINANT    CORR  TEMPO', x0, top);
  const lines = logLines.slice(-visible);
  typedChars += 6;
  lines.forEach((ln, k) => {
    const last = k === lines.length - 1;
    const text = last ? ln.text.slice(0, typedChars) : ln.text;
    sctx.fillStyle = ln.kind === 'event' ? ink(1) : ink(last ? 0.95 : 0.35 + 0.5 * (k / lines.length));
    sctx.fillText(text, x0, top + lineH * (k + 1));
    if (last && Math.floor(now / 400) % 2) sctx.fillRect(x0 + sctx.measureText(text).width + Math.round(u), top + lineH * (k + 1), Math.ceil(4 * u), Math.round(7 * u));
  });
}

/* --- Mode 7: depth field (travelling point cloud: time x frequency x energy) --- */

function drawDepthField() {
  if (!depth.length) return;
  const n = depth.length;
  const frac = depthT !== null && audioCtx ? Math.min(1, (audioCtx.currentTime - depthT) / DEPTH_ROW_S) : 0;
  const cx = W / 2, horizon = PLOT_TOP() + Math.round(6 * u), ground = PLOT_BOTTOM() - Math.round(8 * u);
  const spread = W * 0.46, lift = (ground - horizon) * 0.55;
  const project = (bandPos, age, e) => {
    const z = 1 + (age + frac) * 0.12;
    return [cx + (bandPos - 0.5) * 2 * spread / z, horizon + (ground - horizon) / z - e * lift / z, z];
  };
  for (let k = 0; k < n; k++) {
    const row = depth[k];
    const age = n - 1 - k; // 0 = newest = nearest
    const z = 1 + (age + frac) * 0.12;
    const shade = Math.max(0.06, Math.min(1, 1.25 / z - 0.15)); // depth-map shading: near = bright
    sctx.fillStyle = ink(shade);
    const size = Math.max(1, Math.round(2.2 * u / z));
    for (let b = 0; b < row.length; b++) {
      const [x, y] = project(b / (row.length - 1), age, row[b]);
      sctx.fillRect(Math.round(x), Math.round(y), size, size);
    }
  }
  // Calibrated axes on the nearest row: frequency (log) and time depth
  smallFont(7);
  sctx.fillStyle = ink(0.5);
  sctx.textAlign = 'center';
  sctx.textBaseline = 'top';
  const fMax = Math.min(14000, audioCtx ? audioCtx.sampleRate / 2 : 14000);
  for (const [f, label] of [[100, '100'], [1000, '1k'], [10000, '10k']]) {
    const pos = Math.log(f / 40) / Math.log(fMax / 40);
    const [x, y] = project(pos, 0, 0);
    sctx.fillText(label, x, y + Math.round(4 * u));
  }
  const [fx, fy] = project(0, DEPTH_ROWS - 1, 0);
  sctx.textAlign = 'right';
  sctx.textBaseline = 'middle';
  sctx.fillText('-' + (DEPTH_ROWS * DEPTH_ROW_S) + 's', fx - Math.round(4 * u), fy);
}

/* --- Mode 8: transmission (markdown text from Nextcloud, received like a teleprinter) --- */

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

const CORRUPT = '░▒▓█/\\|#';

function drawTransmission(now, live) {
  if (Date.now() - textFetchedAt > 10 * 60 * 1000) loadText(); // refresh every 10 min
  const top = PLOT_TOP(), bottom = PLOT_BOTTOM();
  smallFont(8, 400);
  sctx.textBaseline = 'top';
  sctx.textAlign = 'left';
  if (!textBlocks) {
    sctx.textAlign = 'center';
    sctx.fillStyle = ink(Math.floor(now / 500) % 2 ? 0.8 : 0.4);
    sctx.fillText(textError ? 'NO CARRIER' : 'RECEIVING...', W / 2, H / 2 - Math.round(4 * u));
    return;
  }
  const cw = sctx.measureText('M').width;
  const x0 = Math.round(12 * u);
  const cols = Math.max(20, Math.floor((W - 2 * x0) / cw));
  const key = cols + '|' + textBytes;
  if (key !== textWrapKey) {
    textLines = wrapText(cols);
    textTotal = textLines.reduce((s, l) => s + l.text.length + 1, 0);
    textWrapKey = key;
    textTyped = Math.min(textTyped, textTotal);
  }
  // Typing speed follows loudness; the page holds at the end, then repeats
  if (textTyped >= textTotal) {
    if (!textHoldUntil) textHoldUntil = now + 6000;
    else if (now > textHoldUntil) { textTyped = 0; textHoldUntil = 0; }
  } else {
    textTyped += live ? 0.35 + Math.min(1, rms() * 4) * 1.2 : 0.12;
  }
  const lineH = Math.round(10 * u);
  const visible = Math.max(1, Math.floor((bottom - top) / lineH) - 2);
  const shown = [];
  let budget = Math.floor(textTyped);
  for (const ln of textLines) {
    if (budget <= 0) break;
    shown.push({ kind: ln.kind, text: ln.text.slice(0, budget), partial: budget < ln.text.length });
    budget -= ln.text.length + 1;
  }
  const view = shown.slice(-visible);
  // Header: what has been received
  sctx.fillStyle = ink(0.45);
  sctx.fillText('RX ' + textBytes + ' B · LINE ' + shown.length + '/' + textLines.length + ' · ' + clock(), x0, top);
  view.forEach((ln, k) => {
    let text = ln.text;
    if (glitch > 0.35 && Math.random() < glitch * 0.35) {
      const chars = text.split('');
      for (let j = 0; j < 1 + glitch * 4; j++) {
        const at = Math.floor(Math.random() * chars.length);
        if (chars[at] && chars[at] !== ' ') chars[at] = CORRUPT[Math.floor(Math.random() * CORRUPT.length)];
      }
      text = chars.join('');
    }
    const y = top + lineH * (k + 2);
    if (ln.kind === 'h') smallFont(8, 700); else smallFont(8, 400);
    sctx.fillStyle = ln.kind === 'h' ? ink(1) : ln.kind === 'end' ? ink(0.4) : ink(0.78);
    sctx.fillText(text, x0, y);
    if (k === view.length - 1 && Math.floor(now / 400) % 2) {
      sctx.fillRect(Math.round(x0 + sctx.measureText(text).width + u), y, Math.ceil(4 * u), Math.round(7 * u));
    }
  });
}

/* --- Shared layers --- */

function drawScope() {
  if (!timeData) return;
  const y0 = H * 0.9;
  const amp = H * 0.06;
  const x0 = Math.round(W * 0.13), x1 = Math.round(W * 0.87);
  const step = Math.max(1, Math.floor(timeData.length / (x1 - x0)));
  sctx.beginPath();
  for (let x = x0, i = 0; x <= x1 && i < timeData.length; x++, i += step) {
    const y = y0 + ((timeData[i] - 128) / 128) * amp;
    if (x === x0) sctx.moveTo(x, y); else sctx.lineTo(x, y);
  }
  sctx.strokeStyle = ink(0.55);
  sctx.lineWidth = u;
  sctx.stroke();
}

let rmsCache = 0, rmsFrame = -10;
function rms() {
  if (frame - rmsFrame < 5) return rmsCache;
  rmsFrame = frame;
  readStereo();
  if (!floatL) return 0;
  let sum = 0;
  for (let i = 0; i < floatL.length; i++) sum += floatL[i] * floatL[i] + floatR[i] * floatR[i];
  return (rmsCache = Math.sqrt(sum / (2 * floatL.length)));
}

function truncate(text, maxW) {
  if (sctx.measureText(text).width <= maxW) return text;
  while (text.length > 1 && sctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
  return text + '…';
}

function drawOsd(now) {
  const el = activeEl();
  const px = v => Math.round(v * u);
  const font = (weight, size) => `${weight} ${Math.round(size * u * 0.88)}px ${FONT}`;
  sctx.fillStyle = '#e8e8e8';
  sctx.textBaseline = 'top';
  sctx.font = font(600, 9);
  sctx.textAlign = 'left';

  // Top-left: station + state
  let state;
  if (tuning) state = 'TUNING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (!currentTrack) state = 'NO SIGNAL';
  else if (el.paused) state = '‖ PAUSED';
  else state = (Math.floor(now / 600) % 2 ? '●' : '○') + ' ON AIR';
  sctx.fillText('ivopa_radio', px(10), px(9));
  sctx.globalAlpha = 0.7;
  sctx.fillText(state + (isMuted ? '  [MUTED]' : ''), px(10), px(21));
  sctx.globalAlpha = 1;

  // Top-right (below the INFO button): track number, level, normalization gain, tempo
  if (currentTrack) {
    sctx.textAlign = 'right';
    sctx.globalAlpha = 0.5;
    sctx.fillText('RMS ' + (20 * Math.log10(Math.max(rms(), 1e-4))).toFixed(1) + 'dB', W - px(10), px(26));
    const g = decks[active].normDb;
    sctx.fillText('NORM ' + (g >= 0 ? '+' : '') + g.toFixed(1) + 'dB', W - px(10), px(38));
    sctx.fillText('BPM ' + (currentBpm() ?? 'unknown'), W - px(10), px(50));
    sctx.globalAlpha = 1;
  }

  // Bottom: title + time + progress bar
  if (currentTrack) {
    sctx.textAlign = 'left';
    sctx.textBaseline = 'bottom';
    const time = formatDuration(el.currentTime) + ' / ' + formatDuration(el.duration);
    const timeW = sctx.measureText(time).width;
    sctx.fillText(truncate(displayTitle(), W - timeW - px(34)), px(10), H - px(9));
    sctx.textAlign = 'right';
    sctx.globalAlpha = 0.7;
    sctx.fillText(time, W - px(10), H - px(9));
    sctx.globalAlpha = 1;
    const prog = Number.isFinite(el.duration) && el.duration > 0 ? el.currentTime / el.duration : 0;
    sctx.fillStyle = ink(0.18);
    sctx.fillRect(px(10), H - px(6), W - px(20), Math.max(1, px(1)));
    sctx.fillStyle = '#e8e8e8';
    sctx.fillRect(px(10), H - px(6), (W - px(20)) * prog, Math.max(1, px(1)));
  }

  // Centre: tuning message, then transient toasts
  let msg = null;
  if (tuning) msg = 'TUNING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (toast && now < toast.until) msg = toast.text;
  if (msg) {
    sctx.font = font(600, 8);
    sctx.textAlign = 'center';
    sctx.textBaseline = 'middle';
    const w = sctx.measureText(msg).width + px(12);
    sctx.fillStyle = '#000';
    sctx.fillRect(Math.round(W / 2 - w / 2), H / 2 - px(7), Math.round(w), px(14));
    sctx.fillStyle = '#e8e8e8';
    sctx.fillText(msg, W / 2, H / 2 + px(1));
  }
}

function render(now) {
  requestAnimationFrame(render);
  // Frame limiter: steady ~50 fps on 60/120/144 Hz displays
  const elapsed = now - lastFrameAt;
  const frameMs = !currentTrack || activeEl().paused ? 40 : FRAME_MS; // 25 fps when nothing plays
  if (elapsed < frameMs - 1) return;
  lastFrameAt = elapsed > frameMs * 5 ? now : lastFrameAt + frameMs * Math.max(1, Math.floor(elapsed / frameMs));
  drawFrame(now);
}

function drawFrame(now) {
  frame++;
  if (lastDrawAt && now - lastDrawAt < 100) {
    frameDt = frameDt * 0.95 + (now - lastDrawAt) * 0.05; // average the interval, not the rate
    frameRate = 1000 / frameDt;
  }
  lastDrawAt = now;
  const el = activeEl();
  const live = !!currentTrack && !el.paused && !tuning;

  if (analyser) {
    if (!freqData) {
      freqData = new Uint8Array(analyser.frequencyBinCount);
      timeData = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteFrequencyData(freqData);
    analyser.getByteTimeDomainData(timeData);
  }

  // Spectrum history + beat detection
  const bands = bandsFor(BANDS);
  const bass = avg(bands, 0, 6);
  const mid = avg(bands, 12, 24);
  bassAvg = bassAvg * 0.96 + bass * 0.04;
  if (live && bass > 0.22 && bass > bassAvg * 1.25 && now - lastBeat > 220) {
    glitch = Math.min(1, glitch + 0.55);
    lastBeat = now;
  }
  glitch *= 0.9;
  if (tuning) glitch = Math.max(glitch, 0.35);

  collectAll(bands);

  // Onset envelope for BPM
  if (live) {
    const low = avg(bands, 0, 12);
    onset[onsetCount % ONSET_LEN] = Math.max(0, low - prevLow);
    prevLow = low;
    onsetCount++;
  }
  if (now - lastBpmCalc > 1000) {
    lastBpmCalc = now;
    estimateBpm();
  }

  // Scene: phosphor-style persistence
  sctx.globalCompositeOperation = 'source-over';
  sctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  sctx.fillRect(0, 0, W, H);
  switch (visMode) {
    case 0: drawRidges(); break;
    case 1: drawSpectrograph(); break;
    case 2: drawFlowField(bands, bass); break;
    case 3: drawGoniometer(); break;
    case 4: drawDepartures(now); break;
    case 5: drawDataLog(now); break;
    case 6: drawDepthField(); break;
    case 7: drawTransmission(now, live); break;
  }
  drawOsd(now);
  explainBtn.classList.toggle('on', visMode === 7);
  explainBtn.setAttribute('aria-pressed', String(visMode === 7));

  // Output: copy scene with horizontal slice displacement
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(scene, 0, 0);

  const slices = Math.floor(glitch * 7) + (Math.random() < 0.025 ? 1 : 0);
  for (let i = 0; i < slices; i++) {
    const y = Math.floor(Math.random() * H);
    const h = Math.round(u * (1 + Math.floor(Math.random() * (4 + glitch * 16))));
    const dx = Math.round(u * (Math.random() - 0.5) * (6 + glitch * 46));
    ctx.drawImage(scene, 0, y, W, h, dx, y, W, h);
  }

  // Monochrome ghost / double image on strong hits
  if (glitch > 0.45) {
    ctx.globalAlpha = 0.18 * glitch;
    ctx.drawImage(scene, Math.round(glitch * 5 * u), 0);
    ctx.globalAlpha = 1;
  }

  // Rare inverted band on the strongest hits
  if (!reduceMotion.matches && glitch > 0.8 && now - lastInvert > 1800 && Math.random() < 0.35) {
    lastInvert = now;
    const y = Math.floor(Math.random() * H * 0.8);
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, y, W, Math.round(u * (6 + Math.random() * 30)));
    ctx.globalCompositeOperation = 'source-over';
  }

  // Film grain (stronger while tuning), same grain size at both resolutions
  ctx.save();
  ctx.globalAlpha = tuning ? 0.22 : 0.05 + glitch * 0.06;
  ctx.scale(u, u);
  ctx.translate(-Math.random() * 128, -Math.random() * 128);
  ctx.fillStyle = grainPattern;
  ctx.fillRect(0, 0, W / u + 128, H / u + 128);
  ctx.restore();
}

requestAnimationFrame(render);
