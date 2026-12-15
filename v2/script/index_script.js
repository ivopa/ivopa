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
    const id = location.hash.slice(1);
    const article = articles.find(a => a.id === id);
    const section = article || FRAMED.includes(id);

    body.classList.toggle('is-article-visible', !!section);
    if (section) { hide(header); hide(footer); } else { show(header); show(footer); }

    // Swap articles: the new one fades in (opacity transition in main.css)
    for (const a of articles) if (a !== article) { a.classList.remove('active'); hide(a); }
    if (article) {
      show(main);
      show(article);
      requestAnimationFrame(() => requestAnimationFrame(() => article.classList.add('active')));
    } else hide(main);
    window.scrollTo(0, 0);

    for (const a of document.querySelectorAll('.station-nav ul a')) {
      if (id && a.getAttribute('href') === '#' + id) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  window.addEventListener('keyup', e => {
    if (e.key === 'Escape' && location.hash) location.hash = '';
  });
  window.addEventListener('hashchange', route);
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

  hide(main);
  articles.forEach(hide);
  route();
  window.addEventListener('load', () => setTimeout(() => body.classList.remove('is-preload'), 100));
})();
