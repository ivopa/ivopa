/* ivopa_ir: impulse responses of spaces, three ways.
   box     - shoebox room. Early part: image-source method (exact for a rectangular room) with
             per-octave absorption and air absorption. Late part: per-octave decaying noise whose
             decay time comes from Eyring's formula, level-matched at the mixing time.
   model   - any 3D space (built-in or imported .glb/.gltf/.obj/.stl/.zip), stochastic ray tracing
             in a worker (script/ir_worker.js).
   library - measured impulse responses (a Nextcloud share or local files), analysed and played.
   Output: stereo (two omni capsules 17 cm apart at the listener), 48 kHz, 24-bit WAV.
   Shared constants, filters, metrics and geometry live in ir_geometry.js; file parsers in ir_import.js. */

// Public Nextcloud share holding measured IRs (.wav, .flac...). A .txt / .md file with the same name
// as an IR holds its credit and licence. Leave empty to use local files only.
const IR_LIBRARY_URL = '';

const FPS = 50;
const SCATTER = 0.3;          // share of diffuse reflections in the ray tracer
const AUDIO_EXTS = ['.wav', '.flac', '.aif', '.aiff', '.ogg', '.mp3', '.m4a'];
const TEXT_EXTS = ['.txt', '.md'];

/* ---------- DOM ---------- */

const $ = id => document.getElementById(id);
const container = $('ir-container');
const vizWrapper = $('viz-wrapper');
const canvas = $('viz');
const ctx = canvas.getContext('2d', { alpha: false });
const startScreen = $('start-screen');
const startBtn = $('start-btn');
const sidebar = $('sidebar');
const toggleSidebarBtn = $('toggle-sidebar');
const impulseBtn = $('impulse-btn');
const listenBtn = $('listen-btn');
const downloadBtn = $('download-btn');
const surfaceSel = { walls: $('mat-walls'), floor: $('mat-floor'), ceiling: $('mat-ceiling') };
const testSel = $('test-sound');
const modeBtns = { box: $('mode-box'), model: $('mode-model'), library: $('mode-library') };
const modelSrcSel = $('model-src');
const modelFile = $('model-file');
const modelUpSel = $('model-up');
const modelRaysSel = $('model-rays');
const modelInfo = $('model-info');
const libList = $('lib-list');
const libFile = $('lib-file');
const libCredit = $('lib-credit');

/* ---------- State ---------- */

const room = { x: 8, y: 6, z: 3.5 };
const pts = {
  box: { src: { x: 2.2, y: 4.4, z: 1.6 }, lis: { x: 4, y: 3, z: 1.5 } },
  model: { src: { x: 1, y: 1, z: 1.5 }, lis: { x: 2, y: 2, z: 1.5 } }
};
let src = pts.box.src, lis = pts.box.lis;
const surfaces = { walls: 'plaster', floor: 'wooden floor', ceiling: 'acoustic tiles' };
const BOX_SURFACES = { ...surfaces };
let mode = 'box';
const irByMode = { box: null, model: null, library: null };
let ir = null;         // last computed / loaded response
let computing = false;
let computeTimer = null;
let toast = null;

let model = null;      // the space in model mode
let place = null;      // floors under the points, inside tests, line of sight
let traceWorkers = [], traceId = 0, traceProgress = 0;

let libEntries = [];   // { name, url | file, creditUrl | creditFile }
let libLoading = false;

let audioCtx = null;
let limiter = null;
let irBuffer = null;
let playing = null;    // { node, start, dur, kind }

/* ---------- Controls ---------- */

const MARGIN = 0.1; // points stay 10 cm from the box surfaces
const sliders = {
  'room-x': ['room', 'x'], 'room-y': ['room', 'y'], 'room-z': ['room', 'z'],
  'src-x': ['src', 'x'], 'src-y': ['src', 'y'], 'src-z': ['src', 'z'],
  'lis-x': ['lis', 'x'], 'lis-y': ['lis', 'y'], 'lis-z': ['lis', 'z']
};
const target = name => (name === 'room' ? room : name === 'src' ? src : lis);

// Extent of the space: the room, or the bounding box of the model
function ext() {
  if (mode === 'model' && model) return { x: model.size[0], y: model.size[1], z: model.size[2] };
  return room;
}

for (const [part, sel] of Object.entries(surfaceSel)) {
  for (const name of Object.keys(MATERIALS)) {
    const o = document.createElement('option');
    o.value = o.textContent = name;
    sel.appendChild(o);
  }
  sel.addEventListener('change', () => { surfaces[part] = sel.value; scheduleCompute(); });
}
function syncSurfaces() { for (const [part, sel] of Object.entries(surfaceSel)) sel.value = surfaces[part]; }
syncSurfaces();

function syncSliders() {
  const E = ext();
  const m = mode === 'model' ? 0.05 : MARGIN;
  for (const [id, [name, k]] of Object.entries(sliders)) {
    const el = $(id), obj = target(name);
    if (name !== 'room') {
      el.min = m;
      el.max = (E[k] - m).toFixed(2);
    }
    el.value = obj[k];
    el.nextElementSibling.textContent = obj[k].toFixed(name === 'room' ? 1 : 2);
  }
  if (model) {
    $('model-size').value = model.scale;
    $('model-size').nextElementSibling.textContent = model.scale.toFixed(1);
  }
}

function onSlider(e) {
  const [name, k] = sliders[e.target.id];
  const v = parseFloat(e.target.value);
  const E = ext();
  if (name === 'room') {
    // Resizing the room keeps source and listener at the same relative place
    const ratio = v / room[k];
    room[k] = v;
    for (const p of [src, lis]) p[k] = clamp(p[k] * ratio, MARGIN, v - MARGIN);
  } else {
    const m = mode === 'model' ? 0.05 : MARGIN;
    target(name)[k] = clamp(v, m, E[k] - m);
  }
  syncSliders();
  if (mode === 'model') updatePlacement();
  scheduleCompute();
}

for (const id of Object.keys(sliders)) $(id).addEventListener('input', onSlider);

function toggleSidebar() {
  sidebar.classList.toggle('collapsed');
  toggleSidebarBtn.textContent = sidebar.classList.contains('collapsed') ? 'SHOW INFO' : 'HIDE INFO';
}
toggleSidebarBtn.addEventListener('click', e => { e.stopPropagation(); toggleSidebar(); });

function toggleFullscreen() {
  if (!document.fullscreenElement) container.requestFullscreen().catch(() => {});
  else document.exitFullscreen();
}

function showToast(text, ms = 1800) { toast = { text, until: performance.now() + ms }; }

/* ---------- Modes ---------- */

function setMode(m) {
  if (m === mode && (m !== 'model' || model)) return;
  stopPlaying();
  if (computing) {
    // drop the unfinished work; the mode recomputes when it comes back
    clearTimeout(computeTimer);
    stopTrace();
    traceId++;
    computing = false;
    ir = null;
  }
  irByMode[mode] = ir;
  mode = m;
  ir = irByMode[m];
  irBuffer = null;
  wave = null;
  for (const [k, b] of Object.entries(modeBtns)) b.setAttribute('aria-pressed', String(k === m));
  for (const el of document.querySelectorAll('[data-modes]')) el.hidden = !el.dataset.modes.split(' ').includes(m);
  if (m !== 'library') {
    src = pts[m].src;
    lis = pts[m].lis;
  }
  if (m === 'box') { Object.assign(surfaces, BOX_SURFACES); syncSurfaces(); }
  if (m === 'model' && !model) loadBuiltin(modelSrcSel.value);
  else if (m === 'model' && model.surfaces) { Object.assign(surfaces, model.surfaces); syncSurfaces(); }
  syncSliders();
  if (m === 'model') updatePlacement();
  if (m === 'library' && !libEntries.length) refreshLibrary();
  if (!ir && m !== 'library') scheduleCompute(0);
  updateReadouts();
  glitch = Math.max(glitch, 0.6);
}

for (const [k, b] of Object.entries(modeBtns)) b.addEventListener('click', () => setMode(k));

// Keep each mode's surfaces apart
for (const [part, sel] of Object.entries(surfaceSel)) {
  sel.addEventListener('change', () => {
    if (mode === 'box') BOX_SURFACES[part] = sel.value;
    else if (model) model.surfaces = { ...surfaces };
  });
}

/* ---------- Box model ---------- */

function roomStats() {
  const V = room.x * room.y * room.z;
  const S = 2 * (room.x * room.y + room.x * room.z + room.y * room.z);
  const Sw = 2 * room.z * (room.x + room.y), Sf = room.x * room.y;
  const aw = MATERIALS[surfaces.walls], af = MATERIALS[surfaces.floor], ac = MATERIALS[surfaces.ceiling];
  const alpha = aw.map((_, b) => (Sw * aw[b] + Sf * af[b] + Sf * ac[b]) / S);
  // Eyring reverberation time per octave (area-weighted absorption), with air absorption
  const rt = alpha.map((a, b) => 0.161 * V / (-S * Math.log(1 - a) + 4 * AIR_M[b] * V));
  return { V, S, alpha, rt, aw, af, ac };
}

// Image positions along one axis: x = 2kL + s or 2kL - s, with the number of hits on the
// low wall (n0: x = 0, the floor for z) and the high wall (n1: x = L, the ceiling for z)
function axisImages(s, L, kMax) {
  const out = [];
  for (let k = -kMax; k <= kMax; k++) {
    const e = Math.abs(k);
    out.push({ p: 2 * k * L + s, n0: e, n1: e, n: 2 * e });
    const n0 = k <= 0 ? 1 - k : k - 1, n1 = k <= 0 ? -k : k;
    out.push({ p: 2 * k * L - s, n0, n1, n: n0 + n1 });
  }
  return out;
}

function computeIR() {
  const { V, S, alpha, rt, aw, af, ac } = roomStats();
  // log of the amplitude kept per bounce, per surface and band
  const lw = aw.map(a => 0.5 * Math.log(1 - a)), lf = af.map(a => 0.5 * Math.log(1 - a)), lc = ac.map(a => 0.5 * Math.log(1 - a));
  const dDirect = Math.hypot(src.x - lis.x, src.y - lis.y, src.z - lis.z);
  // Mixing time: after the direct sound, longer in larger rooms
  const tMix = clamp(dDirect / C + 0.04 + Math.sqrt(V) / 1000, 0.06, 0.25);
  const XF = 0.01;
  const tEarly = tMix + XF;
  const maxRt = Math.max(...rt);
  const lenS = clamp(maxRt * 1.1 + tMix, 0.3, MAX_LEN_S);
  const capped = maxRt * 1.1 + tMix > MAX_LEN_S;
  const N = Math.ceil(lenS * SR);
  const nEarly = Math.ceil(tEarly * SR) + 2;
  const iMix = Math.floor(tMix * SR);
  const iEarlyEnd = Math.floor(tEarly * SR);
  const maxD = C * tEarly;

  const ix = axisImages(src.x, room.x, Math.ceil(maxD / (2 * room.x)) + 1);
  const iy = axisImages(src.y, room.y, Math.ceil(maxD / (2 * room.y)) + 1);
  const iz = axisImages(src.z, room.z, Math.ceil(maxD / (2 * room.z)) + 1);

  const out = [new Float32Array(N), new Float32Array(N)];
  let images = 0;
  for (let ch = 0; ch < 2; ch++) {
    const rx = lis.x + (ch ? EAR : -EAR), ry = lis.y, rz = lis.z;
    const early = BANDS.map(() => new Float32Array(nEarly));
    const maxD2 = maxD * maxD;
    for (const a of ix) {
      const dx2 = (a.p - rx) ** 2;
      if (dx2 > maxD2) continue;
      for (const b of iy) {
        const dxy2 = dx2 + (b.p - ry) ** 2;
        if (dxy2 > maxD2) continue;
        for (const c of iz) {
          const n = a.n + b.n + c.n;
          if (!n) continue; // the direct sound is added separately, broadband
          const d2 = dxy2 + (c.p - rz) ** 2;
          if (d2 > maxD2) continue;
          const r = Math.sqrt(d2);
          const t = r / C * SR;
          const i = Math.floor(t), f = t - i;
          if (i + 1 >= nEarly) continue;
          if (!ch) images++;
          const nw = a.n + b.n;
          for (let k = 0; k < BANDS.length; k++) {
            const g = Math.exp(nw * lw[k] + c.n0 * lf[k] + c.n1 * lc[k] - AIR_M[k] * r / 2) / r;
            early[k][i] += g * (1 - f);
            early[k][i + 1] += g * f;
          }
        }
      }
    }

    for (let k = 0; k < BANDS.length; k++) {
      const e = early[k];
      // Energy of the reflections just before the mixing time sets the level of the tail
      const w0 = Math.max(0, iMix - Math.round(0.02 * SR));
      let E = 0;
      for (let i = w0; i < iMix; i++) E += e[i] * e[i];
      E /= Math.max(1, iMix - w0);
      const band = new Float32Array(N);
      for (let i = 0; i < iEarlyEnd && i < N; i++) {
        band[i] = e[i] * (i < iMix ? 1 : 1 - (i - iMix) / (iEarlyEnd - iMix));
      }
      // Diffuse tail: noise with an exponential envelope reaching -60 dB at RT60
      const decay = Math.exp(-6.908 / (rt[k] * SR));
      let env = Math.sqrt(3 * E) / Math.exp(-6.908 * tMix / rt[k]) * Math.exp(-6.908 * iMix / SR / rt[k]);
      for (let i = iMix; i < N; i++) {
        const fade = i < iEarlyEnd ? (i - iMix) / (iEarlyEnd - iMix) : 1;
        band[i] += env * fade * (Math.random() * 2 - 1);
        env *= decay;
      }
      bandFilter(band, k);
      const o = out[ch];
      for (let i = 0; i < N; i++) o[i] += band[i];
    }

    // Direct sound
    const r = Math.hypot(src.x - rx, src.y - ry, src.z - rz);
    const t = r / C * SR, i = Math.floor(t), f = t - i;
    const g = Math.exp(-AIR_M[3] * r / 2) / Math.max(r, 0.05);
    out[ch][i] += g * (1 - f);
    out[ch][i + 1] += g * f;
  }

  // Short fade at the end, then normalize to -1 dBFS
  const fadeN = Math.min(N, Math.round((capped ? 0.25 : 0.05) * SR));
  let peak = 0;
  for (const o of out) {
    for (let i = 0; i < fadeN; i++) o[N - 1 - i] *= i / fadeN;
    for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(o[i]));
  }
  const norm = peak > 0 ? 0.891 / peak : 1;
  for (const o of out) for (let i = 0; i < N; i++) o[i] *= norm;

  return {
    kind: 'box', data: out, sr: SR, N, lenS, capped, rt, alpha, V, S, dDirect, tMix, images,
    ...displayCurves(out, SR), m: measureIR(out, SR)
  };
}

/* ---------- Model: loading, scale, placement ---------- */

const BUILTINS = {
  hall: {
    name: 'domed hall', make: () => makeDomedHall(),
    surfaces: { walls: 'marble / tiles', floor: 'carpet', ceiling: 'plaster' }
  },
  cave: {
    name: 'cave', make: () => makeCave(),
    surfaces: { walls: 'rough stone', floor: 'rough stone', ceiling: 'rough stone' }
  },
  box: {
    name: 'test box', make: () => makeBox(8, 6, 3.5),
    surfaces: { walls: 'plaster', floor: 'wooden floor', ceiling: 'acoustic tiles' }
  }
};
let loadedFile = null; // { name, soup, upHint, info } of the last imported file

// y-up files (glTF, most OBJ): (x, y, z) -> (x, -z, y)
function orient(soup, up) {
  if (up !== 'y') return soup;
  const o = new Float32Array(soup.length);
  for (let i = 0; i < soup.length; i += 3) { o[i] = soup[i]; o[i + 1] = -soup[i + 2]; o[i + 2] = soup[i + 1]; }
  return o;
}

// Unit-size copy of the mesh (longest side 1, corner at 0) and its analysis; the scale is applied after
function prepareModel(soup, up, name, metres, surfacePreset) {
  const p = orient(soup, up);
  const { mn, size } = meshBounds(p);
  const L = Math.max(...size) || 1;
  const base = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) base[i + k] = (p[i + k] - mn[k]) / L;
  const a = analyseMesh(base);
  model = {
    name, base, baseSize: size.map(s => s / L), baseVol: a.vol, baseArea: a.area, closed: a.closed,
    triMat: a.triMat, baseOutline: a.outline, tris: base.length / 9, scale: 1,
    surfaces: surfacePreset ? { ...surfacePreset } : { ...surfaces }
  };
  applyScale(clamp(metres, 2, 150));
  Object.assign(surfaces, model.surfaces);
  syncSurfaces();
  placeDefault();
  irByMode.model = null;
  if (mode === 'model') { ir = null; irBuffer = null; }
}

function applyScale(s) {
  model.scale = s;
  model.pos = model.base.map(v => v * s);
  model.outline = model.baseOutline.map(v => v * s);
  model.size = model.baseSize.map(v => v * s);
  model.vol = model.baseVol * s * s * s;
  model.area = model.baseArea * s * s;
  model.bvh = null;
}

const getBVH = () => model.bvh || (model.bvh = buildBVH(model.pos));

function cast(x, y, z, dx, dy, dz, tMax) {
  const l = Math.hypot(dx, dy, dz);
  return bvhIntersect(getBVH(), x, y, z, dx / l, dy / l, dz / l, tMax);
}
// Six directions, slightly off-axis (keeps the slab test away from 0 * Infinity)
const DIRS = [[1, 1e-4, 2e-4], [-1, 2e-4, 1e-4], [1e-4, 1, 2e-4], [2e-4, -1, 1e-4], [1e-4, 2e-4, 1], [2e-4, 1e-4, -1]];
const enclosed = (x, y, z) => DIRS.every(d => cast(x, y, z, ...d) < Infinity);
const floorUnder = (x, y, z) => { const t = cast(x, y, z, 1e-4, 2e-4, -1); return t === Infinity ? null : z - t; };

// Spots inside the space, 1.5 m above a floor; listener near the middle, source some way off
function placeDefault() {
  const s = model.size, spots = [];
  for (let i = 1; i <= 7; i++) for (let j = 1; j <= 7; j++) {
    const x = s[0] * i / 8, y = s[1] * j / 8;
    for (const fz of [0.5, 0.25, 0.75]) {
      const down = cast(x, y, s[2] * fz, 1e-4, 2e-4, -1);
      if (down === Infinity) continue;
      const floor = s[2] * fz - down;
      const up = cast(x, y, floor + 0.05, 2e-4, 1e-4, 1);
      if (up === Infinity) continue;
      const z = Math.min(floor + 1.5, floor + 0.05 + up / 2);
      if (enclosed(x, y, z)) { spots.push({ x, y, z }); break; }
    }
  }
  const P = pts.model;
  if (!spots.length) {
    P.lis = { x: s[0] / 2, y: s[1] / 2, z: Math.min(1.5, s[2] / 2) };
    P.src = { x: s[0] * 0.3, y: s[1] / 2, z: Math.min(1.5, s[2] / 2) };
  } else {
    const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    const mid = { x: s[0] / 2, y: s[1] / 2, z: 0 };
    const dm = p => Math.hypot(p.x - mid.x, p.y - mid.y);
    const L = spots.reduce((a, b) => (dm(b) < dm(a) ? b : a));
    const want = 0.3 * Math.max(...s);
    const score = p => {
      const dd = d(p, L);
      const blocked = cast(L.x, L.y, L.z, p.x - L.x, p.y - L.y, p.z - L.z, dd) < dd;
      return Math.abs(dd - want) + (blocked ? want : 0) + (dd < 0.5 ? 1e9 : 0);
    };
    const S = spots.reduce((a, b) => (score(b) < score(a) ? b : a));
    P.lis = { ...L };
    P.src = S === L ? { x: L.x - Math.min(2, s[0] * 0.2), y: L.y, z: L.z } : { ...S };
  }
  if (mode === 'model') { src = P.src; lis = P.lis; }
  updatePlacement();
}

function updatePlacement() {
  if (!model) return;
  const S = pts.model.src, L = pts.model.lis;
  const dd = Math.hypot(S.x - L.x, S.y - L.y, S.z - L.z);
  place = {
    srcFloor: floorUnder(S.x, S.y, S.z), lisFloor: floorUnder(L.x, L.y, L.z),
    srcIn: enclosed(S.x, S.y, S.z), lisIn: enclosed(L.x, L.y, L.z),
    los: !(cast(S.x, S.y, S.z, L.x - S.x, L.y - S.y, L.z - S.z, dd) < dd)
  };
}

function guessMetres(L) {
  if (L > 2000) return { m: L / 1000, unit: 'mm' };
  if (L > 300) return { m: L / 100, unit: 'cm' };
  if (L < 1) return { m: 20, unit: '?' };
  return { m: L, unit: 'm' };
}

function upFor(hint) { return modelUpSel.value === 'auto' ? hint : modelUpSel.value; }

function loadBuiltin(key) {
  const b = BUILTINS[key];
  if (!b) return;
  const soup = b.make();
  const { size } = meshBounds(soup);
  prepareModel(soup, 'z', b.name, Math.max(...size), b.surfaces);
  modelInfo.textContent = b.name + ' · ' + model.tris + ' triangles' + (key === 'box' ? ' · same as box mode' : '');
  afterModelChange();
}

function loadFileModel() {
  const f = loadedFile;
  const raw = meshBounds(f.soup);
  const g = guessMetres(Math.max(...raw.size));
  prepareModel(f.soup, upFor(f.upHint), f.name, g.m, null);
  modelInfo.textContent = f.name + ' · ' + f.trisIn + ' → ' + model.tris + ' tri · units ' + g.unit + (model.closed ? '' : ' · open mesh');
  afterModelChange();
}

function afterModelChange() {
  if (mode === 'model') { src = pts.model.src; lis = pts.model.lis; }
  syncSliders();
  scheduleCompute(0);
  updateReadouts();
  glitch = Math.max(glitch, 0.8);
}

modelSrcSel.addEventListener('change', () => {
  if (modelSrcSel.value === 'file') { if (loadedFile) loadFileModel(); }
  else loadBuiltin(modelSrcSel.value);
});
modelUpSel.addEventListener('change', () => {
  if (modelSrcSel.value === 'file' && loadedFile) loadFileModel();
});
modelRaysSel.addEventListener('change', () => scheduleCompute(0));
$('model-size').addEventListener('input', e => {
  if (!model) return;
  const s = parseFloat(e.target.value), r = s / model.scale;
  applyScale(s);
  for (const p of [pts.model.src, pts.model.lis]) { p.x *= r; p.y *= r; p.z *= r; }
  syncSliders();
  updatePlacement();
  scheduleCompute();
});
$('model-load').addEventListener('click', () => modelFile.click());
modelFile.addEventListener('change', () => { importFiles([...modelFile.files]); modelFile.value = ''; });

async function importFiles(fileList) {
  showToast('IMPORTING…', 60000);
  modelInfo.textContent = 'reading ' + fileList.map(f => f.name).join(', ');
  try {
    const files = await Promise.all(fileList.map(async f => ({ name: f.name, buffer: await f.arrayBuffer() })));
    await new Promise(r => setTimeout(r, 30)); // let the toast draw
    const res = await importModel(files);
    const trisIn = res.soup.length / 9;
    loadedFile = { name: res.name, soup: simplifyMesh(res.soup, 12000), upHint: res.upHint, trisIn };
    let opt = modelSrcSel.querySelector('option[value="file"]');
    if (!opt) { opt = document.createElement('option'); opt.value = 'file'; modelSrcSel.appendChild(opt); }
    opt.textContent = res.name.slice(0, 28);
    modelSrcSel.value = 'file';
    if (mode !== 'model') setMode('model');
    loadFileModel();
    showToast('MODEL LOADED');
  } catch (err) {
    console.warn(err);
    modelInfo.textContent = 'import failed: ' + err.message;
    showToast('IMPORT FAILED');
  }
}

/* ---------- Model: ray tracing in a worker ---------- */

// The rays are shared among a few workers; their histograms are summed, then one worker
// rebuilds the pressure response
const TRACE_WORKERS = clamp((navigator.hardwareConcurrency || 2) - 1, 1, 4);

function stopTrace() {
  for (const w of traceWorkers) w.terminate();
  traceWorkers = [];
}

function startTrace() {
  stopTrace();
  const id = ++traceId;
  traceProgress = 0;
  const m = model;
  const S = pts.model.src, L = pts.model.lis;
  const rays = parseInt(modelRaysSel.value, 10);
  const parts = Math.min(TRACE_WORKERS, Math.ceil(rays / 2000));
  const common = {
    id, parts, pos: m.pos, triMat: m.triMat,
    alpha: [MATERIALS[surfaces.walls], MATERIALS[surfaces.floor], MATERIALS[surfaces.ceiling]],
    scatter: SCATTER, src: [S.x, S.y, S.z], ears: [[L.x - EAR, L.y, L.z], [L.x + EAR, L.y, L.z]],
    rays, vol: m.vol, maxLen: MAX_LEN_S
  };
  const t0 = performance.now();
  const progress = new Array(parts).fill(0);
  const results = [];
  const fail = msg => {
    if (id !== traceId) return;
    stopTrace();
    computing = false;
    showToast('TRACE FAILED');
    modelInfo.textContent = 'trace failed: ' + msg;
  };
  const finish = r => {
    if (id !== traceId) return;
    stopTrace();
    computing = false;
    const res = {
      kind: 'model', data: r.data, sr: SR, N: r.N, lenS: r.lenS, capped: r.lenS >= MAX_LEN_S - 0.01,
      V: m.vol, S: m.area, dDirect: r.dDirect, tMix: null, ...displayCurves(r.data, SR), m: measureIR(r.data, SR),
      trace: {
        rays, workers: parts, lost: results.reduce((a, x) => a + x.lost, 0) / rays,
        bounces: results.reduce((a, x) => a + x.bounces, 0) / rays, recR: r.recR, blocked: r.blocked,
        dDirect: r.dDirect, ms: performance.now() - t0, paths: results.find(x => x.part === 0).paths
      }
    };
    if (mode === 'model' && model === m) { ir = res; irBuffer = null; }
    else if (model === m) irByMode.model = res;
    updateReadouts();
  };
  for (let part = 0; part < parts; part++) {
    const w = new Worker('script/ir_worker.js');
    traceWorkers.push(w);
    w.onerror = e => { e.preventDefault(); fail(e.message || 'worker error'); };
    w.onmessage = e => {
      const r = e.data;
      if (r.id !== traceId) return;
      if (r.error) { fail(r.error); return; }
      if (r.progress !== undefined) {
        progress[r.part] = r.progress;
        traceProgress = 0.97 * progress.reduce((a, b) => a + b, 0) / parts;
        return;
      }
      if (r.done) { finish(r); return; }
      // a share of the rays is done
      results.push(r);
      progress[r.part] = 1;
      if (results.length < parts) return;
      const hist = results[0].hist;
      for (const x of results.slice(1)) {
        for (let k = 0; k < 2; k++) for (let b = 0; b < hist[k].length; b++) {
          const into = hist[k][b], from = x.hist[k][b];
          for (let i = 0; i < into.length; i++) into[i] += from[i];
        }
      }
      // the first worker builds the response; the others can go
      for (const o of traceWorkers.slice(1)) o.terminate();
      traceWorkers = traceWorkers.slice(0, 1);
      traceWorkers[0].postMessage({ type: 'synth', id, hist, rays, pos: m.pos, src: common.src, ears: common.ears, vol: m.vol, maxLen: MAX_LEN_S },
        hist.flat().map(h => h.buffer));
    };
    w.postMessage({ ...common, part });
  }
}

/* ---------- Library of measured IRs ---------- */

// Lists a public Nextcloud share (folders included) over WebDAV
async function listShare(shareUrl) {
  const u = new URL(shareUrl);
  const [pre, tok] = u.pathname.split('/s/');
  if (!tok) throw new Error('not a share link');
  const base = u.origin + pre.replace(/\/index\.php$/, '');
  const token = tok.replace(/\/+$/, '');
  const MARK = '/public.php/webdav/';
  const dav = base + MARK;
  const pub = base + '/public.php/dav/files/' + encodeURIComponent(token) + '/';
  const auth = 'Basic ' + btoa(token + ':');
  const enc = segs => segs.map(encodeURIComponent).join('/');
  const out = [];
  const queue = [[]];
  while (queue.length && out.length < 3000) {
    const segs = queue.shift();
    const res = await fetch(dav + enc(segs) + (segs.length ? '/' : ''), { method: 'PROPFIND', headers: { Authorization: auth, Depth: '1' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const xml = new DOMParser().parseFromString(await res.text(), 'text/xml');
    for (const r of xml.getElementsByTagNameNS('DAV:', 'response')) {
      const href = r.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent;
      if (!href) continue;
      const path = new URL(href, dav).pathname;
      const i = path.indexOf(MARK);
      const s = (i >= 0 ? path.slice(i + MARK.length) : '').split('/').filter(Boolean).map(decodeURIComponent);
      if (s.join('/') === segs.join('/')) continue;
      if (r.getElementsByTagNameNS('DAV:', 'collection').length) { if (s.length < 6) queue.push(s); continue; }
      out.push({ path: s.join('/'), url: pub + enc(s) });
    }
  }
  return out;
}

const stem = p => p.replace(/\.[^./]+$/, '');
const hasExt = (n, list) => list.some(e => n.toLowerCase().endsWith(e));

// Audio files become entries; a text file with the same name is the credit
function makeEntries(items) {
  const texts = new Map();
  for (const it of items) if (hasExt(it.path, TEXT_EXTS)) texts.set(stem(it.path).toLowerCase(), it);
  return items.filter(it => hasExt(it.path, AUDIO_EXTS)).map(it => {
    const segs = it.path.split('/');
    const file = segs.pop();
    const name = (segs.length ? segs[segs.length - 1] + ' / ' : '') + stem(file);
    return { name, fileName: file, url: it.url, file: it.file, credit: texts.get(stem(it.path).toLowerCase()) || null };
  });
}

function fillLibList(selectName) {
  libList.textContent = '';
  if (!libEntries.length) {
    const o = document.createElement('option');
    o.textContent = IR_LIBRARY_URL ? 'empty · load files' : 'no online library · load files';
    o.value = '';
    libList.appendChild(o);
    return;
  }
  libEntries.forEach((e, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = e.name;
    libList.appendChild(o);
  });
  if (selectName !== undefined) libList.value = String(libEntries.findIndex(e => e.name === selectName));
}

async function refreshLibrary() {
  fillLibList();
  libCredit.textContent = 'drop .wav files here or load them; a .txt with the same name is shown as credit.';
  if (!IR_LIBRARY_URL) return;
  libCredit.textContent = 'listing the library…';
  try {
    const remote = makeEntries(await listShare(IR_LIBRARY_URL));
    libEntries = libEntries.filter(e => e.file).concat(remote);
    fillLibList();
    libCredit.textContent = remote.length + ' impulse responses online. pick one.';
  } catch (err) {
    console.warn(err);
    libCredit.textContent = 'library unreachable (' + err.message + '). local files still work.';
  }
}

function addLocalLibFiles(files) {
  const items = files.map(f => ({ path: f.name, file: f }));
  const entries = makeEntries(items);
  if (!entries.length) { showToast('NO AUDIO FILE'); return; }
  const names = new Set(entries.map(e => e.name));
  libEntries = entries.concat(libEntries.filter(e => !names.has(e.name)));
  fillLibList(entries[0].name);
  if (mode !== 'library') setMode('library');
  loadLibEntry(entries[0]);
}

// Original sample rate and channel count, read from a WAV header (decodeAudioData resamples)
function wavInfo(bytes) {
  const v = new DataView(bytes);
  if (bytes.byteLength < 44 || v.getUint32(0) !== 0x52494646) return null;
  let p = 12;
  while (p + 8 <= bytes.byteLength) {
    const id = v.getUint32(p), len = v.getUint32(p + 4, true);
    if (id === 0x666d7420) return { channels: v.getUint16(p + 10, true), sr: v.getUint32(p + 12, true), bits: v.getUint16(p + 22, true) };
    p += 8 + len + (len & 1);
  }
  return null;
}

async function loadLibEntry(entry) {
  if (!entry || libLoading) return;
  ensureAudio();
  libLoading = true;
  stopPlaying();
  showToast('LOADING…', 60000);
  try {
    const bytes = entry.file ? await entry.file.arrayBuffer() : await (await fetch(entry.url).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r;
    })).arrayBuffer();
    const buf = await audioCtx.decodeAudioData(bytes.slice(0));
    const nc = buf.numberOfChannels;
    // mono -> both ears; stereo as is; more channels (B-format, arrays): the first one (W / omni)
    const a = buf.getChannelData(0), b = nc === 2 ? buf.getChannelData(1) : a;
    let peak = 0;
    for (let i = 0; i < a.length; i++) peak = Math.max(peak, Math.abs(a[i]), Math.abs(b[i]));
    const g = peak > 0 ? 0.891 / peak : 1;
    const data = [a.map(x => x * g), b.map(x => x * g)];
    const info = wavInfo(bytes) || { channels: nc, sr: buf.sampleRate, bits: null };
    let credit = '';
    if (entry.credit) {
      try {
        credit = entry.credit.file ? await entry.credit.file.text() : await (await fetch(entry.credit.url)).text();
      } catch (e) { credit = ''; }
    }
    ir = {
      kind: 'library', data, sr: buf.sampleRate, N: buf.length, lenS: buf.duration, capped: false, tMix: null,
      ...displayCurves(data, buf.sampleRate), m: measureIR(data, buf.sampleRate),
      lib: { name: entry.name, fileName: entry.fileName, bytes, channels: info.channels, origSr: info.sr, bits: info.bits, usedFirst: nc > 2 }
    };
    irBuffer = null;
    libCredit.textContent = credit.trim().slice(0, 1200) || 'no credit file found for this response.';
    showToast('LOADED', 1200);
    glitch = 1;
  } catch (err) {
    console.warn(err);
    showToast('CANNOT DECODE');
    libCredit.textContent = 'could not load ' + entry.name + ': ' + err.message;
  }
  libLoading = false;
  updateReadouts();
}

libList.addEventListener('change', () => { const e = libEntries[parseInt(libList.value, 10)]; if (e) loadLibEntry(e); });
$('lib-load').addEventListener('click', () => libFile.click());
libFile.addEventListener('change', () => { addLocalLibFiles([...libFile.files]); libFile.value = ''; });

// Drop a model or audio files on the screen
vizWrapper.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
vizWrapper.addEventListener('drop', e => {
  e.preventDefault();
  if (startScreen.style.display !== 'none') return;
  const files = [...e.dataTransfer.files];
  if (files.some(f => MODEL_EXTS.includes(extOfName(f.name)))) importFiles(files);
  else if (files.some(f => hasExt(f.name, AUDIO_EXTS))) addLocalLibFiles(files);
  else showToast('UNKNOWN FILE TYPE');
});

/* ---------- Compute scheduling ---------- */

function scheduleCompute(delay) {
  if (mode === 'library') return;
  clearTimeout(computeTimer);
  computing = true;
  if (mode === 'model') {
    if (!model) return;
    stopTrace();
    traceId++; // results of a running trace are now stale
    traceProgress = 0;
    computeTimer = setTimeout(startTrace, delay === undefined ? 450 : delay);
    return;
  }
  computeTimer = setTimeout(() => {
    ir = computeIR();
    computing = false;
    irBuffer = null; // rebuilt for playback on demand
    updateReadouts();
  }, delay === undefined ? 180 : delay);
}

function updateReadouts() {
  downloadBtn.disabled = !ir;
  impulseBtn.disabled = listenBtn.disabled = !(ir && audioCtx);
}

/* ---------- Audio: pre-listen ---------- */

function ensureAudio() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  try { audioCtx = new AC({ sampleRate: SR }); } catch (e) { audioCtx = new AC(); }
  limiter = audioCtx.createDynamicsCompressor();
  limiter.threshold.value = -1.5;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  limiter.connect(audioCtx.destination);
}

function getIrBuffer() {
  if (!irBuffer && ir) {
    const sr = audioCtx.sampleRate, from = ir.sr;
    if (sr === from) {
      irBuffer = audioCtx.createBuffer(2, ir.N, sr);
      irBuffer.copyToChannel(ir.data[0], 0);
      irBuffer.copyToChannel(ir.data[1], 1);
    } else {
      // linear resampling to the context rate (ConvolverNode requires it)
      const n = Math.floor(ir.N * sr / from);
      irBuffer = audioCtx.createBuffer(2, n, sr);
      for (let c = 0; c < 2; c++) {
        const s = ir.data[c], d = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const t = i * from / sr, j = Math.floor(t), f = t - j;
          d[i] = s[j] * (1 - f) + (s[j + 1] || 0) * f;
        }
        irBuffer.copyToChannel(d, c);
      }
    }
  }
  return irBuffer;
}

const testCache = {};
function testSound(kind) {
  if (testCache[kind]) return testCache[kind];
  const sr = audioCtx.sampleRate;
  const len = Math.round((kind === 'drums' ? 1.1 : kind === 'sweep' ? 0.7 : 0.3) * sr);
  const d = new Float32Array(len);
  const noise = () => Math.random() * 2 - 1;
  if (kind === 'clap') {
    // A few dense bursts, like hands
    for (const [t0, tau] of [[0, 0.004], [0.011, 0.004], [0.022, 0.004], [0.034, 0.03]]) {
      const i0 = Math.round(t0 * sr);
      for (let i = i0; i < len; i++) d[i] += noise() * Math.exp(-(i - i0) / (tau * sr));
    }
    biquad(d, 'bp', 1100, 0.9, sr);
  } else if (kind === 'drums') {
    const hit = (t0, fn) => { const i0 = Math.round(t0 * sr); for (let i = i0; i < len; i++) d[i] += fn((i - i0) / sr); };
    for (const t0 of [0, 0.5]) {
      let ph = 0;
      const i0 = Math.round(t0 * sr);
      for (let i = i0; i < len; i++) {
        const t = (i - i0) / sr;
        ph += 2 * Math.PI * (48 + 90 * Math.exp(-t / 0.035)) / sr;
        d[i] += Math.sin(ph) * Math.exp(-t / 0.16);
      }
    }
    for (const t0 of [0.25, 0.75]) hit(t0, t => (noise() * 0.6 + Math.sin(2 * Math.PI * 190 * t) * 0.5) * Math.exp(-t / 0.06));
    const hats = new Float32Array(len);
    for (let k = 0; k < 8; k++) {
      const i0 = Math.round(k * 0.125 * sr);
      for (let i = i0; i < len; i++) hats[i] += noise() * 0.35 * Math.exp(-(i - i0) / (0.012 * sr));
    }
    biquad(hats, 'hp', 7000, Math.SQRT1_2, sr);
    for (let i = 0; i < len; i++) d[i] += hats[i];
  } else {
    // Exponential sine sweep 80 Hz - 10 kHz
    const T = 0.6, f1 = 80, f2 = 10000, K = T / Math.log(f2 / f1);
    for (let i = 0; i < T * sr; i++) {
      const t = i / sr;
      const fade = Math.min(1, t / 0.01, (T - t) / 0.01);
      d[i] = 0.6 * fade * Math.sin(2 * Math.PI * f1 * K * (Math.exp(t / K) - 1));
    }
  }
  let peak = 0;
  for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]));
  const buf = audioCtx.createBuffer(1, len, sr);
  for (let i = 0; i < len; i++) d[i] *= 0.8 / (peak || 1);
  buf.copyToChannel(d, 0);
  return (testCache[kind] = buf);
}

function stopPlaying() {
  if (playing) { try { playing.node.stop(); } catch (e) { /* already ended */ } }
  playing = null;
}

function playImpulse() {
  if (!audioCtx || !ir || computing) return;
  if (audioCtx.state === 'suspended') audioCtx.resume();
  stopPlaying();
  const node = audioCtx.createBufferSource();
  node.buffer = getIrBuffer();
  const g = audioCtx.createGain();
  g.gain.value = 0.8;
  node.connect(g); g.connect(limiter);
  node.start();
  playing = { node, start: audioCtx.currentTime, dur: ir.lenS, kind: 'impulse' };
  node.onended = () => { if (playing && playing.node === node) playing = null; };
  startWave();
  glitch = 1;
}

function listen() {
  if (!audioCtx || !ir || computing) return;
  if (audioCtx.state === 'suspended') audioCtx.resume();
  stopPlaying();
  const node = audioCtx.createBufferSource();
  node.buffer = testSound(testSel.value);
  const conv = audioCtx.createConvolver();
  conv.normalize = true;
  conv.buffer = getIrBuffer();
  const g = audioCtx.createGain();
  g.gain.value = 0.9;
  node.connect(conv); conv.connect(g); g.connect(limiter);
  node.start();
  const lenS = ir.lenS;
  playing = { node, start: audioCtx.currentTime, dur: node.buffer.duration + lenS, kind: testSel.value };
  node.onended = () => {
    // keep the reverb tail visible on the plot until it has rung out
    setTimeout(() => { if (playing && playing.node === node) playing = null; }, lenS * 1000);
  };
  startWave();
  glitch = 0.7;
}

/* ---------- WAV export ---------- */

function encodeWav(chs, sr) {
  const n = chs[0].length, nc = chs.length, bps = 3;
  const buf = new ArrayBuffer(44 + n * nc * bps);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * nc * bps, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nc, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nc * bps, true); v.setUint16(32, nc * bps, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, n * nc * bps, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      const x = Math.round(clamp(chs[c][i], -1, 1) * 8388607);
      v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255);
      o += 3;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'space';

function download() {
  if (!ir || computing) return;
  let name, blob;
  if (ir.kind === 'library') {
    // the original file, untouched
    name = ir.lib.fileName;
    blob = new Blob([ir.lib.bytes], { type: 'application/octet-stream' });
  } else if (ir.kind === 'model') {
    const t = ir.m.broadband.t30;
    name = 'ivopa_ir_' + slug(model.name) + '_' + model.scale.toFixed(0) + 'm_t30' + (t ? t.toFixed(2) : 'na') + 's.wav';
    blob = encodeWav(ir.data, SR);
  } else {
    name = 'ivopa_ir_' + room.x.toFixed(1) + 'x' + room.y.toFixed(1) + 'x' + room.z.toFixed(1) + 'm_rt' + ir.rt[3].toFixed(2) + 's.wav';
    blob = encodeWav(ir.data, SR);
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  showToast(ir.kind === 'library' ? 'FILE SAVED' : 'WAV SAVED');
}

impulseBtn.addEventListener('click', playImpulse);
listenBtn.addEventListener('click', listen);
downloadBtn.addEventListener('click', download);

/* ---------- Start & keys ---------- */

startBtn.addEventListener('click', () => {
  ensureAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  startScreen.style.display = 'none';
  updateReadouts();
  glitch = 1;
});

window.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = e.target.tagName;
  if (tag === 'SELECT' || (tag === 'BUTTON' && (e.code === 'Space' || e.code === 'Enter'))) return;
  if (startScreen.style.display !== 'none') return;
  switch (e.code) {
    case 'Space': e.preventDefault(); playImpulse(); break;
    case 'KeyL': e.preventDefault(); listen(); break;
    case 'KeyD': e.preventDefault(); download(); break;
    case 'KeyM': {
      e.preventDefault();
      const order = ['box', 'model', 'library'];
      setMode(order[(order.indexOf(mode) + 1) % 3]);
      break;
    }
    case 'KeyR': e.preventDefault(); resetView(); break;
    case 'KeyH': e.preventDefault(); toggleHiRes(); break;
    case 'KeyI': e.preventDefault(); toggleSidebar(); break;
    case 'KeyF': e.preventDefault(); toggleFullscreen(); break;
  }
});

/* ---------- 3D view ---------- */

const BASE_H = 270;
const FONT = '"Source Code Pro", monospace';
let W = 480, H = BASE_H, u = 1;
let hiRes = true;
let yaw = -0.62, pitch = 0.42, zoom = 1;
let glitch = 0;
let lastFrameAt = 0;
let wave = null; // { start } slow-motion wavefronts / traced rays
let dragging = null;

const scene = document.createElement('canvas');
const sctx = scene.getContext('2d', { alpha: false });

const grain = document.createElement('canvas');
grain.width = grain.height = 128;
(() => {
  const g = grain.getContext('2d');
  const img = g.createImageData(128, 128);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.random() * 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
})();
const grainPattern = ctx.createPattern(grain, 'repeat');

// Points evenly spread on a unit sphere (for the wavefronts)
const SPHERE = (() => {
  const n = 2400, out = [];
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * i + 1) / n, r = Math.sqrt(1 - y * y);
    out.push([Math.cos(ga * i) * r, Math.sin(ga * i) * r, y]);
  }
  return out;
})();

function resize() {
  const rect = vizWrapper.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  H = hiRes ? Math.max(BASE_H, Math.min(1080, Math.round(rect.height * (window.devicePixelRatio || 1)))) : BASE_H;
  u = H / BASE_H;
  W = Math.max(160, Math.round(H * rect.width / rect.height));
  canvas.width = scene.width = W;
  canvas.height = scene.height = H;
}
new ResizeObserver(resize).observe(vizWrapper);
resize();

function toggleHiRes() { hiRes = !hiRes; resize(); showToast(hiRes ? 'HIGH RES' : 'LOW RES'); }
function resetView() { yaw = -0.62; pitch = 0.42; zoom = 1; showToast('VIEW RESET'); }

canvas.addEventListener('pointerdown', e => {
  dragging = { x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId);
  vizWrapper.classList.add('grabbing');
});
canvas.addEventListener('pointermove', e => {
  if (!dragging) return;
  yaw += (e.clientX - dragging.x) * 0.008;
  pitch = clamp(pitch + (e.clientY - dragging.y) * 0.006, 0.02, 1.45);
  dragging = { x: e.clientX, y: e.clientY };
});
const endDrag = () => { dragging = null; vizWrapper.classList.remove('grabbing'); };
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  zoom = clamp(zoom * Math.exp(-e.deltaY * 0.001), 0.45, 3.5);
}, { passive: false });

// Space coordinates (x width, y depth, z height) -> screen
let cam = null;
function setupCamera() {
  const E = ext();
  const diag = Math.hypot(E.x, E.y, E.z);
  const dist = diag * 1.7;
  cam = {
    cx: E.x / 2, cyy: E.y / 2, cz: E.z / 2,
    cy: Math.cos(yaw), sy: Math.sin(yaw), cp: Math.cos(pitch), sp: Math.sin(pitch),
    dist, diag, focal: dist * (Math.min(H - 110 * u, W * 0.8) * 0.95 / diag) * zoom,
    ox: W / 2, oy: (H - 66 * u) / 2 + 12 * u
  };
}
function project(x, y, z) {
  const px = x - cam.cx, py = y - cam.cyy, pz = z - cam.cz;
  const x1 = px * cam.cy - py * cam.sy;
  const y1 = px * cam.sy + py * cam.cy;
  const v = pz * cam.cp + y1 * cam.sp;
  const depth = y1 * cam.cp - pz * cam.sp;
  const s = cam.focal / (cam.dist + depth);
  return [cam.ox + x1 * s, cam.oy - v * s, depth];
}

const ink = a => `rgba(232, 232, 232, ${a})`;

function line(c, a, b, alpha, width = 1, dash = null) {
  const p = project(...a), q = project(...b);
  c.strokeStyle = ink(alpha);
  c.lineWidth = Math.max(1, width * u);
  c.setLineDash(dash ? dash.map(d => d * u) : []);
  c.beginPath();
  c.moveTo(p[0], p[1]);
  c.lineTo(q[0], q[1]);
  c.stroke();
}

function label(c, text, at, dx = 4, dy = -4, alpha = 0.75) {
  const p = project(...at);
  c.fillStyle = ink(alpha);
  c.fillText(text, p[0] + dx * u, p[1] + dy * u);
}

function sizeLabels(c, X, Y, Z) {
  c.font = `400 ${Math.round(7 * u)}px ${FONT}`;
  c.textBaseline = 'middle';
  c.textAlign = 'center';
  label(c, X.toFixed(1) + ' m', [X / 2, 0, 0], 0, 7, 0.45);
  label(c, Y.toFixed(1) + ' m', [X, Y / 2, 0], 0, 7, 0.45);
  label(c, Z.toFixed(1) + ' m', [0, 0, Z / 2], -18, 0, 0.45);
}

function drawRoom(c) {
  const { x: X, y: Y, z: Z } = room;
  const diag = Math.hypot(X, Y, Z);
  // Floor grid, 1 m (or coarser in big rooms)
  const step = Math.max(X, Y) > 24 ? 5 : Math.max(X, Y) > 12 ? 2 : 1;
  for (let x = step; x < X; x += step) line(c, [x, 0, 0], [x, Y, 0], 0.07);
  for (let y = step; y < Y; y += step) line(c, [0, y, 0], [X, y, 0], 0.07);
  // Edges, dimmer with distance: a ghost of a volume
  const V = [[0, 0, 0], [X, 0, 0], [X, Y, 0], [0, Y, 0], [0, 0, Z], [X, 0, Z], [X, Y, Z], [0, Y, Z]];
  const E = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  for (const [a, b] of E) {
    const mid = V[a].map((v, i) => (v + V[b][i]) / 2);
    const depth = project(...mid)[2] / diag; // about -0.5 (near) .. 0.5 (far)
    line(c, V[a], V[b], clamp(0.85 - depth * 0.9, 0.25, 0.95), 1);
  }
  sizeLabels(c, X, Y, Z);
}

// The model: outline edges, three brightness levels by depth (one path each)
function drawModel(c) {
  if (!model) return;
  const { x: X, y: Y, z: Z } = ext();
  // faint bounding box corners
  const V = [[0, 0, 0], [X, 0, 0], [X, Y, 0], [0, Y, 0]];
  for (let i = 0; i < 4; i++) line(c, V[i], V[(i + 1) % 4], 0.06, 1, [1, 3]);
  const o = model.outline, diag = cam.diag;
  const paths = [new Path2D(), new Path2D(), new Path2D()];
  for (let i = 0; i < o.length; i += 6) {
    const p = project(o[i], o[i + 1], o[i + 2]), q = project(o[i + 3], o[i + 4], o[i + 5]);
    const d = (p[2] + q[2]) / 2 / diag; // -0.5 near .. 0.5 far
    const k = d < -0.12 ? 0 : d < 0.12 ? 1 : 2;
    paths[k].moveTo(p[0], p[1]);
    paths[k].lineTo(q[0], q[1]);
  }
  c.setLineDash([]);
  c.lineWidth = Math.max(1, u * 0.8);
  [0.8, 0.45, 0.22].forEach((a, k) => { c.strokeStyle = ink(a); c.stroke(paths[k]); });
  sizeLabels(c, X, Y, Z);
}

// First-order reflection paths: mirror the source in each wall, intersect with the wall
function firstOrderPaths() {
  const paths = [];
  const walls = [['x', 0, 'walls'], ['x', room.x, 'walls'], ['y', 0, 'walls'], ['y', room.y, 'walls'], ['z', 0, 'floor'], ['z', room.z, 'ceiling']];
  for (const [k, w, part] of walls) {
    const img = { ...src, [k]: 2 * w - src[k] };
    const t = (w - img[k]) / (lis[k] - img[k]);
    const P = { x: img.x + (lis.x - img.x) * t, y: img.y + (lis.y - img.y) * t, z: img.z + (lis.z - img.z) * t };
    P.g = Math.sqrt(1 - MATERIALS[surfaces[part]][3]);
    paths.push(P);
  }
  return paths;
}

function drawPoints(c) {
  const S = [src.x, src.y, src.z], L = [lis.x, lis.y, lis.z];
  let srcFloor = 0, lisFloor = 0, los = true;
  if (mode === 'box') {
    for (const P of firstOrderPaths()) {
      const p = [P.x, P.y, P.z];
      line(c, S, p, 0.25 * P.g, 1, [2, 3]);
      line(c, p, L, 0.25 * P.g, 1, [2, 3]);
    }
  } else if (place) {
    srcFloor = place.srcFloor; lisFloor = place.lisFloor; los = place.los;
  }
  line(c, S, L, los ? 0.75 : 0.35, 1, los ? null : [1, 3]);
  // Drop lines to the floor give the height
  if (srcFloor !== null) line(c, S, [src.x, src.y, srcFloor], 0.3, 1, [1, 2]);
  if (lisFloor !== null) line(c, L, [lis.x, lis.y, lisFloor], 0.3, 1, [1, 2]);

  const ps = project(...S), pl = project(...L);
  const r = 4 * u;
  c.fillStyle = '#e8e8e8';
  c.beginPath();
  c.moveTo(ps[0], ps[1] - r); c.lineTo(ps[0] + r, ps[1]); c.lineTo(ps[0], ps[1] + r); c.lineTo(ps[0] - r, ps[1]);
  c.closePath(); c.fill();
  c.strokeStyle = '#e8e8e8';
  c.lineWidth = Math.max(1, u);
  c.setLineDash([]);
  c.beginPath(); c.arc(pl[0], pl[1], r, 0, Math.PI * 2); c.stroke();
  for (const s of [-1, 1]) {
    const e = project(lis.x + s * EAR * 3, lis.y, lis.z);
    c.fillRect(e[0] - u, e[1] - u, 2 * u, 2 * u);
  }
  c.font = `600 ${Math.round(7 * u)}px ${FONT}`;
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillStyle = ink(0.85);
  const out = mode === 'model' && place;
  c.fillText('source' + (out && !place.srcIn ? ' (outside?)' : ''), ps[0] + 7 * u, ps[1]);
  c.fillText('listener' + (out && !place.lisIn ? ' (outside?)' : ''), pl[0] + 7 * u, pl[1]);
}

/* Slow-motion wavefronts: the direct sphere and its mirror images (up to 2 reflections),
   clipped to the room; brightness follows the energy each front still carries */
function waveImages() {
  const list = [];
  const ax = axisImages(src.x, room.x, 1), ay = axisImages(src.y, room.y, 1), az = axisImages(src.z, room.z, 1);
  const g = part => Math.sqrt(1 - MATERIALS[surfaces[part]][3]);
  for (const a of ax) for (const b of ay) for (const c of az) {
    const n = a.n + b.n + c.n;
    if (n <= 2) list.push({ x: a.p, y: b.p, z: c.p, g: Math.pow(g('walls'), a.n + b.n) * Math.pow(g('floor'), c.n0) * Math.pow(g('ceiling'), c.n1), n });
  }
  return list;
}

function startWave() {
  if (mode === 'box') wave = { start: performance.now(), images: waveImages() };
  else if (mode === 'model' && ir && ir.trace) wave = { start: performance.now(), paths: ir.trace.paths };
  else wave = null;
}

function drawWave(c, now) {
  if (!wave) return null;
  if (wave.paths) return drawRays(c, now);
  const diag = Math.hypot(room.x, room.y, room.z);
  const tEnd = 1.6 * diag / C;          // acoustic time shown
  const ANIM = 2600;                     // ms on screen
  const k = (now - wave.start) / ANIM;
  if (k >= 1) { wave = null; return null; }
  const tAc = k * tEnd;
  const R = tAc * C;
  const eps = 1e-6;
  const dot = Math.max(1, Math.round(u));
  const L = [room.x, room.y, room.z];
  const FACES = [[0, 0], [0, room.x], [1, 0], [1, room.y], [2, 0], [2, room.z]];
  for (const img of wave.images) {
    // brightness: energy left after the walls, spherical spreading (softened), fading out
    const a = img.g * Math.sqrt(Math.min(1, 2 / Math.max(R, 0.5))) * Math.sqrt(1 - k) * (img.n === 0 ? 1 : img.n === 1 ? 0.75 : 0.5);
    if (a < 0.03) continue;
    c.fillStyle = ink(Math.min(0.95, a));
    const C3 = [img.x, img.y, img.z];
    // Where the front meets each surface: a circle in that plane, kept inside the face
    for (const [ax, w] of FACES) {
      const d = Math.abs(w - C3[ax]);
      if (d > R) continue;
      const rc = Math.sqrt(R * R - d * d);
      const a1 = (ax + 1) % 3, a2 = (ax + 2) % 3;
      const M = Math.max(24, Math.min(img.n === 2 ? 160 : 320, Math.round(rc * 36)));
      const P = [0, 0, 0];
      P[ax] = w;
      for (let j = 0; j < M; j++) {
        const th = j / M * Math.PI * 2;
        P[a1] = C3[a1] + rc * Math.cos(th);
        P[a2] = C3[a2] + rc * Math.sin(th);
        if (P[a1] < -eps || P[a1] > L[a1] + eps || P[a2] < -eps || P[a2] > L[a2] + eps) continue;
        const p = project(P[0], P[1], P[2]);
        c.fillRect(p[0], p[1], dot, dot);
      }
    }
    // The direct front itself while it is still small enough to read as a sphere
    if (img.n === 0 && R < Math.min(...L)) {
      c.fillStyle = ink(Math.min(0.6, a * 0.6));
      for (const [ux, uy, uz] of SPHERE) {
        const x = img.x + ux * R, y = img.y + uy * R, z = img.z + uz * R;
        if (x < -eps || y < -eps || z < -eps || x > room.x + eps || y > room.y + eps || z > room.z + eps) continue;
        const p = project(x, y, z);
        c.fillRect(p[0], p[1], dot, dot);
      }
    }
  }
  return tAc;
}

// Model mode: the first traced rays, in slow motion, each with a short trail
function drawRays(c, now) {
  const tEnd = 2.4 * cam.diag / C;
  const ANIM = 3200;
  const k = (now - wave.start) / ANIM;
  if (k >= 1) { wave = null; return null; }
  const tAc = k * tEnd;
  const R = tAc * C, trail = cam.diag * 0.12;
  const fade = Math.sqrt(1 - k);
  const dot = Math.max(1, Math.round(1.5 * u));
  c.setLineDash([]);
  c.lineWidth = Math.max(1, u * 0.8);
  for (const p of wave.paths) {
    // p: x, y, z, dist per vertex
    const n = p.length / 4;
    let order = 0;
    let head = null;
    const seg = [];
    for (let i = 0; i + 1 < n; i++) {
      const d0 = p[i * 4 + 3], d1 = p[i * 4 + 7];
      if (d1 < R - trail) { order = i + 1; continue; }
      if (d0 > R) break;
      const a = Math.max(d0, R - trail), b = Math.min(d1, R);
      const at = d => {
        const f = (d - d0) / (d1 - d0 || 1);
        return [p[i * 4] + (p[i * 4 + 4] - p[i * 4]) * f, p[i * 4 + 1] + (p[i * 4 + 5] - p[i * 4 + 1]) * f, p[i * 4 + 2] + (p[i * 4 + 6] - p[i * 4 + 2]) * f];
      };
      seg.push(project(...at(a)), project(...at(b)));
      if (d1 >= R) { head = seg[seg.length - 1]; order = i; }
    }
    if (!seg.length) continue;
    const alpha = 0.75 * Math.pow(0.82, order) * fade;
    if (alpha < 0.03) continue;
    c.strokeStyle = ink(alpha * 0.5);
    c.beginPath();
    for (let j = 0; j < seg.length; j += 2) { c.moveTo(seg[j][0], seg[j][1]); c.lineTo(seg[j + 1][0], seg[j + 1][1]); }
    c.stroke();
    if (head) { c.fillStyle = ink(Math.min(0.95, alpha * 1.2)); c.fillRect(head[0] - dot / 2, head[1] - dot / 2, dot, dot); }
  }
  return tAc;
}

// Library: the response itself, left channel up and right channel down, in dB
function drawLibrary(c) {
  const px = v => Math.round(v * u);
  if (!ir) {
    c.font = `400 ${Math.round(8 * u)}px ${FONT}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = ink(0.5);
    c.fillText(libLoading ? 'loading…' : 'pick a measured response, or drop a .wav here', W / 2, H / 2 - px(10));
    return;
  }
  if (!ir.chEnv) {
    const COLS = 400;
    ir.chEnv = ir.data.map(ch => {
      const env = new Float32Array(COLS), step = ch.length / COLS;
      for (let i = 0; i < COLS; i++) {
        let m = 0;
        for (let j = Math.floor(i * step), e = Math.floor((i + 1) * step); j < e; j++) m = Math.max(m, Math.abs(ch[j]));
        env[i] = 20 * Math.log10(m + 1e-9);
      }
      return env;
    });
  }
  const x0 = px(10), x1 = W - px(10);
  const mid = Math.round((px(50) + H - px(70)) / 2), half = Math.round((H - px(70) - px(50)) / 2);
  const cols = ir.chEnv[0].length, wCol = (x1 - x0) / cols;
  c.fillStyle = ink(0.12);
  c.fillRect(x0, mid, x1 - x0, Math.max(1, u));
  ir.chEnv.forEach((env, ch) => {
    c.fillStyle = ink(0.6);
    for (let i = 0; i < cols; i++) {
      const hgt = clamp((env[i] + 60) / 60, 0, 1) * half;
      if (hgt < 0.5) continue;
      c.fillRect(x0 + i * wCol, ch ? mid + u : mid - hgt, Math.max(1, wCol - (u > 1.5 ? 1 : 0)), hgt);
    }
  });
  c.font = `400 ${Math.round(6.5 * u)}px ${FONT}`;
  c.fillStyle = ink(0.45);
  c.textAlign = 'left';
  c.textBaseline = 'top';
  c.fillText('L', x0, mid - half);
  c.textBaseline = 'bottom';
  c.fillText('R  (0 / -60 dB)', x0, mid + half);
}

// Decay plot: peak envelope and Schroeder energy decay, 0 to -60 dB
function drawDecay(c) {
  if (!ir) return;
  const px = v => Math.round(v * u);
  const x0 = px(10), x1 = W - px(10);
  const y0 = H - px(58), h = px(36);
  const toY = db => y0 + clamp(-db / 60, 0, 1) * h;
  c.fillStyle = '#000';
  c.fillRect(x0, y0 - px(2), x1 - x0, h + px(4));
  c.fillStyle = ink(0.06);
  c.fillRect(x0, y0, x1 - x0, h);
  const cols = ir.envDb.length;
  const wCol = (x1 - x0) / cols;
  c.fillStyle = ink(0.35);
  for (let i = 0; i < cols; i++) {
    const y = toY(ir.envDb[i]);
    c.fillRect(x0 + i * wCol, y, Math.max(1, wCol), y0 + h - y);
  }
  c.strokeStyle = ink(0.9);
  c.lineWidth = Math.max(1, u);
  c.setLineDash([]);
  c.beginPath();
  for (let i = 0; i < cols; i++) {
    const x = x0 + i * wCol, y = toY(ir.edcDb[i]);
    if (i) c.lineTo(x, y); else c.moveTo(x, y);
  }
  c.stroke();
  c.font = `400 ${Math.round(6.5 * u)}px ${FONT}`;
  c.textBaseline = 'top';
  c.fillStyle = ink(0.45);
  if (ir.tMix) {
    // mixing time marker
    const mx = x0 + (ir.tMix / ir.lenS) * (x1 - x0);
    c.fillRect(mx, y0, Math.max(1, u), h);
    c.textAlign = 'left';
    c.fillText('mix ' + Math.round(ir.tMix * 1000) + ' ms', mx + px(3), y0 + px(1));
  }
  c.textAlign = 'right';
  c.fillText('energy decay 0 / -60 dB · ' + ir.lenS.toFixed(2) + ' s' + (ir.capped ? ' (capped)' : ''), x1 - px(2), y0 + px(1));
  // playhead
  if (playing && audioCtx) {
    const t = audioCtx.currentTime - playing.start;
    if (t >= 0 && t <= ir.lenS + 2) {
      c.fillStyle = '#e8e8e8';
      c.fillRect(x0 + clamp(t / ir.lenS, 0, 1) * (x1 - x0), y0 - px(2), Math.max(1, px(1)), h + px(4));
    }
  }
}

const fmtS = v => (v === null || v === undefined || !isFinite(v) ? '-' : v.toFixed(2));
function measuredLines(m) {
  return [
    'T30 125-500 ' + m.t30Bands.slice(0, 3).map(fmtS).join(' ') + ' s',
    'T30 1k-4k ' + m.t30Bands.slice(3).map(fmtS).join(' ') + ' s',
    'EDT ' + fmtS(m.broadband.edt) + ' s · C80 ' + m.c80.toFixed(1) + ' dB · D50 ' + Math.round(m.d50 * 100) + ' %'
  ];
}

function osdLines() {
  if (!ir) return [];
  if (ir.kind === 'box') {
    return [
      'V ' + ir.V.toFixed(0) + ' m³ · S ' + ir.S.toFixed(0) + ' m²',
      'RT60 125-500 ' + ir.rt.slice(0, 3).map(v => v.toFixed(2)).join(' ') + ' s',
      'RT60 1k-4k ' + ir.rt.slice(3).map(v => v.toFixed(2)).join(' ') + ' s',
      'T30 measured ' + fmtS(ir.t30) + ' s · C80 ' + ir.m.c80.toFixed(1) + ' dB',
      'DIST ' + ir.dDirect.toFixed(2) + ' m · ' + (ir.dDirect / C * 1000).toFixed(1) + ' ms',
      ir.images + ' REFLECTIONS < ' + Math.round(ir.tMix * 1000) + ' ms',
      'WAV 48k 24-bit stereo · ' + ir.lenS.toFixed(2) + ' s'
    ];
  }
  if (ir.kind === 'model') {
    const t = ir.trace;
    return [
      'V ' + (model.closed ? '' : '~') + ir.V.toFixed(0) + ' m³ · S ' + ir.S.toFixed(0) + ' m²',
      ...measuredLines(ir.m),
      'DIST ' + t.dDirect.toFixed(2) + ' m' + (t.blocked ? ' · NO LINE OF SIGHT' : ' · ' + (t.dDirect / C * 1000).toFixed(1) + ' ms'),
      (t.rays / 1000).toFixed(0) + 'k RAYS · ' + (t.lost * 100).toFixed(1) + ' % LEAK · ' + (t.ms / 1000).toFixed(1) + ' s' + (t.workers > 1 ? ' / ' + t.workers : ''),
      'WAV 48k 24-bit stereo · ' + ir.lenS.toFixed(2) + ' s'
    ];
  }
  const L = ir.lib;
  const nm = L.name.length > 38 ? L.name.slice(0, 37) + '…' : L.name;
  return [
    nm,
    L.channels + ' ch' + (L.usedFirst ? ' (first used)' : '') + ' · ' + (L.origSr / 1000).toFixed(1).replace(/\.0$/, '') + 'k' +
      (L.bits ? ' ' + L.bits + '-bit' : '') + ' · ' + ir.lenS.toFixed(2) + ' s',
    ...measuredLines(ir.m),
    'MEASURED · ORIGINAL FILE ON DOWNLOAD'
  ];
}

function drawOsd(c, now, tAc) {
  const px = v => Math.round(v * u);
  c.fillStyle = '#e8e8e8';
  c.font = `600 ${Math.round(9 * u)}px ${FONT}`;
  c.textBaseline = 'top';
  c.textAlign = 'left';
  let state = 'READY';
  if (computing) state = mode === 'model' ? 'TRACING ' + Math.round(traceProgress * 100) + ' %' : 'COMPUTING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (libLoading) state = 'LOADING' + '.'.repeat(Math.floor(now / 250) % 4);
  else if (playing) state = '▶ ' + (playing.kind === 'impulse' ? 'IMPULSE' : 'LISTEN · ' + playing.kind.toUpperCase());
  else if (!ir) state = mode === 'library' ? 'NO RESPONSE' : 'READY';
  c.fillText('ivopa_ir · ' + mode, px(10), px(9));
  c.globalAlpha = 0.7;
  c.fillText(state, px(10), px(21));
  if (tAc !== null) c.fillText('t = ' + (tAc * 1000).toFixed(1) + ' ms (slow motion)', px(10), px(33));
  if (mode === 'model' && place && (!place.srcIn || !place.lisIn)) {
    c.fillText('a point seems to be outside the space', px(10), px(tAc !== null ? 45 : 33));
  }
  c.globalAlpha = 1;

  const lines = osdLines();
  if (lines.length) {
    c.textAlign = 'right';
    c.globalAlpha = 0.5;
    c.font = `600 ${Math.round(7.5 * u)}px ${FONT}`;
    lines.forEach((t, i) => c.fillText(t, W - px(10), px(26 + i * 10)));
    c.globalAlpha = 1;
  }

  if (toast && now < toast.until) {
    c.font = `600 ${Math.round(8 * u)}px ${FONT}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const w = c.measureText(toast.text).width + px(12);
    c.fillStyle = '#000';
    c.fillRect(Math.round(W / 2 - w / 2), Math.round(H / 2 - px(7)), Math.round(w), px(14));
    c.fillStyle = '#e8e8e8';
    c.fillText(toast.text, W / 2, H / 2 + px(1));
  }
}

function render(now) {
  requestAnimationFrame(render);
  const busy = wave || dragging || playing || glitch > 0.02 || computing;
  const frameMs = busy ? 1000 / FPS : 40;
  const elapsed = now - lastFrameAt;
  if (elapsed < frameMs - 1) return;
  lastFrameAt = elapsed > frameMs * 5 ? now : lastFrameAt + frameMs * Math.max(1, Math.floor(elapsed / frameMs));
  drawFrame(now);
}

function drawFrame(now) {
  setupCamera();
  sctx.globalAlpha = 1;
  sctx.fillStyle = '#000';
  sctx.fillRect(0, 0, W, H);
  let tAc = null;
  if (mode === 'library') drawLibrary(sctx);
  else {
    if (mode === 'box') drawRoom(sctx); else drawModel(sctx);
    tAc = drawWave(sctx, now);
    drawPoints(sctx);
  }
  drawDecay(sctx);
  drawOsd(sctx, now, tAc);

  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.drawImage(scene, 0, 0);
  glitch *= 0.9;
  const slices = Math.floor(glitch * 7) + (Math.random() < 0.015 ? 1 : 0);
  for (let i = 0; i < slices; i++) {
    const y = Math.floor(Math.random() * H);
    const h = Math.round(u * (1 + Math.floor(Math.random() * (4 + glitch * 16))));
    const dx = Math.round(u * (Math.random() - 0.5) * (6 + glitch * 46));
    ctx.drawImage(scene, 0, y, W, h, dx, y, W, h);
  }
  if (glitch > 0.45) {
    ctx.globalAlpha = 0.18 * glitch;
    ctx.drawImage(scene, Math.round(glitch * 5 * u), 0);
    ctx.globalAlpha = 1;
  }
  ctx.save();
  ctx.globalAlpha = computing ? 0.14 : 0.05 + glitch * 0.06;
  ctx.scale(u, u);
  ctx.translate(-Math.random() * 128, -Math.random() * 128);
  ctx.fillStyle = grainPattern;
  ctx.fillRect(0, 0, W / u + 128, H / u + 128);
  ctx.restore();
}

for (const el of document.querySelectorAll('[data-modes]')) el.hidden = !el.dataset.modes.split(' ').includes(mode);
syncSliders();
scheduleCompute(0);
requestAnimationFrame(render);
