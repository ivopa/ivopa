/*
  #about is written in markdown (about.md) and rendered here with a tiny, safe renderer.
  Source of truth: the Nextcloud share below. A copy lives next to the site (about.md) and is
  used until the share answers (the share sends no CORS header, so it only answers on n3xt.unlog.ca).
  Conventions:  # title | ## section | ### list label | > aside | - list | ![alt](src "title") image
  Link titles:  "button" | "chip" | "logo:path/to.png" | "icon:instagram" / "icon:mastodon"
*/
(function () {
  // Each container: <div data-md="NEXTCLOUD_TOKEN" data-local="about.md"> (id used for the cache key)
  const BASE = 'https://n3xt.unlog.ca/public.php/dav/files/';

  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const slug = s => s.toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
  const safe = u => /^(https?:|mailto:|#|[^:]*$)/i.test(u.trim()) ? u.trim() : '#';

  function inline(t) {
    const out = [];
    const re = /\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;
    let last = 0, m;
    const plain = s => esc(s.replace(/\\([\\\[\]*_])/g, '$1'))
      .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => '<strong>' + (a || b) + '</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>');
    while ((m = re.exec(t))) {
      out.push(plain(t.slice(last, m.index)));
      const text = m[1], href = safe(m[2]), title = m[3] || '';
      const ext = /^https?:/i.test(href);
      const rel = [];
      let cls = '', inner = plain(text), aria = '';
      if (title === 'button') cls = 'button primary';
      else if (title === 'chip') cls = 'social-text';
      else if (/^logo:\S+$/.test(title)) {       // a link shown as a (self-hosted) logo; the text is its alt
        cls = 'social-logo';
        inner = '<img src="' + esc(safe(title.slice(5))) + '" alt="' + esc(text) + '" height="22" decoding="async">';
      }
      else if (/^icon:[a-z-]+$/.test(title)) {
        const name = title.slice(5);
        cls = 'icon brands fa-' + name;
        inner = '<span class="label">' + inner + '</span>';
        aria = ' aria-label="' + esc(text) + '"';
        if (name === 'mastodon') rel.push('me');
      }
      if (ext) rel.push('noopener', 'noreferrer');
      out.push('<a href="' + esc(href) + '"' + (cls ? ' class="' + cls + '"' : '') +
        (title && !cls ? ' title="' + esc(title) + '"' : (cls ? ' title="' + esc(text) + '"' : '')) +
        aria + (ext ? ' target="_blank"' : '') + (rel.length ? ' rel="' + rel.join(' ') + '"' : '') + '>' + inner + '</a>');
      last = re.lastIndex;
    }
    out.push(plain(t.slice(last)));
    return out.join('');
  }

  function render(md, pre) {
    const lines = md.replace(/\r/g, '').split('\n');
    const used = {};
    const id = s => { let b = pre + (slug(s) || 'x'), n = b, i = 2; while (used[n]) n = b + '-' + i++; used[n] = 1; return n; };
    let html = '', i = 0, open = false;
    const closeSec = () => { if (open) { html += '</section>'; open = false; } };
    while (i < lines.length) {
      const l = lines[i];
      let m;
      if (!l.trim()) { i++; continue; }
      if ((m = /^# (.+)/.exec(l))) { html += '<h2 class="major">' + inline(m[1]) + '</h2>'; i++; }
      else if ((m = /^## (.+)/.exec(l))) {
        closeSec();
        const sid = id(m[1]);
        html += '<hr /><section id="' + sid + '" aria-labelledby="' + sid + '-title"><h3 id="' + sid + '-title" class="list-title">' + inline(m[1]) + '</h3>';
        open = true; i++;
      }
      else if ((m = /^### (.+)/.exec(l))) { html += '<h4 class="list-label" id="' + id(m[1]) + '">' + inline(m[1]) + '</h4>'; i++; }
      else if (/^---+\s*$/.test(l)) { html += '<hr />'; i++; }
      else if ((m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/.exec(l))) {
        html += '<span class="image main"><img src="' + esc(safe(m[2])) + '" alt="' + esc(m[1]) + '"' + (m[3] ? ' title="' + esc(m[3]) + '"' : '') + ' width="960" height="320" loading="lazy" decoding="async"></span>';
        i++;
      }
      else if (/^> /.test(l)) {
        const q = []; while (i < lines.length && /^> /.test(lines[i])) q.push(lines[i++].slice(2));
        html += '<p class="aside-note">' + inline(q.join(' ')) + '</p>';
      }
      else if (/^- /.test(l)) {
        const it = []; while (i < lines.length && /^- /.test(lines[i])) it.push(lines[i++].slice(2));
        const social = it.some(x => /\("?[^)]*"(chip|icon:[a-z-]+|logo:\S+)"\)/.test(x));
        html += '<ul' + (social ? ' class="social-links"' : '') + '>' + it.map(x => '<li>' + inline(x) + '</li>').join('') + '</ul>';
      }
      else {
        const p = []; while (i < lines.length && lines[i].trim() && !/^(#|> |- |---|!\[)/.test(lines[i])) p.push(lines[i++].trim());
        const t = p.join(' ');
        html += /^\[[^\]]*\]\([^)]*"button"\)$/.test(t) ? inline(t) : '<p>' + inline(t) + '</p>';
      }
    }
    closeSec();
    return html;
  }

  function load(box) {
  const REMOTE = BASE + box.dataset.md, LOCAL = box.dataset.local, KEY = 'ivopa-md-' + box.id;
  let shown = null;
  function show(md) {
    if (md === shown || !/^# .+/m.test(md)) return false;   // ignore placeholders / errors
    shown = md;
    box.innerHTML = render(md, box.id === 'about-content' ? '' : box.id.replace('-content', '') + '-');   // ids stay unique across pages
    box.removeAttribute('aria-busy');
    window.dispatchEvent(new Event('about-rendered'));
    return true;
  }

  let cached = null;
  try { cached = localStorage.getItem(KEY); } catch (e) {}
  if (cached) show(cached);
  else box.setAttribute('aria-busy', 'true');

  const get = url => fetch(url, { cache: 'no-cache' }).then(r => { if (!r.ok) throw 0; return r.text(); });
  let remoteOk = false;
  get(REMOTE).then(t => {
    if (show(t)) { remoteOk = true; try { localStorage.setItem(KEY, t); } catch (e) {} }
  }).catch(() => {}).then(() => {
    if (!remoteOk && !shown) return get(LOCAL).then(show).catch(() => { box.textContent = 'no carrier'; });
  });
  if (!cached) get(LOCAL).then(t => { if (!remoteOk) show(t); }).catch(() => {});
  }
  document.querySelectorAll('[data-md]').forEach(load);
})();
