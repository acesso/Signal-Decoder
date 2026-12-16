// The band monitor (band.html): the FPGA's full-span waterfall, the band map's
// signals as markers, and a panel with one signal's details. Data:
//   /fpga-monitor/rows   the waterfall rows (fpga_monitor.h): every spectrum (47 a second), grouped by Speed
//   /fpga-track/zoom     at spans of 6 kHz or less: a tracking slot as a finer waterfall (5.9 to 1.5 Hz)
//   /fpga-monitor        the map (built once a 15 s window): its entries, the VFO; read once a second
//   /fpga-ft8, /ft8/decodes  FT8 messages (every FT8 channel's), matched to FT8 signals by frequency
//   /fpga-track          the tracking slots (FPGA 0.18): follow one signal
//   /fpga-track/iq       a slot's I/Q, demodulated here to listen (USB, LSB, CW)
//   /iq-passband (ws)    without a slot: the S3's own passband on the signal, to listen (one per page, two
//                        pages at most; this page's centre, rate and gain as text messages on the socket)
//   /iq-spectrum (ws)    when the FPGA design has no monitor (the ft8 design): the S3's own spectrum as the rows
// tracks.js adds the user's tracks (the left panel) and engines.js their browser decoders and recording.
'use strict';
const $ = id => document.getElementById(id);
const NB = 4096, BIN = 96000 / NB, EDGE = 48000;
const ROWS = 1200;                              // rows kept: the tallest waterfall
let WH = 440;                                   // rows shown: the waterfall's height (px), down to the window's bottom
const KINDS = {
  ft8:     { c: '#6ea2ff', n: 'FT8' },
  ft4:     { c: '#4fc3d9', n: 'FT4' },
  js8:     { c: '#8ad4ff', n: 'JS8' },
  wspr:    { c: '#c6e05a', n: 'WSPR' },
  ssb:     { c: '#ff9d5c', n: 'SSB' },
  cw:      { c: '#f28fb1', n: 'CW' },
  data:    { c: '#b48cf0', n: 'Data' },
  carrier: { c: '#9aa1ad', n: 'Carrier' },
  spot:    { c: '#ffffff', n: 'Spot' },
};
const KINDS_MORE = {                            // track types the map does not find (no chip)
  rtty:    { c: '#e6c35c', n: 'RTTY' },
  mfsk:    { c: '#ff7ad9', n: 'MFSK' },
  psk:     { c: '#7fe0b0', n: 'PSK' },
  sstv:    { c: '#ffb3a7', n: 'SSTV' },
  unknown: { c: '#9aa1ad', n: 'Unknown' },
  am:      { c: '#d9a86c', n: 'AM' },          // spots only: listened to, never tracked
};
const kindOf = k => KINDS[k] || KINDS_MORE[k] || { c: '#9aa1ad', n: k };
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

// ── state ──
const ring = new Uint8Array(ROWS * NB);         // the rows, newest at ringHead
let ringHead = -1, ringN = 0, lastSeq = -1, rowVfo = 0;
let ringW = 0, zringW = 0;                     // rows ever written to each ring (the WebGL waterfall uploads the new ones)
let vfo = 0, vfoSrc = '', map = null, paused = false;
let view = { c: 0, span: 96000 };              // the centre's offset from the VFO, and the span (Hz)
let black = -2, range = 40;                    // dB over the floor at the palette's bottom, dB across it
const shown = new Set(Object.keys(KINDS).filter(k => k !== 'carrier'));   // carriers (spurs, mostly): off at first
const known = new Map();                       // id -> a signal seen over time (RF edges, first/last seen)
let nextId = 1, sel = null;                    // sel: { id } or { spot: rf }
let ft8 = { dial: 0, wins: [] }, track = null, tspec = null;
let hits = [];                                 // the marker lane's boxes
let rowsPerSec = 0, rowCount = 0, rowT0 = performance.now();
let every = 2;                                 // spectra a row (47 a second from the FPGA)
// the zoom: a slot's rows (1024 bins, rate / 2048 Hz each, centred on zc from the VFO)
const ZB = 1024;
const zring = new Uint8Array(ROWS * ZB);
let zoom = null;                               // { hz, rate, seq, head, n } while the bridge gives one
let zoomBusy = 0;                              // ms: the bridge refused (all slots tracking, no 0.18)
let zx0 = new Int32Array(0), zx1 = new Int32Array(0);

// ── formatting ──
const fmtRf = f => {
  const s = Math.round(f).toString().padStart(7, '0');
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};
const fmtW = w => w >= 1000 ? (w / 1000).toFixed(w >= 10000 ? 0 : 1) + ' kHz' : Math.round(w) + ' Hz';
const fmtAge = ms => {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + ' s' : s < 3600 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min';
};
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ── the palette: inferno-like, 256 entries ──
const LUT = (() => {
  const st = [[0, 0, 0, 4], [.15, 31, 12, 72], [.3, 85, 15, 109], [.45, 136, 34, 106], [.6, 186, 54, 85],
              [.72, 227, 89, 51], [.84, 249, 140, 10], [.94, 249, 201, 50], [1, 252, 255, 164]];
  const l = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < st.length - 2 && t > st[k + 1][0]) k++;
    const a = st[k], b = st[k + 1], u = (t - a[0]) / (b[0] - a[0]);
    for (let c = 0; c < 3; c++) l[i * 3 + c] = Math.round(a[c + 1] + (b[c + 1] - a[c + 1]) * u);
  }
  return l;
})();
// a row value (0.75 dB units, the floor at 32) -> palette index
let IDX = new Uint8Array(256);
function makeIdx() {
  for (let v = 0; v < 256; v++) {
    const t = ((v - 32) * 0.75 - black) / range;
    IDX[v] = Math.max(0, Math.min(255, Math.round(t * 255)));
  }
}

// ── geometry ──
const canv = { top: $('top'), spec: $('spec'), wf: $('wf'), ov: $('ov'), zoom: null, secs: null, tspec: null };
let W = 800, px0 = new Int32Array(0), px1 = new Int32Array(0);
const dpr = () => window.devicePixelRatio || 1;
const xOf = off => (off - (view.c - view.span / 2)) / view.span * W;       // offset (Hz) -> x
const offAt = x => view.c - view.span / 2 + x / W * view.span;            // x -> offset (Hz)
function binRange(lo, span, w, a0, a1) {                                   // pixel -> bins [a0, a1)
  for (let x = 0; x < w; x++) {
    let b0 = Math.floor((lo + x / w * span + EDGE) / BIN), b1 = Math.floor((lo + (x + 1) / w * span + EDGE) / BIN);
    if (b1 <= b0) b1 = b0 + 1;
    a0[x] = Math.max(0, Math.min(NB - 1, b0));
    a1[x] = Math.max(a0[x] + 1, Math.min(NB, b1));
  }
}
function wfHeight() {                       // the waterfall down to the window's bottom, the card's hint under it
  const wf = canv.wf.getBoundingClientRect(), card = $('viewcard').getBoundingClientRect();
  const below = card.bottom - wf.bottom + 10;
  const doc = wf.top + scrollY;                                      // from the page's top; a card too far down fits the window
  const top = doc + below + 240 <= innerHeight ? doc : wf.top - card.top + 8;
  return Math.max(240, Math.min(ROWS, Math.floor(innerHeight - top - below)));
}
function layout() {
  W = Math.max(200, Math.round(canv.wf.clientWidth));
  WH = wfHeight();
  canv.wf.style.height = canv.ov.style.height = WH + 'px';
  canv.wf.width = W; canv.wf.height = WH;
  canv.ov.width = W; canv.ov.height = WH;
  for (const c of [canv.top, canv.spec]) { c.width = Math.round(c.clientWidth * dpr()); c.height = Math.round(c.clientHeight * dpr()); }
  px0 = new Int32Array(W); px1 = new Int32Array(W);
  zx0 = new Int32Array(W); zx1 = new Int32Array(W);
  binRange(view.c - view.span / 2, view.span, W, px0, px1);
  zoomRange();
}
function zoomRange() {                                                     // pixel -> zoom bins [a0, a1)
  if (!zoom || zx0.length !== W) return;
  const zb = zoom.rate / 2048, lo = view.c - view.span / 2;
  for (let x = 0; x < W; x++) {
    let b0 = Math.floor((lo + x / W * view.span - zoom.hz) / zb + ZB / 2), b1 = Math.floor((lo + (x + 1) / W * view.span - zoom.hz) / zb + ZB / 2);
    if (b1 <= b0) b1 = b0 + 1;
    zx0[x] = b0; zx1[x] = b1;                                              // outside 0..ZB: drawn black
  }
}
function clampView() {
  view.span = Math.max(1500, Math.min(96000, view.span));
  const m = EDGE - view.span / 2;
  view.c = Math.max(-m, Math.min(m, view.c));
  binRange(view.c - view.span / 2, view.span, W, px0, px1);
  zoomRange();
  const opt = [...$('span').options].find(o => +o.value === view.span);
  $('span').value = opt ? opt.value : '';
  zoomSync();
}

// ── the waterfall ──
function paintRow(img, y, r, a0, a1, w) {
  const off = r * NB, d = img.data;
  let p = y * w * 4;
  for (let x = 0; x < w; x++) {
    let m = 0;
    for (let b = a0[x]; b < a1[x]; b++) { const v = ring[off + b]; if (v > m) m = v; }
    const i = IDX[m] * 3;
    d[p++] = LUT[i]; d[p++] = LUT[i + 1]; d[p++] = LUT[i + 2]; d[p++] = 255;
  }
}
function paintZoomRow(img, y, r) {
  const off = r * ZB, d = img.data;
  let p = y * W * 4;
  for (let x = 0; x < W; x++) {
    let m = 0;
    for (let b = Math.max(0, zx0[x]); b < Math.min(ZB, zx1[x]); b++) { const v = zring[off + b]; if (v > m) m = v; }
    const i = IDX[m] * 3;
    d[p++] = LUT[i]; d[p++] = LUT[i + 1]; d[p++] = LUT[i + 2]; d[p++] = 255;
  }
}
const rowAt = age => (ringHead - age + ROWS) % ROWS;                       // age 0: the newest
const zoomOn = () => zoom && zoom.n > 0;
function wfRow(img, y) {
  if (zoomOn()) { if (y < zoom.n) paintZoomRow(img, y, (zoom.head - y + ROWS) % ROWS); else blackRow(img, y); }
  else if (y < ringN) paintRow(img, y, rowAt(y), px0, px1, W);
  else blackRow(img, y);
}
function blackRow(img, y) { for (let x = 0; x < W; x++) img.data[(y * W + x) * 4 + 3] = 255; }
function redrawWf() {
  if (wfGl()) { glDraw(); resLabel(); return; }
  const ctx = canv.wf.getContext('2d');
  const img = ctx.createImageData(W, WH);
  for (let y = 0; y < WH; y++) wfRow(img, y);
  ctx.putImageData(img, 0, 0);
  resLabel();
}
function addRows(k) {                                                      // k new rows at the top
  if (wfGl()) return glDraw();
  const ctx = canv.wf.getContext('2d');
  k = Math.min(k, WH);
  if (k < WH) ctx.drawImage(canv.wf, 0, 0, W, WH - k, 0, k, W, WH - k);
  const img = ctx.createImageData(W, k);
  for (let y = 0; y < k; y++) wfRow(img, y);
  ctx.putImageData(img, 0, 0);
}
function resLabel() {
  const s3 = !zoomOn() && map && !map.active;   // the S3's spectrum (s3Row): its own rate, ~10 a second
  const hz = zoomOn() ? zoom.rate / 2048 : BIN, rps = zoomOn() ? zoom.rate / 512 : s3 ? 10 : 46.9 / every;
  $('res').textContent = `${hz < 10 ? hz.toFixed(1) : Math.round(hz)} Hz · ${Math.round(rps)} rows/s${zoomOn() ? ' · slot ' + zoom.slot : ''}`;
  $('res').title = (gl ? 'Drawn with WebGL. ' : 'Drawn with canvas 2D (no WebGL2 here). ') + (zoomOn() ? 'Zoomed: a tracking slot drawn as the waterfall (its own FFTs, finer than the monitor\'s 23 Hz bins)'
                            : s3 ? 'No monitor in this FPGA design: the S3\'s own 4096-point FFTs of the I/Q (/iq-spectrum), 23.4 Hz bins'
                            : 'The full-span monitor: 4096-point FFTs, 23.4 Hz bins; zoom to 6 kHz or less for finer bins');
}

// ── the waterfall in WebGL2 (when the browser has it; ?gl=0 forces canvas 2D) ──
// The rings live on the GPU as byte textures (only new rows are sent); a fragment shader does what
// paintRow does: each pixel's bins (their highest value), then the palette. A pan, zoom or contrast
// change is one draw, with no rows repainted here.
let gl = null, glP = null, glTex = null, glUp = { ring: 0, zring: 0 }, glTried = false;
const GL_VS = `#version 300 es
in vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }`;
const GL_FS = `#version 300 es
precision highp float; precision highp int; precision highp usampler2D;
uniform usampler2D rt; uniform sampler2D pal;
uniform int head, n, rows, vh, nb, clampB;
uniform float lo, span, w, base, binHz;
out vec4 o;
void main() {
  int y = vh - 1 - int(gl_FragCoord.y), x = int(gl_FragCoord.x);
  if (y >= n) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
  int r = (head - y + rows) % rows;
  int b0 = int(floor((lo + float(x) / w * span + base) / binHz)), b1 = int(floor((lo + float(x + 1) / w * span + base) / binHz));
  if (b1 <= b0) b1 = b0 + 1;
  if (clampB == 1) { b0 = clamp(b0, 0, nb - 1); b1 = max(b0 + 1, min(nb, b1)); }
  else { b0 = max(b0, 0); b1 = min(b1, nb); }
  int st = max(1, (b1 - b0 + 63) / 64);
  uint m = 0u;
  for (int i = 0; i < 64; i++) { int b = b0 + i * st; if (b >= b1) break; m = max(m, texelFetch(rt, ivec2(b, r), 0).r); }
  o = texelFetch(pal, ivec2(int(m), 0), 0);
}`;
function wfGl() {
  if (glTried) return !!gl;
  glTried = true;
  if (new URLSearchParams(location.search).get('gl') === '0') return false;
  const opts = { antialias: false, depth: false, alpha: false, preserveDrawingBuffer: false };
  try {                                                    // a trial on a spare canvas first: once the waterfall's
    gl = document.createElement('canvas').getContext('webgl2', opts);   // canvas has a WebGL context it can't go back to 2D
    if (!gl || gl.getParameter(gl.MAX_TEXTURE_SIZE) < NB) { gl = null; return false; }
    glInit();
  } catch (e) { console.warn('waterfall: canvas 2D, WebGL2 failed:', e); gl = null; return false; }
  try {
    gl = canv.wf.getContext('webgl2', opts);
    canv.wf.addEventListener('webglcontextlost', e => { e.preventDefault(); glP = null; });
    canv.wf.addEventListener('webglcontextrestored', () => { glInit(); redrawWf(); });
    glInit();
    return true;
  } catch (e) { gl = null; return false; }
}
function glInit() {
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o);
                         if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, GL_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, GL_FS));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  gl.useProgram(p);
  const u = {};
  for (const k of ['rt', 'pal', 'head', 'n', 'rows', 'vh', 'nb', 'clampB', 'lo', 'span', 'w', 'base', 'binHz']) u[k] = gl.getUniformLocation(p, k);
  glP = u;
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // one triangle covers it
  const at = gl.getAttribLocation(p, 'p');
  gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const tex = (unit, w, h, ifmt, fmt, data) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, gl.UNSIGNED_BYTE, data);
    return t;
  };
  glTex = { ring: tex(1, NB, ROWS, gl.R8UI, gl.RED_INTEGER, ring), zring: tex(2, ZB, ROWS, gl.R8UI, gl.RED_INTEGER, zring), pal: tex(0, 256, 1, gl.RGBA, gl.RGBA, null), palKey: '' };
  glUp = { ring: ringW, zring: zringW };                   // the whole rings went up just now
  gl.uniform1i(u.pal, 0);
}
function glRows(t, buf, rowLen, head, written, key) {      // the rows written since the last upload
  const k = Math.min(ROWS, written - glUp[key]);
  glUp[key] = written;
  if (k <= 0 || head < 0) return;
  gl.bindTexture(gl.TEXTURE_2D, t);
  if (k === ROWS) return gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, rowLen, ROWS, gl.RED_INTEGER, gl.UNSIGNED_BYTE, buf);
  for (let i = 0; i < k; i++) {
    const r = (head - i + ROWS) % ROWS;
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, rowLen, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, buf, r * rowLen);
  }
}
function glDraw() {
  if (!glP || gl.isContextLost()) return;
  const u = glP, z = zoomOn();
  const pk = black + ',' + range;
  if (glTex.palKey !== pk) {                               // the palette through the contrast: 256 colours, by row value
    const d = new Uint8Array(256 * 4);
    for (let v = 0; v < 256; v++) { const i = IDX[v] * 3; d.set([LUT[i], LUT[i + 1], LUT[i + 2], 255], v * 4); }
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex.pal);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
    glTex.palKey = pk;
  }
  gl.activeTexture(gl.TEXTURE1); glRows(glTex.ring, ring, NB, ringHead, ringW, 'ring');
  gl.activeTexture(gl.TEXTURE2); glRows(glTex.zring, zring, ZB, z ? zoom.head : -1, zringW, 'zring');
  gl.viewport(0, 0, W, WH);
  gl.uniform1i(u.rt, z ? 2 : 1);
  gl.uniform1i(u.rows, ROWS);
  gl.uniform1i(u.vh, WH);
  gl.uniform1i(u.head, z ? zoom.head : ringHead);
  gl.uniform1i(u.n, z ? zoom.n : ringN);
  gl.uniform1i(u.nb, z ? ZB : NB);
  gl.uniform1i(u.clampB, z ? 0 : 1);
  gl.uniform1f(u.lo, view.c - view.span / 2);
  gl.uniform1f(u.span, view.span);
  gl.uniform1f(u.w, W);
  const zb = z ? zoom.rate / 2048 : BIN;
  gl.uniform1f(u.base, z ? ZB / 2 * zb - zoom.hz : EDGE);
  gl.uniform1f(u.binHz, zb);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ── the zoom: at spans of 6 kHz or less a tracking slot twice the span wide is drawn instead ──
let zoomT = null;
function zoomSync() {                          // after a view change (debounced): want a zoom, move it, or let it go
  clearTimeout(zoomT);
  zoomT = setTimeout(async () => {
    const want = view.span <= 6000 && Date.now() > zoomBusy;
    if (!want) { if (zoom) { zoom = null; post('/fpga-track/zoom', { on: false }); redrawWf(); } return; }
    const rate = view.span <= 1500 ? 3000 : view.span <= 3000 ? 6000 : 12000;
    if (zoom && zoom.rate === rate && Math.abs(view.c - zoom.hz) + view.span / 2 <= rate / 4) return;   // still inside its clean half
    try {
      const r = await fetch('/fpga-track/zoom', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                  body: JSON.stringify({ hz: Math.round(view.c), rate }) });
      if (!r.ok) { zoomBusy = Date.now() + 30000; if (zoom) { zoom = null; redrawWf(); } return; }
      const z = await r.json();
      zoom = { hz: z.hz, rate: z.rate, slot: z.slot, seq: -1, head: -1, n: 0, gen: ++zoomGen };
      zoomRange(); redrawWf();
      clearTimeout(pollZoom.t);
      pollZoom(zoom.gen);
    } catch (e) { }
  }, 300);
}
let zoomGen = 0;
async function pollZoom(gen) {                 // one loop per zoom: a newer zoom ends the older loop
  if (!zoom || zoom.gen !== gen) return;
  try {
    {                                          // paused too: each read keeps the bridge's zoom (10 s without one lets it go)
      const r = await fetch(`/fpga-track/zoom${zoom.seq >= 0 ? '?after=' + zoom.seq : ''}`, { cache: 'no-store' });
      const buf = await r.arrayBuffer(), dv = new DataView(buf);
      // a whole reply only (an error page read as rows is what cleared the waterfall)
      if (r.ok && zoom && zoom.gen === gen && buf.byteLength >= 32 && buf.byteLength === 32 + dv.getUint16(4, true) * dv.getUint16(6, true)) {
        const seq = dv.getUint32(0, true), rows = dv.getUint16(4, true), hz = dv.getInt32(8, true), rate = dv.getUint32(12, true), slot = dv.getUint32(28, true);
        if (slot === 0xFF || hz !== zoom.hz || rate !== zoom.rate) {          // let go (no reads for 10 s), or moved
          console.debug('zoom lost', { slot, hz, rate, had: { hz: zoom.hz, rate: zoom.rate } });
          zoom = null; redrawWf(); zoomSync(); return;
        }
        if (paused) { zoom.seq = seq; return void (pollZoom.t = setTimeout(() => pollZoom(gen), 1000)); }
        const bytes = new Uint8Array(buf, 32);
        for (let i = 0; i < rows; i++) { zoom.head = (zoom.head + 1) % ROWS; zring.set(bytes.subarray(i * ZB, (i + 1) * ZB), zoom.head * ZB); }
        zringW += rows;
        zoom.n = Math.min(ROWS, zoom.n + rows);
        zoom.seq = seq;
        if (rows) { if (zoom.n === rows) redrawWf(); else addRows(rows); drawSpec(); }
      }
    }
  } catch (e) { }
  if (zoom && zoom.gen === gen) pollZoom.t = setTimeout(() => pollZoom(gen), 150);
}
addEventListener('pagehide', () => { if (zoom) fetch('/fpga-track/zoom', { method: 'POST', body: '{"on":false}', keepalive: true }); });

// ── the spectrum: the last few rows' mean, dB over the floor ──
function drawSpec() {
  const c = canv.spec, ctx = c.getContext('2d'), s = dpr(), w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  const top = 60, bot = -10, y = db => (top - db) / (top - bot) * h;
  ctx.strokeStyle = css('--grid'); ctx.fillStyle = css('--muted'); ctx.lineWidth = 1;
  ctx.font = `${11 * s}px system-ui, sans-serif`;
  for (const db of [0, 20, 40]) {
    ctx.beginPath(); ctx.moveTo(0, Math.round(y(db)) + .5); ctx.lineTo(w, Math.round(y(db)) + .5); ctx.stroke();
    ctx.fillText(db ? `+${db} dB` : 'floor', 4 * s, y(db) - 3 * s);
  }
  const z = zoomOn(), n = Math.min(4, z ? zoom.n : ringN);              // zoomed: the slot's rows, as the waterfall
  if (!n) return;
  ctx.beginPath();
  for (let x = 0; x < W; x++) {
    let sum = 0;
    for (let a = 0; a < n; a++) {
      let m = 0;
      if (z) {
        const off = ((zoom.head - a + ROWS) % ROWS) * ZB;
        for (let b = Math.max(0, zx0[x]); b < Math.min(ZB, zx1[x]); b++) if (zring[off + b] > m) m = zring[off + b];
      } else {
        const off = rowAt(a) * NB;
        for (let b = px0[x]; b < px1[x]; b++) if (ring[off + b] > m) m = ring[off + b];
      }
      sum += m;
    }
    const yy = y((sum / n - 32) * 0.75), xx = x / W * w;
    x ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy);
  }
  ctx.strokeStyle = css('--mark'); ctx.lineWidth = 1.5 * s; ctx.stroke();
}

// ── signals over time: RF edges, first and last seen ──
function updateKnown() {
  const now = Date.now(), used = new Set();
  if (!map || !map.active) return;
  for (const s of map.signals) {
    const lo = map.vfo_hz + s.lo_hz, hi = map.vfo_hz + s.hi_hz, c = (lo + hi) / 2, tol = Math.max(150, (hi - lo) / 2);
    let best = null, bd = Infinity;
    for (const k of known.values()) {
      if (used.has(k.id)) continue;
      const d = Math.abs((k.lo + k.hi) / 2 - c) + (k.kind === s.kind ? 0 : 60);
      if (d < tol && d < bd) { best = k; bd = d; }
    }
    if (!best) { best = { id: nextId++, first: now - (s.seen || 1) * 15000 }; known.set(best.id, best); }   // seen: windows so far
    Object.assign(best, { lo, hi, kind: s.kind, side: s.sideband, band: s.band, use: s.use, window: s.window, count: s.count || 0, image: !!s.image, snr: s.snr_db, busy: s.busy, secs: s.by_second, last: now, off: (s.lo_hz + s.hi_hz) / 2 });
    used.add(best.id);
  }
  for (const k of [...known.values()]) if (!used.has(k.id) && now - k.last > 90000 && !(sel && sel.id === k.id)) known.delete(k.id);
}
const live = () => [...known.values()].filter(k => Date.now() - k.last < 3000);
const visible = k => shown.has(k.kind) && (!k.image || $('images').checked);

// FT8 messages near a signal: RF of a message = the FT8 dial + its audio offset (its lowest tone)
function msgsIn(lo, hi) {
  const out = [];
  for (const w of ft8.wins) for (const m of w.messages) {
    const rf = (w.dial || ft8.dial) + m.hz;
    if (rf >= lo - 30 && rf <= hi + 10) out.push({ utc: w.utc, rf, ...m });
  }
  return out.sort((a, b) => b.utc - a.utc || a.rf - b.rf);
}
const isFt = k => ['ft8', 'ft4', 'js8', 'wspr'].includes(k.kind);   // a digital sub-band
// the band plan at a signal: "40 m · all modes · FT8 window"
const planOf = k => k.band ? [k.band, k.use, k.window ? k.window + ' window' : ''].filter(Boolean).join(' · ') : '';

// ── the scale and the markers ──
function drawTop() {
  const c = canv.top, ctx = c.getContext('2d'), s = dpr(), w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  hits = [];
  if (!vfo) return;
  // the ruler: a label every step that leaves ~70 px between labels, a tick at each 1/10 (1/5 or 1/4
  // when that is too tight), the half step taller
  const lo = vfo + view.c - view.span / 2, hi = lo + view.span, hzPx = view.span / (w / s);
  const steps = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
  const st = steps.find(x => x / hzPx >= 70) || 50000;
  const lead = st / 10 ** Math.floor(Math.log10(st));                     // 1, 2 or 5
  const minor = [10, lead === 2 ? 4 : 5, 2].map(d => st / d).find(m => m / hzPx >= 6) || st;
  ctx.strokeStyle = css('--border'); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, 24 * s + .5); ctx.lineTo(w, 24 * s + .5); ctx.stroke();
  ctx.beginPath();
  for (let f = Math.ceil(lo / minor) * minor; f <= hi; f += minor) {
    const x = Math.round((f - lo) / view.span * w) + .5, top = f % st === 0 ? 16 : f % (st / 2) === 0 ? 19 : 21;
    ctx.moveTo(x, top * s); ctx.lineTo(x, 24 * s);
  }
  ctx.strokeStyle = css('--fg2'); ctx.stroke();
  ctx.font = `${11 * s}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.fillStyle = css('--fg2');
  for (let f = Math.ceil(lo / st) * st; f <= hi; f += st) {
    const mhz = f / 1e6;
    ctx.fillText(st >= 1000 ? mhz.toFixed(3) : mhz.toFixed(4), (f - lo) / view.span * w, 13 * s);
  }
  // the VFO (0 Hz) mark
  const xv = xOf(0) / W * w;
  if (xv >= 0 && xv <= w) { ctx.fillStyle = css('--mark'); ctx.fillRect(xv - 1 * s, 18 * s, 2 * s, 8 * s); }
  // markers: digital sub-bands as brackets, the rest as labelled bars
  const y0 = 28 * s, bh = 16 * s;
  ctx.textAlign = 'left'; ctx.font = `600 ${11 * s}px system-ui, sans-serif`;
  for (const k of live()) {
    if (!visible(k)) continue;
    // a sub-band a track covers: the track's edges (the map trims an empty last kHz off a known window,
    // so its bracket ended short of the track drawn on the waterfall)
    const mid = (k.lo + k.hi) / 2, tk = isFt(k) && typeof tracks !== 'undefined' && tracks.find(t => t.lo <= mid && mid <= t.hi);
    const klo = tk ? tk.lo : k.lo, khi = tk ? tk.hi : k.hi;
    const x0 = xOf(klo - vfo) / W * w, x1 = Math.max(x0 + 4 * s, xOf(khi - vfo) / W * w);
    if (x1 < 0 || x0 > w) continue;
    const col = kindOf(k.kind).c, selNow = sel && sel.id === k.id;
    if (isFt(k)) {                                                         // a sub-band: a bracket
      ctx.strokeStyle = col; ctx.lineWidth = 2 * s; ctx.setLineDash(k.image ? [3 * s, 3 * s] : []);
      ctx.beginPath(); ctx.moveTo(x0, y0 + bh); ctx.lineTo(x0, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + bh); ctx.stroke();
      ctx.setLineDash([]);
      const label = `${kindOf(k.kind).n} · ${k.count}`;
      if (ctx.measureText(label).width < x1 - x0 - 6 * s) { ctx.fillStyle = css('--fg'); ctx.fillText(label, x0 + 4 * s, y0 + 12 * s); }
    } else {
      ctx.globalAlpha = k.image ? 0.35 : 0.9;
      ctx.fillStyle = col;
      roundRect(ctx, x0, y0, x1 - x0, bh, 4 * s); ctx.fill();
      ctx.globalAlpha = 1;
      const label = kindOf(k.kind).n + (k.side ? ' ' + k.side.toUpperCase() : '');
      if (ctx.measureText(label).width < x1 - x0 - 6 * s) { ctx.fillStyle = '#111'; ctx.fillText(label, x0 + 4 * s, y0 + 12 * s); }
    }
    if (selNow) { ctx.strokeStyle = css('--fg'); ctx.lineWidth = 2 * s; ctx.strokeRect(x0 - 2 * s, y0 - 2 * s, x1 - x0 + 4 * s, bh + 12 * s); }
    hits.push({ x0: x0 / s - 2, x1: x1 / s + 2, id: k.id, ft: isFt(k) });
  }
}
function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

// the selected (and hovered) signal's edges over the waterfall
let hoverId = null;
function drawOv() {
  const ctx = canv.ov.getContext('2d');
  ctx.clearRect(0, 0, W, WH);
  const band = (lo, hi, col, fill) => {
    const x0 = xOf(lo - vfo), x1 = Math.max(x0 + 2, xOf(hi - vfo));
    if (fill) { ctx.fillStyle = fill; ctx.fillRect(x0, 0, x1 - x0, WH); }
    ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(Math.round(x0) - .5, 0); ctx.lineTo(Math.round(x0) - .5, WH);
    ctx.moveTo(Math.round(x1) + .5, 0); ctx.lineTo(Math.round(x1) + .5, WH); ctx.stroke(); ctx.setLineDash([]);
  };
  const h = hoverId && known.get(hoverId);
  if (h && (!sel || sel.id !== h.id)) band(h.lo, h.hi, 'rgba(255,255,255,.45)');
  const k = sel && (sel.id ? known.get(sel.id) : null);
  if (k) band(k.lo, k.hi, 'rgba(255,255,255,.9)', 'rgba(255,255,255,.06)');
  else if (sel && sel.spot) { const sp = selInfo(); band(sp.lo, sp.hi, 'rgba(255,255,255,.9)', 'rgba(255,255,255,.06)'); }
  tracksOv(ctx);                                                           // the tracks (tracks.js)
}

// ── the balloon ──
const tip = $('tip');
function balloon(e, html) {
  if (!html) { tip.style.display = 'none'; return; }
  tip.innerHTML = html; tip.style.display = 'block';
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
function sigHtml(k) {
  const kn = kindOf(k.kind);
  let h = `<b>${kn.n}${k.side ? ' · ' + k.side.toUpperCase() : ''}${isFt(k) ? ' sub-band · ' + k.count + ' signals' : ''}</b>${k.image ? ' (image)' : ''} <b>${fmtRf(rfOf(k))}</b><br>` +
          `${fmtW(k.hi - k.lo)} wide · ${k.snr.toFixed(1)} dB over the floor<br>on ${Math.round(k.busy * 100)}% · seen ${fmtAge(Date.now() - k.first)}` +
          (planOf(k) ? `<br>band plan: ${esc(planOf(k))}` : '');
  if (isFt(k)) {
    const ms = msgsIn(k.lo, k.hi), last = ms.length ? ms.filter(m => m.utc === ms[0].utc) : [];
    if (last.length) h += `<br>${last.length} decodes in the last window<br><span class="m">${esc(last[0].text)}</span>`;
  }
  return h;
}
function hitAt(x, lane) {                                                  // x in CSS px of the view
  let best = null;
  for (const h of hits) if (x >= h.x0 && x <= h.x1 && (!best || h.x1 - h.x0 < best.x1 - best.x0)) best = h;
  return best;
}
function sigAtWf(x) {                                                      // the narrowest live signal under x
  const off = offAt(x), tolHz = 3 / W * view.span;
  let best = null;
  for (const k of live()) {
    if (!visible(k)) continue;
    if (off >= k.lo - vfo - tolHz && off <= k.hi - vfo + tolHz && (!best || k.hi - k.lo < best.hi - best.lo)) best = k;
  }
  return best;
}

// ── the panel ──
function select(s) {
  try { if (talk.keyed || talk.busy) { talk.up = true; pttUp(); } } catch { /* talk not set up yet */ }   // a new panel: never keyed without its button
  sel = s;
  placePanel();                                                            // in the open track's card, or the selection box (tracks.js)
  buildPanel();
  drawTop(); drawOv(); drawList();
  if (sel) pollTrack();
}
// a spot's types (the chips on its panel) and their widths, Hz: SSB by default
const SPOT_KINDS = { ssb: 3000, cw: 500, rtty: 500, psk: 200, ft8: 3000, ft4: 3000, data: 3000, am: 10000 };
const isAm = m => m === 'am';                               // heard around its carrier, through the S3 at 24 kHz
const bandSide = rf => rf < 10e6 ? 'lsb' : 'usb';           // SSB: LSB below 10 MHz, USB above
function selInfo() {
  if (!sel) return null;
  if (sel.spot) {
    const kind = sel.kind || 'ssb', w = SPOT_KINDS[kind] || 3000;
    return { lo: sel.spot - w / 2, hi: sel.spot + w / 2, kind, side: kind === 'ssb' ? bandSide(sel.spot) : undefined, spot: true };
  }
  if (sel.track) return trackInfo(sel.track);
  return known.get(sel.id) || null;
}
function buildPanel() {
  const p = $('panel'), k = selInfo();
  if (!k) { p.innerHTML = ''; canv.zoom = canv.secs = canv.tspec = null; return; }
  p.innerHTML = `
    <div class="title"${k.track ? ' hidden' : ''}><span class="pill" id="p-pill"></span><span class="rf" id="p-rf"></span>
      <span class="spacer"></span><button id="p-close" title="Close">✕</button></div>
    ${k.spot ? `<div class="chips spot" id="p-spot">${Object.keys(SPOT_KINDS).map(x =>
      `<span class="chip${x === k.kind ? '' : ' off'}" data-sk="${x}" style="--c:${kindOf(x).c}" title="${fmtW(SPOT_KINDS[x])} wide">${kindOf(x).n}</span>`).join('')}
      <span class="chip slis" id="p-slis"></span></div>` : ''}
    <dl id="p-dl"></dl>
    <canvas id="zoom"></canvas>
    <div class="sub">The signal and its neighbours, newest at the top (full resolution, 23 Hz).</div>
    <div id="p-secs-wrap"><canvas id="secs"></canvas>
      <div class="sub">When in each 15 s window it is on (FT8 is on 0.5–13 s, FT4 in two bursts).</div></div>
    <div class="section" id="p-msgs-wrap" style="display:none"><h2>Decodes</h2><div class="msgs" id="p-msgs"></div></div>
    <div class="section"><h2>Tracking</h2><div id="p-track"></div></div>
    ${k.kind === 'ssb' ? '<div class="section talk"><h2>Talk</h2><div id="p-talk"></div></div>' : ''}`;
  $('p-close').onclick = () => select(null);
  if ($('p-talk')) talkPanel($('p-talk'));
  if (k.spot) $('p-spot').onclick = e => {
    const c = e.target.closest('.chip'), x = selInfo();
    if (!c || !x) return;
    if (c.dataset.sk) {                                      // another type: its width, and heard its way
      if (c.dataset.sk === x.kind) return;
      const heard = spotHeard();
      select({ spot: sel.spot, kind: c.dataset.sk });
      if (heard) { const y = selInfo(); listenStart('s3', y, modeFor(y)); }
    } else if (spotHeard()) listenStop();
    else if (Math.abs(sel.spot - vfo) <= 46000) listenStart('s3', x, modeFor(x));   // a peek before tracking it
  };
  canv.zoom = $('zoom'); canv.secs = $('secs');
  updatePanel();
}
function updatePanel() {
  const k = selInfo();
  if (!k || !$('p-dl')) return;
  const kn = kindOf(k.kind), pill = $('p-pill');
  pill.textContent = kn.n + (k.side ? ' · ' + k.side.toUpperCase() : '');
  pill.className = 'pill' + (k.image ? ' img' : '');
  pill.style.setProperty('--c', kn.c);
  $('p-rf').textContent = fmtRf(rfOf(k));
  const gone = !k.spot && Date.now() - k.last > 3000;
  const rows = k.spot ? [...(k.kind === 'ssb' ? [['Carrier', rfText(k)]] : []), ['Width', fmtW(k.hi - k.lo)], ['Offset', `${signed(sel.spot - vfo)} from the VFO`]] : k.track ? [
    ...(k.kind === 'ssb' ? [['Carrier', rfText(k)]] : []),
    ['Range', `${fmtRf(k.lo)} – ${fmtRf(k.hi)}`],
    ['Width', fmtW(k.hi - k.lo)],
    ['Offset', `${signed((k.lo + k.hi) / 2 - vfo)} from the VFO`],
    ['State', k.track.state || '–'],
  ] : [
    ['Edges', `${fmtRf(k.lo)} – ${fmtRf(k.hi)}`],
    ['Width', fmtW(k.hi - k.lo)],
    ['SNR', `${k.snr.toFixed(1)} dB over the floor`],
    ...(isFt(k) ? [['Signals', String(k.count)]] : []),
    ['On', `${Math.round(k.busy * 100)}% of the time`],
    ['Seen', gone ? `gone ${fmtAge(Date.now() - k.last)} ago` : `for ${fmtAge(Date.now() - k.first)}`],
    ['Offset', `${signed((k.lo + k.hi) / 2 - vfo)} from the VFO`],
  ];
  if (!k.spot && !k.track && planOf(k)) rows.push(['Band plan', planOf(k)]);
  if (k.image) rows.push(['Image', 'a mirror of a stronger signal at the opposite offset (I/Q image)']);
  $('p-dl').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join('');
  $('p-secs-wrap').style.display = k.secs ? '' : 'none';
  if (k.secs) drawSecs(k.secs, kn.c);
  drawZoom(k);
  const ft = k.track ? k.track.type === 'ft8' && k.track.decoder.on && k.track.decoder.engine !== 'browser'   // a track: the S3's FT8 decodes only when it decodes there
                     : isFt(k) || (k.spot && msgsIn(k.lo, k.hi).length);
  $('p-msgs-wrap').style.display = ft ? '' : 'none';
  if (ft) {
    const ms = msgsIn(k.lo - (k.spot ? 1500 : 0), k.hi + (k.spot ? 1500 : 0)).slice(0, 40);
    $('p-msgs').innerHTML = ms.length ? ms.map(m => `<div><span>${hms(m.utc * 1000)} ${String(m.snr).padStart(3)}</span>${colorMessage(m.text)}</div>`).join('')
                                      : '<div style="color:var(--muted)">None in the last windows.</div>';
  }
  drawTrack(k);
}
const signed = hz => (hz >= 0 ? '+' : '−') + fmtW(Math.abs(hz));
const hms = ms => new Date(ms).toISOString().substr(11, 8);
function drawSecs(secs, col) {
  const c = canv.secs, s = dpr();
  c.width = Math.round(c.clientWidth * s); c.height = Math.round(c.clientHeight * s);
  const ctx = c.getContext('2d'), w = c.width, h = c.height, bw = w / 15;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = css('--grid'); ctx.fillRect(0, h - 1 * s, w, 1 * s);
  ctx.fillStyle = col;
  secs.forEach((v, i) => { const bh = v / 100 * (h - 12 * s); ctx.fillRect(i * bw + 1 * s, h - 1 * s - bh, bw - 2 * s, bh); });
  ctx.fillStyle = css('--muted'); ctx.font = `${10 * s}px system-ui, sans-serif`;
  ctx.fillText('0 s', 1 * s, 9 * s); ctx.textAlign = 'right'; ctx.fillText('15 s', w - 1 * s, 9 * s);
}
function drawZoom(k) {
  const c = canv.zoom;
  if (!c) return;
  const w = Math.round(c.clientWidth), h = 150;
  if (c.width !== w) { c.width = w; c.height = h; }
  const width = k.hi - k.lo, span = Math.min(96000, Math.max(1500, width * 3)), lo = (k.lo + k.hi) / 2 - vfo - span / 2;
  const a0 = new Int32Array(w), a1 = new Int32Array(w);
  binRange(lo, span, w, a0, a1);
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    if (y < ringN) paintRow(img, y, rowAt(y), a0, a1, w);
    else for (let x = 0; x < w; x++) img.data[(y * w + x) * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const x0 = (k.lo - vfo - lo) / span * w, x1 = (k.hi - vfo - lo) / span * w;
  ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(Math.round(x0) - .5, 0); ctx.lineTo(Math.round(x0) - .5, h); ctx.moveTo(Math.round(x1) + .5, 0); ctx.lineTo(Math.round(x1) + .5, h); ctx.stroke();
  ctx.setLineDash([]);
}

// ── tracking (FPGA 0.18): a slot follows the selected signal ──
const slotFor = k => k.track ? trackSlot(k.track) :
  track && track.slots.find(s => s.on && !s.zoom && Math.abs(track.vfo_hz + s.hz - (k.lo + k.hi) / 2) <= Math.max(300, (k.hi - k.lo) / 2 + s.rate / 4));
function drawTrack(k) {
  const el = $('p-track');
  if (!el) return;
  if (!track) { el.innerHTML = '<div class="sub">…</div>'; return; }
  if (k.spot) {
    const far = Math.abs(sel.spot - vfo) > 46000;
    if (el.dataset.slot === 'spot' && el.dataset.k === String(far)) { listenLabel(); return; }   // already offered: rebuilding it every second eats clicks
    el.dataset.slot = 'spot'; el.dataset.k = far;
    el.innerHTML = far ? '<div class="sub">Too near the span\'s edge to listen or track (±46 kHz from the VFO).</div>' :
      isAm(k.kind) ? '<div class="sub">AM is for listening only (♪ Listen above): no tracks or decoders for it. Put the spot on its carrier, the bright line in its middle.</div>' :
      `<div class="row-btns"><button class="primary" id="p-trk">Track it</button></div>
      <div class="sub">♪ Listen above has a peek first. Track it makes it one of your tracks (left): it can be decoded and recorded.</div>`;
    if ($('p-trk')) $('p-trk').onclick = () => { const x = selInfo(); if (x) trackCreate({ ...x, drawn: isFt(x) }); };   // none when far, or for AM
    listenLabel();                                           // the ♪ Listen chip's label
    return;
  }
  const s = track.active ? slotFor(k) : null;
  if (!s && (k.track || !track.active)) { s3Listen(el, k, k.track ? k.track.state || 'no slot' : 'This FPGA design has no tracking slots.'); return; }
  if (!s) {
    if (Math.abs((k.lo + k.hi) / 2 - vfo) > 46000) {   // the slots reach ±46 kHz: the span's edges roll off
      el.innerHTML = '<div class="sub">Too near the span\'s edge to track (the slots reach ±46 kHz from the VFO).</div>';
      return;
    }
    if ($('p-trk')) return;                        // already offered: rebuilding it every second eats clicks
    el.innerHTML = `<div class="row-btns"><button class="primary" id="p-trk">Track it</button></div>
      <div class="sub">Makes it one of your tracks (left): a slot follows it, and it can be decoded and recorded.</div>`;
    $('p-trk').onclick = () => { const x = selInfo(); if (x) trackCreate(x); };
    return;
  }
  const v = (x, f) => x === undefined ? '–' : f(x);
  const dl = `<dl>
      <dt>Slot</dt><dd>${s.slot}${s.auto ? ' (auto)' : ''} · ${s.rate / 1000} kHz${s.follow ? ' · following' : ''}</dd>
      <dt>Peak</dt><dd>${v(s.peak_rf_hz, fmtRf)}</dd>
      <dt>SNR</dt><dd>${v(s.snr_db, x => x.toFixed(1) + ' dB')}</dd>
      <dt>Width</dt><dd>${v(s.bw_hz, fmtW)}</dd>
      <dt>Level</dt><dd>${v(s.level_dbfs, x => x.toFixed(1) + ' dBFS')}${s.gain_db !== undefined ? ` · slot gain ${s.gain_db} dB` : ''}</dd>
      <dt>Drift</dt><dd>${v(s.drift_hz_min, x => x.toFixed(1) + ' Hz/min')}</dd></dl>`;
  if ($('p-listen') && el.dataset.slot == s.slot) {   // the same slot: only its figures change
    el.querySelector('dl').outerHTML = dl;
    drawTspec();
    return;
  }
  el.dataset.slot = s.slot;
  el.innerHTML = `${dl}
    <canvas id="tspec"></canvas>
    <div class="sub">The slot's spectrum, ${s.rate / 1000} kHz across.</div>
    <div class="row-btns"><button id="p-listen"></button>
      <select id="p-mode" title="How to hear it"><option value="usb">USB</option><option value="lsb">LSB</option><option value="cw">CW</option></select>
      <input type="range" id="p-vol" min="0" max="100" title="Volume">
      ${k.track ? '' : '<button id="p-stop">Stop tracking</button>'}</div>`;
  if ($('p-stop')) $('p-stop').onclick = () => { if (listen && listen.slot === s.slot) listenStop(); post('/fpga-track', { slot: s.slot, on: false }).then(pollTrack); };
  $('p-mode').value = listen && listen.slot === s.slot ? listen.mode : listenModeOf(k);
  $('p-mode').onchange = () => { listenKeep(k, $('p-mode').value); if (listen && listen.slot === s.slot) listenStart(s.slot, k, $('p-mode').value); };
  $('p-vol').value = Math.round(vol * 100);
  $('p-vol').oninput = () => { vol = $('p-vol').value / 100; if (listen) listen.out.gain.value = vol; saveSettings(); };
  $('p-listen').onclick = () => { if (listen && listen.slot === s.slot) listenStop(); else listenStart(s.slot, k, $('p-mode').value); };
  listenLabel();
  canv.tspec = $('tspec');
  drawTspec();
}
// no slot (a design without them, or all four busy): listen through the S3's own passband
// (/iq-passband: the S3 moves one offset to 0 Hz for every listener, so one at a time)
function s3Listen(el, k, why) {
  const mid = (k.lo + k.hi) / 2, reach = Math.abs(mid - vfo) <= 46000;
  const key = `s3:${why}:${reach}`;
  if ($('p-listen') && el.dataset.slot === 's3' && el.dataset.k === key) { listenLabel(); return; }   // nothing new: keep the controls
  el.dataset.slot = 's3'; el.dataset.k = key; el.dataset.what = mid;
  if (!reach) { el.innerHTML = `<div class="sub">${esc(why)} Out of reach to listen (±46 kHz of the VFO).</div>`; return; }
  el.innerHTML = `<div class="sub">${esc(why)} Listening goes through the S3 (one signal at a time).</div>
    <div class="row-btns"><button id="p-listen"></button>
      <select id="p-mode" title="How to hear it"><option value="usb">USB</option><option value="lsb">LSB</option><option value="cw">CW</option>${k.track ? '' : '<option value="am">AM</option>'}</select>
      <input type="range" id="p-vol" min="0" max="100" title="Volume"></div>`;
  $('p-mode').value = listen && listen.slot === 's3' ? listen.mode : listenModeOf(k);
  $('p-mode').onchange = () => { listenKeep(k, $('p-mode').value); if (listen && listen.slot === 's3') listenStart('s3', k, $('p-mode').value); };
  $('p-vol').value = Math.round(vol * 100);
  $('p-vol').oninput = () => { vol = $('p-vol').value / 100; if (listen) listen.out.gain.value = vol; saveSettings(); };
  $('p-listen').onclick = () => { if (listen && listen.slot === 's3' && listen.what === mid) listenStop(); else listenStart('s3', k, $('p-mode').value); };
  listenLabel();
}
function drawTspec() {
  const c = canv.tspec;
  if (!c || !tspec) return;
  const s = dpr();
  c.width = Math.round(c.clientWidth * s); c.height = Math.round(c.clientHeight * s);
  const ctx = c.getContext('2d'), w = c.width, h = c.height;
  let mx = 0, mn = 255;
  for (const v of tspec) { if (v > mx) mx = v; if (v < mn) mn = v; }
  const top = mx + 4, bot = Math.max(mn, mx - 120);
  ctx.clearRect(0, 0, w, h);
  ctx.beginPath();
  for (let i = 0; i < tspec.length; i++) {
    const x = i / (tspec.length - 1) * w, y = (top - tspec[i]) / (top - bot) * h;
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.strokeStyle = css('--mark'); ctx.lineWidth = 1 * s; ctx.stroke();
}

// ── the list ──
function drawList() {
  const ks = live().filter(visible).sort((a, b) => a.lo - b.lo);
  $('count').textContent = `· ${ks.length}`;
  $('list').innerHTML = ks.map(k => {
    const kn = kindOf(k.kind), m = isFt(k) ? msgsIn(k.lo, k.hi)[0] : null;
    return `<tr data-id="${k.id}" class="${sel && sel.id === k.id ? 'sel' : ''}${k.image ? ' img' : ''}">
      <td><span class="pill${k.image ? ' img' : ''}" style="--c:${kn.c}">${kn.n}${k.side ? ' ' + k.side.toUpperCase() : ''}</span></td>
      <td class="num">${fmtRf(rfOf(k))}</td><td class="num">${fmtW(k.hi - k.lo)}</td>
      <td class="num">${k.snr.toFixed(1)} dB</td><td class="num">${Math.round(k.busy * 100)}%</td>
      <td class="num">${fmtAge(Date.now() - k.first)}</td>
      <td>${m ? colorMessage(m.text) : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="7" style="color:var(--muted)">No signals mapped.</td></tr>';
}
$('list').onclick = e => { const tr = e.target.closest('tr[data-id]'); if (tr) select({ id: +tr.dataset.id }); };

// ── TUNE (POST /tune): a 5 s carrier for the antenna tuner, on the FT8 dial or on rf_hz ──
async function tuneNow(rfHz, out, btn) {
  const where = rfHz ? fmtRf(rfHz) : 'the FT8 dial';
  if (!confirm(`TUNE: a 5 s carrier on ${where}, on air, for the antenna tuner.\n\nThe radio sends CW tune (the PA is not keyed, about 5 W). Watch the tuner.`)) return;
  if (btn) btn.disabled = true;
  out.textContent = 'TUNE: starting…';
  try {
    const r = await fetch('/tune', { method: 'POST', body: JSON.stringify(rfHz ? { rf_hz: Math.round(rfHz) } : {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) out.innerHTML = `<span class="bad">TUNE refused: ${esc(d.error || r.status)}</span>`;
    else {
      out.textContent = 'TUNE: carrier on (5 s)…';
      for (let i = 0; i < 30; i++) {
        await new Promise(res => setTimeout(res, 500));
        const t = await getJson('/tune');
        if (!t.running) { out.innerHTML = t.result === 'ok' ? `<span class="good">TUNE done on ${esc(where)}</span>` : `<span class="bad">TUNE: ${esc(t.result)}</span>`; break; }
      }
    }
  } catch { out.innerHTML = '<span class="bad">the bridge did not answer</span>'; }
  if (btn) btn.disabled = false;
}
$('tunebtn').onclick = () => tuneNow(null, $('tunemsg'), $('tunebtn'));

// ── Talk: SSB voice on a signal, the PC's microphone through the browser ──
// The mic (getUserMedia) is filtered to 3 kHz and resampled to 16 kHz here, then streamed to the
// bridge's /audio socket, which plays it into the radio's mic input (the DAC level applies). The
// bridge keys it (POST /voice-tx): the dial hops to the signal's carrier in its sideband, back after
// the over; a keep-alive every second, or the bridge ends the over after 3 s (and after 2 minutes).
// Dry (the default): the radio's diagnostic mode, the whole TX path without RF.
// The microphone needs a secure page: http://localhost (a relay to the bridge) or a browser setting.
const MIC_RATE = 16000;
const MIC_HOW = 'The browser gives the microphone only to secure pages. Open this page as http://localhost:8080/band through a relay on this computer '
  + '(socat TCP-LISTEN:8080,fork,reuseaddr TCP:' + location.host + ':80), or in Firefox set both media.devices.insecure.enabled and '
  + 'media.getusermedia.insecure.enabled to true in about:config, then reload.';
const talk = { stream: null, ctx: null, proc: null, ws: null, keyed: false, busy: false, gain: 1, peak: 0, keepT: 0, t0: 0, k: null,
               pick: null };                                // { what, side }: the sideband last chosen for a signal (Talk or listening)
const isSb = m => m === 'usb' || m === 'lsb';
// The sideband a voice goes out on: the one last chosen for this signal (here or by listening to it), else as it is
// heard now, else a track's own, else the band's (LSB below 10 MHz). What is heard is what is sent.
const talkSide = k => {
  const mid = (k.lo + k.hi) / 2;
  if (talk.pick && talk.pick.what === mid) return talk.pick.side;
  if (listen && listen.what === mid && isSb(listen.mode)) return listen.mode;
  const m = listenModeOf(k); return isSb(m) ? m : k.side || bandSide(mid);
};
const talkRf = (k, side) => Math.round(listen && listen.k && (listen.what === (k.lo + k.hi) / 2) && listen.mode === side ? listen.rf : carrierFor(k, side));
function talkPanel(el) {
  const k = selInfo();
  talk.k = k;
  el.innerHTML = `<div class="row-btns"><span id="tk-on"></span>
      <span class="tk-side" title="The sideband: heard and sent on it"><button data-s="usb">USB</button><button data-s="lsb">LSB</button></span></div>
    <div class="sub">On this signal's carrier in that sideband, from this computer's microphone. Hold the button or Space to talk.</div>
    <div class="row-btns"><button id="tk-mic">Microphone on</button>
      <label title="The radio's diagnostic mode: the whole TX path, no RF"><input type="checkbox" id="tk-dry" checked> Dry run</label>
      <button id="tk-tune" title="TUNE on this carrier for the antenna tuner (5 s, on air)">TUNE here</button></div>
    <div class="row-btns"><button class="ptt" id="tk-ptt" disabled>Hold to talk</button>
      <meter id="tk-lvl" min="0" max="1" low="0.5" high="0.85" optimum="0.3" value="0" title="The microphone's level, after the gain"></meter>
      <label title="The microphone's gain here (the radio's own TX audio report after each over says what reached it)">Gain <input type="range" id="tk-gain" min="-20" max="20" value="0" style="width:6em"></label></div>
    <div class="st" id="tk-st"></div>`;
  el.querySelector('.tk-side').onclick = e => { const b = e.target.closest('button'); if (b && !talk.keyed && !talk.busy) talkPick(b.dataset.s); };
  talkWhere();
  $('tk-mic').onclick = () => talk.stream ? micOff() : micOn().catch(e => talkSay(`<span class="bad">${esc(e.message)}</span>`));
  $('tk-tune').onclick = () => tuneNow(talkRf(talk.k, talkSide(talk.k)), $('tk-st'), $('tk-tune'));
  $('tk-gain').value = Math.round(20 * Math.log10(talk.gain));
  $('tk-gain').oninput = () => { talk.gain = Math.pow(10, $('tk-gain').value / 20); };
  const ptt = $('tk-ptt');
  ptt.onpointerdown = e => { e.preventDefault(); ptt.setPointerCapture(e.pointerId); pttDown(); };
  ptt.onpointerup = ptt.onpointercancel = () => pttUp();
  talkButtons();
}
// a sideband chosen in Talk: kept for the signal (a track saves it), and the listening switched to it
function talkPick(side) {
  const k = talk.k;
  if (!k) return;
  const mid = (k.lo + k.hi) / 2;
  listenKeep(k, side);
  if (listen && listen.what === mid && listen.mode !== side) listenStart(listen.slot, listen.k, side);
  else if ($('p-mode')) $('p-mode').value = side;             // heard that way when listening starts
}
// the carrier and sideband the voice goes out on, and the side buttons
function talkWhere() {
  const k = talk.k, on = $('tk-on');
  if (!k || !on) return;
  const side = talkSide(k);
  on.innerHTML = `Your voice on <b>${fmtRf(talkRf(k, side))} ${side.toUpperCase()}</b>`;
  for (const b of document.querySelectorAll('.tk-side button')) { b.classList.toggle('on', b.dataset.s === side); b.disabled = talk.keyed || talk.busy; }
}
const talkSay = h => { if ($('tk-st')) $('tk-st').innerHTML = h; };
function talkButtons() {
  talkWhere();
  if ($('tk-mic')) $('tk-mic').textContent = talk.stream ? 'Microphone off' : 'Microphone on';
  const p = $('tk-ptt');
  if (!p) return;
  p.disabled = !talk.stream;
  p.classList.toggle('on', talk.keyed);
  p.classList.toggle('dry', talk.keyed && $('tk-dry').checked);
  p.textContent = talk.keyed ? `${$('tk-dry').checked ? 'DRY' : 'ON AIR'} ${Math.round((Date.now() - talk.t0) / 1000)} s` : 'Hold to talk';
}
// a 3 kHz low-pass, then picked at 16 kHz (linear between neighbours)
function micResampler(inRate) {
  const N = 63, M = (N - 1) / 2, fc = 3200 / inRate, h = new Float32Array(N);
  for (let n = 0; n < N; n++) {
    const t = n - M, w = 0.42 - 0.5 * Math.cos(2 * Math.PI * n / (N - 1)) + 0.08 * Math.cos(4 * Math.PI * n / (N - 1));
    h[n] = (t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t)) * w;
  }
  const hist = new Float32Array(N), step = inRate / MIC_RATE;
  let hi = 0, pos = 0, prev = 0;
  return x => {                                // a block in: Int16 at 16 kHz out
    const out = [];
    for (let i = 0; i < x.length; i++) {
      hist[hi] = x[i]; hi = (hi + 1) % N;
      let y = 0;
      for (let j = 0; j < N; j++) y += h[j] * hist[(hi + j) % N];
      while (pos < 1) { out.push(prev + (y - prev) * pos); pos += step; }
      pos -= 1; prev = y;
    }
    const q = new Int16Array(out.length);
    for (let i = 0; i < out.length; i++) { const v = out[i] * talk.gain; q[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767))); }
    return q;
  };
}
async function micOn() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    throw new Error(MIC_HOW);
  try {
    talk.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
  } catch (e) {
    throw new Error(e.name === 'NotAllowedError' && !window.isSecureContext ? MIC_HOW : e.message);
  }
  talk.ctx = new AudioContext();
  const src = talk.ctx.createMediaStreamSource(talk.stream);
  talk.proc = talk.ctx.createScriptProcessor(2048, 1, 1);
  const rs = micResampler(talk.ctx.sampleRate);
  talk.proc.onaudioprocess = e => {
    const x = e.inputBuffer.getChannelData(0);
    let pk = 0;
    for (let i = 0; i < x.length; i++) pk = Math.max(pk, Math.abs(x[i]));
    talk.peak = Math.min(1, pk * talk.gain);
    if ($('tk-lvl')) $('tk-lvl').value = talk.peak;
    const q = rs(x);
    if (talk.keyed && talk.ws && talk.ws.readyState === 1) talk.ws.send(q.buffer);
  };
  src.connect(talk.proc); talk.proc.connect(talk.ctx.destination);   // the processor runs only connected (it outputs silence)
  talk.ws = new WebSocket(`ws://${location.host}/audio`);
  talk.ws.binaryType = 'arraybuffer';
  talk.ws.onmessage = () => {};                 // the radio's audio comes too: not used here
  talk.ws.onclose = () => { talk.ws = null; if (talk.keyed) pttUp(); if (talk.stream) talkSay('<span class="bad">The bridge closed the audio socket (two at most).</span>'); };
  talkSay('Microphone on: hold the button (or Space) to talk.');
  talkButtons();
}
function micOff() {
  if (talk.keyed) pttUp();
  if (talk.stream) talk.stream.getTracks().forEach(t => t.stop());
  if (talk.ctx) talk.ctx.close();
  const ws = talk.ws;
  talk.stream = talk.ctx = talk.proc = talk.ws = null;
  if (ws) ws.close();
  talkButtons();
}
async function pttDown() {
  if (talk.keyed || talk.busy || !talk.stream || !talk.k) return;
  const dry = $('tk-dry').checked, side = talkSide(talk.k), rf = talkRf(talk.k, side);
  talk.busy = true;
  if (listen) listen.out.gain.value = 0;        // no listening to yourself (nor the mic hearing the speaker)
  talkSay(`Keying ${dry ? '(dry)' : 'on air'}…`);
  try {
    const r = await fetch('/voice-tx', { method: 'POST', body: JSON.stringify({ on: true, rf_hz: rf, side, dry }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { talkSay(`<span class="bad">${esc(d.error || r.status)}</span>`); if (listen) listen.out.gain.value = vol; }
    else {
      talk.keyed = true; talk.t0 = Date.now();
      talkSay(`${dry ? 'Dry: the radio keyed in diagnostic mode, no RF' : '<span class="bad">On air</span>'} on ${fmtRf(rf)} ${side.toUpperCase()}.`);
      talk.keepT = setInterval(async () => {
        talkButtons();
        try {
          const k = await fetch('/voice-tx', { method: 'POST', body: '{"keep":true}' });
          if (!k.ok && talk.keyed) { const e = await k.json().catch(() => ({})); talk.keyed = false; clearInterval(talk.keepT); talkSay(`<span class="bad">The over ended: ${esc(e.error || 'the bridge')}</span>`); talkEnded(); }
        } catch { /* the next one, or the bridge's 3 s cut */ }
      }, 1000);
    }
  } catch { talkSay('<span class="bad">the bridge did not answer</span>'); if (listen) listen.out.gain.value = vol; }
  talk.busy = false;
  talkButtons();
  if (talk.up) { talk.up = false; pttUp(); }  // released while keying
}
async function pttUp() {
  if (talk.busy) { talk.up = true; return; }
  if (!talk.keyed) return;
  talk.keyed = false;
  clearInterval(talk.keepT);
  talkButtons();
  try { await fetch('/voice-tx', { method: 'POST', body: '{"on":false}' }); } catch { /* the bridge ends it after 3 s */ }
  talkEnded();
}
async function talkEnded() {
  if (listen) listen.out.gain.value = vol;
  const secs = Math.round((Date.now() - talk.t0) / 1000);
  await new Promise(res => setTimeout(res, 700));   // the radio's TX audio report comes after key-up
  try {
    const v = await getJson('/voice-tx'), t = v.ta;
    const rep = t ? ` The radio heard: mic peak ${t.mic_peak} of 480${t.mic_peak > 300 ? ' (<span class="bad">too loud: less gain</span>)' : t.mic_peak < 40 ? ' (<span class="bad">very quiet: more gain</span>)' : ''}, power ${t.env_avg} average.` : '';
    talkSay(`Over: ${secs} s${v.ended && v.ended !== 'released' ? ` (${esc(v.ended)})` : ''}.${rep}`);
  } catch { talkSay(`Over: ${secs} s.`); }
  talkButtons();
}
addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat && $('tk-ptt') && !$('tk-ptt').disabled && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) { e.preventDefault(); pttDown(); } });
addEventListener('keyup', e => { if (e.code === 'Space' && talk.keyed) { e.preventDefault(); pttUp(); } });
addEventListener('blur', () => { if (talk.keyed) pttUp(); });
addEventListener('pagehide', () => { if (talk.keyed) navigator.sendBeacon('/voice-tx', '{"on":false}'); });

// ── polling ──
async function getJson(u) { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return r.json(); }
async function post(u, body) {
  const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.ok;
}
// ── no monitor in the FPGA design (the ft8 design): the S3's own spectrum of the same I/Q
// (/iq-spectrum, 4096 bins over 96 kHz, absolute dB) made into monitor rows: 0.75 dB a step over
// the floor (32), the floor flattened the FPGA's way (the quietest fifth of each 1.5 kHz) ──
const s3wf = { ws: null, floor: new Float32Array(64), n: 0, retry: 0 };
const s3db = new Float32Array(NB), s3tmp = new Float32Array(NB / 64);
function s3WfSync() {
  const want = !!map && !map.active && !paused;
  if (want && !s3wf.ws && performance.now() >= s3wf.retry) {
    const ws = new WebSocket(`ws://${location.host}/iq-spectrum`);
    ws.binaryType = 'arraybuffer';
    ws.onmessage = e => s3Row(e.data);
    ws.onclose = () => { if (s3wf.ws === ws) { s3wf.ws = null; s3wf.retry = performance.now() + 3000; } };
    s3wf.ws = ws; s3wf.n = 0;
  } else if (!want && s3wf.ws) {
    const w = s3wf.ws; s3wf.ws = null; w.onclose = null; w.close();
  }
}
function s3Row(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 20) return;
  const dv = new DataView(buf);
  if (dv.getUint32(0, false) !== 0x49515331) return;                       // "IQS1"
  const fs = dv.getUint32(8, true), bins = dv.getUint16(12, true), f0 = dv.getInt16(14, true), span = dv.getUint16(16, true);
  if (fs !== 96000 || !bins || buf.byteLength < 20 + bins) return;
  const b = new Uint8Array(buf, 20, bins), k = span / 255, G = NB / 64;
  for (let j = 0; j < NB; j++) {                                            // to 4096 bins: the highest under each
    const a = Math.floor(j * bins / NB), e = Math.max(a + 1, Math.floor((j + 1) * bins / NB));
    let m = 0;
    for (let i = a; i < e; i++) if (b[i] > m) m = b[i];
    s3db[j] = f0 + m * k;
  }
  for (let s = 0; s < 64; s++) {                                            // each 1.5 kHz's floor, steadied over rows
    for (let i = 0; i < G; i++) s3tmp[i] = s3db[s * G + i];
    s3tmp.sort();
    const q = s3tmp[Math.floor(G / 5)];
    s3wf.floor[s] = s3wf.n ? s3wf.floor[s] + (q - s3wf.floor[s]) * 0.2 : q;
  }
  s3wf.n++;
  if (vfo !== rowVfo) { rowVfo = vfo; ringN = 0; }                          // a new VFO: the old rows are elsewhere
  ringHead = (ringHead + 1) % ROWS;
  const o = ringHead * NB;
  for (let j = 0; j < NB; j++) {                                            // the floor between the 1.5 kHz centres
    const x = j / G - 0.5, s = Math.max(0, Math.min(62, Math.floor(x))), t = Math.max(0, Math.min(1, x - s));
    const fl = s3wf.floor[s] * (1 - t) + s3wf.floor[s + 1] * t;
    ring[o + j] = Math.max(0, Math.min(255, Math.round(32 + (s3db[j] - fl) / 0.75)));
  }
  ringW++; ringN = Math.min(ROWS, ringN + 1); rowCount++;
  if (!zoomOn()) { if (ringN === 1) redrawWf(); else addRows(1); }
  drawSpec();
  if (sel) drawZoom(selInfo() || { lo: 0, hi: 0 });
}
addEventListener('pagehide', () => { if (s3wf.ws) s3wf.ws.close(); if (s3ws) s3ws.close(); });   // the S3's places freed at once

async function pollRows() {
  try {
    if (!paused && (!map || map.active)) {   // without a monitor the rows come from the S3 (s3Row)
      const r = await fetch(`/fpga-monitor/rows?every=${every}${lastSeq >= 0 ? '&after=' + lastSeq : ''}`, { cache: 'no-store' });
      const buf = await r.arrayBuffer(), dv = new DataView(buf);
      // only a whole reply: an error page (a 500 while the bridge is short of memory) read as rows
      // carried a made-up VFO, and a VFO change clears the waterfall
      if (r.ok && buf.byteLength >= 24 && buf.byteLength === 24 + dv.getUint16(4, true) * dv.getUint16(6, true)) {
        const seq = dv.getUint32(0, true), rows = dv.getUint16(4, true), n = dv.getUint16(6, true), v = dv.getUint32(8, true);
        if (v !== rowVfo) { rowVfo = v; ringN = 0; if (!vfo) vfo = v; }   // a new VFO: the old rows are elsewhere
        if (n === NB && rows) {
          const bytes = new Uint8Array(buf, 24);
          for (let i = 0; i < rows; i++) {
            ringHead = (ringHead + 1) % ROWS;
            ring.set(bytes.subarray(i * NB, (i + 1) * NB), ringHead * NB);
          }
          ringW += rows;
          ringN = Math.min(ROWS, ringN + rows);
          rowCount += rows;
          if (!zoomOn()) { if (ringN === rows) redrawWf(); else addRows(rows); }
          drawSpec();
          if (sel) drawZoom(selInfo() || { lo: 0, hi: 0 });
        }
        lastSeq = seq;
      }
    }
  } catch (e) { /* the bridge is busy or away: try again */ }
  setTimeout(pollRows, every === 1 ? 150 : 250);
}
async function pollMap() {
  try {
    map = await getJson('/fpga-monitor');
    if (map.vfo_hz && map.vfo_hz !== vfo) { vfo = map.vfo_hz; }
    updateKnown();
    $('cmcl').hidden = !map.cmc_present;
    if (document.activeElement !== $('cmc')) $('cmc').checked = !!map.cmc;
    s3WfSync();
    const b = $('state'), live = map.active || !!s3wf.ws;
    b.textContent = paused ? 'Paused' : map.active ? 'Live' : s3wf.ws ? 'Live · S3' : 'No monitor';
    b.className = 'badge ' + (live && !paused ? 'on' : 'off');
    $('vfo').innerHTML = `${fmtRf(vfo)}<small>${esc(vfoSrc)}</small>`;
    drawTop(); drawOv(); drawList(); updatePanel();
    const now = performance.now();
    rowsPerSec = rowCount / ((now - rowT0) / 1000); rowCount = 0; rowT0 = now;
    $('foot').textContent = (map.active ? `${map.spectra} spectra read` : `${s3wf.n} S3 spectra (this FPGA design has no monitor)`) +
                            ` · ${rowsPerSec.toFixed(1)} rows a second · ${BIN.toFixed(1)} Hz bins · ` +
                            `the floor: the quietest fifth of each 1.5 kHz, flattened (the radio's filter falls ~40 dB to the edges)`;
  } catch (e) {
    $('state').textContent = 'Bridge away'; $('state').className = 'badge off';
  }
  setTimeout(pollMap, 1000);
}
async function pollVfo(once) {
  try { const v = await getJson('/fpga-vfo'); vfoSrc = v.source === 'manual' ? 'manual' : v.source === 'cat' ? 'CAT' : v.source || ''; } catch (e) { }
  if (!once) setTimeout(pollVfo, 5000);
}
// ── set the VFO: the radio tuned over CAT (/ft8/radio), which the monitor then follows ──
function vfoEdit(on) {
  $('vfoform').hidden = !on; $('vfoset').hidden = on; $('vfo').hidden = on;
  if (on) { $('vfomsg').textContent = ''; $('vfoin').value = vfo ? (vfo / 1000).toFixed(3) : ''; $('vfoin').focus(); $('vfoin').select(); }
}
$('vfoset').onclick = () => vfoEdit(true);
$('vfocancel').onclick = () => vfoEdit(false);
$('vfoin').onkeydown = e => { if (e.key === 'Escape') vfoEdit(false); };
$('vfoform').onsubmit = async e => {
  e.preventDefault();
  const v = parseFloat($('vfoin').value.replace(',', '.'));
  const hz = Math.round(v < 100 ? v * 1e6 : v * 1000);               // 7.068 (MHz) or 7068 (kHz)
  if (!(hz >= 1e6 && hz <= 30e6)) { $('vfomsg').textContent = '1 to 30 MHz'; return; }
  $('vfomsg').textContent = 'tuning…';
  try {
    const r = await fetch('/ft8/radio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hz }) });
    if (!r.ok) { const j = await r.json().catch(() => null); $('vfomsg').textContent = (j && j.error) || `the bridge said ${r.status}`; return; }
    vfoEdit(false);
    await pollVfo(true);
    $('vfo').innerHTML = `${fmtRf(hz)}<small>${esc(vfoSrc)}</small>`;
  } catch (err) { $('vfomsg').textContent = 'the bridge did not answer'; }
};
async function pollFt8() {
  try {
    const f = await getJson('/fpga-ft8');
    const d = await getJson('/ft8/decodes');
    ft8.dial = f.active && f.dial_rf_hz ? f.dial_rf_hz : vfo;
    // the first channel's windows at its dial, the others' (design 0.27) each at the dial it had
    ft8.wins = (d.recent || []).concat((d.channels || []).flatMap(c => c.recent.map(w => ({ ...w, dial: w.dial_rf_hz }))));
  } catch (e) { }
  setTimeout(pollFt8, 7500);
}
async function pollTrack() {
  clearTimeout(pollTrack.t);
  try {
    track = await getJson('/fpga-track');
    if (document.activeElement !== $('auto')) $('auto').checked = !!track.auto;
    $('autol').hidden = !track.active;
    if (listen && listen.slot !== 's3' && !track.slots.some(s => s.on && s.slot === listen.slot)) listenStop();   // its slot went off
    const k = selInfo(), s = k && slotFor(k);
    if (s && track.active) {
      const r = await fetch(`/fpga-track/spectrum?slot=${s.slot}`, { cache: 'no-store' });
      tspec = r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    }
    if (sel) drawTrack(k);
  } catch (e) { }
  pollTrack.t = setTimeout(pollTrack, 1000);                              // always: the tracks' slots (tracks.js, engines.js)
}

// ── listening: a slot's I/Q (/fpga-track/iq) demodulated here and played through WebAudio ──
// The carrier (the RF heard as 0 Hz) goes to 0 Hz, a complex band-pass keeps one sideband (or a
// 500 Hz window around a CW tone at 700 Hz), its real part is the audio; then an AGC, and up to
// 12 kHz for the audio buffers (the browser takes it to its own rate). AM (spots and map signals
// only, through the S3's passband at 24 kHz): a ±5 kHz low-pass around the carrier, then the
// envelope less the carrier.
const OUT_RATE = 12000, NTAP = 255;
const BANDS = { usb: [250, 2900], lsb: [250, 2900], cw: [450, 950], am: [-5000, 5000] };
let listen = null, listenErr = '', vol = 0.6;
const modeFor = k => isAm(k.kind) ? 'am' : k.kind === 'ssb' ? (k.side || bandSide((k.lo + k.hi) / 2)) : (k.kind === 'cw' || k.kind === 'carrier') ? 'cw' : 'usb';
const listenModeOf = k => k.track && (trackById(k.track.id) || k.track).listen || modeFor(k);   // a track's own, else by its type
function listenKeep(k, mode) {                     // a track remembers how it is heard (on the bridge); Talk sends on it
  if (k && k.kind === 'ssb' && isSb(mode)) { talk.pick = { what: (k.lo + k.hi) / 2, side: mode }; talkWhere(); }
  const t = k && k.track && trackById(k.track.id);
  if (t && (t.listen || '') !== mode) tracksPost({ id: t.id, listen: mode });
}
const spotHeard = () => !!(listen && listen.slot === 's3' && sel && sel.spot && listen.sel && listen.sel.spot === sel.spot);
function carrierFor(k, mode, s) {
  const mid = (k.lo + k.hi) / 2;
  if (isAm(mode)) return mid;                                              // the carrier
  if (mode === 'cw') return (s && s.peak_rf_hz ? s.peak_rf_hz : mid) - 700;
  if (k.kind === 'ssb' && k.track) return mode === 'lsb' ? k.hi : k.lo;  // a track's edge by the carrier is the carrier (its dial)
  if (k.kind === 'ssb' && !k.spot) return mode === 'lsb' ? k.hi + 300 : k.lo - 300;   // the map's: the voice starts ~300 Hz off it
  if (isFt(k)) return mode === 'lsb' ? k.hi : k.lo;                       // the sub-band's dial
  return mode === 'lsb' ? mid + 1500 : mid - 1500;                         // the signal heard at 1.5 kHz
}
// What a signal's frequency reads as, as a radio's dial shows it: SSB at its carrier (LSB: the top
// edge, USB: the bottom; the same carrier listening and Talk use), an FT8/FT4/JS8 sub-band at its
// USB dial (the bottom edge; not a spot), anything else at its middle.
const ssbSide = k => { const m = listenModeOf(k); return m === 'lsb' || m === 'usb' ? m : bandSide((k.lo + k.hi) / 2); };
const dialShown = k => ['ft8', 'ft4', 'js8'].includes(k.kind) && !k.spot;
const rfOf = k => k.kind === 'ssb' ? carrierFor(k, ssbSide(k)) : dialShown(k) ? k.lo : (k.lo + k.hi) / 2;
const rfText = k => k.kind === 'ssb' ? `${fmtRf(rfOf(k))} ${ssbSide(k).toUpperCase()}` : dialShown(k) ? `${fmtRf(k.lo)} USB` : fmtRf(rfOf(k));
function listenTaps(rate, mode) {              // a windowed-sinc low-pass moved up to the band's middle
  const [a, b] = BANDS[mode], f0 = (mode === 'lsb' ? -1 : 1) * (a + b) / 2, fc = (b - a) / 2 / rate;
  const re = new Float32Array(NTAP), im = new Float32Array(NTAP), M = (NTAP - 1) / 2;
  for (let n = 0; n < NTAP; n++) {
    const t = n - M, w = 0.42 - 0.5 * Math.cos(2 * Math.PI * n / (NTAP - 1)) + 0.08 * Math.cos(4 * Math.PI * n / (NTAP - 1));
    const h = (t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t)) * w, ph = 2 * Math.PI * f0 * t / rate;
    re[n] = h * Math.cos(ph); im[n] = h * Math.sin(ph);
  }
  return { re, im };
}
function upTaps(L) {                           // up by L: a windowed sinc, 8 input samples a side, per phase
  const ph = [];
  for (let p = 0; p < L; p++) {
    const k = new Float32Array(16);
    for (let j = 0; j < 16; j++) {
      const t = j - 8 + 1 - p / L;              // the output's time minus the input sample's (input samples)
      k[j] = (t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 + 0.5 * Math.cos(Math.PI * t / 8.5));
    }
    ph.push(k);
  }
  return ph;
}
const S3_RATE = 12000, S3_AM_RATE = 24000, S3_GAIN_DB = 24;          // a quiet band reads a few LSB at 0 dB (the AGC does the rest)
let s3Gain = S3_GAIN_DB;                         // the passband's gain now: down when a strong signal clips it, up when quiet
// The socket to the S3's passband. Each page has its own passband there (two pages at most), set
// with messages on this socket; it is kept from one signal to the next, new settings on it, so the
// S3 never sees a new socket before the old one's close.
let s3ws = null;
const s3Send = o => { if (s3ws && s3ws.readyState === 1) s3ws.send(JSON.stringify(o)); };
async function listenStart(slot, k, mode) {
  if (listen) listenStop(slot === 's3');   // S3 to S3: the socket stays
  const s = slot === 's3' ? { rate: isAm(mode) ? S3_AM_RATE : S3_RATE } : track && track.slots.find(x => x.slot === slot);
  if (!s) return;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const out = ctx.createGain();
  out.gain.value = vol;
  out.connect(ctx.destination);
  const L = Math.max(1, Math.round(OUT_RATE / s.rate));
  listenErr = '';
  const title = k.track ? k.track.title : (k.spot ? 'Spot · ' : '') + kindOf(k.kind).n;
  listen = { slot, mode, ctx, out, rf: carrierFor(k, mode, s), what: (k.lo + k.hi) / 2, rate: s.rate, L, k, title,
             sel: k.track ? { track: k.track.id } : sel,
             taps: listenTaps(s.rate, mode), up: upTaps(L),
             hr: new Float32Array(NTAP), hi: new Float32Array(NTAP), hp: 0,   // the band-pass's history
             ua: new Float32Array(16), phase: 0, env: 1e-4, next: null, playAt: 0, gen: 0,
             car: 0, fill: NTAP, quiet: 0 };              // AM: its carrier's level; the band-pass's start, muted
  listenLabel(); renderCards();                              // the cards' ♪ / ■ at once
  if (isSb(mode) && k.kind === 'ssb') { talk.pick = { what: (k.lo + k.hi) / 2, side: mode }; talkWhere(); }   // Talk sends on the side heard
  if (slot === 's3') listenS3(listen, Math.round((k.lo + k.hi) / 2 - vfo));
  else listenPoll(listen);
}
// the S3's passband: this page's own, its centre set on the signal, then its frames as they come
function listenS3(l, off) {
  const cfg = () => JSON.stringify({ center_hz: off, pb_rate: l.rate, pb_gain_db: s3Gain });
  if (!s3ws || s3ws.readyState > 1) {
    s3ws = new WebSocket(`ws://${location.host}/iq-passband`);
    s3ws.binaryType = 'arraybuffer';
    s3ws.frames = 0;
  } else if (s3ws.readyState === 1) s3ws.send(cfg());        // open already: new settings on it
  const ws = s3ws;
  l.off = off;
  ws.onopen = () => { if (l === listen) ws.send(cfg()); };
  ws.onmessage = e => {
    if (l !== listen || !(e.data instanceof ArrayBuffer) || e.data.byteLength < 16) return;
    const dv = new DataView(e.data);
    if (dv.getUint32(0, true) !== 0x31505149) return;            // "IQP1"
    const fs = dv.getUint32(8, true), hz = dv.getInt32(12, true);
    if (fs !== l.rate || hz !== l.off || (e.data.byteLength - 16) % 4) return;   // the last signal's, on the way
    ws.frames++;
    const iq = new Int16Array(e.data, 16, (e.data.byteLength - 16) / 2);
    s3Level(l, iq);
    listenPlay(l, iq, hz, 0);
  };
  ws.onclose = () => {
    if (s3ws === ws) s3ws = null;
    if (l !== listen) return;
    if (!ws.frames) {                                           // closed before a frame: refused (both places taken)
      listenStop(); listenErr = 'The S3 did not take it: it listens for two pages at a time'; listenLabel();
      return;
    }
    setTimeout(() => { if (l === listen) listenS3(l, off); }, 1000);   // the bridge restarted: again
  };
}
// The S3's passband gain, kept out of clipping: a strong carrier at a fixed +24 dB is cut flat (its AM
// gone, an SSB voice distorted). Its peaks are looked at every 0.5 s: clipped, 12 dB down at once;
// 3 s under -18 dBFS, 6 dB up (0 to 42 dB). The window after a change is skipped (frames on the way).
function s3Level(l, iq) {
  let pk = l.pk || 0;
  for (let i = 0; i < iq.length; i++) { const v = iq[i] < 0 ? -iq[i] : iq[i]; if (v > pk) pk = v; }
  l.pk = pk;
  const now = performance.now();
  if (!l.lvAt) l.lvAt = now;
  if (now - l.lvAt < 500) return;
  l.lvAt = now; l.pk = 0;
  if (l.lvSkip) { l.lvSkip = false; return; }
  let g = s3Gain;
  if (pk >= 32000) { g = Math.max(0, s3Gain - 12); l.quiet = 0; }
  else if (pk < 4000) { if (++l.quiet >= 6) { g = Math.min(42, s3Gain + 6); l.quiet = 0; } }
  else l.quiet = 0;
  if (g === s3Gain) return;
  s3Gain = g; l.lvSkip = true;
  s3Send({ pb_gain_db: g });                                   // this page's passband only
}
function listenStop(keepWs) {
  if (!listen) return;
  listen.gen = -1;
  if (s3ws && !keepWs) { const w = s3ws; s3ws = null; w.onclose = null; w.close(); }
  listen.ctx.close();
  listen = null;
  listenLabel(); renderCards();
}
function listenLabel() {
  const pt = $('p-track'), b = $('p-listen');
  const on = listen && b && pt.dataset.slot == listen.slot && (listen.slot !== 's3' || +pt.dataset.what === listen.what);
  if (b) { b.textContent = on ? 'Stop listening' : 'Listen'; b.className = on ? '' : 'primary'; }
  if (on && $('p-mode')) $('p-mode').value = listen.mode;
  const sc = $('p-slis');
  if (sc) {
    const far = !!sel && !!sel.spot && Math.abs(sel.spot - vfo) > 46000, hd = spotHeard();
    sc.textContent = hd ? '■ Stop' : '♪ Listen';
    sc.classList.toggle('on', hd); sc.classList.toggle('far', far && !hd);
    sc.title = far && !hd ? 'Out of reach to listen (±46 kHz of the VFO)' : hd ? 'Stop listening' : 'Listen before tracking it (through the S3)';
  }
  // the header's bar: what is heard (a click opens it), its mode tags (a click switches) and ■ to stop
  const h = $('listening'), key = listen ? `${listen.title}|${listen.what}|${listen.mode}` : listenErr;
  h.hidden = !listen && !listenErr;
  if (h.dataset.key === key) return;
  h.dataset.key = key;
  if (!listen) { h.innerHTML = listenErr ? `<span class="sub">${esc(listenErr)}</span>` : ''; return; }
  h.innerHTML = `<span class="mark lis">♪</span><button class="lt" title="Open it">${esc(listen.title)} · ${fmtRf((listen.k.kind === 'ssb' || dialShown(listen.k)) && (listen.mode === 'lsb' || listen.mode === 'usb') ? listen.rf : listen.what)}</button>` +
    (listen.slot === 's3' && !listen.k.track ? ['usb', 'lsb', 'cw', 'am'] : ['usb', 'lsb', 'cw']).map(m => `<button class="mark lm${m === listen.mode ? ' on' : ''}" data-m="${m}" title="Hear it as ${m.toUpperCase()}">${m.toUpperCase()}</button>`).join('') +
    '<button class="ls" title="Stop listening">■</button>';
}
async function listenPoll(l) {
  if (l !== listen) return;
  try {
    const r = await fetch(`/fpga-track/iq?slot=${l.slot}${l.next !== null ? '&from=' + l.next : ''}`, { cache: 'no-store' });
    if (r.ok && l === listen) {
      const buf = await r.arrayBuffer(), dv = new DataView(buf);
      if (buf.byteLength < 20 || buf.byteLength !== 20 + 4 * dv.getUint32(4, true)) throw new Error('short reply');
      const start = dv.getUint32(0, true), n = dv.getUint32(4, true), rate = dv.getUint32(8, true), hz = dv.getInt32(12, true);
      const dc = dv.getInt16(16, true) / 256;                  // design 0.18's floor roundings (0.625 LSB), else 0
      if (rate !== l.rate) { const k = selInfo(); if (k) listenStart(l.slot, k, l.mode); return; }   // the slot changed its rate
      l.next = (start + n) >>> 0;
      if (n) listenPlay(l, new Int16Array(buf, 20, 2 * n), hz, dc);
    }
  } catch (e) { }
  if (l === listen) setTimeout(() => listenPoll(l), 200);
}
function listenPlay(l, iq, hz, dc) {
  const n = iq.length / 2, R = l.rate, L = l.L, { re: tr, im: ti } = l.taps;
  const dph = 2 * Math.PI * (vfo + hz - l.rf) / R;            // the carrier to 0 Hz (the slot's centre may have moved)
  const dec = Math.exp(-1 / (R * 0.8));                        // the AGC's release, ~0.8 s
  const am = isAm(l.mode), kc = 1 - Math.exp(-1 / (R * 0.1));   // AM: the carrier's level over ~0.1 s
  const audio = new Float32Array(n * L);
  for (let i = 0; i < n; i++) {
    const x = (iq[2 * i] + dc) / 32768, y = (iq[2 * i + 1] + dc) / 32768;
    const c = Math.cos(l.phase), sn = Math.sin(l.phase);
    l.phase += dph; if (l.phase > Math.PI) l.phase -= 2 * Math.PI; else if (l.phase < -Math.PI) l.phase += 2 * Math.PI;
    l.hp = (l.hp + 1) % NTAP;
    l.hr[l.hp] = x * c - y * sn; l.hi[l.hp] = x * sn + y * c;
    let a = 0, b = 0, w;                                        // Re(Σ h · x), newest sample against tap 0
    if (!am) { for (let t = 0, p = l.hp; t < NTAP; t++, p = p ? p - 1 : NTAP - 1) a += tr[t] * l.hr[p] - ti[t] * l.hi[p]; w = a; }
    else {                                                      // AM, real taps: both parts, the envelope less the carrier
      for (let t = 0, p = l.hp; t < NTAP; t++, p = p ? p - 1 : NTAP - 1) { a += tr[t] * l.hr[p]; b += tr[t] * l.hi[p]; }
      const e = Math.hypot(a, b);
      if (l.fill) { l.fill--; w = 0; l.car = e; }               // half-filled: no clicks into the AGC
      else { l.car += (e - l.car) * kc; w = e - l.car; }
    }
    const m = Math.abs(w);
    l.env = m > l.env ? m : l.env * dec;
    const v = w * 0.25 / Math.max(l.env, 2e-6);
    l.ua.copyWithin(0, 1); l.ua[15] = v;
    if (L === 1) audio[i] = l.ua[8];
    else for (let p = 0; p < L; p++) { const k = l.up[p]; let o = 0; for (let j = 0; j < 16; j++) o += k[j] * l.ua[j]; audio[i * L + p] = o; }
  }
  const ctx = l.ctx, now = ctx.currentTime;
  if (l.playAt < now + 0.05) l.playAt = now + 0.3;               // a gap (or the start): 0.3 s ahead
  if (l.playAt > now + 1.5) return;                             // too far ahead (the clocks differ): this one goes
  const ar = R * L;                                             // 12 kHz, or the S3's 24 kHz for AM
  const ab = ctx.createBuffer(1, audio.length, ar);
  ab.copyToChannel(audio, 0);
  const src = ctx.createBufferSource();
  src.buffer = ab; src.connect(l.out); src.start(l.playAt);
  l.playAt += audio.length / ar;
}

// ── the clock ──
setInterval(() => { $('clock').textContent = hms(Date.now()) + ' UTC'; }, 250);

// ── input ──
const wfEl = canv.wf, topEl = canv.top;
let drag = null, downAt = 0;
wfEl.addEventListener('mousedown', e => { drag = { x: e.clientX, c: view.c, moved: false }; downAt = performance.now(); });
addEventListener('mouseup', () => setTimeout(() => { drag = null; }, 0));
addEventListener('mousemove', e => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) > 3) drag.moved = true;
  if (drag.moved) { view.c = drag.c - dx / W * view.span; clampView(); redrawWf(); drawSpec(); drawTop(); drawOv(); }
});
wfEl.addEventListener('mousemove', e => {
  if (drag && drag.moved) return;
  const x = e.offsetX * W / wfEl.clientWidth, t = trackAtRf(vfo + offAt(x)), k = t ? null : sigAtWf(x);   // a track first, as a click
  const id = k ? k.id : null;
  if (id !== hoverId) { hoverId = id; drawOv(); }
  balloon(e, t ? `<b>${esc(t.title)}</b> · ${kindOf(t.type).n}${t.type === 'ssb' ? ' on ' + rfText(trackInfo(t.id)) : ''}<br>${fmtRf(t.lo)} – ${fmtRf(t.hi)}<br><span class="m">click to open this track</span>`
             : k ? sigHtml(k) : `<b>${fmtRf(vfo + offAt(x))}</b><br><span class="m">click to look at this spot</span>`);
});
wfEl.addEventListener('mouseleave', () => { hoverId = null; drawOv(); balloon(null); });
wfEl.addEventListener('click', e => {
  if (drag && drag.moved) return;
  const x = e.offsetX * W / wfEl.clientWidth, k = sigAtWf(x);
  const t = trackAtRf(vfo + offAt(x));                       // a track's range opens the track, never a spot in it
  const was = listen;                                        // listening: the click takes it along
  select(t ? { track: t.id } : k ? { id: k.id } : { spot: Math.round(vfo + offAt(x)), kind: sel && sel.spot ? sel.kind : undefined });
  if (was) listenFollow(was);
});
// listening moves to what a waterfall click selected: a spot keeps the mode picked for the last one of
// its type, a track is heard its own way; out of reach, it stops
function listenFollow(was) {
  const k = selInfo();
  if (!k || listen !== was) return;
  const now = k.track ? { track: k.track.id } : sel;
  if (JSON.stringify(now) === JSON.stringify(was.sel)) return;   // the same one again
  const s = track && track.active && !k.spot ? slotFor(k) : null;
  if (!s && Math.abs((k.lo + k.hi) / 2 - vfo) > 46000) {
    listenStop(); listenErr = 'Stopped: out of reach to listen (±46 kHz of the VFO)'; listenLabel();
    setTimeout(() => { if (!listen && listenErr.startsWith('Stopped')) { listenErr = ''; listenLabel(); } }, 4000);
    return;
  }
  const mode = k.spot && was.k.spot && was.k.kind === k.kind ? was.mode : k.track ? listenModeOf(k) : modeFor(k);
  listenStart(s ? s.slot : 's3', k, mode);
}
// the whole span: a double-click on the scale (on the waterfall, two quick spot clicks would reset it)
topEl.addEventListener('dblclick', () => { view = { c: 0, span: 96000 }; clampView(); redrawWf(); drawSpec(); drawTop(); drawOv(); });
// the wheel: one zoom step per wheel notch (~40 px of scroll, added up), so a touchpad's small nudges
// (a press on the pad sends a few) do nothing, and none in the 300 ms after a button press
let wheelAcc = 0, wheelAt = 0;
wfEl.addEventListener('wheel', e => {
  e.preventDefault();
  const now = performance.now();
  if (now - downAt < 300) return;
  if (now - wheelAt > 400) wheelAcc = 0;
  wheelAt = now;
  wheelAcc += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
  if (Math.abs(wheelAcc) < 40) return;
  const out = wheelAcc > 0;
  wheelAcc = 0;
  const x = e.offsetX * W / wfEl.clientWidth, f = offAt(x);
  view.span = Math.max(1500, Math.min(96000, out ? view.span * 2 : view.span / 2));
  view.c = f - (x / W - 0.5) * view.span;
  clampView(); redrawWf(); drawSpec(); drawTop(); drawOv();
}, { passive: false });
topEl.addEventListener('mousemove', e => {
  const h = hitAt(e.offsetX, e.offsetY > 26);
  if (!h) { balloon(null); return; }
  balloon(e, sigHtml(known.get(h.id)));
});
topEl.addEventListener('mouseleave', () => balloon(null));
topEl.addEventListener('click', e => {
  const h = hitAt(e.offsetX, e.offsetY > 26);
  if (h && h.id) select({ id: h.id });
});
$('span').onchange = e => { if (+e.target.value) { view.span = +e.target.value; clampView(); redrawWf(); drawSpec(); drawTop(); drawOv(); } };
$('contrast').onchange = e => { [black, range] = e.target.value.split(',').map(Number); makeIdx(); redrawWf(); if (sel) drawZoom(selInfo()); saveSettings(); };
$('images').onchange = () => { drawTop(); drawList(); saveSettings(); };
$('auto').onchange = e => post('/fpga-track', { auto: e.target.checked }).then(pollTrack);
$('cmc').onchange = e => post('/fpga-monitor', { cmc: e.target.checked });
$('speed').onchange = e => { every = +e.target.value; ringN = 0; lastSeq = -1; redrawWf(); saveSettings(); };
$('pause').onclick = () => { paused = !paused; $('pause').textContent = paused ? 'Resume' : 'Pause'; s3WfSync(); };
$('listening').onclick = e => {
  const b = e.target.closest('button');
  if (!b || !listen) return;
  if (b.classList.contains('ls')) listenStop();
  else if (b.dataset.m) { if (b.dataset.m !== listen.mode) { listenKeep(listen.k, b.dataset.m); listenStart(listen.slot, listen.k, b.dataset.m); } }
  else if (b.classList.contains('lt') && listen.sel) select(listen.sel);
};
$('kinds').innerHTML = Object.entries(KINDS).filter(([k]) => k !== 'spot')
  .map(([k, v]) => `<span class="chip${shown.has(k) ? '' : ' off'}" data-k="${k}" style="--c:${v.c}">${v.n}</span>`).join('');
$('kinds').onclick = e => {
  const c = e.target.closest('.chip');
  if (!c) return;
  const k = c.dataset.k;
  shown.has(k) ? shown.delete(k) : shown.add(k);
  c.classList.toggle('off', !shown.has(k));
  drawTop(); drawList(); saveSettings();
};
const relayout = () => { layout(); redrawWf(); drawSpec(); drawTop(); drawOv(); };
addEventListener('resize', relayout);
// the header and the panels above grow as they fill: the waterfall's bottom follows (stable: its own height changes nothing above it)
addEventListener('load', () => new ResizeObserver(() => { if (wfHeight() !== WH) relayout(); }).observe(document.body));

// after tracks.js and engines.js have loaded (they hook into the drawing and the panel)
addEventListener('DOMContentLoaded', () => {
  loadSettings();
  makeIdx(); layout(); redrawWf();
  pollRows(); pollMap(); pollVfo(); pollFt8(); pollTrack();
});
