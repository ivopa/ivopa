/*
  [indistinct voices over PA] - home page behaviour.
  Every menu entry is a section under the shared section menu, routed by the URL hash:
  news / works / contact are framed articles of this page; radio / tv / gallery are iframes
  handled by shell_script.js. No hash = the home screen. Escape goes home.
*/
(() => {
  const body = document.body;
  const header = document.getElementById('header');
  const footer = document.getElementById('footer');
  const main = document.getElementById('main');
  const articles = [...main.querySelectorAll(':scope > article')];
  const FRAMED = ['radio', 'tv', 'gallery'];

  const show = el => { el.style.display = ''; };
  const hide = el => { el.style.display = 'none'; };

  function route() {
    const raw = location.hash.slice(1);
    const inner = raw && !articles.some(a => a.id === raw) ? document.getElementById(raw) : null;
    const host = inner && inner.closest('#main > article');  // e.g. #news, #works, #releases: inside #about
    const id = host ? host.id : raw;
    const article = articles.find(a => a.id === id);
    const section = article || FRAMED.includes(id);

    body.classList.toggle('is-article-visible', !!section);
    if (section) hide(header); else show(header); // the footer stays on every page

    // Swap articles: the new one fades in (opacity transition in main.css)
    for (const a of articles) if (a !== article) { a.classList.remove('active'); hide(a); }
    if (article) {
      show(main);
      show(article);
      requestAnimationFrame(() => requestAnimationFrame(() => article.classList.add('active')));
    } else hide(main);
    window.scrollTo(0, 0);
    if (host) requestAnimationFrame(() => inner.scrollIntoView({ block: 'start' }));
    else { if (article) article.scrollTop = 0; requestAnimationFrame(() => window.scrollTo(0, 0)); } // undo the browser's jump to #id

    for (const a of document.querySelectorAll('.station-nav ul a')) {
      if (id && a.getAttribute('href') === '#' + id) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  window.addEventListener('keyup', e => {
    if (e.key === 'Escape' && location.hash) location.hash = '';
  });
  // Close button (one per section): back to the home screen, like Escape
  for (const b of main.querySelectorAll('article .close')) b.addEventListener('click', () => { location.hash = ''; });
  // Footer cube: a tap (touch screens) or Enter opens the links + credits; Escape or a tap elsewhere closes them
  const glyph = footer.querySelector('.footer-glyph');
  // .open: shown by a click; .closed: hidden by a second click, even under the pointer / with focus,
  // until the pointer leaves the footer
  const isShown = () => footer.classList.contains('open') || (!footer.classList.contains('closed') && footer.matches(':hover, :focus-within'));
  const setOpen = on => {
    footer.classList.toggle('open', on);
    footer.classList.toggle('closed', !on);
    glyph.setAttribute('aria-expanded', String(on));
  };
  glyph.addEventListener('click', e => { e.stopPropagation(); setOpen(!isShown()); });
  footer.addEventListener('mouseleave', () => { footer.classList.remove('closed'); if (!footer.classList.contains('open')) glyph.setAttribute('aria-expanded', 'false'); });
  document.addEventListener('click', e => { if (!footer.contains(e.target)) setOpen(false); });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false); });
  // The cube itself: 12 dotted edges, isometric tilt, turning slowly (still when motion is reduced)
  const svg = glyph.querySelector('.cube');
  const V = [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => [x, y, z])));
  const E = []; V.forEach((a, i) => V.forEach((b, k) => { if (k > i && a.filter((v, n) => v !== b[n]).length === 1) E.push([i, k]); }));
  const lines = E.map(() => svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'line')));
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const tilt = -0.6155; // atan(1 / sqrt 2): the isometric view
  let lastSpin = 0;
  function spin(now) {
    if (!still.matches && now - lastSpin < 80) { requestAnimationFrame(spin); return; } // ~12 fps is enough
    lastSpin = now;
    const a = Math.PI / 4 + (still.matches ? 0 : now / 1500);
    const P = V.map(([x, y, z]) => {
      const x1 = x * Math.cos(a) + z * Math.sin(a), z1 = -x * Math.sin(a) + z * Math.cos(a);
      return [x1 * 6.5, (y * Math.cos(tilt) - z1 * Math.sin(tilt)) * 6.5];
    });
    E.forEach(([i, k], n) => { const l = lines[n]; l.setAttribute('x1', P[i][0]); l.setAttribute('y1', P[i][1]); l.setAttribute('x2', P[k][0]); l.setAttribute('y2', P[k][1]); });
    if (!still.matches) requestAnimationFrame(spin);
  }
  requestAnimationFrame(spin);
  /* ---------- Two quiet things ---------- */
  // 1. for whoever opens the console
  console.log('%c[indistinct voices over PA]%c\n\nsource known. self-hosted, hand-drawn, no trackers.\ntry typing the name.', 'font: 600 13px monospace; letter-spacing: 2px', 'font: 12px monospace; color: #888');
  // 2. typing "ivopa" anywhere: the name is announced in its other language for a moment
  const AR = '[أصوات غير واضحة عبر مكبرات الصوت]';
  let typed = '', swapTimer = 0;
  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return;
    typed = (typed + e.key.toLowerCase()).slice(-5);
    if (typed !== 'ivopa') return;
    typed = '';
    if (swapTimer) return; // already showing
    const title = document.querySelector('#header .site-title a');
    const before = title.textContent, docBefore = document.title;
    title.textContent = AR; title.setAttribute('dir', 'rtl'); title.setAttribute('lang', 'ar');
    document.title = AR;
    swapTimer = setTimeout(() => { swapTimer = 0; title.textContent = before; title.removeAttribute('dir'); title.removeAttribute('lang'); document.title = docBefore; }, 4000);
  });
  window.addEventListener('hashchange', route);
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

  hide(main);
  articles.forEach(hide);
  route();
  window.addEventListener('load', () => {
    setTimeout(() => body.classList.remove('is-preload'), 100);
    if (!document.querySelector('#main > article :target')) window.scrollTo(0, 0); // the browser jumps to #works on load
  });
})();
