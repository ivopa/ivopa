/* Two distant eyes (the blinking logo dot, twice, a few pixels apart) that now and then show up
   somewhere on the page, or inside the radio / tv / gallery picture, and fade away.
   Clicking / tapping one just makes it blink out. Nothing is counted or stored. Two timers, no loop. */
(() => {
  const inFrame = window.top !== window;
  // Where they may appear: inside the picture on the station / gallery pages, the window on the home page
  const host = inFrame ? document.getElementById('viz-wrapper') : document.body;
  if (!host) return;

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
})();
