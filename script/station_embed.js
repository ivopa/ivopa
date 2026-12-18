/* ivopa_tv / ivopa_radio inside the home page (index.html).
   The stations run in a persistent iframe of the home page, so reading news or works never
   stops the stream. This bridge reports the state to the page (play bar) and takes its commands.
   Loaded after tv_script.js / radio_script.js: it uses their globals (classic scripts share them). */
(() => {
  const station = document.body.dataset.station;           // 'tv' | 'radio'
  const other = station === 'tv' ? 'radio' : 'tv';
  const root = document.documentElement;
  const toParent = msg => parent.postMessage({ ivopa: true, ...msg }, location.origin);

  function status() {
    const deck = currentTrack ? decks[active] : null;
    toParent({
      type: 'status', station,
      on: startScreen.style.display === 'none',
      title: metaTitle.textContent,
      paused: deck ? deck.el.paused : true,
      muted: isMuted
    });
  }

  window.addEventListener('message', e => {
    if (e.origin !== location.origin || e.source !== parent || !e.data || !e.data.ivopa) return;
    switch (e.data.cmd) {
      case 'mini': root.classList.add('mini'); break;
      case 'big': root.classList.remove('mini'); break;
      case 'next': if (currentTrack) advance(true); break;
      case 'pause': togglePause(); break;
      case 'mute': toggleMute(); break;
    }
    setTimeout(status, 60);
  });

  // [T] switches station through the page (its menu and play bar follow)
  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
    if (e.code === 'KeyT') {
      e.stopImmediatePropagation();
      toParent({ type: 'switch', to: other });
      return;
    }
    const menu = {
      Digit1: 'radio', Digit2: 'tv', Digit3: 'gallery', Digit4: 'about', Digit5: 'press',
      Numpad1: 'radio', Numpad2: 'tv', Numpad3: 'gallery', Numpad4: 'about', Numpad5: 'press'
    };
    const dest = menu[e.code] || menu[e.key];
    if (dest) {
      e.preventDefault();
      e.stopImmediatePropagation();
      toParent({ type: 'nav', to: dest });
    }
  }, true);

  setInterval(status, 500);
  toParent({ type: 'ready', station });
})();
