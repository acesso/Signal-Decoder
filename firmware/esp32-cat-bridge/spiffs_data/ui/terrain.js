// /v2/band's 3D view (doc/plans/bridge-web-ui/PLAN.md, phase 6): the waterfall's history as a
// terrain, drawn in the 2D waterfall's own WebGL2 context from the same ring texture and palette
// (no copy of the history, no second context). As in 2D the newest row comes in at the top, the
// far edge, and the history falls toward the viewer. A grid mesh made once per size; its vertex
// shader reads the ring at the newest row's offset, so the terrain scrolls by a uniform. Orbit,
// pan and zoom, eased presets, the tracks as translucent ribbons with DOM labels, and picking by
// walking the pointer's ray over the same ring data on the CPU. Nothing is drawn while the view
// or the tab is hidden; frames are capped, and the mesh shrinks when frames run late, so the
// page's own decoders keep their pace.
'use strict';
window.T3D = (() => {
  const g = (id) => document.getElementById(id);
  const XW = 3.2, ZD = 2.4;                                 // the terrain's width (frequency) and depth (time)
  const LEVELS = [[512, 256], [320, 192], [192, 128]];     // mesh sizes: vertices across, rows deep
  let on = false, prog = null, rprog = null, U = {}, RU = {}, meshes = [], level = 0, rbuf = null;
  let style = UI.get('t3_style', 'surface'), elev = UI.get('t3_elev', 45), clip = UI.get('t3_clip', 12), hist = UI.get('t3_hist', 600);
  let fpsCap = UI.get('fps', 60);
  const cam = { yaw: -0.62, pitch: 0.62, dist: 3.9, tx: 0, ty: 0.05, tz: 0 };
  const goal = { ...cam };
  const PRESETS = {
    iso: { yaw: -0.62, pitch: 0.62, dist: 3.9, tx: 0, ty: 0.05, tz: 0 },
    top: { yaw: 0, pitch: 1.5, dist: 3.7, tx: 0, ty: 0, tz: 0 },
    low: { yaw: 0, pitch: 0.17, dist: 3.1, tx: 0, ty: 0.18, tz: 0.35 },
    side: { yaw: Math.PI / 2 - 0.05, pitch: 0.1, dist: 3.6, tx: 0, ty: 0.1, tz: 0 },
  };
  Object.assign(cam, UI.get('t3_cam', PRESETS.iso)); Object.assign(goal, cam);

  // ── shaders ──
  const VS = `#version 300 es
precision highp float; precision highp int; precision highp usampler2D;
in vec2 a;
uniform usampler2D rt;
uniform int head, n, rows, nb, clampB, hist;
uniform float lo, span, base, binHz, du, elev, clip, rng;
uniform mat4 mvp;
out float vVal; out vec3 vPos; out float vAge; out float vU;
void main() {
  int age = int(a.y * float(hist - 1) + 0.5);
  uint m = 0u;
  if (age < n) {
    int b0 = int(floor((lo + (a.x - du * 0.5) * span + base) / binHz)), b1 = int(floor((lo + (a.x + du * 0.5) * span + base) / binHz));
    if (b1 <= b0) b1 = b0 + 1;
    if (clampB == 1) { b0 = clamp(b0, 0, nb - 1); b1 = max(b0 + 1, min(nb, b1)); } else { b0 = max(b0, 0); b1 = min(b1, nb); }
    int r = (head - age + rows) % rows, st = max(1, (b1 - b0 + 31) / 32);
    for (int i = 0; i < 32; i++) { int b = b0 + i * st; if (b >= b1) break; m = max(m, texelFetch(rt, ivec2(b, r), 0).r); }
  }
  float db = (float(m) - 32.0) * 0.75;
  float h = clamp((db - clip) / rng, 0.0, 1.0);
  vec3 p = vec3((a.x - 0.5) * ${XW.toFixed(2)}, h * elev, ${ZD.toFixed(2)} * (a.y - 0.5));
  vVal = float(m); vPos = p; vAge = a.y; vU = a.x;
  gl_Position = mvp * vec4(p, 1.0);
}`;
  const FS = `#version 300 es
precision highp float;
in float vVal; in vec3 vPos; in float vAge; in float vU;
uniform sampler2D pal;
uniform int mode;                 // 0 surface, 1 ridge lines, 2 wireframe over the surface, 3 the ridges' occluder
uniform float loRf, span, step, histRows, tHead, rowsPerSec, tStep;
out vec4 o;
void main() {
  if (mode == 3) { o = vec4(0.027, 0.035, 0.059, 1.0); return; }
  vec3 c = texelFetch(pal, ivec2(int(vVal + 0.5), 0), 0).rgb;
  float fade = mix(1.0, 0.45, vAge);
  if (mode == 1) { o = vec4((c * 1.25 + vec3(0.06, 0.07, 0.1)) * fade, 1.0); return; }
  if (mode == 2) { o = vec4(vec3(0.6, 0.75, 1.0) * fade, 0.16); return; }
  vec3 nrm = normalize(cross(dFdx(vPos), dFdy(vPos)));
  float lam = 0.5 + 0.5 * abs(dot(nrm, normalize(vec3(0.35, 1.0, 0.55))));
  vec3 col = c * (0.35 + 0.85 * lam);
  float f = (loRf + vU * span) / step, df = abs(fract(f + 0.5) - 0.5), wf = fwidth(f);
  float t = (tHead - vAge * histRows / rowsPerSec) / tStep, dt = abs(fract(t + 0.5) - 0.5), wt = fwidth(t);
  float line = max(1.0 - smoothstep(0.0, wf * 1.2, df), 0.6 * (1.0 - smoothstep(0.0, wt * 1.2, dt)));
  col += vec3(0.38, 0.55, 0.85) * 0.16 * line;
  o = vec4(col * fade, 1.0);
}`;
  const RVS = `#version 300 es
in vec3 p; uniform mat4 mvp; void main() { gl_Position = mvp * vec4(p, 1.0); }`;
  const RFS = `#version 300 es
precision highp float; uniform vec4 c; out vec4 o; void main() { o = c; }`;

  function build(vs, fs) {
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }
  function mesh(nx, nz) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const v = new Float32Array(nx * nz * 2);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { v[(j * nx + i) * 2] = i / (nx - 1); v[(j * nx + i) * 2 + 1] = j / (nz - 1); }
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
    const at = gl.getAttribLocation(prog, 'a');
    gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    const tri = new Uint32Array((nx - 1) * (nz - 1) * 6);
    let k = 0;
    for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      tri[k++] = a; tri[k++] = c; tri[k++] = b; tri[k++] = b; tri[k++] = c; tri[k++] = d;
    }
    const lines = (rowEvery, colEvery) => {
      const out = [];
      for (let j = 0; j < nz; j += rowEvery) for (let i = 0; i < nx - 1; i++) out.push(j * nx + i, j * nx + i + 1);
      if (colEvery) for (let i = 0; i < nx; i += colEvery) for (let j = 0; j < nz - 1; j++) out.push(j * nx + i, (j + 1) * nx + i);
      return new Uint32Array(out);
    };
    const ib = (arr) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, arr, gl.STATIC_DRAW); return { b, n: arr.length }; };
    const m = { nx, nz, vao, vb, tri: ib(tri), ridge: ib(lines(Math.max(1, Math.round(nz / 110)), 0)), wire: ib(lines(Math.max(2, Math.round(nz / 48)), Math.max(4, Math.round(nx / 64)))) };
    gl.bindVertexArray(null);
    return m;
  }
  function init() {
    if (prog || !gl || gl.isContextLost()) return !!prog;
    try {
      prog = build(VS, FS); rprog = build(RVS, RFS);
      for (const k of ['rt', 'pal', 'head', 'n', 'rows', 'nb', 'clampB', 'hist', 'lo', 'span', 'base', 'binHz', 'du', 'elev', 'clip', 'rng', 'mvp', 'mode', 'loRf', 'step', 'histRows', 'tHead', 'rowsPerSec', 'tStep']) U[k] = gl.getUniformLocation(prog, k);
      for (const k of ['mvp', 'c']) RU[k] = gl.getUniformLocation(rprog, k);
      meshes = LEVELS.map(([x, z]) => null);
      rbuf = { vao: gl.createVertexArray(), b: gl.createBuffer() };
      gl.bindVertexArray(rbuf.vao); gl.bindBuffer(gl.ARRAY_BUFFER, rbuf.b);
      const at = gl.getAttribLocation(rprog, 'p'); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 3, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      return true;
    } catch (e) { console.warn('3D view:', e); prog = null; return false; }
  }
  const meshAt = (l) => meshes[l] || (meshes[l] = mesh(...LEVELS[l]));

  // ── the camera ──
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  function mul(a, b) { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; }
  const FOV = 0.78;
  function eyeOf(c) {
    const cp = Math.cos(c.pitch);
    return [c.tx + c.dist * cp * Math.sin(c.yaw), c.ty + c.dist * Math.sin(c.pitch), c.tz + c.dist * cp * Math.cos(c.yaw)];
  }
  function matrices() {
    const eye = eyeOf(cam), tgt = [cam.tx, cam.ty, cam.tz];
    const z = norm([eye[0] - tgt[0], eye[1] - tgt[1], eye[2] - tgt[2]]);
    const up = Math.abs(z[1]) > 0.995 ? [0, 0, -1] : [0, 1, 0];
    const x = norm(cross(up, z)), y = cross(z, x);
    const v = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
    const asp = W / WH, f = 1 / Math.tan(FOV / 2), nr = 0.05, fr = 40;
    const p = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (fr + nr) / (nr - fr), -1, 0, 0, 2 * fr * nr / (nr - fr), 0]);
    return { mvp: mul(p, v), eye, x, y, z, f, asp };
  }
  let M = null;

  // ── what the ring gives, as band.js's 2D shader reads it ──
  function src() {
    const z = zoomOn();
    const zb = z ? zoom.rate / 2048 : BIN;
    return { z, buf: z ? zring : ring, nb: z ? ZB : NB, head: z ? zoom.head : ringHead, n: z ? zoom.n : ringN,
             base: z ? ZB / 2 * zb - zoom.hz : EDGE, binHz: zb, clampB: z ? 0 : 1, unit: z ? 2 : 1 };
  }
  const elevW = () => elev / 100 * 1.1;
  const rps = () => zoomOn() ? zoom.rate / 512 : map && !map.active ? 10 : 46.9 / every;
  const RULER = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];

  // ── drawing ──
  let queued = false, lastT = 0, lastFrame = 0, slow = 0, frameMs = 16;
  function request() { if (on && !queued) { queued = true; requestAnimationFrame(frame); } }
  function frame(t) {
    queued = false;
    if (!on || document.hidden) return;
    if (t - lastT < 1000 / fpsCap - 2) { request(); return; }
    const dt = Math.min(0.1, (t - lastT) / 1000 || 0.016);
    if (lastT && t - lastT < 200) {
      frameMs = frameMs * 0.92 + (t - lastT) * 0.08;
      if (frameMs > 1.7 * 1000 / fpsCap && level < LEVELS.length - 1) { if (++slow > 45) { level++; slow = 0; frameMs = 1000 / fpsCap; } } else slow = Math.max(0, slow - 1);
    }
    lastT = t;
    const moving = ease(dt);
    draw();
    if (moving) request();
  }
  function ease(dt) {
    const k = 1 - Math.exp(-dt / 0.1);
    let moving = false;
    for (const key of Object.keys(goal)) {
      const d = goal[key] - cam[key];
      if (Math.abs(d) > 1e-4) { cam[key] += d * k; moving = true; } else cam[key] = goal[key];
    }
    return moving;
  }
  function uploads() {                                      // band.js's glDraw does these for 2D: the palette, the new rows
    const pk = black + ',' + range;
    if (glTex.palKey !== pk) {
      const d = new Uint8Array(256 * 4);
      for (let v = 0; v < 256; v++) { const i = IDX[v] * 3; d.set([LUT[i], LUT[i + 1], LUT[i + 2], 255], v * 4); }
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex.pal);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
      glTex.palKey = pk;
    }
    gl.activeTexture(gl.TEXTURE1); glRows(glTex.ring, ring, NB, ringHead, ringW, 'ring');
    gl.activeTexture(gl.TEXTURE2); glRows(glTex.zring, zring, ZB, zoomOn() ? zoom.head : -1, zringW, 'zring');
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex.pal);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, glTex.ring);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, glTex.zring);
  }
  function draw() {
    if (!glP || !gl || gl.isContextLost() || !init()) return;
    const t0 = performance.now();
    uploads();
    M = matrices();
    const s = src(), m = meshAt(level), lo = view.c - view.span / 2;
    gl.viewport(0, 0, W, WH);
    gl.clearColor(0.027, 0.035, 0.059, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    gl.useProgram(prog);
    gl.uniform1i(U.rt, s.unit); gl.uniform1i(U.pal, 0);
    gl.uniform1i(U.head, s.head); gl.uniform1i(U.n, s.n); gl.uniform1i(U.rows, ROWS); gl.uniform1i(U.nb, s.nb); gl.uniform1i(U.clampB, s.clampB);
    const H = Math.max(2, Math.min(hist, ROWS));
    gl.uniform1i(U.hist, H);
    gl.uniform1f(U.lo, lo); gl.uniform1f(U.span, view.span); gl.uniform1f(U.base, s.base); gl.uniform1f(U.binHz, s.binHz);
    gl.uniform1f(U.du, 1 / (m.nx - 1)); gl.uniform1f(U.elev, elevW()); gl.uniform1f(U.clip, clip); gl.uniform1f(U.rng, Math.max(10, range));
    gl.uniformMatrix4fv(U.mvp, false, M.mvp);
    const hzPx = view.span / Math.max(200, W), st = RULER.find((x) => x / hzPx >= 90) || 50000;
    const tm = timeStep(H);
    gl.uniform1f(U.loRf, vfo + lo); gl.uniform1f(U.step, st); gl.uniform1f(U.histRows, H - 1);
    gl.uniform1f(U.tHead, (tm.head / 1000) % 3600); gl.uniform1f(U.rowsPerSec, tm.r); gl.uniform1f(U.tStep, tm.st);
    gl.bindVertexArray(m.vao);
    const el = (b) => gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b.b);
    if (style === 'ridges') {
      gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
      gl.uniform1i(U.mode, 3); el(m.tri); gl.drawElements(gl.TRIANGLES, m.tri.n, gl.UNSIGNED_INT, 0);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.uniform1i(U.mode, 1); el(m.ridge); gl.drawElements(gl.LINES, m.ridge.n, gl.UNSIGNED_INT, 0);
    } else {
      gl.uniform1i(U.mode, 0); el(m.tri); gl.drawElements(gl.TRIANGLES, m.tri.n, gl.UNSIGNED_INT, 0);
      if (style === 'hybrid') {
        gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE); gl.depthMask(false);
        gl.uniform1i(U.mode, 2); el(m.wire); gl.drawElements(gl.LINES, m.wire.n, gl.UNSIGNED_INT, 0);
        gl.depthMask(true); gl.disable(gl.BLEND);
      }
    }
    ribbons(lo);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    if (window.bv) gl.useProgram(bv.glProg());
    labels(lo, st, H);
    g('perf').textContent = `mesh ${m.nx}×${m.nz} · ${H} rows · ${frameMs.toFixed(0)} ms/frame · draw ${(performance.now() - t0).toFixed(1)} ms`;
  }
  const uOf = (rf, lo) => (rf - vfo - lo) / view.span;
  function ribbons(lo) {
    const ts = tracks.filter((t) => t.hi > vfo + lo && t.lo < vfo + lo + view.span);
    if (!ts.length) return;
    gl.useProgram(rprog);
    gl.uniformMatrix4fv(RU.mvp, false, M.mvp);
    gl.bindVertexArray(rbuf.vao); gl.bindBuffer(gl.ARRAY_BUFFER, rbuf.b);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    const h = elevW() + 0.18, zf = ZD / 2, zb = -ZD / 2;
    for (const t of ts) {
      const x0 = (Math.max(0, uOf(t.lo, lo)) - 0.5) * XW, x1 = (Math.min(1, uOf(t.hi, lo)) - 0.5) * XW;
      const q = (a, b, c, d) => [...a, ...b, ...c, ...b, ...d, ...c];
      const v = new Float32Array([
        ...q([x0, 0, zb], [x0, h, zb], [x0, 0, zf], [x0, h, zf]),
        ...q([x1, 0, zb], [x1, h, zb], [x1, 0, zf], [x1, h, zf]),
        ...q([x0, 0, zb], [x0, h, zb], [x1, 0, zb], [x1, h, zb]),
      ]);
      gl.bufferData(gl.ARRAY_BUFFER, v, gl.DYNAMIC_DRAW);
      const c = trackColor(t.id, tracks), rgb = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
      gl.uniform4f(RU.c, rgb[0], rgb[1], rgb[2], t.id === openId ? 0.14 : 0.07);
      gl.drawArrays(gl.TRIANGLES, 0, 12);
      gl.uniform4f(RU.c, rgb[0], rgb[1], rgb[2], t.id === openId ? 0.24 : 0.13);
      gl.drawArrays(gl.TRIANGLES, 12, 6);
    }
    gl.depthMask(true); gl.disable(gl.BLEND);
  }

  // ── labels: DOM pills over the projected anchors (the tracks), mono frequencies along the front ──
  const lab = g('lab3d'), pool = new Map();
  function project(p) {
    const m = M.mvp, x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    if (w <= 0.01) return null;
    const r = canv.wf.getBoundingClientRect();
    return [(x / w * 0.5 + 0.5) * r.width, (0.5 - y / w * 0.5) * r.height, r];
  }
  function put(key, html, p, c, cls) {
    let el = pool.get(key);
    if (!el) { el = document.createElement('div'); el.className = cls; lab.append(el); pool.set(key, el); }
    el.dataset.seen = '1';
    if (!p || p[0] < -40 || p[0] > p[2].width + 40 || p[1] < 0 || p[1] > p[2].height) { el.hidden = true; return; }
    el.hidden = false;
    if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
    el.style.left = `${p[0].toFixed(1)}px`; el.style.top = `${p[1].toFixed(1)}px`;
    if (c) el.style.setProperty('--c', c);
  }
  // the time axis (the terrain's depth): the same rolling UTC as the 2D ruler (bandv.js), a label
  // and a grid line every tm.st seconds, at least an eighth of the depth apart
  function timeStep(H) {
    const r = Math.max(0.1, rps()), head = window.bvTime ? bvTime.head() : Date.now();
    const st = [5, 10, 30, 60, 120, 300, 600].find((x) => x * r >= (H - 1) / 10) || 600;   // the 2D ruler's highlighted marks
    return { r, head: head || Date.now(), st };
  }
  function labels(lo, st, H) {
    for (const el of pool.values()) el.dataset.seen = '';
    const h = elevW() + 0.2;
    for (const t of tracks) {
      const u0 = uOf(t.lo, lo), u1 = uOf(t.hi, lo);
      if (u1 < 0 || u0 > 1) continue;
      const u = (Math.max(0, u0) + Math.min(1, u1)) / 2;
      put('t' + t.id, esc(t.title), project([(u - 0.5) * XW, h, -ZD / 2]), trackColor(t.id, tracks), 'l3');
    }
    const f0 = Math.ceil((vfo + lo) / st) * st;
    let i = 0;
    for (let f = f0; f <= vfo + lo + view.span && i < 24; f += st, i++) {
      const p = project([(uOf(f, lo) - 0.5) * XW, 0, ZD / 2 + 0.06]);
      if (p) p[1] += 16;
      put('f' + f, (f / 1e6).toFixed(st >= 1000 ? 3 : 4), p, 'rgba(255,255,255,.18)', 'l3 lf');
    }
    const tm = timeStep(H), n = Math.min(H, src().n), top = tm.head / 1000;
    if (window.bvTime && bvTime.head()) for (let t = Math.floor(top / tm.st) * tm.st, k = 0; k < 40; t -= tm.st, k++) {
      const rows = (top - t) * tm.r;
      if (rows > n - 1) break;
      const z = ZD * (rows / (H - 1) - 0.5), win = t % 30 === 0 || (tm.st < 10 && t % 10 === 0);
      for (const side of [-1, 1]) {
        const p = project([side * (XW / 2 + 0.04), 0, z]);
        put(`m${side}${t}`, hms(t * 1000), p, '', side < 0 ? `l3 lt${win ? ' w' : ''}` : `l3 lt r${win ? ' w' : ''}`);
      }
    }
    for (const [k, el] of pool) if (!el.dataset.seen) { el.remove(); pool.delete(k); }
  }

  // ── picking: the pointer's ray walked over the height field, from the ring on the CPU ──
  function heightAt(u, a, s, H, du) {
    const age = Math.round(a * (H - 1));
    if (u < 0 || u > 1 || a < 0 || a > 1 || age >= s.n) return { y: 0, m: 0 };
    const lo = view.c - view.span / 2;
    let b0 = Math.floor((lo + (u - du / 2) * view.span + s.base) / s.binHz), b1 = Math.floor((lo + (u + du / 2) * view.span + s.base) / s.binHz);
    if (b1 <= b0) b1 = b0 + 1;
    if (s.clampB) { b0 = Math.max(0, Math.min(s.nb - 1, b0)); b1 = Math.max(b0 + 1, Math.min(s.nb, b1)); } else { b0 = Math.max(0, b0); b1 = Math.min(b1, s.nb); }
    const off = ((s.head - age + ROWS) % ROWS) * s.nb;
    let m = 0;
    for (let b = b0; b < b1; b++) if (s.buf[off + b] > m) m = s.buf[off + b];
    const db = (m - 32) * 0.75;
    return { y: Math.max(0, Math.min(1, (db - clip) / Math.max(10, range))) * elevW(), m };
  }
  function pick(cx, cy) {
    if (!M) return null;
    const r = canv.wf.getBoundingClientRect();
    const nx = (cx - r.left) / r.width * 2 - 1, ny = 1 - (cy - r.top) / r.height * 2, tn = 1 / M.f;
    const d = norm([0, 1, 2].map((i) => -M.z[i] + M.x[i] * nx * tn * M.asp + M.y[i] * ny * tn));
    const e = M.eye, s = src(), H = Math.max(2, Math.min(hist, ROWS)), du = 1 / (LEVELS[level][0] - 1);
    const at = (t) => [e[0] + d[0] * t, e[1] + d[1] * t, e[2] + d[2] * t];
    const hOf = (p) => heightAt(p[0] / XW + 0.5, p[2] / ZD + 0.5, s, H, du);
    let prev = 0, hit = null;
    const N = 420, far = cam.dist * 3 + 6;
    for (let i = 1; i <= N; i++) {
      const t = far * i / N, p = at(t);
      if (p[1] < -0.01) { hit = [prev, t]; break; }
      if (Math.abs(p[0]) <= XW / 2 && Math.abs(p[2]) <= ZD / 2 && p[1] <= hOf(p).y) { hit = [prev, t]; break; }
      prev = t;
    }
    if (!hit) return null;
    let [a, b] = hit;
    for (let k = 0; k < 10; k++) { const mid = (a + b) / 2, p = at(mid); if (p[1] <= Math.max(0, (Math.abs(p[0]) <= XW / 2 && Math.abs(p[2]) <= ZD / 2) ? hOf(p).y : 0)) b = mid; else a = mid; }
    const p = at(b), u = p[0] / XW + 0.5, ag = p[2] / ZD + 0.5;
    if (u < 0 || u > 1 || ag < 0 || ag > 1) return null;
    const hm = hOf(p), rows = ag * (H - 1);
    return { rf: vfo + view.c - view.span / 2 + u * view.span, db: hm.m ? (hm.m - 32) * 0.75 : null, ageS: rows < s.n ? rows / rps() : null, u };
  }

  // ── input: orbit (left), pan (right or Shift), zoom (wheel); band.js's 2D handlers held off ──
  const vc = g('viewcard');
  for (const ev of ['mousedown', 'mousemove', 'click', 'dblclick', 'wheel', 'mouseup']) {
    vc.addEventListener(ev, (e) => {
      if (!on || !e.target.closest('.wfwrap') || e.target.closest('#p3d, #hud')) return;
      e.stopPropagation();
      if (ev === 'wheel') {
        e.preventDefault();
        goal.dist = Math.max(1.2, Math.min(12, goal.dist * Math.pow(1.0015, e.deltaY * (e.deltaMode === 1 ? 16 : 1))));
        request();
      }
    }, { capture: true, passive: false });
  }
  let drag = null;
  canv.wf.addEventListener('contextmenu', (e) => { if (on) e.preventDefault(); });
  canv.wf.addEventListener('pointerdown', (e) => {
    if (!on) return;
    drag = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey, moved: false, c: { ...goal } };
    canv.wf.setPointerCapture(e.pointerId); canv.wf.classList.add('grabbing');
  });
  canv.wf.addEventListener('pointermove', (e) => {
    if (!on) return;
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.pan) {
        const k = drag.c.dist / 900, cy = Math.cos(drag.c.yaw), sy = Math.sin(drag.c.yaw);
        goal.tx = drag.c.tx - (dx * cy + dy * sy) * k;
        goal.tz = drag.c.tz + (dx * sy - dy * cy) * k;
      } else {
        goal.yaw = drag.c.yaw - dx * 0.006;
        goal.pitch = Math.max(0.03, Math.min(1.53, drag.c.pitch + dy * 0.005));
      }
      request();
      return;
    }
    hover(e);
  });
  const hover = UI.frame((e) => {
    const p = pick(e.clientX, e.clientY);
    if (!p) return;
    window.bvHud(p.rf, p.db, p.ageS);
    window.bvAt({ rf: p.rf, k: null, x: p.u * W });
  });
  canv.wf.addEventListener('pointerup', (e) => {
    if (!on || !drag) return;
    const d = drag; drag = null; canv.wf.classList.remove('grabbing');
    if (d.moved) { UI.set('t3_cam', goal); return; }
    if (e.button !== 0) return;
    const p = pick(e.clientX, e.clientY);
    if (!p) return;
    const t = trackAtRf(p.rf);
    select(t ? { track: t.id } : { spot: Math.round(p.rf) });
  });

  // ── the panel ──
  const out = (id, v) => { g(id + '-o').textContent = v; };
  function paintPanel() {
    g('elev').value = elev; g('clip').value = clip; g('hist').value = hist;
    out('elev', `${elev}%`); out('clip', `${clip} dB`); out('hist', `${hist}`);
  }
  g('elev').oninput = () => { elev = +g('elev').value; UI.set('t3_elev', elev); paintPanel(); request(); };
  g('clip').oninput = () => { clip = +g('clip').value; UI.set('t3_clip', clip); paintPanel(); request(); };
  g('hist').oninput = () => { hist = +g('hist').value; UI.set('t3_hist', hist); paintPanel(); request(); };
  UI.seg(g('style3d'), style, (v) => { style = v; UI.set('t3_style', v); request(); });
  g('presets').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-p]');
    if (!b) return;
    Object.assign(goal, PRESETS[b.dataset.p]); UI.set('t3_cam', goal); request();
  });
  paintPanel();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) request(); });

  // ── on and off ──
  function enable(v) {
    if (v && !wfGl()) { v = false; }
    on = v;
    document.body.classList.toggle('d3', on);
    g('p3d').hidden = !on;
    if (!on) { for (const el of pool.values()) el.remove(); pool.clear(); level = 0; slow = 0; }
    UI.set('dim', on ? '3d' : '2d');
    if (window.bv) bv.relayout();
    if (on) request();
  }
  const dimSet = UI.seg(g('dim'), '2d', (v) => enable(v === '3d'));
  addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      if (!wfGl()) { for (const b of g('dim').querySelectorAll('button')) b.disabled = true; g('dim').title = '3D needs WebGL2 (this browser draws the waterfall with canvas 2D)'; return; }
      if (UI.get('dim', '2d') === '3d') { dimSet('3d'); enable(true); }
    }, 50);
  });

  return {
    get on() { return on; },
    request,
    fps(v) { fpsCap = v; },
    lost() { prog = null; meshes = []; },
    restored() { prog = null; meshes = []; request(); },
  };
})();
