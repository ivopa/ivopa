/* ivopa_ir: 3D file import -> triangle soup (Float32Array, 9 floats per triangle, source axes).
   Supports glTF 2.0 (.gltf + .bin, .glb), Wavefront .obj, .stl (binary / ascii) and .zip archives
   containing any of them (e.g. Sketchfab downloads). */

const MODEL_EXTS = ['.glb', '.gltf', '.obj', '.stl', '.zip'];

const extOfName = n => (n.toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0];

// files: array of { name, buffer: ArrayBuffer }. Returns { name, soup, upHint }
async function importModel(files) {
  let pool = [];
  for (const f of files) {
    if (extOfName(f.name) === '.zip') pool.push(...(await unzip(f.buffer)));
    else pool.push(f);
  }
  const byName = new Map(pool.map(f => [f.name.replace(/\\/g, '/'), f]));
  const findRel = (base, uri) => {
    const dir = base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '';
    const want = (dir + uri).replace(/\/\.\//g, '/');
    if (byName.has(want)) return byName.get(want);
    const tail = uri.split('/').pop();
    for (const [n, f] of byName) if (n.split('/').pop() === tail) return f;
    return null;
  };
  const pick = ext => pool.find(f => extOfName(f.name) === ext);
  const main = pick('.glb') || pick('.gltf') || pick('.obj') || pick('.stl');
  if (!main) throw new Error('no .glb, .gltf, .obj or .stl found');
  const ext = extOfName(main.name);
  const buf = typeof main.buffer.then === 'function' ? await main.buffer : main.buffer;
  const nice = main.name.split('/').pop().replace(/\.[^.]+$/, '');
  if (ext === '.glb') return { name: nice, soup: await parseGLB(buf), upHint: 'y' };
  if (ext === '.gltf') {
    const json = JSON.parse(new TextDecoder().decode(buf));
    const soup = await parseGLTF(json, async uri => {
      const f = findRel(main.name, decodeURIComponent(uri));
      if (!f) throw new Error('missing file: ' + uri);
      return typeof f.buffer.then === 'function' ? await f.buffer : f.buffer;
    });
    return { name: nice, soup, upHint: 'y' };
  }
  if (ext === '.obj') return { name: nice, soup: parseOBJ(new TextDecoder().decode(buf)), upHint: 'y' };
  return { name: nice, soup: parseSTL(buf), upHint: 'z' };
}

/* ---------- ZIP (stored / deflate, via DecompressionStream) ---------- */

async function unzip(buffer) {
  const v = new DataView(buffer);
  let e = buffer.byteLength - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const count = v.getUint16(e + 10, true);
  let p = v.getUint32(e + 16, true);
  const out = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const lho = v.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buffer, p + 46, nlen));
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    const start = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
    const data = buffer.slice(start, start + csize);
    const ext = extOfName(name);
    if (!['.glb', '.gltf', '.bin', '.obj', '.stl'].includes(ext)) continue; // textures are not needed
    let lazy = null;
    const get = () => lazy || (lazy = method === 0 ? Promise.resolve(data) : method === 8 ? inflateRaw(data) : Promise.reject(new Error('unsupported zip compression')));
    out.push({ name, get buffer() { return get(); } });
  }
  return out;
}

async function inflateRaw(data) {
  if (typeof DecompressionStream === 'undefined') throw new Error('this browser cannot unzip; extract the archive first');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).arrayBuffer();
}

/* ---------- glTF 2.0 ---------- */

async function parseGLB(buf) {
  const v = new DataView(buf);
  if (v.getUint32(0, true) !== 0x46546c67) throw new Error('not a glb file');
  let p = 12, json = null, bin = null;
  while (p < buf.byteLength) {
    const len = v.getUint32(p, true), type = v.getUint32(p + 4, true);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, p + 8, len)));
    else if (type === 0x004e4942) bin = buf.slice(p + 8, p + 8 + len);
    p += 8 + len;
  }
  return parseGLTF(json, async () => { throw new Error('external buffers in a .glb are not supported'); }, bin);
}

async function parseGLTF(json, getBuffer, glbBin) {
  const req = json.extensionsRequired || [];
  for (const x of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_mesh_quantization']) {
    if (req.includes(x)) throw new Error('compressed glTF (' + x + ') is not supported; export without compression');
  }
  const buffers = await Promise.all((json.buffers || []).map(b =>
    b.uri === undefined ? glbBin :
    b.uri.startsWith('data:') ? fetch(b.uri).then(r => r.arrayBuffer()) : getBuffer(b.uri)));
  const COMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  const read = ai => {
    const a = json.accessors[ai];
    const n = COMP[a.type], out = new Float32Array(a.count * n);
    if (a.bufferView === undefined) return out;
    const bv = json.bufferViews[a.bufferView];
    const dv = new DataView(buffers[bv.buffer]);
    const sizes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
    const cs = sizes[a.componentType];
    const stride = bv.byteStride || cs * n;
    const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
    const get = {
      5126: o => dv.getFloat32(o, true), 5125: o => dv.getUint32(o, true), 5123: o => dv.getUint16(o, true),
      5121: o => dv.getUint8(o), 5122: o => dv.getInt16(o, true), 5120: o => dv.getInt8(o)
    }[a.componentType];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) out[i * n + k] = get(base + i * stride + k * cs);
    return out;
  };
  const tris = [];
  const mul = (a, b) => {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return o;
  };
  const local = node => {
    if (node.matrix) return node.matrix.slice();
    const [tx, ty, tz] = node.translation || [0, 0, 0];
    const [x, y, z, w] = node.rotation || [0, 0, 0, 1];
    const [sx, sy, sz] = node.scale || [1, 1, 1];
    return [
      (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
      2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
      tx, ty, tz, 1
    ];
  };
  const visit = (ni, parent) => {
    const node = json.nodes[ni];
    const m = mul(parent, local(node));
    if (node.mesh !== undefined) {
      for (const prim of json.meshes[node.mesh].primitives) {
        const mode = prim.mode === undefined ? 4 : prim.mode;
        if (prim.attributes.POSITION === undefined || (mode !== 4 && mode !== 5 && mode !== 6)) continue;
        const P = read(prim.attributes.POSITION);
        const count = P.length / 3;
        let I = prim.indices !== undefined ? read(prim.indices) : null;
        const idx = I ? Array.from(I) : Array.from({ length: count }, (_, i) => i);
        const W = i => {
          const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
          return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
        };
        const push = (a, b, c) => tris.push(...W(a), ...W(b), ...W(c));
        if (mode === 4) for (let i = 0; i + 2 < idx.length; i += 3) push(idx[i], idx[i + 1], idx[i + 2]);
        else if (mode === 5) for (let i = 0; i + 2 < idx.length; i++) push(idx[i], idx[i + 1], idx[i + 2]);
        else for (let i = 1; i + 1 < idx.length; i++) push(idx[0], idx[i], idx[i + 1]);
      }
    }
    for (const c of node.children || []) visit(c, m);
  };
  const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scene = json.scenes ? json.scenes[json.scene || 0] : { nodes: (json.nodes || []).map((_, i) => i) };
  for (const n of scene.nodes) visit(n, I4);
  if (!tris.length) throw new Error('the file has no triangles');
  return new Float32Array(tris);
}

/* ---------- OBJ ---------- */

function parseOBJ(text) {
  const v = [];
  const tris = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      v.push(+p[1], +p[2], +p[3]);
    } else if (line.startsWith('f ')) {
      const ids = line.split(/\s+/).slice(1).map(s => {
        const i = parseInt(s, 10);
        return i < 0 ? v.length / 3 + i : i - 1;
      });
      for (let k = 1; k + 1 < ids.length; k++) {
        for (const i of [ids[0], ids[k], ids[k + 1]]) tris.push(v[i * 3], v[i * 3 + 1], v[i * 3 + 2]);
      }
    }
  }
  if (!tris.length) throw new Error('the file has no faces');
  return new Float32Array(tris);
}

/* ---------- STL ---------- */

function parseSTL(buf) {
  const dv = new DataView(buf);
  const n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0;
  if (buf.byteLength === 84 + n * 50 && n > 0) {
    const out = new Float32Array(n * 9);
    for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) out[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
    return out;
  }
  const text = new TextDecoder().decode(buf);
  const nums = [];
  for (const m of text.matchAll(/vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g)) nums.push(+m[1], +m[2], +m[3]);
  if (!nums.length) throw new Error('the file has no facets');
  return new Float32Array(nums);
}
