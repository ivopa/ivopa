/* ivopa_ir: shared acoustics + geometry (page and ray-tracing worker).
   Coordinates are metres, z up. Meshes are triangle soups: Float32Array, 9 floats per triangle. */

const SR = 48000;            // IR sample rate
const C = 343;               // speed of sound, m/s (20 °C)
const EAR = 0.085;           // half spacing of the stereo pair, m
const MAX_LEN_S = 8;         // longest IR rendered
const BANDS = ['125', '250', '500', '1k', '2k', '4k'];
const XOVER = [177, 354, 707, 1414, 2828];                          // octave band edges, Hz
const AIR_M = [0.0001, 0.0003, 0.00063, 0.00107, 0.00227, 0.00684]; // air energy attenuation, 1/m (20 °C, 50 % RH)
// Absorption coefficients per octave (125 Hz ... 4 kHz), typical published values
const MATERIALS = {
  'painted concrete': [0.01, 0.01, 0.01, 0.02, 0.02, 0.02],
  'rough stone':      [0.02, 0.03, 0.04, 0.05, 0.05, 0.06],
  'brick':            [0.03, 0.03, 0.03, 0.04, 0.05, 0.07],
  'plaster':          [0.013, 0.015, 0.02, 0.03, 0.04, 0.05],
  'marble / tiles':   [0.01, 0.01, 0.01, 0.01, 0.02, 0.02],
  'glass':            [0.35, 0.25, 0.18, 0.12, 0.07, 0.04],
  'wooden floor':     [0.15, 0.11, 0.10, 0.07, 0.06, 0.07],
  'wood panels':      [0.28, 0.22, 0.17, 0.09, 0.10, 0.11],
  'carpet':           [0.02, 0.06, 0.14, 0.37, 0.60, 0.65],
  'acoustic tiles':   [0.50, 0.70, 0.60, 0.70, 0.70, 0.50],
  'heavy curtains':   [0.14, 0.35, 0.55, 0.72, 0.70, 0.65]
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------- Filters ---------- */

// RBJ biquad, applied in place
function biquad(buf, type, f0, q = Math.SQRT1_2, sr = SR) {
  const w = 2 * Math.PI * f0 / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2;
  if (type === 'lp') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
  else if (type === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
  else { b0 = al; b1 = 0; b2 = -al; } // band-pass, 0 dB peak
  const a0 = 1 + al, a1 = -2 * cw / a0, a2 = (1 - al) / a0;
  b0 /= a0; b1 /= a0; b2 /= a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    buf[i] = y;
  }
}

// Linkwitz-Riley 8th order = two cascaded 4th-order Butterworth filters (48 dB/octave).
// Steep skirts matter: a long low-frequency tail must not leak into the decay of the band above.
const BW4_Q = [0.5412, 1.3066];
const lr8 = (buf, type, f, sr = SR) => { for (let k = 0; k < 2; k++) for (const q of BW4_Q) biquad(buf, type, f, q, sr); };

function bandFilter(buf, b, sr = SR) {
  if (b > 0) lr8(buf, 'hp', XOVER[b - 1], sr);
  if (b < BANDS.length - 1) lr8(buf, 'lp', XOVER[b], sr);
}

/* ---------- Room-acoustic parameters measured on an IR (ISO 3382 style) ---------- */

function edcTimes(e, sr) {
  // Schroeder backward integration; returns a function giving the time where the decay reaches `db`
  const N = e.length;
  const edc = new Float64Array(N);
  let acc = 0;
  for (let i = N - 1; i >= 0; i--) { acc += e[i]; edc[i] = acc; }
  const e0 = edc[0] || 1;
  return db => {
    const lim = e0 * Math.pow(10, db / 10);
    for (let i = 0; i < N; i++) if (edc[i] <= lim) return i / sr;
    return null;
  };
}

function decayTime(at) {
  const t5 = at(-5), t35 = at(-35), t25 = at(-25), t0 = at(-0.01), t10 = at(-10);
  let t30 = null;
  if (t5 !== null && t35 !== null) t30 = 2 * (t35 - t5);
  else if (t5 !== null && t25 !== null) t30 = 3 * (t25 - t5);
  const edt = t0 !== null && t10 !== null ? 6 * (t10 - t0) : null;
  return { t30, edt };
}

// Per-band T30 / EDT, broadband C80 and D50
function measureIR(data, sr = SR) {
  const N = data[0].length;
  const bands = [];
  for (let b = 0; b < BANDS.length; b++) {
    const e = new Float32Array(N);
    for (const ch of data) {
      const x = Float32Array.from(ch);
      bandFilter(x, b, sr);
      for (let i = 0; i < N; i++) e[i] += x[i] * x[i];
    }
    bands.push(decayTime(edcTimes(e, sr)));
  }
  const e = new Float32Array(N);
  for (const ch of data) for (let i = 0; i < N; i++) e[i] += ch[i] * ch[i];
  // onset: first sample within 20 dB of the peak
  let peak = 0;
  for (let i = 0; i < N; i++) peak = Math.max(peak, e[i]);
  let on = 0;
  while (on < N && e[on] < peak * 0.01) on++;
  const sum = (a, b) => { let s = 0; for (let i = Math.max(0, a); i < Math.min(N, b); i++) s += e[i]; return s; };
  const n50 = on + Math.round(0.05 * sr), n80 = on + Math.round(0.08 * sr);
  const total = sum(on, N) || 1e-12;
  const early80 = sum(on, n80), late80 = sum(n80, N) || 1e-12;
  return {
    t30Bands: bands.map(x => x.t30),
    edtBands: bands.map(x => x.edt),
    c80: 10 * Math.log10(early80 / late80),
    d50: sum(on, n50) / total,
    broadband: decayTime(edcTimes(e, sr))
  };
}

// Envelope and energy decay for display (fixed number of columns)
function displayCurves(data, sr = SR, COLS = 400) {
  const N = data[0].length;
  const e = new Float64Array(N);
  for (const ch of data) for (let i = 0; i < N; i++) e[i] += ch[i] * ch[i];
  const edc = new Float64Array(N);
  let acc = 0;
  for (let i = N - 1; i >= 0; i--) { acc += e[i]; edc[i] = acc; }
  const e0 = edc[0] || 1;
  const edcDb = new Float32Array(COLS), envDb = new Float32Array(COLS);
  const step = N / COLS;
  for (let c = 0; c < COLS; c++) {
    const a = Math.floor(c * step), b = Math.max(a + 1, Math.floor((c + 1) * step));
    let m = 0;
    for (let i = a; i < b && i < N; i++) for (const ch of data) m = Math.max(m, Math.abs(ch[i]));
    envDb[c] = 20 * Math.log10(m + 1e-9);
    edcDb[c] = 10 * Math.log10(edc[Math.min(a, N - 1)] / e0 + 1e-12);
  }
  const at = edcTimes(e, sr);
  return { edcDb, envDb, ...decayTime(at) };
}

/* ---------- BVH over a triangle soup ---------- */

function buildBVH(pos) {
  const nt = pos.length / 9;
  const v0 = new Float32Array(nt * 3), e1 = new Float32Array(nt * 3), e2 = new Float32Array(nt * 3), nrm = new Float32Array(nt * 3);
  const cent = new Float32Array(nt * 3), tmin = new Float32Array(nt * 3), tmax = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    for (let k = 0; k < 3; k++) {
      const a = pos[o + k], b = pos[o + 3 + k], c = pos[o + 6 + k];
      v0[t * 3 + k] = a; e1[t * 3 + k] = b - a; e2[t * 3 + k] = c - a;
      cent[t * 3 + k] = (a + b + c) / 3;
      tmin[t * 3 + k] = Math.min(a, b, c); tmax[t * 3 + k] = Math.max(a, b, c);
    }
    const ax = e1[t * 3], ay = e1[t * 3 + 1], az = e1[t * 3 + 2], bx = e2[t * 3], by = e2[t * 3 + 1], bz = e2[t * 3 + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nrm[t * 3] = nx / l; nrm[t * 3 + 1] = ny / l; nrm[t * 3 + 2] = nz / l;
  }
  const idx = new Uint32Array(nt);
  for (let i = 0; i < nt; i++) idx[i] = i;
  const maxNodes = Math.max(1, 2 * nt);
  const bmin = new Float32Array(maxNodes * 3), bmax = new Float32Array(maxNodes * 3);
  const left = new Int32Array(maxNodes), start = new Uint32Array(maxNodes), count = new Uint32Array(maxNodes);
  let nodes = 0;
  const stack = [[0, nt, nodes++]];
  while (stack.length) {
    const [s, e, n] = stack.pop();
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    let cmnx = Infinity, cmny = Infinity, cmnz = Infinity, cmxx = -Infinity, cmxy = -Infinity, cmxz = -Infinity;
    for (let i = s; i < e; i++) {
      const t = idx[i] * 3;
      mnx = Math.min(mnx, tmin[t]); mny = Math.min(mny, tmin[t + 1]); mnz = Math.min(mnz, tmin[t + 2]);
      mxx = Math.max(mxx, tmax[t]); mxy = Math.max(mxy, tmax[t + 1]); mxz = Math.max(mxz, tmax[t + 2]);
      cmnx = Math.min(cmnx, cent[t]); cmny = Math.min(cmny, cent[t + 1]); cmnz = Math.min(cmnz, cent[t + 2]);
      cmxx = Math.max(cmxx, cent[t]); cmxy = Math.max(cmxy, cent[t + 1]); cmxz = Math.max(cmxz, cent[t + 2]);
    }
    bmin[n * 3] = mnx; bmin[n * 3 + 1] = mny; bmin[n * 3 + 2] = mnz;
    bmax[n * 3] = mxx; bmax[n * 3 + 1] = mxy; bmax[n * 3 + 2] = mxz;
    if (e - s <= 4) { left[n] = -1; start[n] = s; count[n] = e - s; continue; }
    const dx = cmxx - cmnx, dy = cmxy - cmny, dz = cmxz - cmnz;
    const ax = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
    const sub = idx.subarray(s, e);
    sub.sort((a, b) => cent[a * 3 + ax] - cent[b * 3 + ax]);
    const mid = s + ((e - s) >> 1);
    const l = nodes++, r = nodes++;
    left[n] = l; count[n] = 0;
    stack.push([s, mid, l], [mid, e, r]);
  }
  return { nt, v0, e1, e2, nrm, idx, bmin, bmax, left, start, count, stack: new Int32Array(128) };
}

// Nearest hit along a ray. Returns t (Infinity if none); the triangle goes to bvh.hitTri.
function bvhIntersect(bvh, ox, oy, oz, dx, dy, dz, tMaxIn = Infinity) {
  const { v0, e1, e2, idx, bmin, bmax, left, start, count, stack } = bvh;
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
  let best = tMaxIn, bestTri = -1, sp = 0;
  stack[sp++] = 0;
  while (sp) {
    const n = stack[--sp];
    const n3 = n * 3;
    let t1 = (bmin[n3] - ox) * ix, t2 = (bmax[n3] - ox) * ix;
    let tn = Math.min(t1, t2), tf = Math.max(t1, t2);
    t1 = (bmin[n3 + 1] - oy) * iy; t2 = (bmax[n3 + 1] - oy) * iy;
    tn = Math.max(tn, Math.min(t1, t2)); tf = Math.min(tf, Math.max(t1, t2));
    t1 = (bmin[n3 + 2] - oz) * iz; t2 = (bmax[n3 + 2] - oz) * iz;
    tn = Math.max(tn, Math.min(t1, t2)); tf = Math.min(tf, Math.max(t1, t2));
    if (tf < Math.max(tn, 0) || tn > best) continue;
    if (left[n] < 0) {
      for (let i = start[n], end = start[n] + count[n]; i < end; i++) {
        const t = idx[i], k = t * 3;
        // Möller-Trumbore
        const ax = e1[k], ay = e1[k + 1], az = e1[k + 2], bx = e2[k], by = e2[k + 1], bz = e2[k + 2];
        const px = dy * bz - dz * by, py = dz * bx - dx * bz, pz = dx * by - dy * bx;
        const det = ax * px + ay * py + az * pz;
        if (det > -1e-12 && det < 1e-12) continue;
        const inv = 1 / det;
        const sx = ox - v0[k], sy = oy - v0[k + 1], sz = oz - v0[k + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const tt = (bx * qx + by * qy + bz * qz) * inv;
        if (tt > 1e-6 && tt < best) { best = tt; bestTri = t; }
      }
    } else {
      stack[sp++] = left[n];
      stack[sp++] = left[n] + 1;
    }
  }
  bvh.hitTri = bestTri;
  return bestTri < 0 ? Infinity : best;
}

/* ---------- Mesh processing ---------- */

function meshBounds(pos) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) { const v = pos[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  }
  return { mn, mx, size: [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]] };
}

// Vertex clustering: merges vertices on a grid until the triangle count fits the budget
function simplifyMesh(soup, target = 12000) {
  const ntIn = soup.length / 9;
  if (ntIn <= target) return soup;
  const { mn, size } = meshBounds(soup);
  const L = Math.max(...size) || 1;
  let G = Math.min(1024, Math.ceil(Math.sqrt(target) * 3.5));
  for (let pass = 0; pass < 12; pass++) {
    const cell = L / G;
    const ids = new Map();
    const sums = [];
    const vid = new Int32Array(ntIn * 3);
    for (let i = 0, v = 0; i < soup.length; i += 3, v++) {
      const qx = Math.floor((soup[i] - mn[0]) / cell), qy = Math.floor((soup[i + 1] - mn[1]) / cell), qz = Math.floor((soup[i + 2] - mn[2]) / cell);
      const key = (qx * 1031 + qy) * 1031 + qz;
      let id = ids.get(key);
      if (id === undefined) { id = sums.length / 4; ids.set(key, id); sums.push(0, 0, 0, 0); }
      sums[id * 4] += soup[i]; sums[id * 4 + 1] += soup[i + 1]; sums[id * 4 + 2] += soup[i + 2]; sums[id * 4 + 3]++;
      vid[v] = id;
    }
    const seen = new Set();
    const tris = [];
    for (let t = 0; t < ntIn; t++) {
      const a = vid[t * 3], b = vid[t * 3 + 1], c = vid[t * 3 + 2];
      if (a === b || b === c || a === c) continue;
      const s = [a, b, c].sort((x, y) => x - y).join(',');
      if (seen.has(s)) continue;
      seen.add(s);
      tris.push(a, b, c);
    }
    if (tris.length / 3 <= target || pass === 11) {
      const out = new Float32Array(tris.length * 3);
      for (let i = 0; i < tris.length; i++) {
        const id = tris[i], n = sums[id * 4 + 3];
        out[i * 3] = sums[id * 4] / n; out[i * 3 + 1] = sums[id * 4 + 1] / n; out[i * 3 + 2] = sums[id * 4 + 2] / n;
      }
      return out;
    }
    G = Math.floor(G * Math.sqrt(target / (tris.length / 3)) * 0.95);
  }
  return soup;
}

// Volume (closed meshes), surface area, surface classes and outline edges for display
function analyseMesh(pos) {
  const nt = pos.length / 9;
  const { mn, mx } = meshBounds(pos);
  const H = mx[2] - mn[2] || 1;
  let vol = 0, area = 0;
  const triMat = new Uint8Array(nt); // 0 walls, 1 floor, 2 ceiling / vaults
  const nrm = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
    const bx = pos[o + 3] - ax, by = pos[o + 4] - ay, bz = pos[o + 5] - az;
    const cx = pos[o + 6] - ax, cy = pos[o + 7] - ay, cz = pos[o + 8] - az;
    const nx = by * cz - bz * cy, ny = bz * cx - bx * cz, nz = bx * cy - by * cx;
    const l = Math.hypot(nx, ny, nz) || 1;
    area += l / 2;
    nrm[t * 3] = nx / l; nrm[t * 3 + 1] = ny / l; nrm[t * 3 + 2] = nz / l;
    vol += (ax * (pos[o + 4] * pos[o + 8] - pos[o + 5] * pos[o + 7]) - ay * (pos[o + 3] * pos[o + 8] - pos[o + 5] * pos[o + 6]) + az * (pos[o + 3] * pos[o + 7] - pos[o + 4] * pos[o + 6])) / 6;
    const zc = (pos[o + 2] + pos[o + 5] + pos[o + 8]) / 3;
    if (Math.abs(nz / l) > 0.7) triMat[t] = zc < mn[2] + 0.33 * H ? 1 : 2;
    else triMat[t] = zc > mn[2] + 0.66 * H && Math.abs(nz / l) > 0.35 ? 2 : 0;
  }
  vol = Math.abs(vol);
  const boxVol = (mx[0] - mn[0]) * (mx[1] - mn[1]) * H;
  const closed = vol > boxVol * 0.03;
  if (!closed) vol = boxVol * 0.5; // open meshes: rough estimate

  // Outline: boundary edges and creases (the drawing of the space)
  const key = (i, k) => {
    const o = i * 9 + k * 3;
    return Math.round(pos[o] * 1000) + ',' + Math.round(pos[o + 1] * 1000) + ',' + Math.round(pos[o + 2] * 1000);
  };
  const edges = new Map();
  for (let t = 0; t < nt; t++) {
    for (let e = 0; e < 3; e++) {
      const a = key(t, e), b = key(t, (e + 1) % 3);
      const k = a < b ? a + '|' + b : b + '|' + a;
      const rec = edges.get(k);
      if (rec) rec.push(t); else edges.set(k, [t, e]);
    }
  }
  const pickEdges = cosLimit => {
    const segs = [];
    for (const rec of edges.values()) {
      const t = rec[0], e = rec[1];
      let keep = rec.length === 2; // boundary
      if (!keep) {
        const u = rec[2];
        const d = Math.abs(nrm[t * 3] * nrm[u * 3] + nrm[t * 3 + 1] * nrm[u * 3 + 1] + nrm[t * 3 + 2] * nrm[u * 3 + 2]);
        keep = d < cosLimit || rec.length > 3;
      }
      if (keep) {
        const o1 = t * 9 + e * 3, o2 = t * 9 + ((e + 1) % 3) * 3;
        segs.push(pos[o1], pos[o1 + 1], pos[o1 + 2], pos[o2], pos[o2 + 1], pos[o2 + 2]);
      }
    }
    return segs;
  };
  // Smallest crease angle that keeps the drawing light: light meshes show every facet,
  // dense scans only their main folds (coplanar triangles never draw their shared edge)
  let segs = [];
  for (const deg of [1, 8, 15, 25, 35, 45, 60]) {
    segs = pickEdges(Math.cos(deg * Math.PI / 180));
    if (segs.length / 6 <= 3500) break;
  }
  return { vol, area, closed, triMat, outline: new Float32Array(segs) };
}

/* ---------- Built-in spaces (z up, metres) ---------- */

function pushQuad(out, a, b, c, d) { out.push(...a, ...b, ...c, ...a, ...c, ...d); }

// A centrally planned hall: octagonal drum and a hemispherical dome
function makeDomedHall(R = 10, wallH = 11, sides = 8, ringSeg = 32) {
  const out = [];
  const corner = i => [R * Math.cos(i / sides * Math.PI * 2), R * Math.sin(i / sides * Math.PI * 2)];
  for (let i = 0; i < sides; i++) {
    const [x1, y1] = corner(i), [x2, y2] = corner(i + 1);
    pushQuad(out, [x1, y1, 0], [x2, y2, 0], [x2, y2, wallH], [x1, y1, wallH]);
    out.push(0, 0, 0, x2, y2, 0, x1, y1, 0); // floor
  }
  // drum top ring: octagon -> circle at the dome base
  const Rc = R * Math.cos(Math.PI / sides);
  const rings = 10;
  const ringPt = (j, i) => {
    const phi = (j / rings) * Math.PI / 2, th = (i / ringSeg) * Math.PI * 2;
    return [Rc * Math.cos(phi) * Math.cos(th), Rc * Math.cos(phi) * Math.sin(th), wallH + Rc * Math.sin(phi)];
  };
  for (let i = 0; i < ringSeg; i++) {
    const th = (i / ringSeg) * Math.PI * 2, th2 = ((i + 1) / ringSeg) * Math.PI * 2;
    // project the octagon edge under the dome base for a closed seam
    const oct = th0 => {
      const k = Math.floor(th0 / (Math.PI * 2) * sides) % sides;
      const [ax, ay] = corner(k), [bx, by] = corner(k + 1);
      const dx = Math.cos(th0), dy = Math.sin(th0);
      const ex = bx - ax, ey = by - ay;
      const den = dx * ey - dy * ex;
      const s = den ? (ax * ey - ay * ex) / den : R;
      return [dx * s, dy * s, wallH];
    };
    pushQuad(out, oct(th), oct(th2), ringPt(0, i + 1), ringPt(0, i));
    for (let j = 0; j < rings; j++) pushQuad(out, ringPt(j, i), ringPt(j, i + 1), ringPt(j + 1, i + 1), ringPt(j + 1, i));
  }
  return new Float32Array(out);
}

// A cave: a winding tube with an irregular section, flattened floor, closed ends
function makeCave(length = 46, seg = 64, around = 22, seed = 7) {
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const noise = [];
  for (let i = 0; i <= seg; i++) { noise.push([]); for (let j = 0; j < around; j++) noise[i].push(rnd()); }
  const smooth = (i, j) => {
    let v = 0, n = 0;
    for (let a = -2; a <= 2; a++) for (let b = -1; b <= 1; b++) {
      const ii = clamp(i + a, 0, seg), jj = (j + b + around) % around;
      v += noise[ii][jj]; n++;
    }
    return v / n;
  };
  const pts = [];
  for (let i = 0; i <= seg; i++) {
    const x = (i / seg) * length;
    const yc = Math.sin(i / seg * Math.PI * 2.2) * 4;
    const wide = 2.6 + 2.2 * Math.sin(i / seg * Math.PI * 3 + 1) ** 2 + (i > seg * 0.55 && i < seg * 0.8 ? 3.5 : 0); // a wider chamber
    const high = 2.2 + 1.6 * Math.cos(i / seg * Math.PI * 4) ** 2 + (i > seg * 0.55 && i < seg * 0.8 ? 2.5 : 0);
    pts.push([]);
    for (let j = 0; j < around; j++) {
      const th = (j / around) * Math.PI * 2;
      const r = 0.75 + 0.5 * smooth(i, j);
      let y = yc + Math.cos(th) * wide * r, z = Math.sin(th) * high * r;
      if (z < -0.6) z = -0.6 + (z + 0.6) * 0.15; // flattened floor
      pts[i].push([x, y, z + 1]);
    }
  }
  const out = [];
  for (let i = 0; i < seg; i++) for (let j = 0; j < around; j++) {
    const j2 = (j + 1) % around;
    pushQuad(out, pts[i][j], pts[i + 1][j], pts[i + 1][j2], pts[i][j2]);
  }
  for (const i of [0, seg]) {
    const c = pts[i].reduce((a, p) => [a[0] + p[0] / around, a[1] + p[1] / around, a[2] + p[2] / around], [0, 0, 0]);
    for (let j = 0; j < around; j++) out.push(...c, ...pts[i][j], ...pts[i][(j + 1) % around]);
  }
  return new Float32Array(out);
}

// Closed box (checks the ray tracer against the exact box model)
function makeBox(X = 8, Y = 6, Z = 3.5) {
  const out = [];
  const P = (x, y, z) => [x * X, y * Y, z * Z];
  pushQuad(out, P(0, 0, 0), P(1, 0, 0), P(1, 1, 0), P(0, 1, 0));
  pushQuad(out, P(0, 0, 1), P(0, 1, 1), P(1, 1, 1), P(1, 0, 1));
  pushQuad(out, P(0, 0, 0), P(0, 0, 1), P(1, 0, 1), P(1, 0, 0));
  pushQuad(out, P(0, 1, 0), P(1, 1, 0), P(1, 1, 1), P(0, 1, 1));
  pushQuad(out, P(0, 0, 0), P(0, 1, 0), P(0, 1, 1), P(0, 0, 1));
  pushQuad(out, P(1, 0, 0), P(1, 0, 1), P(1, 1, 1), P(1, 1, 0));
  return new Float32Array(out);
}
