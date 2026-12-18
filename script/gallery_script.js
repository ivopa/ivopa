/* ivopa_gallery - photos from a public Nextcloud share, shown full frame with their metadata.
   The photo is never an <img> on the page: it is fetched, decoded and drawn on a WebGL canvas.
   Treatments: photo; depth (grey depth map from Depth Anything V2, the focal plane follows the
   mouse). Photos change like the tv changes channel. [Space] picks a random photo; the next
   three photos are previewed at the bottom of the frame (Nextcloud thumbnails, drawn on canvas). */

/* ---------- Configuration ---------- */

const SHARE_URL = 'https://n3xt.unlog.ca/index.php/s/sjKgTFYdWXjfxDd';
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif'];
const SLIDE_MS = 12000;       // slideshow interval
const FADE_S = 1.5;           // crossfade of the slideshow (same as the tv)
const SKIP_FADE_S = 0.4;      // crossfade when a photo is chosen
const UPNEXT = 3;             // photos previewed at the bottom of the frame
// Phones (touch) or mobile data / data saver: load scaled previews instead of the full-size originals
const LIGHT = matchMedia('(pointer: coarse)').matches ||
  !!(navigator.connection && (navigator.connection.saveData || navigator.connection.type === 'cellular'));
const LIGHT_PX = 1600;
const MAX_TEX = 4096;         // photo texture size cap (full resolution up to this)
// Depth: a depth map stored next to a photo (photo.jpg -> photo.depth.png) is used as is;
// otherwise it is estimated in the browser (model downloaded once on first use, then cached).
const DEPTH_MODEL = 'onnx-community/depth-anything-v2-small';
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const DEPTH_INPUT = 1024;     // longest side of the picture given to the model

/* ---------- DOM ---------- */

const $ = id => document.getElementById(id);
const container = $('gallery-container');
const wrapper = $('viz-wrapper');
const canvas = $('viz');
const statusBox = $('start-screen');
const statusMsg = $('status-msg');
const sidebar = $('sidebar');
const toggleBtn = $('toggle-sidebar');
const prevBtn = $('prev-btn'), nextBtn = $('next-btn'), pauseBtn = $('pause-btn'), randomBtn = $('random-btn');
const upnext = $('upnext');
const modeBtns = [...document.querySelectorAll('[data-mode]')];
const meta = {
  count: $('meta-count'), name: $('meta-name'), location: $('meta-location'), date: $('meta-date'),
  tags: $('meta-tags'), type: $('meta-type'), description: $('meta-description')
};

/* ---------- No saving: no context menu, no drag ---------- */

for (const ev of ['contextmenu', 'dragstart', 'selectstart']) {
  wrapper.addEventListener(ev, e => e.preventDefault());
}

/* ---------- Nextcloud listing (recursive PROPFIND, with photo metadata when the server has it) ---------- */

const PROPS = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:prop>
<d:resourcetype/><d:getcontenttype/><d:getcontentlength/><d:getlastmodified/><oc:tags/><nc:system-tags/>
<nc:metadata-photos-original_date_time/><nc:metadata-photos-gps/><nc:metadata-photos-place/></d:prop></d:propfind>`;

async function listShare(shareUrl) {
  const url = new URL(shareUrl);
  const [base, tokenPart] = url.pathname.split('/s/');
  const token = tokenPart.replace(/\/+$/, '');
  const root = url.origin + base.replace(/\/index\.php$/, '');
  const webdav = root + '/public.php/webdav/';
  const dav = root + '/public.php/dav/files/' + encodeURIComponent(token) + '/';
  const auth = 'Basic ' + btoa(token + ':');
  const enc = segs => segs.map(encodeURIComponent).join('/');
  const found = [];
  const depthMaps = {};
  const queue = [[]];

  while (queue.length) {
    const segs = queue.shift();
    const res = await fetch(webdav + (segs.length ? enc(segs) + '/' : ''), {
      method: 'PROPFIND',
      headers: { Authorization: auth, Depth: '1', 'Content-Type': 'application/xml' },
      body: PROPS
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' while listing the share');
    const xml = new DOMParser().parseFromString(await res.text(), 'text/xml');
    for (const r of xml.getElementsByTagNameNS('DAV:', 'response')) {
      const href = r.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent || '';
      const path = new URL(href, webdav).pathname;
      const rel = path.slice(path.indexOf('/public.php/webdav/') + 19).split('/').filter(Boolean).map(decodeURIComponent);
      if (rel.join('/') === segs.join('/')) continue;
      if (r.getElementsByTagNameNS('DAV:', 'collection').length) { if (rel.length < 8) queue.push(rel); continue; }
      const name = rel[rel.length - 1];
      const dm = name.match(/^(.*)\.depth\.(png|jpe?g|webp)$/i);
      if (dm) { depthMaps[rel.slice(0, -1).concat(dm[1]).join('/').toLowerCase()] = dav + enc(rel); continue; }
      if (!IMAGE_EXTS.some(x => name.toLowerCase().endsWith(x))) continue;
      const prop = (ns, n) => r.getElementsByTagNameNS(ns, n)[0];
      const text = (ns, n) => (prop(ns, n)?.textContent || '').trim();
      const kids = (ns, n) => [...(prop(ns, n)?.children || [])].map(c => c.textContent.trim()).filter(Boolean);
      const gpsEl = prop('http://nextcloud.org/ns', 'metadata-photos-gps');
      const gpsVal = k => parseFloat(gpsEl?.getElementsByTagName(k)[0]?.textContent);
      found.push({
        name,
        preview: root + '/index.php/apps/files_sharing/publicpreview/' + encodeURIComponent(token) + '?file=' + encodeURIComponent('/' + rel.join('/')) + '&x=320&y=320&a=1',
        folder: rel.slice(0, -1).join('/'),
        url: dav + enc(rel),
        mime: text('DAV:', 'getcontenttype'),
        size: parseInt(text('DAV:', 'getcontentlength'), 10) || 0,
        modified: text('DAV:', 'getlastmodified'),
        nc: {
          tags: [...kids('http://owncloud.org/ns', 'tags'), ...kids('http://nextcloud.org/ns', 'system-tags')],
          date: parseInt(text('http://nextcloud.org/ns', 'metadata-photos-original_date_time'), 10) || 0,
          place: text('http://nextcloud.org/ns', 'metadata-photos-place'),
          gps: isFinite(gpsVal('latitude')) ? { lat: gpsVal('latitude'), lon: gpsVal('longitude') } : null
        }
      });
    }
  }
  for (const f of found) f.depthUrl = depthMaps[(f.folder ? f.folder + '/' : '') + f.name.replace(/\.[^.]+$/, '').toLowerCase()];
  return found.sort((a, b) => (a.folder + '/' + a.name).localeCompare(b.folder + '/' + b.name, undefined, { numeric: true }));
}

/* ---------- Embedded metadata: EXIF, IPTC, XMP ---------- */

const ascii = (u8, s, n) => String.fromCharCode(...u8.subarray(s, s + n));
const utf8 = b => new TextDecoder().decode(b).replace(/\0+$/, '').trim();

function parseMeta(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf), m = { exif: {}, iptc: {}, xmp: {} };
  try {
    if (u8[0] === 0xFF && u8[1] === 0xD8) {
      let o = 2;
      while (o + 4 < u8.length && u8[o] === 0xFF) {
        const mk = u8[o + 1];
        if (mk === 0xDA || mk === 0xD9) break;
        const len = dv.getUint16(o + 2);
        if (mk === 0xE1 && ascii(u8, o + 4, 6) === 'Exif\0\0') parseExif(dv, o + 10, m.exif);
        else if (mk === 0xED) parseIptc(u8, dv, o + 4, o + 2 + len, m.iptc);
        o += 2 + len;
      }
    }
  } catch (e) { /* damaged metadata: keep what was read */ }
  try {
    const dec = new TextDecoder();
    for (const part of [u8.subarray(0, 393216), u8.subarray(Math.max(0, u8.length - 131072))]) {
      const t = dec.decode(part), a = t.indexOf('<x:xmpmeta'), b = t.indexOf('</x:xmpmeta>');
      if (a >= 0 && b > a) { parseXmp(t.slice(a, b + 12), m.xmp); break; }
    }
  } catch (e) { /* no readable XMP */ }
  return m;
}

function parseExif(dv, tiff, out) {
  const le = dv.getUint16(tiff) === 0x4949;
  const g16 = o => dv.getUint16(o, le), g32 = o => dv.getUint32(o, le);
  const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  function value(type, count, vo) {
    const size = (SIZE[type] || 1) * count;
    const p = size > 4 ? tiff + g32(vo) : vo;
    if (p + size > dv.byteLength) return null;
    if (type === 2) return utf8(new Uint8Array(dv.buffer, p, count));
    if (type === 1 || type === 7) return new Uint8Array(dv.buffer, p, count);
    const v = [];
    for (let i = 0; i < count; i++) {
      if (type === 3) v.push(g16(p + i * 2));
      else if (type === 4 || type === 9) v.push(type === 4 ? g32(p + i * 4) : dv.getInt32(p + i * 4, le));
      else if (type === 5 || type === 10) v.push(g32(p + i * 8) / (g32(p + i * 8 + 4) || 1));
    }
    return v;
  }
  function ifd(off) {
    const tags = {};
    const at = tiff + off;
    if (!off || at + 2 > dv.byteLength) return tags;
    const n = g16(at);
    for (let i = 0; i < n; i++) {
      const e = at + 2 + i * 12;
      if (e + 12 > dv.byteLength) break;
      tags[g16(e)] = value(g16(e + 2), g32(e + 4), e + 8);
    }
    return tags;
  }
  const xp = b => b instanceof Uint8Array ? new TextDecoder('utf-16le').decode(b).replace(/\0+$/, '').trim() : '';
  const t0 = ifd(g32(tiff + 4));
  const ex = t0[0x8769] ? ifd(t0[0x8769][0]) : {};
  const gps = t0[0x8825] ? ifd(t0[0x8825][0]) : {};
  out.description = (typeof t0[0x010E] === 'string' && t0[0x010E]) || xp(t0[0x9C9C]) || xp(t0[0x9C9B]);
  out.camera = [t0[0x010F], t0[0x0110]].filter(s => typeof s === 'string' && s).join(' ');
  out.date = ex[0x9003] || t0[0x0132] || '';
  out.tags = xp(t0[0x9C9E]).split(/[;,]/).map(s => s.trim()).filter(Boolean);
  if (gps[2] && gps[4]) {
    const deg = v => v[0] + v[1] / 60 + v[2] / 3600;
    out.gps = { lat: deg(gps[2]) * (gps[1] === 'S' ? -1 : 1), lon: deg(gps[4]) * (gps[3] === 'W' ? -1 : 1) };
  }
}

function parseIptc(u8, dv, s, end, out) {
  if (ascii(u8, s, 13) !== 'Photoshop 3.0') return;
  let o = s + 14;
  while (o + 12 < end && ascii(u8, o, 4) === '8BIM') {
    const id = dv.getUint16(o + 4);
    const nameLen = u8[o + 6];
    o += 6 + ((nameLen + 2) & ~1);
    const size = dv.getUint32(o);
    o += 4;
    if (id === 0x0404) {
      let p = o;
      while (p + 5 <= o + size && u8[p] === 0x1C) {
        const rec = u8[p + 1], ds = u8[p + 2], len = dv.getUint16(p + 3);
        const v = utf8(u8.subarray(p + 5, p + 5 + len));
        if (rec === 2) {
          if (ds === 25) (out.tags = out.tags || []).push(v);
          else if (ds === 120) out.description = v;
          else if (ds === 92) out.sublocation = v;
          else if (ds === 90) out.city = v;
          else if (ds === 95) out.state = v;
          else if (ds === 101) out.country = v;
          else if (ds === 55 && /^\d{8}$/.test(v)) out.date = v.slice(0, 4) + ':' + v.slice(4, 6) + ':' + v.slice(6);
        }
        p += 5 + len;
      }
    }
    o += (size + 1) & ~1;
  }
}

function parseXmp(str, out) {
  const doc = new DOMParser().parseFromString(str, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return;
  const f = {};
  const put = (k, v) => { v = (v || '').trim(); if (v) (f[k] = f[k] || []).push(v); };
  for (const el of doc.getElementsByTagName('*')) {
    if (el.localName === 'Description') {
      for (const a of el.attributes) if (a.prefix !== 'xmlns' && a.name !== 'xmlns' && a.localName !== 'about') put(a.localName, a.value);
    }
    const list = [...el.children].find(c => ['Alt', 'Bag', 'Seq'].includes(c.localName));
    if (list) for (const li of list.children) put(el.localName, li.textContent);
    else if (!el.children.length && el.localName !== 'li') put(el.localName, el.textContent);
  }
  const one = (...ks) => { for (const k of ks) if (f[k]) return f[k][0]; return ''; };
  out.description = one('description', 'Headline', 'title');
  out.tags = [...(f.subject || []), ...(f.TagsList || []).map(t => t.split('/').pop()), ...(f.hierarchicalSubject || []).map(t => t.split('|').pop())];
  out.sublocation = one('Location', 'Sublocation');
  out.city = one('City');
  out.state = one('State', 'ProvinceState');
  out.country = one('Country', 'CountryName');
  out.date = one('DateTimeOriginal', 'DateCreated', 'CreateDate');
}

/* ---------- Sidebar text ---------- */

const uniq = a => [...new Set(a.filter(s => s != null).map(s => String(s).trim()).filter(Boolean))];
const firstOf = (...v) => v.find(s => s && String(s).trim()) || '';

function fmtDate(v) {
  if (!v) return '';
  if (typeof v === 'number') v = new Date(v * 1000).toISOString();
  const m = String(v).match(/^(\d{4})[:-](\d{2})[:-](\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3] + (m[4] ? ' ' + m[4] + ':' + m[5] : '');
  const d = new Date(v);
  return isNaN(d) ? String(v) : d.toISOString().slice(0, 16).replace('T', ' ');
}

function fmtGps(g) {
  if (!g || !isFinite(g.lat) || !isFinite(g.lon)) return '';
  return Math.abs(g.lat).toFixed(4) + '° ' + (g.lat < 0 ? 's' : 'n') + ', ' + Math.abs(g.lon).toFixed(4) + '° ' + (g.lon < 0 ? 'w' : 'e');
}

function describe(p) {
  const { file, info } = p, x = info.xmp, i = info.iptc, e = info.exif;
  const place = o => uniq([o.sublocation, o.city, o.state, o.country]).join(', ');
  const mime = file.mime || 'image/' + file.name.split('.').pop().toLowerCase().replace('jpg', 'jpeg');
  const size = file.size ? (file.size / 1048576).toFixed(1) + ' mb' : '';
  return {
    name: file.name,
    location: firstOf(place(x), place(i), file.nc.place, fmtGps(e.gps || file.nc.gps)),
    date: firstOf(fmtDate(e.date), fmtDate(x.date), fmtDate(i.date), fmtDate(file.nc.date), fmtDate(file.modified)),
    tags: uniq([...(x.tags || []), ...(i.tags || []), ...(e.tags || []), ...file.nc.tags]).join(', '),
    type: uniq([mime, p.w + '×' + p.h, size, e.camera]).join(' · '),
    description: firstOf(x.description, i.description, e.description)
  };
}

function showMeta(p) {
  const d = describe(p);
  for (const k of Object.keys(d)) meta[k].textContent = d[k] || '-';
  meta.count.textContent = (index + 1) + ' / ' + files.length;
}

/* ---------- WebGL2 ---------- */

const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false });

const QUAD_VS = `#version 300 es
in vec2 aP; out vec2 vS;
void main() { vS = aP * .5 + .5; gl_Position = vec4(aP, 0., 1.); }`;

// Shared header. Textures are stored top row first: tex() flips v.
// uA / uB: outgoing and incoming photo, uMix: crossfade, uDA / uDB: their depth maps (white = near),
// uWA / uWB: how much of each depth map is ready (fades in when the estimate arrives).
const COMMON = `#version 300 es
precision highp float;
in vec2 vS; out vec4 o;
uniform vec2 uRes, uM; uniform float uMix, uAa, uBa, uWA, uWB;
uniform sampler2D uA, uB, uDA, uDB;
vec4 tex(sampler2D t, vec2 u) { return texture(t, vec2(u.x, 1. - u.y)); }
vec2 fit(vec2 s, float ia) {
  float ca = uRes.x / uRes.y; vec2 q = s - .5;
  if (ca > ia) q.x *= ca / ia; else q.y *= ia / ca;
  return q + .5;
}
float inb(vec2 u) { vec2 e = step(0., u) * step(u, vec2(1.)); return e.x * e.y; }
float grey(vec3 c) { return dot(c, vec3(.2126, .7152, .0722)); }
`;

const PHOTO_FS = COMMON + `
void main() {
  vec2 ua = fit(vS, uAa), ub = fit(vS, uBa);
  o = vec4(mix(tex(uA, ua).rgb * inb(ua), tex(uB, ub).rgb * inb(ub), uMix), 1.);
}`;

// Grey depth map. The plane under the mouse stays still, nearer and farther planes shift in
// opposite directions. Before the estimate arrives: the photo, dimmed.
const DEPTH_FS = COMMON + `
float depA(vec2 s) { vec2 u = fit(s, uAa); return mix(grey(tex(uA, u).rgb) * .3, tex(uDA, u).r, uWA) * inb(u); }
float depB(vec2 s) { vec2 u = fit(s, uBa); return mix(grey(tex(uB, u).rgb) * .3, tex(uDB, u).r, uWB) * inb(u); }
float dep(vec2 s) { return mix(depA(s), depB(s), uMix); }
void main() {
  float focus = dep(uM);
  vec2 par = (uM - .5) * -.08;
  vec2 s = vS;
  for (int i = 0; i < 4; i++) s = vS + par * (dep(s) - focus);
  o = vec4(vec3(dep(s)), 1.);
}`;

// Auto-parallax: the colour photo, each pixel pushed by its depth as a virtual camera drifts
// (uCam). Slightly zoomed in so the edges never show. Before the estimate arrives: the flat photo.
const PARALLAX_FS = COMMON + `
uniform vec2 uCam;
vec3 par(sampler2D P, sampler2D D, float ia, float w, vec2 s) {
  vec2 u = fit((s - .5) * .92 + .5, ia), q = u;
  for (int i = 0; i < 6; i++) q = u - uCam * (tex(D, q).r - .5) * w;
  return tex(P, q).rgb * inb(q);
}
void main() {
  o = vec4(mix(par(uA, uDA, uAa, uWA, vS), par(uB, uDB, uBa, uWB, vS), uMix), 1.);
}`;

// Last pass, on every treatment: the tv's change of channel (crossfade + glitch slices, ghost,
// inverted band, grain) and its "tuning" static while the next photo loads. At rest: untouched.
const POST_FS = `#version 300 es
precision highp float;
in vec2 vS; out vec4 o;
uniform sampler2D uScene; uniform vec2 uRes, uSeed, uInv; uniform float uG, uGrain, uDark;
uniform vec3 uSl[8]; uniform int uN;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main() {
  float ca = uRes.x / uRes.y;
  vec2 s = vS;
  for (int i = 0; i < 8; i++) if (i < uN && abs(s.y - uSl[i].x) < uSl[i].y) s.x -= uSl[i].z;
  vec3 c = texture(uScene, s).rgb;
  if (uG > .45) c = mix(c, texture(uScene, s - vec2(uG * 5. / (270. * ca), 0.)).rgb, .18 * uG);
  if (uInv.y > 0. && abs(vS.y - uInv.x) < uInv.y) c = 1. - c;
  c *= 1. - uDark;
  if (uGrain > 0.) c = mix(c, vec3(h21(floor(vS * vec2(270. * ca, 270.)) + uSeed)), uGrain);
  o = vec4(c, 1.);
}`;

const MODES = ['photo', 'depth', 'parallax'];
const usesDepth = m => MODES[m] !== 'photo';

function program(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    gl.attachShader(p, sh);
  }
  gl.bindAttribLocation(p, 0, 'aP');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const loc = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const u = gl.getActiveUniform(p, i); loc[u.name.replace('[0]', '')] = gl.getUniformLocation(p, u.name); }
  return { p, loc };
}

function makeTexture(src, mipmap, w, h, internal) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, internal ? gl.NEAREST : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : internal ? gl.NEAREST : gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  if (internal) gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, gl.RGBA, internal === gl.RGBA16F ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
  else if (src instanceof Uint8Array) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, src);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  if (mipmap) gl.generateMipmap(gl.TEXTURE_2D);
  return t;
}

let P = {}, blank = null, quadVao = null, targets = null;

function initGL() {
  P = {
    photo: program(QUAD_VS, PHOTO_FS), depth: program(QUAD_VS, DEPTH_FS), parallax: program(QUAD_VS, PARALLAX_FS), post: program(QUAD_VS, POST_FS)
  };
  blank = makeTexture(new Uint8Array([0]), true, 1, 1);

  quadVao = gl.createVertexArray();
  gl.bindVertexArray(quadVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  gl.bindVertexArray(null);
}

function renderTarget(w, h, format) {
  const tex = makeTexture(null, false, w, h, format);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return { tex, fb };
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, LIGHT ? 1.5 : 2); // phones: fewer pixels to shade
  const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
  if (canvas.width === w && canvas.height === h && targets) return;
  canvas.width = w; canvas.height = h;
  if (targets) for (const t of Object.values(targets)) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
  targets = { scene: renderTarget(w, h, gl.RGBA8) };
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

const depthWeight = p => p.depthTex ? Math.min(1, Math.max(0, (clock - p.depthAt) / 0.9)) : 0;

function bindCommon(prog, a, b, m) {
  const L = prog.loc;
  gl.useProgram(prog.p);
  [['uA', a.tex], ['uB', b.tex], ['uDA', a.depthTex || blank], ['uDB', b.depthTex || blank]].forEach(([name, t], i) => {
    if (!L[name]) return;
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.uniform1i(L[name], i);
  });
  if (L.uRes) gl.uniform2f(L.uRes, canvas.width, canvas.height);
  if (L.uM) gl.uniform2f(L.uM, mouse.x, mouse.y);
  if (L.uCam) gl.uniform2f(L.uCam, cam.x, cam.y);
  if (L.uMix) gl.uniform1f(L.uMix, m);
  if (L.uAa) gl.uniform1f(L.uAa, a.w / a.h);
  if (L.uBa) gl.uniform1f(L.uBa, b.w / b.h);
  if (L.uWA) gl.uniform1f(L.uWA, depthWeight(a));
  if (L.uWB) gl.uniform1f(L.uWB, depthWeight(b));
  return L;
}

function quad(fb) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.bindVertexArray(quadVao);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function draw(a, b, m) {
  resize();
  const W = canvas.width, H = canvas.height;
  gl.viewport(0, 0, W, H);

  bindCommon(P[MODES[mode]], a, b, m);
  quad(targets.scene.fb);

  // Change of channel, like the tv: random slices for this frame
  const L = P.post.loc, ca = W / H;
  gl.useProgram(P.post.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, targets.scene.tex);
  gl.uniform1i(L.uScene, 0);
  gl.uniform2f(L.uRes, W, H);
  const n = Math.min(8, Math.floor(glitch * 7)), sl = new Float32Array(24);
  for (let i = 0; i < n; i++) {
    sl[i * 3] = Math.random();
    sl[i * 3 + 1] = (1 + Math.floor(Math.random() * (4 + glitch * 16))) / 270 / 2;
    sl[i * 3 + 2] = (Math.random() - 0.5) * (6 + glitch * 46) / (270 * ca);
  }
  gl.uniform3fv(L.uSl, sl);
  gl.uniform1i(L.uN, n);
  gl.uniform1f(L.uG, glitch);
  gl.uniform2f(L.uSeed, Math.random() * 512, Math.random() * 512);
  let inv = [0, 0];
  if (!reduceMotion.matches && glitch > 0.8 && performance.now() - lastInvert > 1800 && Math.random() < 0.35) {
    lastInvert = performance.now();
    const hh = (6 + Math.random() * 30) / 270;
    inv = [1 - Math.random() * 0.8 - hh / 2, hh / 2];
  }
  gl.uniform2f(L.uInv, inv[0], inv[1]);
  gl.uniform1f(L.uGrain, tuning ? 0.3 : glitch * 0.11);
  gl.uniform1f(L.uDark, tuning ? 0.55 : 0);
  quad(null);
}

/* ---------- Depth estimation (Depth Anything V2, in the browser, one photo at a time) ---------- */

const depthBtns = modeBtns.filter(b => usesDepth(+b.dataset.mode));
let depthPipe = null, depthLib = null, depthQueue = Promise.resolve(), depthFailed = false;

function depthLabel(suffix) { for (const b of depthBtns) b.textContent = MODES[+b.dataset.mode] + suffix; }

async function createDepthPipe() {
  const lib = depthLib = await import(TRANSFORMERS_URL);
  const seen = {};
  const progress_callback = e => {
    if (e.status !== 'progress' || !e.total) return;
    seen[e.file] = [e.loaded, e.total];
    const v = Object.values(seen);
    depthLabel(' ' + Math.floor(100 * v.reduce((s, x) => s + x[0], 0) / v.reduce((s, x) => s + x[1], 0)) + '%');
  };
  // WebGPU when the browser has it (fast), otherwise WebAssembly with the 8-bit model
  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const dtype = adapter.features.has('shader-f16') ? 'fp16' : 'fp32';
        const pipe = await lib.pipeline('depth-estimation', DEPTH_MODEL, { device: 'webgpu', dtype, progress_callback });
        await pipe(new lib.RawImage(new Uint8ClampedArray(14 * 14 * 3), 14, 14, 3)); // smoke test
        return pipe;
      }
    } catch (e) { console.warn('[gallery] WebGPU depth unavailable, using WebAssembly', e); }
  }
  return lib.pipeline('depth-estimation', DEPTH_MODEL, { dtype: 'q8', progress_callback });
}

/* Estimated depth maps are kept in IndexedDB, keyed by the file and its size / date,
   so a photo is only estimated once per browser (a changed file is estimated again). */
const depthStore = (() => {
  let db = null;
  const open = () => db || (db = new Promise((ok, ko) => {
    const r = indexedDB.open('ivopa-gallery-depth', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('maps');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  }));
  const run = (rw, fn) => open().then(d => new Promise((ok, ko) => {
    const req = fn(d.transaction('maps', rw).objectStore('maps'));
    req.onsuccess = () => ok(req.result);
    req.onerror = () => ko(req.error);
  }));
  const key = f => f.url + '|' + f.size + '|' + f.modified + '|' + DEPTH_MODEL;
  return {
    get: f => run('readonly', st => st.get(key(f))).catch(() => null),
    put: (f, v) => run('readwrite', st => st.put(v, key(f))).catch(() => {})
  };
})();

function estimateDepth(p) {
  if (p.depthTex || p.depthJob || depthFailed || !p.small) return p.depthJob;
  p.depthJob = depthQueue = depthQueue.then(async () => {
    if (p.gone) return;
    const saved = await depthStore.get(p.file);
    if (p.gone || p.depthTex) return;
    if (saved) {
      p.depthTex = makeTexture(saved.data, true, saved.w, saved.h);
      p.depthAt = clock;
      return;
    }
    if (!depthPipe) { depthLabel(' 0%'); depthPipe = createDepthPipe(); }
    const pipe = await depthPipe;
    depthLabel(' ...');
    const { width: w, height: h } = p.small;
    const c = new OffscreenCanvas(w, h), cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(p.small, 0, 0);
    const rgba = cx.getImageData(0, 0, w, h).data, rgb = new Uint8ClampedArray(w * h * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
    const { depth } = await pipe(new depthLib.RawImage(rgb, w, h, 3));
    if (p.gone) return;
    const ch = depth.channels || 1, n = depth.width * depth.height;
    const data = ch === 1 ? Uint8Array.from(depth.data) : Uint8Array.from({ length: n }, (_, i) => depth.data[i * ch]);
    p.depthTex = makeTexture(data, true, depth.width, depth.height);
    p.depthAt = clock;
    depthStore.put(p.file, { w: depth.width, h: depth.height, data });
    depthLabel('');
  }).catch(e => {
    console.warn('[gallery] depth estimation failed', e);
    depthFailed = true;
    depthLabel(' n/a');
  });
  return p.depthJob;
}

/* ---------- Photos ---------- */

let files = [], index = 0, paused = false, clock = 0, mode = 0;
let glitch = 0, tuning = false, lastInvert = 0;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)'); // no inverted flashes when motion is reduced

const cache = new Map();                 // index -> Promise<photo>
let from = null, to = null, fadeStart = 0, fadeLen = FADE_S, lastSwitch = 0;

async function loadPhoto(i) {
  const file = files[i];
  let blob = null, info;
  if (LIGHT) {
    // Phones / mobile data: the picture from Nextcloud's scaled preview, the metadata from the first
    // 128 KB of the original (EXIF / IPTC / XMP live at the start of the file). Falls back to the original.
    try {
      const [pre, head] = await Promise.all([
        fetch(file.preview.replace('x=320&y=320', 'x=' + LIGHT_PX + '&y=' + LIGHT_PX)),
        fetch(file.url, { headers: { Range: 'bytes=0-131071' } })
      ]);
      if (pre.ok && head.ok && /^image\//.test(pre.headers.get('content-type') || '')) {
        blob = await pre.blob();
        info = parseMeta(await head.arrayBuffer());
      }
    } catch (e) { blob = null; }
  }
  if (!blob) {
    const res = await fetch(file.url);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + file.name);
    blob = await res.blob();
    info = parseMeta(await blob.arrayBuffer());
  }
  let bmp = await createImageBitmap(blob);
  const w = bmp.width, h = bmp.height;
  const cap = Math.min(MAX_TEX, gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const scaled = k => createImageBitmap(bmp, { resizeWidth: Math.round(w * k), resizeHeight: Math.round(h * k), resizeQuality: 'high' });
  const small = await scaled(Math.min(1, DEPTH_INPUT / Math.max(w, h))); // depth model input
  if (Math.max(w, h) > cap) { const big = await scaled(cap / Math.max(w, h)); bmp.close(); bmp = big; }
  const p = { i, file, info, w, h, small, tex: makeTexture(bmp, true), depthTex: null, depthAt: 0 };
  bmp.close();
  if (file.depthUrl) {  // a depth map stored next to the photo wins over the estimate
    try {
      const d = await createImageBitmap(await (await fetch(file.depthUrl)).blob());
      p.depthTex = makeTexture(d, true);
      p.depthAt = -10;
      d.close();
    } catch (e) { console.warn('[gallery] depth map unreadable: ' + file.depthUrl, e); }
  }
  return p;
}

const get = i => {
  if (!cache.has(i)) cache.set(i, loadPhoto(i).catch(e => { cache.delete(i); throw e; }));
  return cache.get(i);
};

function dispose(p) {
  p.gone = true;
  gl.deleteTexture(p.tex);
  if (p.depthTex) gl.deleteTexture(p.depthTex);
  p.small?.close();
}

function trimCache() {
  const keep = new Set([index, (index + 1) % files.length, from?.i, to?.i]);
  for (const [i, pr] of cache) {
    if (keep.has(i)) continue;
    cache.delete(i);
    pr.then(dispose, () => {});
  }
}

// In the depth treatments: the current photo first, then the next one in the background
function depthAhead() {
  if (!usesDepth(mode) || !to) return;
  estimateDepth(to);
  get((index + 1) % files.length).then(estimateDepth, () => {});
}

let wanted = -1;
async function go(i, manual = true) {
  if (!files.length) return;
  index = ((i % files.length) + files.length) % files.length;
  wanted = index;
  lastSwitch = performance.now();
  let p;
  tuning = !!to;                          // static until the photo is ready (instant when cached)
  try { p = await get(index); } catch (e) {
    console.warn('[gallery]', e);
    if (wanted === index && files.length > 1) setTimeout(() => go(index + 1, manual), 600);
    return;
  }
  if (wanted !== index) return;
  tuning = false;
  from = to || p;
  to = p;
  fadeStart = clock;
  fadeLen = manual ? SKIP_FADE_S : FADE_S;
  if (from !== to) glitch = manual ? 1 : Math.max(glitch, 0.5);
  showMeta(p);
  renderUpNext();
  statusBox.classList.add('done');
  trimCache();
  get((index + 1) % files.length).catch(() => {});
  depthAhead();
}

function randomPhoto() {
  if (files.length < 2) return;
  let r = index;
  while (r === index) r = Math.floor(Math.random() * files.length);
  go(r);
}

/* ---------- Up next: the following photos, at the bottom of the frame ---------- */

const thumbs = new Map();                // index -> Promise<drawable | null>
function thumbSource(i) {
  if (!thumbs.has(i)) thumbs.set(i, new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => get(i).then(p => resolve(p.small), () => resolve(null)); // no thumbnail: use the photo
    img.src = files[i].preview;
  }));
  return thumbs.get(i);
}

function drawThumb(c, src) {
  const dpr = Math.min(window.devicePixelRatio || 1, LIGHT ? 1.5 : 2); // phones: fewer pixels to shade
  const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
  c.width = w; c.height = h;
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  const k = Math.max(w / sw, h / sh);   // cover
  try { c.getContext('2d').drawImage(src, (w - sw * k) / 2, (h - sh * k) / 2, sw * k, sh * k); } catch (e) { /* released */ }
}

function renderUpNext() {
  const n = Math.min(UPNEXT, files.length - 1);
  upnext.hidden = n < 1;
  upnext.replaceChildren();
  for (let k = 1; k <= n; k++) {
    const i = (index + k) % files.length;
    const b = document.createElement('button');
    b.className = 'thumb';
    b.title = files[i].name;
    b.setAttribute('aria-label', 'Show ' + files[i].name);
    const c = document.createElement('canvas');
    b.append(c);
    b.addEventListener('click', e => { e.stopPropagation(); go(i); });
    upnext.append(b);
    thumbSource(i).then(src => { if (src) drawThumb(c, src); });
  }
}

function setMode(m) {
  if (m === mode) return;
  mode = m;
  glitch = Math.max(glitch, 0.6);         // switching treatment is a change of channel too
  for (const b of modeBtns) b.setAttribute('aria-pressed', String(+b.dataset.mode === m));
  depthAhead();
}

/* ---------- Mouse: the depth focal point / the camera (smoothed, drifts gently when idle) ---------- */

const mouse = { x: 0.5, y: 0.5 }, target = { x: 0.5, y: 0.5 };
// Parallax camera: a slow figure-of-eight drift, nudged by the mouse; still when motion is reduced
const cam = { x: 0, y: 0 };
let lastMove = -1e9;
wrapper.addEventListener('pointermove', e => {
  const r = canvas.getBoundingClientRect();
  target.x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  target.y = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height));
  lastMove = performance.now();
});

/* ---------- Loop ---------- */

let prevNow = performance.now(), drawn = '';
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - prevNow) / 1000);
  clock += dt;
  prevNow = now;
  glitch *= Math.pow(0.9, dt * 50);       // same decay as the tv (0.9 per frame at 50 fps)
  if (tuning) glitch = Math.max(glitch, 0.35);
  if (glitch < 0.004) glitch = 0;
  if (now - lastMove > 5000) {
    target.x = 0.5 + 0.25 * Math.sin(clock * 0.17);
    target.y = 0.5 + 0.15 * Math.sin(clock * 0.11 + 1);
  }
  const k = now - lastMove > 5000 ? 0.02 : 0.1;
  mouse.x += (target.x - mouse.x) * k;
  mouse.y += (target.y - mouse.y) * k;
  const amp = reduceMotion.matches ? 0 : 0.05;
  cam.x = amp * (0.7 * Math.sin(clock * 0.31) + 0.6 * (mouse.x - 0.5));
  cam.y = amp * (0.5 * Math.sin(clock * 0.62 + 1) + 0.6 * (mouse.y - 0.5));
  if (!to) return;
  const t = Math.min(1, (clock - fadeStart) / fadeLen);
  // A photo at rest is drawn once; transitions and the depth treatments redraw every frame
  const key = mode + ':' + from.i + '>' + to.i + ':' + t + ':' + canvas.clientWidth + 'x' + canvas.clientHeight;
  if (key !== drawn || glitch > 0 || tuning || usesDepth(mode)) { draw(from, to, t); drawn = key; }
  if (!paused && files.length > 1 && now - lastSwitch > SLIDE_MS) go(index + 1, false);
}

/* ---------- Controls ---------- */

function togglePause() {
  paused = !paused;
  pauseBtn.textContent = paused ? '>' : '||';
  lastSwitch = performance.now();
}
function toggleSidebar() {
  sidebar.classList.toggle('collapsed');
  toggleBtn.setAttribute('aria-expanded', String(!sidebar.classList.contains('collapsed')));
  toggleBtn.textContent = sidebar.classList.contains('collapsed') ? 'show info' : 'hide info';
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else container.requestFullscreen?.().catch(() => {});
}

prevBtn.addEventListener('click', () => go(index - 1));
nextBtn.addEventListener('click', () => go(index + 1));
pauseBtn.addEventListener('click', togglePause);
randomBtn.addEventListener('click', randomPhoto);
for (const b of modeBtns) b.addEventListener('click', () => { setMode(+b.dataset.mode); if (usesDepth(mode)) useTilt(); });

/* ---------- Phones: tilting the device moves the focus / the parallax camera ----------
   Only the orientation angles are read, nothing is stored or sent. Android gives them freely;
   iOS shows its one-line "motion & orientation" prompt once, when depth or parallax is tapped.
   Needs HTTPS. Without it (or if refused) the mouse / idle drift keep working as before. */
let tiltOn = false, tiltBase = null;
function onTilt(e) {
  if (e.beta == null || e.gamma == null) return;
  const portrait = (screen.orientation?.angle ?? window.orientation ?? 0) % 180 === 0;
  const sideways = portrait ? e.gamma : e.beta;   // left / right
  const forward = portrait ? e.beta : -e.gamma;   // towards / away
  if (tiltBase === null) tiltBase = forward;      // the way the phone is held when it starts = centre
  target.x = Math.min(1, Math.max(0, 0.5 + sideways / 50));
  target.y = Math.min(1, Math.max(0, 0.5 + (forward - tiltBase) / 50));
  lastMove = performance.now();
}
function useTilt() {
  if (tiltOn || !matchMedia('(pointer: coarse)').matches || !('DeviceOrientationEvent' in window)) return;
  const start = () => { tiltOn = true; tiltBase = null; window.addEventListener('deviceorientation', onTilt); };
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    DeviceOrientationEvent.requestPermission().then(r => { if (r === 'granted') start(); }).catch(() => {});
  } else start();
}
screen.orientation?.addEventListener('change', () => { tiltBase = null; });
toggleBtn.addEventListener('click', e => { e.stopPropagation(); toggleSidebar(); });
// Tap / click on the photo: the next one. A double click still goes fullscreen.
let tapTimer = 0;
wrapper.addEventListener('click', e => {
  if (e.target !== canvas || !files.length) return;
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => go(index + 1), 260);
});
wrapper.addEventListener('dblclick', () => { clearTimeout(tapTimer); toggleFullscreen(); });

window.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.code === 'Space' || e.code === 'Enter') && e.target.closest?.('button, a, input, select, textarea')) return; // let focused controls work
  // Menu navigation (1-4 sections, 5 press). Forward to parent shell when embedded.
  const menu = { Digit1: 'radio', Digit2: 'tv', Digit3: 'gallery', Digit4: 'about', Digit5: 'press',
                 Numpad1: 'radio', Numpad2: 'tv', Numpad3: 'gallery', Numpad4: 'about', Numpad5: 'press' };
  const dest = menu[e.code];
  if (dest) {
    e.preventDefault();
    if (window.top !== window) parent.postMessage({ ivopa: true, type: 'nav', to: dest }, location.origin);
    else location.hash = dest;
    return;
  }
  const act = {
    ArrowRight: () => go(index + 1), Space: randomPhoto, ArrowLeft: () => go(index - 1),
    KeyP: togglePause, KeyI: toggleSidebar, KeyF: toggleFullscreen
  }[e.code];
  if (act) { e.preventDefault(); act(); }
});

/* ---------- Start ---------- */

(async () => {
  if (!gl) { statusMsg.textContent = 'This gallery needs WebGL2.'; return; }
  try { initGL(); } catch (e) { console.error(e); statusMsg.textContent = 'Error: the graphics could not start.'; return; }
  requestAnimationFrame(frame);
  try {
    files = await listShare(SHARE_URL);
  } catch (e) {
    console.error(e);
    statusMsg.textContent = e instanceof TypeError
      ? 'Error: the share could not be reached from this site (CORS). Host this page on ' + new URL(SHARE_URL).host + '.'
      : 'Error: ' + e.message;
    return;
  }
  if (!files.length) { statusMsg.textContent = 'No photos in the gallery yet.'; return; }
for (const b of [prevBtn, nextBtn, pauseBtn, randomBtn]) b.disabled = files.length < 2;
  statusMsg.textContent = 'Developing ' + files.length + (files.length === 1 ? ' photo...' : ' photos...');
  go(0);
})();
