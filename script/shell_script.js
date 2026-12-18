/*
  [indistinct voices over PA] - stations inside the home page.
  #tv / #radio open the station full view; any other menu entry docks the running station
  into the play bar, so the stream is never interrupted. One station at a time, in one iframe
  that is never moved in the DOM (moving an iframe reloads it): only its geometry changes.
*/
(() => {
  const STATIONS = { tv: { src: 'tv.html?v=24', name: 'ivopa_tv' }, radio: { src: 'radio.html?v=25', name: 'ivopa_radio' } };
  // Framed pages without sound: shown under the menu, removed when left (never docked in the play bar;
  // a running station stays in the bar above them)
  const PAGES = { gallery: { src: 'gallery.html?v=21', name: 'ivopa_gallery' } };
  let page = null, pageId = null;
  const $ = id => document.getElementById(id);
  const body = document.body;
  const bar = $('playbar');
  const pbStation = $('pb-station'), pbTitle = $('pb-title');
  const pbPause = $('pb-pause'), pbNext = $('pb-next'), pbMute = $('pb-mute');
  const pageSub = $('page-subtitle');
  let frame = null, current = null, status = {}, ready = false;

  // Subtitles: sourced from subtitles.md at the repo root.
  // Format:
  //   time: 10          (seconds each line is shown; header, before sections)
  //   #radio
  //   first line
  //   second line       (optional: cycles after `time`s + 100ms gap)
  let subTime = 10;
  let subtitles = {};
  let subtitlesReady = false;

  function parseSubtitles(md) {
    const out = {};
    let time = subTime;
    let section = null;
    for (const raw of md.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const tm = line.match(/^time\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*s?$/i);
      if (tm) { time = parseFloat(tm[1]); continue; }
      const hm = line.match(/^#\s*([a-z0-9_-]+)\s*$/i);
      if (hm) { section = hm[1].toLowerCase(); if (!out[section]) out[section] = []; continue; }
      if (section) out[section].push(line);
    }
    return { time, sections: out };
  }

  async function loadSubtitles(showFor, opts = {}) {
    const token = ++loadSubtitles._token;
    let nextTime = subTime;
    let nextSubs = subtitles;
    let changed = false;
    try {
      let text = null;
      let used = '';
      // Support both names (user may edit either); .md preferred.
      for (const name of ['subtitles.md', 'subtitles.txt']) {
        const url = new URL(name, location.href);
        url.searchParams.set('_', String(Date.now()));
        const res = await fetch(url.toString(), { cache: 'no-store' });
        if (res.ok) { text = await res.text(); used = name; break; }
      }
      if (text == null) throw new Error('subtitles.md/subtitles.txt not found (HTTP 404)');
      const parsed = parseSubtitles(text);
      if (token !== loadSubtitles._token) return;
      nextTime = parsed.time;
      nextSubs = parsed.sections;
      changed = JSON.stringify({ t: nextTime, s: nextSubs }) !== JSON.stringify({ t: subTime, s: subtitles });
      subTime = nextTime;
      subtitles = nextSubs;
      if (changed) console.info('[subtitles] updated from ' + used, Object.keys(subtitles), 'time=' + subTime + 's');
    } catch (err) {
      if (token !== loadSubtitles._token) return;
      console.warn('[subtitles] could not load subtitles.md/subtitles.txt, using fallback:', err);
      nextSubs = {
        index: ['a radio, a tv, a gallery, and other things'],
        radio: ['a continuous audio stream'],
        tv: ['a continuous video stream'],
        gallery: ['photographs']
      };
      changed = JSON.stringify(nextSubs) !== JSON.stringify(subtitles);
      subtitles = nextSubs;
      subTime = 10;
    }
    const id = (showFor || location.hash.slice(1) || 'index').toLowerCase();
    subtitlesReady = true;
    if (changed || !opts.quiet || loadSubtitles._lastId !== id) {
      loadSubtitles._lastId = id;
      showSubtitle(id);
    }
  }
  loadSubtitles._token = 0;
  loadSubtitles._lastId = '';

  function clearSubtitleTimers() {
    clearTimeout(showSubtitle._delay);
    clearTimeout(showSubtitle._hide);
    clearTimeout(showSubtitle._gap);
  }

  function showSubtitle(id) {
    if (!pageSub) return;
    const key = (id || 'index').toLowerCase();
    const lines = subtitles[key] || [];
    clearSubtitleTimers();
    pageSub.classList.remove('show');
    pageSub.textContent = '';
    if (!lines.length) return;

    let i = 0;
    const showLine = () => {
      pageSub.textContent = lines[i];
      pageSub.classList.add('show');
      showSubtitle._hide = setTimeout(() => {
        pageSub.classList.remove('show');
        i += 1;
        if (i < lines.length) {
          // quick 100ms lapse between lines
          showSubtitle._gap = setTimeout(showLine, 100);
        } else {
          pageSub.textContent = '';
        }
      }, Math.max(0, subTime * 1000));
    };

    // appears one second after load/navigation
    showSubtitle._delay = setTimeout(showLine, 1000);
  }

  const big = () => !!current && location.hash.slice(1) === current;
  const send = cmd => { if (frame && ready) frame.contentWindow.postMessage({ ivopa: true, cmd }, location.origin); };

  function load(id) {
    if (frame && current === id) return;
    unload();
    frame = document.createElement('iframe');
    frame.id = 'station-frame';
    frame.title = STATIONS[id].name;
    frame.allow = 'autoplay; fullscreen';
    frame.setAttribute('allowfullscreen', '');
    frame.src = STATIONS[id].src;
    current = id;
    body.appendChild(frame);
  }

  function unload() {
    if (frame) frame.remove();
    frame = null; current = null; status = {}; ready = false;
  }

  function showPage(id) {
    if (pageId === id) return;
    if (page) page.remove();
    page = null; pageId = null;
    if (!PAGES[id]) return;
    page = document.createElement('iframe');
    page.id = 'page-frame';
    page.title = PAGES[id].name;
    page.allow = 'fullscreen; accelerometer; gyroscope'; // tilt for the gallery's depth / parallax on phones
    page.setAttribute('allowfullscreen', '');
    page.src = PAGES[id].src;
    pageId = id;
    body.appendChild(page);
    page.focus();
  }

  function route() {
    const id = location.hash.slice(1);
    showPage(id);
    body.classList.toggle('is-station-visible', !!(STATIONS[id] || PAGES[id]));
    loadSubtitles(id || 'index');
    if (STATIONS[id]) {
      load(id);
      frame.className = 'big';
      send('big');
      frame.focus();
    } else {
      if (frame && !status.on) unload(); // never powered on: nothing to keep
      else if (frame) {
        frame.className = 'mini';
        send('mini');
        frame.blur();
        if (!page) window.focus(); // page keys stay with the page
      }
    }
    update();
  }

  function update() {
    // The play bar shows on every page (gallery included) while radio or tv runs. Only the stations
    // dock into it: the gallery has no sound and is simply removed when left.
    const docked = !!frame && status.on && !big();
    bar.hidden = !docked;
    body.classList.toggle('has-playbar', docked);
    for (const a of document.querySelectorAll('a[href="#tv"], a[href="#radio"]')) {
      const id = a.getAttribute('href').slice(1);
      a.classList.toggle('is-on', !!frame && current === id && !!status.on);
    }
    if (!frame) return;
    pbStation.textContent = STATIONS[current].name;
    pbTitle.textContent = status.title || '-';
    pbPause.textContent = status.paused ? 'play' : 'pause';
    pbMute.textContent = status.muted ? 'unmute' : 'mute';
  }

  window.addEventListener('message', e => {
    if (e.origin !== location.origin) return;
    const fromStation = frame && e.source === frame.contentWindow;
    const fromPage = page && e.source === page.contentWindow;
    if (!fromStation && !fromPage) return;
    const d = e.data;
    if (!d || !d.ivopa) return;
    if (fromStation) {
      if (d.type === 'ready') { ready = true; send(big() ? 'big' : 'mini'); }
      else if (d.type === 'status') { status = d; update(); }
      else if (d.type === 'switch') location.hash = d.to;
    }
    if (d.type === 'nav') location.hash = d.to ? '#' + d.to : '';
  });

  // Play bar (its clicks must not close an open article)
  bar.addEventListener('click', e => e.stopPropagation());
  $('pb-screen').addEventListener('click', () => { location.hash = current; });
  pbPause.addEventListener('click', () => send('pause'));
  pbNext.addEventListener('click', () => send('next'));
  pbMute.addEventListener('click', () => send('mute'));
  $('pb-off').addEventListener('click', () => { unload(); update(); });

  // Global keys: 1-4 menu sections (radio/tv/gallery/about), 5 press.
  // Also supports common IR/USB remote keys (media keys, browser back).
  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;

    const menu = {
      Digit1: '#radio', Digit2: '#tv', Digit3: '#gallery', Digit4: '#about', Digit5: '#press',
      Numpad1: '#radio', Numpad2: '#tv', Numpad3: '#gallery', Numpad4: '#about', Numpad5: '#press'
    };
    const dest = menu[e.code] || menu[e.key];
    if (dest) { e.preventDefault(); location.hash = dest; return; }

    // Remote-friendly navigation
    if (e.code === 'BrowserHome' || e.code === 'GoHome') { e.preventDefault(); location.hash = ''; return; }
    if (e.code === 'BrowserBack') { e.preventDefault(); history.back(); return; }

    // Docked-station media controls (also work with many USB/IR remotes)
    if (!frame || big()) return;
    const cmd = {
      KeyP: 'pause', KeyM: 'mute', KeyN: 'next',
      MediaPlayPause: 'pause', MediaTrackNext: 'next', MediaStop: 'pause', AudioVolumeMute: 'mute'
    }[e.code] || { p: 'pause', m: 'mute', n: 'next' }[(e.key || '').toLowerCase()];
    if (cmd) { e.preventDefault(); send(cmd); }
  });

  // Reload subtitles when clicking a menu item (even same section) so edits show up immediately.
  document.addEventListener('click', e => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const id = (a.getAttribute('href') || '').slice(1) || 'index';
    loadSubtitles(id || 'index', { force: true });
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('focus', () => { loadSubtitles(location.hash.slice(1) || 'index', { quiet: true }); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadSubtitles(location.hash.slice(1) || 'index', { quiet: true }); });
  window.addEventListener('pageshow', () => { loadSubtitles(location.hash.slice(1) || 'index', { quiet: true }); });
  // Poll while visible so edits to subtitles.md appear without restarting the current display.
  setInterval(() => { if (!document.hidden) loadSubtitles(location.hash.slice(1) || 'index', { quiet: true }); }, 2000);
  route();
})();
