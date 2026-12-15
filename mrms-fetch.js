/*!
 * MRMS-GL — GPU-rendered MRMS radar for Mapbox GL JS
 * Copyright (c) 2026 Live Storm Chasers Network LLC.  All rights reserved.
 * Source-visible, not open source. See LICENSE — using this code requires
 * written permission.
 */
/* ============================================================================
   MRMS-FETCH — pulls the MRMS grid and hands it to MRMSGL
   ----------------------------------------------------------------------------
   Split from the renderer on purpose: the renderer only ever wants a byte per
   grid cell, so the two can be replaced independently.

   The Worker returns the NOAA GRIB re-encoded as a 16-bit greyscale PNG. It is
   decoded here by hand rather than by the browser, because an <img> decode would
   drop it to 8 bits and lose the low end of the scale.

   One request per refresh, against a free and unmetered NOAA feed, through a
   Worker of our own. No key and no quota.
============================================================================ */
(function (global) {
  'use strict';

  // Bytes per pixel is NOT fixed across products. Reflectivity is a 16-bit PNG;
  // azimuthal shear and the rotation tracks are 8-bit. Reading two bytes from an
  // 8-bit image pairs adjacent pixels into meaningless numbers — it decodes
  // without error and yields a spiky, bimodal field that looks like data and is
  // not. The PNG header itself states the bit depth, so read it rather than
  // assume; the worker's nBits agrees but the image is the authority.
  function pngBitDepth(png) {
    // IHDR is always the first chunk: width, height, then bit depth at byte 24.
    return png.length > 25 ? png[24] : 16;
  }

  // Grid size is NOT fixed across products. Reflectivity, MESH and ptype are
  // 7000x3500 at 0.01 degrees; azimuthal shear and the rotation tracks are
  // 14000x7000 at 0.005. Assuming one would sample the other completely wrong
  // and draw something map-shaped and meaningless, so it is read from the
  // worker's X-Grid header on every fetch and passed to the renderer.
  const DEFAULT_NI = 7000, DEFAULT_NJ = 3500;

  async function inflate(bytes) {
    return new Uint8Array(await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))
    ).arrayBuffer());
  }

  function idatOf(png) {
    const chunks = [];
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let p = 8;
    while (p < png.length - 12) {
      const len = view.getUint32(p);
      const type = String.fromCharCode(png[p+4], png[p+5], png[p+6], png[p+7]);
      if (type === 'IDAT') chunks.push(png.slice(p + 8, p + 8 + len));
      if (type === 'IEND') break;
      p += 12 + len;
    }
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  // PNG row filters. Undoing these by hand is unavoidable for 16-bit data.
  // One byte per cell, per kind. Each scale is chosen so the useful range fills
  // the byte without clipping anything real:
  //   shear  0.0254 s^-1 is far above any observed couplet
  //   mesh   508mm is larger than any hailstone ever measured
  function encode(v, kind) {
    if (v === null || !isFinite(v) || v < -900) return 0;
    if (kind === 'shear') {
      // Measured against live data: the 8-bit product carries shear already
      // multiplied by 1000, so a 0.020 s^-1 couplet arrives as 20 and the whole
      // useful range sits in single figures to low tens. Multiplying by another
      // 10000 clamped everything at the ceiling.
      // Scaled by 4 here, so the byte holds 0 to 0.0635 s^-1. Measured against a
      // live frame the peak was 0.062, and clamping at 0.031 would have flattened
      // the strongest cells into one colour — the same fault the old dBZ ramp had
      // above 43. The useful range still occupies most of the scale because
      // anything past about 0.02 is rare.
      // Negative shear is anticyclonic — real, but the tornado-relevant signal
      // is cyclonic, so the negative half is dropped rather than folded in.
      if (v <= 0) return 0;
      return Math.max(1, Math.min(254, Math.round(v * 4)));
    }
    if (kind === 'mesh') {
      if (v <= 0) return 0;
      return Math.max(1, Math.min(254, Math.round(v / 2)));
    }
    if (kind === 'category') {
      // Already a small integer. Pass it through untouched — scaling a category
      // would destroy it.
      return (v < 0 || v > 254) ? 0 : Math.round(v);
    }
    // dbz
    if (v < 5 || v > 90) return 0;
    return Math.max(1, Math.min(254, Math.round((v + 30) * 2)));
  }

  function unfilter(raw, NI, NJ, BPP) {
    const rowBytes = 1 + NI * BPP;
    const cur = new Uint8Array(NI * BPP), prev = new Uint8Array(NI * BPP);
    const rows = [];
    for (let j = 0; j < NJ; j++) {
      const rs = j * rowBytes, f = raw[rs];
      const src = raw.subarray(rs + 1, rs + 1 + NI * BPP);
      for (let b = 0; b < NI * BPP; b++) {
        const x = src[b], a = b >= BPP ? cur[b - BPP] : 0, u = prev[b];
        switch (f) {
          case 0: cur[b] = x; break;
          case 1: cur[b] = (x + a) & 255; break;
          case 2: cur[b] = (x + u) & 255; break;
          case 3: cur[b] = (x + ((a + u) >> 1)) & 255; break;
          case 4: {
            const ub = b >= BPP ? prev[b - BPP] : 0;
            const p = a + u - ub, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - ub);
            cur[b] = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? u : ub)) & 255;
            break;
          }
          default: cur[b] = x;
        }
      }
      prev.set(cur);
      rows.push(cur.slice());
    }
    return rows;
  }

  // ---------------------------------------------------------------------------
  // Decode pool
  //
  // Unfiltering a 14000x7000 PNG is about 650 ms of tight loop. On the main
  // thread that is 650 ms where the map does not pan, zoom or repaint, and a
  // loop of a dozen frames freezes the page for eight seconds.
  //
  // The decode touches no DOM and no network — it takes bytes and returns bytes
  // — so it moves into workers unchanged. A pool also decodes frames in
  // parallel, so a series gets faster as well as smoother.
  //
  // The worker source is built from a Blob rather than shipped as a second file,
  // so the module stays self-contained and carries no URL of its own.
  // ---------------------------------------------------------------------------
  const WORKER_SRC = `
    ${pngBitDepth.toString()}
    ${idatOf.toString()}
    ${inflate.toString()}
    ${unfilter.toString()}
    ${encode.toString()}

    self.onmessage = async (e) => {
      const { id, png, Ni, Nj, R, E, D, kind } = e.data;
      try {
        const bpp = pngBitDepth(png) === 8 ? 1 : 2;
        const rows = unfilter(await inflate(idatOf(png)), Ni, Nj, bpp);
        const scale = Math.pow(10, D), ef = Math.pow(2, E);
        const out = new Uint8Array(Ni * Nj);
        let k = 0;
        for (let j = 0; j < Nj; j++) {
          const row = rows[j];
          for (let i = 0; i < Ni; i++) {
            const v = bpp === 1 ? row[i] : (row[i * 2] << 8) | row[i * 2 + 1];
            out[k++] = encode((R + v * ef) / scale, kind);
          }
        }
        self.postMessage({ id, out }, [out.buffer]);
      } catch (err) {
        self.postMessage({ id, error: err.message });
      }
    };
  `;

  const Pool = {
    // Four is enough to saturate the network and keep a core free for the map.
    SIZE: 4,
    _workers: null, _next: 0, _seq: 0, _pending: new Map(),

    available() {
      return typeof Worker !== 'undefined' && typeof Blob !== 'undefined';
    },

    _spawn() {
      if (this._workers) return true;
      if (!this.available()) return false;
      try {
        const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
        this._workers = [];
        for (let i = 0; i < this.SIZE; i++) {
          const w = new Worker(url);
          w.onmessage = (e) => {
            const job = this._pending.get(e.data.id);
            if (!job) return;
            this._pending.delete(e.data.id);
            e.data.error ? job.reject(new Error(e.data.error)) : job.resolve(e.data.out);
          };
          this._workers.push(w);
        }
        URL.revokeObjectURL(url);
        return true;
      } catch (e) {
        // Blob workers are blocked by some content security policies. Fall back
        // to decoding inline rather than failing outright.
        this._workers = null;
        return false;
      }
    },

    decode(png, Ni, Nj, R, E, D, kind) {
      if (!this._spawn()) return null;          // caller decodes inline instead
      const id = ++this._seq;
      const w = this._workers[this._next++ % this.SIZE];
      return new Promise((resolve, reject) => {
        this._pending.set(id, { resolve, reject });
        // The buffer is transferred, not copied — a 98 MB grid would otherwise
        // be duplicated on the way in and again on the way out.
        w.postMessage({ id, png, Ni, Nj, R, E, D, kind }, [png.buffer]);
      });
    },

    terminate() {
      if (!this._workers) return;
      this._workers.forEach(w => w.terminate());
      this._workers = null;
      this._pending.clear();
    }
  };

  function g2Sections(buf) {
    const dv = new DataView(buf);
    const secs = {};
    let o = 16;
    while (o + 5 <= buf.byteLength) {
      if (dv.getUint32(o) === 0x37373737) break;
      const len = dv.getUint32(o);
      const n = dv.getUint8(o + 4);
      if (!len) break;
      secs[n] = o;
      o += len;
    }
    return secs;
  }
  function g2Signed32(dv, o) {
    const v = dv.getUint32(o);
    return v & 0x80000000 ? -(v & 0x7fffffff) : v;
  }
  function g2Signed16(dv, o) {
    const v = dv.getUint16(o);
    return v & 0x8000 ? -(v & 0x7fff) : v;
  }
  function g2Grid(buf) {
    const dv = new DataView(buf);
    const s3 = g2Sections(buf)[3];
    if (dv.getUint16(s3 + 12) !== 30) throw new Error('Not a Lambert grid');
    return {
      nx: dv.getUint32(s3 + 30), ny: dv.getUint32(s3 + 34),
      la1: g2Signed32(dv, s3 + 38) / 1e6, lo1: dv.getUint32(s3 + 42) / 1e6,
      lov: dv.getUint32(s3 + 51) / 1e6,
      dx: dv.getUint32(s3 + 55) / 1e3, dy: dv.getUint32(s3 + 59) / 1e3,
      scan: dv.getUint8(s3 + 64),
      latin1: g2Signed32(dv, s3 + 65) / 1e6, latin2: g2Signed32(dv, s3 + 69) / 1e6,
      radius: dv.getUint8(s3 + 14) === 6 ? 6371229 : 6367470
    };
  }
  function g2Decode(buf) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const secs = g2Sections(buf);
    const s5 = secs[5], s6 = secs[6], s7 = secs[7];
    const npts = dv.getUint32(s5 + 5);
    const drt = dv.getUint16(s5 + 9);
    const R = dv.getFloat32(s5 + 11);
    const E = g2Signed16(dv, s5 + 15);
    const D = g2Signed16(dv, s5 + 17);
    const nbits = dv.getUint8(s5 + 19);
    const eScale = Math.pow(2, E), dScale = Math.pow(10, -D);
    if (dv.getUint8(s6 + 5) !== 255) throw new Error('Bitmap not supported');
    const out = new Float32Array(npts);
    let bitPos = (s7 + 5) * 8;
    const readBits = n => {
      let v = 0;
      for (let k = 0; k < n; k++) {
        v = v * 2 + ((u8[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
        bitPos++;
      }
      return v;
    };
    const align = () => { bitPos = (bitPos + 7) & ~7; };
    if (drt === 0) {
      for (let i = 0; i < npts; i++) out[i] = (R + (nbits ? readBits(nbits) : 0) * eScale) * dScale;
      return out;
    }
    if (drt !== 2 && drt !== 3) throw new Error('Unsupported packing ' + drt);
    if (dv.getUint8(s5 + 22) !== 0) throw new Error('Missing values not supported');
    const ng = dv.getUint32(s5 + 31);
    const refW = dv.getUint8(s5 + 35), bitsW = dv.getUint8(s5 + 36);
    const refL = dv.getUint32(s5 + 37), incL = dv.getUint8(s5 + 41);
    const lastL = dv.getUint32(s5 + 42), bitsL = dv.getUint8(s5 + 46);
    let order = 0, h1 = 0, h2 = 0, gmin = 0;
    if (drt === 3) {
      order = dv.getUint8(s5 + 47);
      const noct = dv.getUint8(s5 + 48);
      const rd = signed => {
        let v = 0;
        for (let k = 0; k < noct; k++) v = v * 256 + u8[(bitPos >> 3) + k];
        bitPos += noct * 8;
        if (signed) { const top = Math.pow(2, noct * 8 - 1); if (v >= top) v = -(v - top); }
        return v;
      };
      if (order >= 1) h1 = rd(true);
      if (order === 2) h2 = rd(true);
      gmin = rd(true);
    }
    const gref = new Int32Array(ng), gw = new Uint8Array(ng), gl = new Uint32Array(ng);
    for (let g = 0; g < ng; g++) gref[g] = nbits ? readBits(nbits) : 0;
    align();
    for (let g = 0; g < ng; g++) gw[g] = refW + (bitsW ? readBits(bitsW) : 0);
    align();
    for (let g = 0; g < ng; g++) gl[g] = refL + (bitsL ? readBits(bitsL) : 0) * incL;
    align();
    gl[ng - 1] = lastL;
    const x = new Float64Array(npts);
    let n = 0;
    for (let g = 0; g < ng; g++) {
      const w = gw[g], len = gl[g], r = gref[g];
      for (let k = 0; k < len && n < npts; k++) x[n++] = r + (w ? readBits(w) : 0);
    }
    if (n !== npts) throw new Error('Unpacked ' + n + ' of ' + npts);
    if (order === 1) {
      x[0] = h1;
      for (let i = 1; i < npts; i++) x[i] = x[i] + gmin + x[i - 1];
    } else if (order === 2) {
      x[0] = h1; x[1] = h2;
      for (let i = 2; i < npts; i++) x[i] = x[i] + gmin + 2 * x[i - 1] - x[i - 2];
    }
    for (let i = 0; i < npts; i++) out[i] = (R + x[i] * eScale) * dScale;
    return out;
  }
  function lccSetup(g) {
    const rad = Math.PI / 180;
    const p1 = g.latin1 * rad, p2 = g.latin2 * rad;
    const n = Math.abs(p1 - p2) < 1e-9 ? Math.sin(p1)
      : Math.log(Math.cos(p1) / Math.cos(p2)) / Math.log(Math.tan(Math.PI / 4 + p2 / 2) / Math.tan(Math.PI / 4 + p1 / 2));
    const F = Math.cos(p1) * Math.pow(Math.tan(Math.PI / 4 + p1 / 2), n) / n;
    const lov = ((g.lov + 540) % 360 - 180) * rad;
    const xy = (lat, lon) => {
      const rho = g.radius * F / Math.pow(Math.tan(Math.PI / 4 + lat * rad / 2), n);
      let dl = ((lon * rad - lov + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
      return [rho * Math.sin(n * dl), -rho * Math.cos(n * dl)];
    };
    const o = xy(g.la1, ((g.lo1 + 540) % 360) - 180);
    return (lat, lon) => {
      const p = xy(lat, lon);
      return [(p[0] - o[0]) / g.dx, (p[1] - o[1]) / g.dy];
    };
  }

  function ptWorkerMain() {
    const HRRR = 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com';
    const FIELDS = { t2m: ':TMP:2 m above ground:', psfc: ':PRES:surface:', t1000: ':TMP:1000 mb:', t925: ':TMP:925 mb:', t850: ':TMP:850 mb:', t700: ':TMP:700 mb:', t500: ':TMP:500 mb:', csnow: ':CSNOW:surface:', cicep: ':CICEP:surface:', cfrzr: ':CFRZR:surface:', crain: ':CRAIN:surface:', land: ':LAND:surface:' };
    const LEVELS = [1000, 925, 850, 700, 500];
    const BANDS = { 1: 0, 6: 0, 7: 0, 10: 0, 91: 0, 96: 0, 3: 1 };
    const STEP = 3, NODE = 6;
    const hours = new Map(), loading = new Map();
    let grid = null, proj = null, cmap = null, cmapKey = '', obs = null, obsAt = 0, obsP = null;
    const p2 = n => String(n).padStart(2, '0');

    function store(msgs) {
      if (!grid) { grid = g2Grid(msgs.t2m); proj = lccSetup(grid); }
      const t2 = g2Decode(msgs.t2m), ps = g2Decode(msgs.psfc), n = t2.length;
      const tmax = new Float32Array(n).fill(-Infinity);
      for (let li = 0; li < LEVELS.length; li++) {
        const t = g2Decode(msgs['t' + LEVELS[li]]), pa = LEVELS[li] * 100;
        for (let i = 0; i < n; i++) if (ps[i] - pa > 25 && t[i] > tmax[i]) tmax[i] = t[i];
      }
      const cs = g2Decode(msgs.csnow), ci = g2Decode(msgs.cicep), cf = g2Decode(msgs.cfrzr), cr = g2Decode(msgs.crain), land = g2Decode(msgs.land);
      const q2 = new Uint16Array(n), qa = new Uint16Array(n), cat = new Uint8Array(n), water = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        q2[i] = Math.max(0, Math.min(65535, Math.round((t2[i] - 150) * 100)));
        qa[i] = Math.max(0, Math.min(65535, Math.round((tmax[i] - 150) * 100)));
        cat[i] = ci[i] > 0.5 || cf[i] > 0.5 ? 3 : cs[i] > 0.5 ? 2 : cr[i] > 0.5 ? 1 : 0;
        if (land[i] < 0.5) water[i] = 1;
      }
      return { t2: q2, ta: qa, cat, water };
    }

    async function hour(vMs) {
      if (hours.has(vMs)) return hours.get(vMs);
      if (loading.has(vMs)) return loading.get(vMs);
      const p = (async () => {
        const startBack = Date.now() - (vMs - 36e5) < 65 * 60000 ? 2 : 1;
        for (let back = startBack; back <= 3; back++) {
          const run = new Date(vMs - back * 36e5);
          const base = HRRR + '/hrrr.' + run.getUTCFullYear() + p2(run.getUTCMonth() + 1) + p2(run.getUTCDate()) + '/conus/hrrr.t' + p2(run.getUTCHours()) + 'z.wrfsfcf' + p2(back) + '.grib2';
          let r;
          try { r = await fetch(base + '.idx', { signal: AbortSignal.timeout(15000) }); } catch (e) { continue; }
          if (!r.ok) continue;
          const lines = (await r.text()).trim().split('\n');
          const ranges = {};
          let ok = true;
          for (const k of Object.keys(FIELDS)) {
            const i = lines.findIndex(l => l.includes(FIELDS[k]));
            if (i < 0 || i + 1 >= lines.length) { ok = false; break; }
            ranges[k] = [+lines[i].split(':')[1], +lines[i + 1].split(':')[1] - 1];
          }
          if (!ok) continue;
          const msgs = {};
          let h;
          try {
            await Promise.all(Object.keys(ranges).map(async k => {
              const rr = await fetch(base, { headers: { Range: 'bytes=' + ranges[k][0] + '-' + ranges[k][1] }, signal: AbortSignal.timeout(30000) });
              if (rr.status !== 206) throw new Error('HRRR range ' + rr.status);
              msgs[k] = await rr.arrayBuffer();
            }));
            h = store(msgs);
          } catch (e) { continue; }
          hours.set(vMs, h);
          while (hours.size > 4) hours.delete(hours.keys().next().value);
          return h;
        }
        return null;
      })();
      loading.set(vMs, p);
      try { return await p; } finally { loading.delete(vMs); }
    }

    async function loadObs() {
      if (obs && Date.now() - obsAt < 600000) return obs;
      if (obsP) return obsP;
      obsP = (async () => {
        try {
          const r = await fetch('https://mesonet.agron.iastate.edu/api/1/currents.json?networkclass=ASOS&country=US&minutes=90', { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(r.status);
          const d = ((await r.json()).data || []).filter(x => x.tmpf != null && x.lat != null && x.lon != null && x.utc_valid);
          obs = d.map(x => ({ lat: x.lat, lon: x.lon, tk: (x.tmpf - 32) * 5 / 9 + 273.15, t: Date.parse(x.utc_valid) }));
          obsAt = Date.now();
        } catch (e) { obsAt = Date.now() - 540000; }
        return obs;
      })();
      try { return await obsP; } finally { obsP = null; }
    }

    const t2At = (h0, h1, w, c) => (h0.t2[c] + (h1.t2[c] - h0.t2[c]) * w) / 100 + 150;

    function corrField(h0, h1, w, ms) {
      if (!obs || !obs.length) return null;
      const nx = grid.nx, ny = grid.ny, NX = Math.ceil(nx / NODE) + 1, NY = Math.ceil(ny / NODE) + 1;
      const sw = new Float32Array(NX * NY), sr = new Float32Array(NX * NY);
      const kmPer = grid.dx / 1000, rad = Math.ceil(210 / (kmPer * NODE));
      for (const o of obs) {
        const age = Math.abs(ms - o.t) / 60000;
        if (age > 120) continue;
        const [fi, fj] = proj(o.lat, o.lon);
        const i0 = Math.floor(fi), j0 = Math.floor(fj);
        if (i0 < 0 || j0 < 0 || i0 + 1 >= nx || j0 + 1 >= ny) continue;
        const a = fi - i0, b = fj - j0, c00 = j0 * nx + i0;
        const tm = (1 - a) * (1 - b) * t2At(h0, h1, w, c00) + a * (1 - b) * t2At(h0, h1, w, c00 + 1) + (1 - a) * b * t2At(h0, h1, w, c00 + nx) + a * b * t2At(h0, h1, w, c00 + nx + 1);
        const res = o.tk - tm, aw = Math.exp(-age / 180);
        const I = fi / NODE, J = fj / NODE;
        for (let q = Math.max(0, Math.floor(J) - rad); q <= Math.min(NY - 1, Math.ceil(J) + rad); q++) {
          for (let p = Math.max(0, Math.floor(I) - rad); p <= Math.min(NX - 1, Math.ceil(I) + rad); p++) {
            const d = Math.hypot(p - I, q - J) * NODE * kmPer;
            if (d > 210) continue;
            const wt = Math.exp(-(d / 70) * (d / 70)) * aw;
            sw[q * NX + p] += wt; sr[q * NX + p] += wt * res;
          }
        }
      }
      const f = new Float32Array(NX * NY);
      for (let k = 0; k < f.length; k++) f[k] = sr[k] / (sw[k] + 0.05);
      return c => {
        const ci = c % nx, cj = (c - ci) / nx, I = ci / NODE, J = cj / NODE;
        const p = Math.min(NX - 2, Math.floor(I)), q = Math.min(NY - 2, Math.floor(J)), a = I - p, b = J - q;
        return (1 - a) * (1 - b) * f[q * NX + p] + a * (1 - b) * f[q * NX + p + 1] + (1 - a) * b * f[(q + 1) * NX + p] + a * b * f[(q + 1) * NX + p + 1];
      };
    }

    function rule(t2, ta, snowCall) {
      if (snowCall && t2 < 275.15 && ta < 274.15) return 1;
      if (t2 >= 274.261) return 0;
      if (ta < 273.65) return 1;
      return 2;
    }

    function classAt(h0, h1, w, c, corr) {
      let t2 = t2At(h0, h1, w, c);
      const ta = (h0.ta[c] + (h1.ta[c] - h0.ta[c]) * w) / 100 + 150;
      if (corr) t2 += corr(c);
      const hn = w < 0.5 ? h0 : h1, cat = hn.cat[c];
      if (hn.water[c]) {
        if (cat === 3) return 2;
        if (cat === 2 || ta < 272.15) return 1;
        if (cat === 1) return 0;
      }
      return rule(t2, ta, cat === 2);
    }

    function cellMap(Ni, Nj, lat0, lon0, d) {
      const key = Ni + 'x' + Nj + '@' + lat0 + ',' + lon0 + ',' + d;
      if (cmap && cmapKey === key) return cmap;
      const W = Math.ceil(Ni / STEP), H = Math.ceil(Nj / STEP);
      const m = new Int32Array(W * H).fill(-1);
      for (let J = 0; J < H; J++) {
        const lat = lat0 - (J * STEP + 1) * d;
        for (let I = 0; I < W; I++) {
          const ij = proj(lat, lon0 + (I * STEP + 1) * d);
          const i = Math.round(ij[0]), j = Math.round(ij[1]);
          if (i >= 0 && j >= 0 && i < grid.nx && j < grid.ny) m[J * W + I] = j * grid.nx + i;
        }
      }
      cmap = { m, W };
      cmapKey = key;
      return cmap;
    }

    self.onmessage = async e => {
      const { id, refl, flag, Ni, Nj, ms } = e.data;
      try {
        const v0 = Math.floor(ms / 36e5) * 36e5, v1 = v0 + 36e5;
        const [a, b] = await Promise.all([hour(v0), hour(v1), loadObs()]);
        const h0 = a || b, h1 = b || a;
        if (!h0) throw new Error('No HRRR');
        const w = a && b ? (ms - v0) / 36e5 : 0;
        const corr = corrField(h0, h1, w, ms);
        const { m, W } = cellMap(Ni, Nj, 54.995, -129.995, 0.01);
        const memo = new Int8Array(grid.nx * grid.ny).fill(-1);
        const out = new Uint8Array(Ni * Nj);
        for (let j = 0; j < Nj; j++) {
          const row = (j / STEP | 0) * W;
          for (let i = 0; i < Ni; i++) {
            const k = j * Ni + i, rv = refl[k];
            if (!rv) continue;
            const dbz = rv / 2;
            const c = m[row + (i / STEP | 0)];
            let band;
            if (c < 0) { band = BANDS[flag[k]]; if (band === undefined) continue; }
            else { band = memo[c]; if (band < 0) { band = classAt(h0, h1, w, c, corr); memo[c] = band; } }
            const v = band * 100 + Math.min(94, dbz);
            out[k] = Math.max(1, Math.min(255, Math.round(v / 360 * 255)));
          }
        }
        self.postMessage({ id, out }, [out.buffer]);
      } catch (err) {
        self.postMessage({ id, error: err.message });
      }
    };
  }

  const PT_SRC = [g2Sections, g2Signed32, g2Signed16, g2Grid, g2Decode, lccSetup].map(f => f.toString()).join('\n') + '\n(' + ptWorkerMain.toString() + ')();';

  const PT = {
    _w: null, _seq: 0, _pending: new Map(), _failed: false,
    _spawn() {
      if (this._w) return true;
      if (this._failed || typeof Worker === 'undefined') return false;
      try {
        const url = URL.createObjectURL(new Blob([PT_SRC], { type: 'text/javascript' }));
        this._w = new Worker(url);
        URL.revokeObjectURL(url);
        this._w.onmessage = e => {
          const job = this._pending.get(e.data.id);
          if (!job) return;
          this._pending.delete(e.data.id);
          e.data.error ? job.reject(new Error(e.data.error)) : job.resolve(e.data.out);
        };
        this._w.onerror = () => { this._failed = true; this._pending.forEach(j => j.reject(new Error('worker'))); this._pending.clear(); this._w = null; };
        return true;
      } catch (e) { this._failed = true; return false; }
    },
    compose(refl, flag, Ni, Nj, ms) {
      if (!this._spawn()) return Promise.reject(new Error('No worker'));
      const id = ++this._seq;
      return new Promise((resolve, reject) => {
        const tm = setTimeout(() => { if (this._pending.delete(id)) reject(new Error('timeout')); }, 90000);
        this._pending.set(id, { resolve: v => { clearTimeout(tm); resolve(v); }, reject: e => { clearTimeout(tm); reject(e); } });
        this._w.postMessage({ id, refl, flag, Ni, Nj, ms }, [refl.buffer, flag.buffer]);
      });
    }
  };

  const MRMSFetch = {
    // Set this before first use. It must point at a proxy that serves
    // /mrms/latest.bin and /mrms/list, returning the raw PNG from GRIB2
    // section 7 with these response headers:
    //
    //   X-Scale     "R,E,D" — the GRIB2 reference value, binary and decimal
    //               scale factors, so the client can recover physical units
    //   X-Grid      "NIxNJ" — the grid dimensions, which differ by product
    //   X-Kind      dbz | shear | mesh | category
    //   X-Modified  the upstream file's Last-Modified, for frame age
    //
    // and with Access-Control-Expose-Headers listing them, or the browser
    // cannot read any of it. MRMS itself is free and unmetered; the proxy exists
    // because NOAA's host sends no CORS header and the files are gzipped GRIB2.
    WORKER: '',
    // hsr       lowest usable tilt — what is reaching the ground
    // composite strongest return anywhere in the column, so broader and hotter
    //           than hsr because it includes precipitation aloft
    // ptype is deliberately absent: PrecipFlag is a CATEGORY, not dBZ, and the
    // worker reports a different scale for it (-3,0,0 against -9990,0,1). The
    // decode below would turn it into nonsense, so it needs its own path first.
    PRODUCTS: ['hsr', 'composite',
               // instant rotation — a couplet, what tvwx uses for the break
               'shear02', 'shear36',
               // accumulated rotation — where it has BEEN, low level then mid
               'rot30', 'rot60', 'rot120', 'rot240', 'rot360', 'rot1440',
               'rotml30', 'rotml60', 'rotml120', 'rotml240', 'rotml360', 'rotml1440',
               'mesh', 'mesh60', 'ptyperefl'],

    // MRMS PrecipFlag, from NOAA's own flag table rather than from memory. An
    // earlier version had two of these backwards — 3 read as freezing rain and 10
    // as snow — which painted cool stratiform rain over Wyoming in snow blue.
    //
    //   -3  no coverage          0   no precipitation
    //    1  warm stratiform rain  3   SNOW
    //    6  convection            7   hail
    //   10  COOL STRATIFORM RAIN  91  tropical stratiform rain
    //                            96  tropical convective rain
    //
    // Flags 2, 4, 5, 8 and 9 are unused, so this product has NO freezing rain and
    // NO sleet category. The mix and ice bands of the four-band palette can never
    // be filled from PrecipFlag — it separates rain from snow and nothing else.
    // Anything claiming otherwise is a mapping error, not winter data.
    //   0xx rain   1xx snow
    PTYPE_BAND: { 1:0, 6:0, 7:0, 10:0, 91:0, 96:0,  3:1 },
    _product: 'hsr',
    _timer: null,
    _lastModified: null,
    _frameAgeMs: null,

    // Returns { data, Ni, Nj, kind, scale } — the decoded grid plus everything
    // needed to draw it. Nothing about the grid is assumed: size comes from the
    // worker's X-Grid header and the packing from X-Scale, because they differ
    // per product (7000x3500 for reflectivity, 14000x7000 for shear).
    //
    // Values are encoded to a byte the renderer can hold as a texture:
    //   dbz    (dbz + 30) * 2   so -30..97 fits 1..254, half a decibel a step
    //   shear  s^-1 * 10000     so 0..0.0254 fits, a couplet is around 0.01
    //   mesh   mm / 2           so 0..508mm fits, 50mm is golfball
    //   0 always means nothing here.
    // Fetch one product and return its PHYSICAL values, before any encoding.
    // Split out of load() so ptypeRefl can combine two products that each need
    // their real units rather than each other's byte encoding.
    async _fetchPhysical(product) {
      if (!this.WORKER) {
        throw new Error('MRMSFetch.WORKER is not set — point it at your proxy before use');
      }
      const res = await fetch(`${this.WORKER}/mrms/latest.bin?product=${product}&t=${Date.now()}`);
      if (!res.ok) throw new Error(`MRMS ${product} HTTP ${res.status}`);
      return this._readPhysical(res, product);
    },

    // Decode a response into physical values. Shared by the latest frame and by
    // any historic one, so the two can never drift apart.
    async _readPhysical(res, product) {

      const kind = res.headers.get('x-kind') || 'dbz';
      // X-Grid is "NIxNJ". The fallback is the reflectivity size, which is what
      // the worker served before the header existed.
      const g = (res.headers.get('x-grid') || '').match(/^(\d+)x(\d+)$/);
      const Ni = g ? +g[1] : DEFAULT_NI;
      const Nj = g ? +g[2] : DEFAULT_NJ;

      const [R, E, D] = (res.headers.get('x-scale') || '-9990,0,1').split(',').map(Number);
      const modified = res.headers.get('x-modified') || null;
      const scale = Math.pow(10, D), ef = Math.pow(2, E);

      const png = new Uint8Array(await res.arrayBuffer());
      const BPP = pngBitDepth(png) === 8 ? 1 : 2;
      const rows = unfilter(await inflate(idatOf(png)), Ni, Nj, BPP);

      const phys = new Float32Array(Ni * Nj);
      let k = 0;
      for (let j = 0; j < Nj; j++) {
        const row = rows[j];
        for (let i = 0; i < Ni; i++) {
          const v = BPP === 1 ? row[i] : (row[i * 2] << 8) | row[i * 2 + 1];
          phys[k++] = (R + v * ef) / scale;
        }
      }
      return { phys, Ni, Nj, kind, modified };
    },

    async _fetchPhysicalAt(product, stamp) {
      const res = await fetch(`${this.WORKER}/mrms/frame/${stamp}.bin?product=${product}`);
      if (!res.ok) throw new Error(`MRMS ${product} ${stamp} HTTP ${res.status}`);
      return this._readPhysical(res, product);
    },

    // Decode straight to the encoded bytes the renderer wants, in a worker when
    // one is available. This is the path every product takes except ptypeRefl,
    // which composes two grids and therefore needs the physical values first.
    async _readEncoded(res, product) {
      const kind = res.headers.get('x-kind') || 'dbz';
      const g = (res.headers.get('x-grid') || '').match(/^(\d+)x(\d+)$/);
      const Ni = g ? +g[1] : DEFAULT_NI;
      const Nj = g ? +g[2] : DEFAULT_NJ;
      const [R, E, D] = (res.headers.get('x-scale') || '-9990,0,1').split(',').map(Number);
      const modified = res.headers.get('x-modified') || null;
      const png = new Uint8Array(await res.arrayBuffer());

      const viaPool = Pool.decode(png, Ni, Nj, R, E, D, kind);
      if (viaPool) {
        return { data: await viaPool, Ni, Nj, kind, modified };
      }

      // No worker available — same work, on this thread.
      const BPP = pngBitDepth(png) === 8 ? 1 : 2;
      const rows = unfilter(await inflate(idatOf(png)), Ni, Nj, BPP);
      const scale = Math.pow(10, D), ef = Math.pow(2, E);
      const data = new Uint8Array(Ni * Nj);
      let k = 0;
      for (let j = 0; j < Nj; j++) {
        const row = rows[j];
        for (let i = 0; i < Ni; i++) {
          const v = BPP === 1 ? row[i] : (row[i * 2] << 8) | row[i * 2 + 1];
          data[k++] = encode((R + v * ef) / scale, kind);
        }
      }
      return { data, Ni, Nj, kind, modified };
    },

    async load() {
      // ptypeRefl is not a product the worker serves — it is built here from two
      // that it does. The Fox Weather palette wants reflectivity shaded inside a
      // category, and MRMS publishes those separately: PrecipFlag carries the
      // category with no intensity, SeamlessHSR the intensity with no category.
      if (this._product === 'ptyperefl') return this._loadPtypeRefl();

      if (!this.WORKER) {
        throw new Error('MRMSFetch.WORKER is not set — point it at your proxy before use');
      }
      const res = await fetch(`${this.WORKER}/mrms/latest.bin?product=${this._product}&t=${Date.now()}`);
      if (!res.ok) throw new Error(`MRMS ${this._product} HTTP ${res.status}`);
      const kindHdr = res.headers.get('x-kind');
      if (kindHdr && kindHdr !== 'dbz' && kindHdr !== 'shear' && kindHdr !== 'mesh') {
        throw new Error(`Product "${this._product}" is ${kindHdr} data`);
      }
      const f = await this._readEncoded(res, this._product);
      this._lastModified = f.modified;
      return { data: f.data, Ni: f.Ni, Nj: f.Nj, kind: f.kind, product: this._product };
    },

    // Combine PrecipFlag and SeamlessHSR into the category*100 + dBZ field the
    // Fox Weather palette was built and tested against. Both are 7000x3500 so
    // they align cell for cell — checked rather than assumed, because a silent
    // mismatch would paint snow colours over the wrong ground.
    async _loadPtypeRefl() {
      let pair = null, stamp = null;
      try {
        const r = await fetch(`${this.WORKER}/mrms/list?product=ptype&t=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          const t = [...new Set((await r.json()).times || [])].sort();
          stamp = t[t.length - 1] || null;
        }
        if (stamp) pair = await Promise.all([this._fetchPhysicalAt('ptype', stamp), this._fetchPhysicalAt('hsr', stamp)]);
      } catch (e) { pair = null; }
      if (!pair) {
        stamp = null;
        pair = await Promise.all([this._fetchPhysical('ptype'), this._fetchPhysical('hsr')]);
      }
      return this._composeModel(pair[0], pair[1], stamp);
    },

    _stampMs(s) {
      const m = String(s || '').match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
    },

    async _composeModel(flag, refl, stamp) {
      if (flag.Ni !== refl.Ni || flag.Nj !== refl.Nj) return this._composePtype(flag, refl);
      const n = flag.Ni * flag.Nj, fb = new Uint8Array(n), rb = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const f = Math.round(flag.phys[i]);
        fb[i] = f > 0 && f < 256 ? f : 0;
        const d = refl.phys[i];
        rb[i] = d > 0 ? Math.min(255, Math.max(1, Math.round(d * 2))) : 0;
      }
      const ms = this._stampMs(stamp) || (Date.parse(refl.modified) - 60000) || Date.now();
      try {
        const out = await PT.compose(rb, fb, flag.Ni, flag.Nj, ms);
        this._lastModified = flag.modified || refl.modified || null;
        this._ptypeSource = 'model';
        return { data: out, Ni: flag.Ni, Nj: flag.Nj, kind: 'ptyperefl', product: 'ptyperefl' };
      } catch (e) {
        if (global.console) console.warn('[MRMS] precip type model', e.message);
        this._ptypeSource = 'mrms';
        return this._composePtype(flag, refl);
      }
    },

    // Compose PrecipFlag and reflectivity into the packed category*100 + dBZ field.
    // Split out so a historic pair composes exactly as the live pair does.
    _composePtype(flag, refl) {
      if (flag.Ni !== refl.Ni || flag.Nj !== refl.Nj) {
        throw new Error(`ptype grid ${flag.Ni}x${flag.Nj} does not match ` +
                        `reflectivity ${refl.Ni}x${refl.Nj}`);
      }

      const n = flag.Ni * flag.Nj;
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const band = this.PTYPE_BAND[Math.round(flag.phys[i])];
        if (band === undefined) continue;            // none, or outside coverage
        const dbz = refl.phys[i];
        if (!(dbz > 0)) continue;                    // a category with no echo draws nothing
        // Scaled to a byte across the palette's 0..360 range, because the
        // texture is 8-bit. 360/255 is about 1.4 units per step, which is finer
        // than the palette's own stop spacing, so nothing is lost.
        const v = band * 100 + Math.min(94, dbz);
        out[i] = Math.max(1, Math.min(255, Math.round(v / 360 * 255)));
      }
      this._lastModified = flag.modified || refl.modified || null;
      return { data: out, Ni: flag.Ni, Nj: flag.Nj, kind: 'ptyperefl', product: 'ptyperefl' };
    },

    // One historic frame. The proxy serves these from NOAA's own directory, which
    // holds roughly a day of files, so nothing is stored anywhere.
    async loadAt(stamp) {
      if (!this.WORKER) throw new Error('MRMSFetch.WORKER is not set');
      if (this._product === 'ptyperefl') {
        // Composed from two products, so both halves must come from the same run.
        const [flag, refl] = await Promise.all([
          this._fetchPhysicalAt('ptype', stamp),
          this._fetchPhysicalAt('hsr', stamp)
        ]);
        const pf = await this._composeModel(flag, refl, stamp);
        pf.stamp = stamp;
        return pf;
      }
      const res = await fetch(`${this.WORKER}/mrms/frame/${stamp}.bin?product=${this._product}`);
      if (!res.ok) throw new Error(`MRMS ${this._product} ${stamp} HTTP ${res.status}`);
      const f = await this._readEncoded(res, this._product);
      return { data: f.data, Ni: f.Ni, Nj: f.Nj, kind: f.kind, product: this._product, stamp };
    },

    // Load a run of frames, newest last, reporting progress as each arrives.
    // Frames are fetched in order rather than all at once: a dozen 14000x7000
    // grids in parallel is 1.2 GB of decode competing for one main thread, and
    // the browser stops painting. Sequential is slower to finish and stays
    // usable throughout, which matters more.
    // Decoded frames, keyed product+stamp. A historic frame never changes, so a
    // second loop over the same window costs nothing — which is the difference
    // between a loop that starts instantly and one that spends nine seconds
    // refetching what it already had.
    //
    // Capped because these are large: a 14000x7000 frame is 98 MB, so twelve of
    // them is over a gigabyte. Oldest out first.
    _cache: new Map(),
    CACHE_MAX: 10,

    _cacheGet(key) {
      const hit = this._cache.get(key);
      if (hit) {                       // refresh recency
        this._cache.delete(key);
        this._cache.set(key, hit);
      }
      return hit;
    },

    _cachePut(key, frame) {
      this._cache.set(key, frame);
      while (this._cache.size > this.CACHE_MAX) {
        this._cache.delete(this._cache.keys().next().value);
      }
    },

    clearCache() { this._cache.clear(); },
    cacheSize() { return this._cache.size; },

    // count is how many frames to play; step is how many published frames to
    // advance between them. MRMS publishes every two minutes, so step 1 gives a
    // 24 minute window over 12 frames and step 2 gives 48. Wider spacing covers
    // more ground per step, which reads faster at the same playback speed and
    // suits watching a system travel; tight spacing suits watching one storm
    // develop. Neither is more correct.
    async loadSeries(count, step, onFrame) {
      // Tolerate the old two-argument form, where the second was the callback.
      if (typeof step === 'function') { onFrame = step; step = 1; }
      step = Math.max(1, Math.floor(step || 1));
      // Take every step-th frame, newest last. The listing is capped upstream, so
      // a wide step with a high count simply returns what is available rather
      // than failing.
      const all = await this.times();
      const picked = [];
      for (let i = all.length - 1; i >= 0 && picked.length < count; i -= step) {
        picked.unshift(all[i]);
      }
      const stamps = picked;

      // Run a few at a time rather than one after another. With the decode in
      // workers the limit is no longer the main thread, so the wall clock drops
      // roughly by the width of this window. It is not unlimited: every frame in
      // flight is a full grid held in memory, and a dozen 14000x7000 grids at
      // once is over a gigabyte.
      const WIDTH = Pool.available() ? 4 : 1;
      const frames = new Array(stamps.length);
      let done = 0, cursor = 0;

      const runOne = async () => {
        while (cursor < stamps.length) {
          const idx = cursor++;
          const stamp = stamps[idx];
          try {
            const key = this._product + '@' + stamp;
            const cached = this._cacheGet(key);
            const f = cached || await this.loadAt(stamp);
            if (!cached) this._cachePut(key, f);
            frames[idx] = f;
            if (onFrame) onFrame(f, ++done, stamps.length);
          } catch (e) {
            // A missing frame is normal — NOAA prunes while the listing is read.
            // Skip it rather than abandoning the whole loop.
            done++;
            if (typeof console !== 'undefined') console.warn('[MRMS] frame', stamp, e.message);
          }
        }
      };

      await Promise.all(Array.from({ length: WIDTH }, runOne));
      // Holes where a frame failed are dropped, and order is preserved because
      // each result went into its own slot rather than being pushed on arrival.
      return frames.filter(Boolean);
    },


    // The worker serves only the newest frame: /mrms/latest.bin ignores ?t= and
    // ?time=, and /mrms/<stamp>.bin is a 404 — all three return an identical
    // body. /mrms/list reports which runs exist upstream but nothing can fetch
    // them, so a loop is not possible from the client as things stand. It needs
    // either a worker route that accepts a timestamp, or the worker retaining
    // recent frames as they arrive.

    // Refresh cadence matches the previous renderer: MRMS publishes about every
    // two minutes, so 90s never misses a run without hammering the Worker.
    start(onData, everyMs) {
      this.stop();
      const max = everyMs || 90000, gen = ++this._gen;
      let last = null, miss = 0;
      const tick = async () => {
        let wait = max;
        try {
          const f = await Promise.race([this.load(), new Promise((_, no) => setTimeout(() => no(new Error('load timeout')), 120000))]);
          if (gen !== this._gen) return;
          const mod = this._lastModified;
          if (mod && mod === last) miss++; else { last = mod; miss = 0; }
          onData(f, mod);
          const t = Date.parse(mod);
          if (t) {
            const due = t + 124000 - Date.now();
            wait = due > 0 ? Math.min(max, due) : (miss < 6 ? 10000 : max);
          }
        } catch (e) { if (global.console) console.warn('[MRMS]', e.message); }
        if (gen === this._gen) this._timer = setTimeout(tick, wait);
      };
      tick();
    },

    _gen: 0,
    stop() { this._gen++; if (this._timer) { clearTimeout(this._timer); this._timer = null; } },
    lastModified() { return this._lastModified; },

    // Which MRMS product to fetch. Takes effect on the next load, so callers
    // that want it immediately should stop(), set, then start() again.
    setProduct(p) {
      if (this.PRODUCTS.indexOf(p) === -1) return false;
      this._product = p;
      return true;
    },
    product() { return this._product; },

    // How far behind real time the drawn frame is. MRMS publishes on a strict
    // two-minute cadence roughly a minute behind live, so healthy is about
    // 1 to 3 minutes; much beyond that means the feed has stalled.
    frameAgeMs() {
      return this._lastModified ? (Date.now() - Date.parse(this._lastModified)) : null;
    },

    // Timestamps that exist UPSTREAM, newest last. Note these cannot currently
    // be fetched — see the note above. Useful only for showing what is available.
    async times() {
      const r = await fetch(`${this.WORKER}/mrms/list?product=${this._product === 'ptyperefl' ? 'ptype' : this._product}`);
      if (!r.ok) throw new Error('MRMS list HTTP ' + r.status);
      const j = await r.json();
      // The worker lists each run twice; collapse to unique, ordered.
      return [...new Set(j.times || [])].sort();
    }
  };

  global.MRMSFetch = MRMSFetch;
})(window);
