/*
  [indistinct voices over PA] - stations inside the home page.
  #tv / #radio open the station full view; any other menu entry docks the running station
  into the play bar, so the stream is never interrupted. One station at a time, in one iframe
  that is never moved in the DOM (moving an iframe reloads it): only its geometry changes.
*/
(() => {
  const STATIONS = { tv: { src: 'tv.html?v=19', name: 'ivopa_tv' }, radio: { src: 'radio.html?v=19', name: 'ivopa_radio' } };
  // Framed pages without sound: shown under the menu, removed when left (never docked in the play bar;
  // a running station stays in the bar above them)
  const PAGES = { gallery: { src: 'gallery.html?v=18', name: 'ivopa_gallery' } };
  let page = null, pageId = null;
  const $ = id => document.getElementById(id);
  const body = document.body;
  const bar = $('playbar');
  const pbStation = $('pb-station'), pbTitle = $('pb-title');
  const pbPause = $('pb-pause'), pbNext = $('pb-next'), pbMute = $('pb-mute');
  let frame = null, current = null, status = {}, ready = false;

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
    if (e.origin !== location.origin || !frame || e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || !d.ivopa) return;
    if (d.type === 'ready') { ready = true; send(big() ? 'big' : 'mini'); }
    else if (d.type === 'status') { status = d; update(); }
    else if (d.type === 'switch') location.hash = d.to;
  });

  // Play bar (its clicks must not close an open article)
  bar.addEventListener('click', e => e.stopPropagation());
  $('pb-screen').addEventListener('click', () => { location.hash = current; });
  pbPause.addEventListener('click', () => send('pause'));
  pbNext.addEventListener('click', () => send('next'));
  pbMute.addEventListener('click', () => send('mute'));
  $('pb-off').addEventListener('click', () => { unload(); update(); });

  // Page keys while docked: [P] pause, [M] mute, [N] next
  window.addEventListener('keydown', e => {
    if (!frame || big() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const cmd = { KeyP: 'pause', KeyM: 'mute', KeyN: 'next' }[e.code];
    if (cmd) { e.preventDefault(); send(cmd); }
  });

  window.addEventListener('hashchange', route);
  route();
})();
