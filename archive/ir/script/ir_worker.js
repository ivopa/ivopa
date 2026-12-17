/* ivopa_ir: stochastic ray tracer for imported spaces (runs in a Web Worker).
   Rays leave the source in all directions and bounce on the triangles, losing energy per octave
   band at every reflection (absorption) and along the way (air). A fraction of reflections is
   diffuse (scattering). Energy crossing a small sphere around each ear is collected into a
   0.5 ms histogram per band. The pressure IR is then rebuilt from the histograms with a
   Poisson sequence of impulses whose density grows like t² (the reflection density of a room),
   band-filtered and summed. The direct sound is added exactly (if not blocked). */

importScripts('ir_geometry.js');

const BIN = 0.0005;

/* Two kinds of jobs, so several workers can share the rays:
   trace: { id, part, parts, pos, triMat, alpha, scatter, src, ears, rays, vol, maxLen } -> raw histograms
   synth: { id, hist, rays, pos, src, ears, vol, maxLen } -> the stereo IR */
onmessage = e => {
  const job = e.data;
  try {
    if (job.type === 'synth') {
      const res = synth(job);
      postMessage(res, [res.data[0].buffer, res.data[1].buffer]);
    } else {
      const res = trace(job);
      postMessage(res, res.hist.flat().map(h => h.buffer));
    }
  } catch (err) {
    postMessage({ id: job.id, error: String(err && err.message || err) });
  }
};

const receiverRadius = vol => clamp(Math.cbrt(vol) * 0.05, 0.12, 1.2);

function trace(job) {
  const t0 = Date.now();
  const { pos, triMat, alpha, scatter, src, ears, rays, vol } = job;
  const part = job.part || 0, parts = job.parts || 1;
  const bvh = buildBVH(pos);
  const nrm = bvh.nrm;
  const recR = receiverRadius(vol);
  const recR2 = recR * recR;
  const recVol = 4 / 3 * Math.PI * recR * recR * recR;
  const maxLen = job.maxLen || MAX_LEN_S;
  const nb = Math.ceil(maxLen / BIN) + 1;
  const hist = [0, 1].map(() => BANDS.map(() => new Float64Array(nb)));
  const refl = alpha.map(a => a.map(x => 1 - x));
  const PATHS = 160, PATH_PTS = 16;
  const paths = [];

  let lost = 0, hits = 0, bounces = 0, done = 0;
  const mine = Math.ceil((rays - part) / parts);
  const every = Math.max(1, Math.floor(mine / PATHS));
  const E = new Float64Array(BANDS.length);
  // this worker takes rays part, part + parts, part + 2 parts... of the whole set
  for (let r = part; r < rays; r += parts) {
    // Even coverage of directions: golden-angle spiral with a random rotation per ray
    const zz = 1 - 2 * (r + Math.random()) / rays;
    const rr = Math.sqrt(Math.max(0, 1 - zz * zz));
    const ph = r * 2.399963229728653 + Math.random() * 0.2;
    let dx = rr * Math.cos(ph), dy = rr * Math.sin(ph), dz = zz;
    let ox = src[0], oy = src[1], oz = src[2];
    E.fill(1);
    let dist = 0, order = 0;
    // paths drawn on screen: an even spread over the whole set of directions
    const path = part === 0 && paths.length < PATHS && done % every === 0 ? [ox, oy, oz, 0] : null;
    for (;;) {
      const t = bvhIntersect(bvh, ox, oy, oz, dx, dy, dz);
      if (t === Infinity) { lost++; break; }
      // Reflected energy crossing the receivers (the direct sound is added exactly below)
      if (order > 0) {
        for (let k = 0; k < 2; k++) {
          const cx = ears[k][0] - ox, cy = ears[k][1] - oy, cz = ears[k][2] - oz;
          const proj = cx * dx + cy * dy + cz * dz;
          if (proj < -recR || proj > t + recR) continue;
          const d2 = cx * cx + cy * cy + cz * cz - proj * proj;
          if (d2 >= recR2) continue;
          const h = Math.sqrt(recR2 - d2);
          const a = Math.max(0, proj - h), b = Math.min(t, proj + h);
          if (b <= a) continue;
          const along = dist + proj;
          const bin = Math.round(along / C / BIN);
          if (bin >= nb) continue;
          const w = (b - a) / recVol;
          const hk = hist[k];
          for (let i = 0; i < E.length; i++) hk[i][bin] += E[i] * Math.exp(-AIR_M[i] * along) * w;
          hits++;
        }
      }
      ox += dx * t; oy += dy * t; oz += dz * t;
      dist += t;
      if (path && path.length < PATH_PTS * 4) path.push(ox, oy, oz, dist);
      if (dist / C > maxLen) break;
      const tri = bvh.hitTri;
      let nx = nrm[tri * 3], ny = nrm[tri * 3 + 1], nz = nrm[tri * 3 + 2];
      if (nx * dx + ny * dy + nz * dz > 0) { nx = -nx; ny = -ny; nz = -nz; }
      const m = triMat[tri];
      let alive = 0;
      for (let i = 0; i < E.length; i++) {
        E[i] *= refl[m][i];
        alive = Math.max(alive, E[i] * Math.exp(-AIR_M[i] * dist));
      }
      if (alive < 1e-7) break; // -70 dB
      if (Math.random() < scatter) {
        // Lambert (cosine-weighted) diffuse reflection
        const u1 = Math.random(), u2 = Math.random();
        const rs = Math.sqrt(u1), th = 2 * Math.PI * u2;
        const lx = rs * Math.cos(th), ly = rs * Math.sin(th), lz = Math.sqrt(Math.max(0, 1 - u1));
        // basis around the normal
        let tx = Math.abs(nx) < 0.9 ? 1 : 0, ty = tx ? 0 : 1, tz = 0;
        let bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
        const bl = Math.hypot(bx, by, bz); bx /= bl; by /= bl; bz /= bl;
        tx = by * nz - bz * ny; ty = bz * nx - bx * nz; tz = bx * ny - by * nx;
        dx = lx * tx + ly * bx + lz * nx; dy = lx * ty + ly * by + lz * ny; dz = lx * tz + ly * bz + lz * nz;
      } else {
        const dn = 2 * (dx * nx + dy * ny + dz * nz);
        dx -= dn * nx; dy -= dn * ny; dz -= dn * nz;
      }
      ox += nx * 1e-4; oy += ny * 1e-4; oz += nz * 1e-4;
      order++;
      bounces++;
    }
    if (path) paths.push(Float32Array.from(path));
    if (++done % 400 === 0) postMessage({ id: job.id, part, progress: done / mine });
  }
  return { id: job.id, part, hist, lost, hits, bounces, paths, ms: Date.now() - t0 };
}

function synth(job) {
  const t0 = Date.now();
  const { hist, rays, pos, src, ears, vol } = job;
  const maxLen = job.maxLen || MAX_LEN_S;
  const nb = hist[0][0].length;
  const scale = 1 / rays;
  for (const hk of hist) for (const hb of hk) for (let i = 0; i < nb; i++) hb[i] *= scale;
  const bvh = buildBVH(pos);

  // Direct sound, if the line of sight is free
  const direct = ears.map(ear => {
    const vx = ear[0] - src[0], vy = ear[1] - src[1], vz = ear[2] - src[2];
    const d = Math.hypot(vx, vy, vz);
    const t = bvhIntersect(bvh, src[0], src[1], src[2], vx / d, vy / d, vz / d, d);
    return { d, blocked: t < d };
  });

  // Length: where the collected energy has fallen 70 dB below its total
  let total = 0;
  const tot = new Float64Array(nb);
  for (const hk of hist) for (const hb of hk) for (let i = 0; i < nb; i++) tot[i] += hb[i];
  for (let i = 0; i < nb; i++) total += tot[i];
  for (const dd of direct) if (!dd.blocked) total += 1 / (4 * Math.PI * dd.d * dd.d);
  let acc = 0, lastBin = 0;
  for (let i = nb - 1; i >= 0; i--) { acc += tot[i]; if (acc > total * 1e-7) { lastBin = i; break; } }
  const lenS = clamp(lastBin * BIN + 0.05, 0.3, maxLen);
  const N = Math.ceil(lenS * SR);

  // Pressure IR from the energy histograms
  const out = [new Float32Array(N), new Float32Array(N)];
  const maxDensity = 20000; // impulses per second
  for (let k = 0; k < 2; k++) {
    // Poisson impulse sequence, density 4πc³t²/V
    const ev = [];
    let t = 0.001;
    while (t < lenS) {
      const mu = Math.min(maxDensity, 4 * Math.PI * C * C * C * t * t / vol);
      t += -Math.log(1 - Math.random()) / mu;
      ev.push(t);
    }
    const perBin = new Int32Array(nb);
    for (const tt of ev) { const b = Math.floor(tt / BIN); if (b < nb) perBin[b]++; }
    const sign = ev.map(() => (Math.random() < 0.5 ? -1 : 1));
    // sparse bins (early part): one impulse per bin, same place and sign in every band
    const sparseAt = new Int32Array(nb), sparseSign = new Int8Array(nb);
    for (let bin = 0; bin < nb; bin++) {
      sparseAt[bin] = Math.floor((bin + Math.random()) * BIN * SR);
      sparseSign[bin] = Math.random() < 0.5 ? -1 : 1;
    }
    for (let b = 0; b < BANDS.length; b++) {
      const sig = new Float32Array(N);
      const hb = hist[k][b];
      for (let bin = 0; bin < nb && bin * BIN < lenS; bin++) {
        const Eb = hb[bin];
        if (Eb <= 0 || perBin[bin] !== 0) continue;
        const i = sparseAt[bin];
        if (i < N) sig[i] += sparseSign[bin] * Math.sqrt(Eb);
      }
      // dense part: share each bin's energy among its impulses
      for (let j = 0; j < ev.length; j++) {
        const bin = Math.floor(ev[j] / BIN);
        if (bin >= nb || perBin[bin] === 0) continue;
        const Eb = hb[bin];
        if (Eb <= 0) continue;
        const i = Math.floor(ev[j] * SR);
        if (i < N) sig[i] += sign[j] * Math.sqrt(Eb / perBin[bin]);
      }
      bandFilter(sig, b);
      const o = out[k];
      for (let i = 0; i < N; i++) o[i] += sig[i];
    }
    const dd = direct[k];
    if (!dd.blocked) {
      const tt = dd.d / C * SR, i = Math.floor(tt), f = tt - i;
      const a = Math.exp(-AIR_M[3] * dd.d / 2) / (Math.sqrt(4 * Math.PI) * dd.d);
      if (i + 1 < N) { out[k][i] += a * (1 - f); out[k][i + 1] += a * f; }
    }
  }

  // Fade the last 50 ms, normalize to -1 dBFS
  let peak = 0;
  const fadeN = Math.min(N, Math.round(0.05 * SR));
  for (const o of out) {
    for (let i = 0; i < fadeN; i++) o[N - 1 - i] *= i / fadeN;
    for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(o[i]));
  }
  const norm = peak > 0 ? 0.891 / peak : 1;
  for (const o of out) for (let i = 0; i < N; i++) o[i] *= norm;

  return {
    id: job.id, done: true, data: out, N, lenS, recR: receiverRadius(vol),
    blocked: direct.every(d => d.blocked), dDirect: (direct[0].d + direct[1].d) / 2, ms: Date.now() - t0
  };
}
