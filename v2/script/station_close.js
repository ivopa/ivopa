/* A close cross on the station pages (radio, tv, gallery) when shown inside the home page, like the
   one on the about section: back to the home screen, same as Escape. A playing station docks to the play bar. */
(() => {
  if (window.top === window) return;
  const page = document.querySelector('.station-page');
  if (!page) return;
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'close'; b.setAttribute('aria-label', 'Close (Esc)'); b.textContent = 'close';
  b.addEventListener('click', () => { try { parent.location.hash = ''; } catch (e) {} });
  page.appendChild(b);
})();
