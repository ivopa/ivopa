/* ivopa_radio + ivopa_tv: the functions both stations share, word for word.
   Classic script, loaded before radio_script.js / tv_script.js: they share one global scope,
   so these use the page's globals (decks, sidebar, toast...) at call time. */

function toggleSidebar() {
  sidebar.classList.toggle('collapsed');
  toggleSidebarBtn.setAttribute('aria-expanded', String(!sidebar.classList.contains('collapsed')));
  toggleSidebarBtn.textContent = sidebar.classList.contains('collapsed') ? 'SHOW INFO' : 'HIDE INFO';
}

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

function displayName(track) {
  return track ? track.path.split('/').slice(-2).join('/') : '';
}

function baseTitle(track) {
  return track.name.replace(/\.[^.]+$/, '');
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

function ramp(param, value, seconds) {
  const t = audioCtx.currentTime;
  param.cancelScheduledValues(t);
  param.setValueAtTime(param.value, t);
  param.linearRampToValueAtTime(value, t + seconds);
}

// A track that failed is left out of the shuffle for a while, then gets another chance: a dropped
// connection, a sleeping phone or a busy server must not retire it for the whole session
// (the old permanent list slowly shrank the pool until one track kept repeating).
const BAD_FOR_MS = 120000;
function isBad(i) {
  const t = badTracks.get(i);
  if (t === undefined) return false;
  if (Date.now() - t > BAD_FOR_MS) { badTracks.delete(i); return false; }
  return true;
}

function appendShuffled() {
  let order = playlist.map((_, i) => i).filter(i => !isBad(i));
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

// Mobile data or data saver (where the browser tells): the next item is only buffered near the end of
// the current one, instead of as soon as possible. Crossfades may then wait a moment for the network.
const LOW_DATA = (() => {
  const c = navigator.connection;
  return !!c && (c.saveData || c.type === 'cellular' || /2g|3g/.test(c.effectiveType || ''));
})();

function schedulePrime(delay) {
  clearTimeout(primeTimer);
  primeTimer = setTimeout(() => {
    const el = activeEl();
    if (LOW_DATA && Number.isFinite(el.duration) && el.duration - el.currentTime > 25) { schedulePrime(5000); return; }
    primeNext();
  }, delay);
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

function onTimeUpdate(deck) {
  if (deck !== decks[active] || deck.handedOff || deck.el.paused) return;
  const d = deck.el.duration;
  if (!Number.isFinite(d) || d < CROSSFADE_S * 4) return;
  if (d - deck.el.currentTime <= CROSSFADE_S) advance(false);
}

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
