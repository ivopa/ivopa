/* Two distant eyes (the blinking logo dot, twice, a few pixels apart) that now and then show up
   somewhere on the page, or inside the radio / tv / gallery picture, and fade away.
   Catching them (click / tap) adds one to a counter kept in this browser only (localStorage);
   the count appears in the credits once it is above zero. Two timers and a few DOM nodes: no loop. */
(() => {
  const KEY = 'ivopa-eyes';
  const inFrame = window.top !== window;
  // Where they may appear: inside the picture on the station / gallery pages, the window on the home page
  const host = inFrame ? document.getElementById('viz-wrapper') : document.body;
  if (!host) return;

  const count = () => parseInt(localStorage.getItem(KEY) || '0', 10) || 0;

  function show() {
    const page = document.documentElement, body = document.body;
    const busy = document.hidden || page.classList.contains('mini') ||
      (!inFrame && body.classList.contains('is-station-visible')); // a station / the gallery covers the page: its own eyes take over
    if (!busy) {
      const r = host.getBoundingClientRect();
      const w = inFrame ? r.width : innerWidth, h = inFrame ? r.height : innerHeight;
      const eyes = document.createElement('div');
      eyes.className = 'ivopa-eyes';
      eyes.setAttribute('aria-hidden', 'true');
      eyes.innerHTML = '<img src="style/blink.gif" alt=""><img src="style/blink.gif" alt="">';
      eyes.style.left = Math.round(24 + Math.random() * Math.max(0, w - 72)) + 'px';
      eyes.style.top = Math.round(24 + Math.random() * Math.max(0, h - 96)) + 'px';
      eyes.addEventListener('click', e => {
        e.stopPropagation(); // never a "next track" / "next photo" tap
        localStorage.setItem(KEY, String(count() + 1));
        window.dispatchEvent(new Event('ivopa-eyes')); // same page: refresh the count
        eyes.classList.add('caught');
        setTimeout(() => eyes.remove(), 400);
      });
      host.appendChild(eyes);
      requestAnimationFrame(() => eyes.classList.add('on'));
      setTimeout(() => { eyes.classList.remove('on'); setTimeout(() => eyes.remove(), 900); }, 3500);
    }
    setTimeout(show, 60000 + Math.random() * 120000); // every 1 to 3 minutes
  }
  setTimeout(show, 25000 + Math.random() * 60000);

  // Home page: the count, in the credits
  if (!inFrame) {
    const credits = document.querySelector('#footer .credits');
    const line = document.createElement('span');
    line.className = 'eyes-count';
    const render = () => { const n = count(); line.textContent = n ? ' · eyes met: ' + n : ''; };
    if (credits) { credits.appendChild(line); render(); }
    window.addEventListener('storage', e => { if (e.key === KEY) render(); }); // caught inside a station frame
    window.addEventListener('ivopa-eyes', render);
  }
})();
