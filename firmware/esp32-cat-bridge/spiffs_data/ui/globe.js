// /ft8's globe (doc/plans/bridge-web-ui/PLAN.md, phase 8), modelled on Stratolink's dashboard but
// drawn by the page itself, offline, from the map data the bridge already serves (geo.js). A
// [ Globe | Map ] toggle on the Map panel keeps today's map (ftmap.js). The centre of it is the QSO
// lines: every QSO the page hears (ours and other stations'), built from the decodes ft8.js hands
// ftmap.js (ftContactsAdd) and what we sent (ftMyTx), as a straight line from station to station
// (the great circle), lifted by its length, glowing in its track's shade, with a light running
// from the sender to the station it calls for each message. No new polls: it reads the contacts,
// the station's grid and the decodes the page already has.
// The map under it is either offline (geo.js's outlines, from the bridge) or online, loaded by
// this browser from the internet as the flat map's OpenStreetMap tiles are, all of it painted on
// the ground: Satellite (NASA GIBS Blue Marble for the whole globe, Esri World Imagery for the part
// in view), Terrain (ASTER's elevation colours and hillshade, to 31 m) or Map (Esri's dark gray
// street map), with Esri's names, borders and roads over them, sharper as you zoom in, and Black
// Marble city lights by night. Only the stations' callsigns float over it.
'use strict';
(() => {
  const $g = (id) => document.getElementById(id);
  const box = $g('mapbox'), panel = $g('p-map');
  if (!box || !panel) return;
  const RAD = Math.PI / 180;

  // ── the page's parts: the toggle, the canvas, the overlays ──
  panel.querySelector('.mapbar').insertAdjacentHTML('afterbegin',
    '<span class="ui-seg" id="g-seg" title="The globe, or the flat map"><button data-v="globe">Globe</button><button data-v="map">Map</button></span>' +
    '<label class="g-grid2" title="The Maidenhead locator grid: fields, squares and subsquares as you zoom in"><input type="checkbox" id="g-grid2"> Grid</label>' +
    '<span class="g-srcl" title="Satellite, Terrain and Streets: imagery or relief with names, borders and roads (NASA GIBS, Esri), or the flat map’s OpenStreetMap, loaded by this browser from the internet; Outline: offline, the outlines from the bridge">Globe map ' +
    '<span class="ui-seg" id="g-src"><button data-v="web">Satellite</button><button data-v="terrain">Terrain</button><button data-v="map">Streets</button><button data-v="off">Outline</button></span></span>');
  box.insertAdjacentHTML('beforeend', `
    <canvas id="g-cv" class="mapfill"></canvas><canvas id="g-2d" class="mapfill"></canvas><div id="g-lab"></div><div class="g-att" id="g-att"></div>
    <div class="g-key ui-glassbox" id="g-key"><button class="g-kx" id="g-kx" title="Collapse">▾</button><b>Key</b>
      <div class="g-kb"><span><i class="kd"></i>station (its grid)</span><span><i class="kd h"></i>station (its country)</span>
      <span><i class="kd me"></i>this station</span><span><i class="kl"></i>a QSO, a light per message</span>
      <span><i class="kr"></i>1 000 · 5 000 · 10 000 km round the selected station</span><span><i class="kn"></i>night, the grey line</span></div></div>
    <div class="g-qso ui-glassbox" id="g-qso">
      <div class="g-qh"><b>QSOs</b><span id="g-qn"></span><span class="ui-grow"></span>
        <button data-q="ours" title="Only ours">Ours</button><button data-q="live" title="Every live QSO">All live</button><button data-q="none" title="No lines">None</button></div>
      <div class="g-ql" id="g-ql"></div></div>
    <div class="g-layers" id="g-layers">
      <label><input type="checkbox" data-l="lines" checked> QSO lines</label><label><input type="checkbox" data-l="rings" checked> Rings</label>
      <label><input type="checkbox" data-l="night" checked> Day/night</label><label><input type="checkbox" data-l="labels" checked> Labels</label>
      <label class="g-web g-names"><input type="checkbox" data-l="names" checked> Names</label><label class="g-web g-roads"><input type="checkbox" data-l="roads" checked> Roads</label><label title="The Maidenhead locator grid: fields, squares and subsquares as you zoom in"><input type="checkbox" data-l="grid"> Grid</label></div>`);
  const cv = $g('g-cv'), labBox = $g('g-lab');
  const layers = { lines: true, rings: true, night: mapState.night, labels: mapState.labels, names: true, roads: true, grid: false, ...UI.get('g_layers', {}) };
  let src = UI.get('g_src', mapState.src === 'online' ? 'web' : 'off');
  const grid2 = $g('g-grid2');
  grid2.checked = !!layers.grid;
  grid2.onchange = () => { layers.grid = grid2.checked; UI.set('g_layers', layers); $g('g-layers').querySelector('[data-l="grid"]').checked = grid2.checked; updateGrid(); dirty(); };
  for (const c of $g('g-layers').querySelectorAll('input')) {
    c.checked = !!layers[c.dataset.l];
    c.onchange = () => { layers[c.dataset.l] = c.checked; UI.set('g_layers', layers); if (c.dataset.l === 'names' || c.dataset.l === 'roads') updateDetail(); if (c.dataset.l === 'grid') { grid2.checked = c.checked; updateGrid(); } dirty(); };
  }
  $g('g-kx').onclick = () => { const k = $g('g-key'); k.classList.toggle('shut'); $g('g-kx').textContent = k.classList.contains('shut') ? '▸' : '▾'; UI.set('g_key_shut', k.classList.contains('shut')); };
  if (UI.get('g_key_shut', false)) { $g('g-key').classList.add('shut'); $g('g-kx').textContent = '▸'; }

  // ── QSOs from the messages ──
  // A QSO is a pair of calls exchanging messages: "TO FROM grid|report|R-report|RR73|73". Each
  // message plays as a light from FROM to TO; RR73 or 73 ends it, its line then fades in 15 minutes.
  const qsos = new Map();
  const STEPS = { calling: 'calling', report: 'report', r_report: 'R-report', rr73: 'RR73', '73': '73' };
  const myCall = () => ($g('st-call') && $g('st-call').value.trim().toUpperCase()) || '';
  const bare = (w) => w.replace(/^<|>$/g, '');
  function parse(text) {
    const w = String(text).trim().toUpperCase().split(/\s+/);
    if (w.length < 2 || w[0] === 'CQ' || w[0] === 'QRZ' || w[0].startsWith('<...') || w[1].startsWith('<...')) return null;
    const to = bare(w[0]), from = bare(w[1]), x = w[2] || '';
    if (!isCall(to) || !isCall(from) || to === from) return null;
    const step = /^R[+-]\d\d$/.test(x) ? 'r_report' : /^[+-]\d\d$/.test(x) ? 'report' : x === 'RR73' || x === 'RRR' ? 'rr73' : x === '73' ? '73' : 'calling';
    return { to, from, step };
  }
  const ORDER = ['calling', 'report', 'r_report', 'rr73', '73'];
  function addMsg(text, utc, mode, src, mine) {
    const p = parse(text);
    if (!p) return;
    const [a, b] = [p.from, p.to].sort(), key = `${a} ${b}`;
    let q = qsos.get(key);
    let fresh = false;
    if (!q) {
      q = { key, a, b, mode: mode || 'ft8', src, first: utc, last: utc, step: 'calling', msgs: [], pulses: [] };
      qsos.set(key, q);
      // a QSO starting now: its line draws itself from the caller to the station it calls
      if (Date.now() / 1000 - utc < 90) { q.born = performance.now(); q.bornDir = p.from === a ? 1 : -1; fresh = true; }
    }
    if (q.msgs.some((m) => m.utc === utc && m.from === p.from && m.step === p.step)) return;   // the deep pass sends a window again
    q.msgs.push({ utc, from: p.from, to: p.to, step: p.step });
    if (q.msgs.length > 16) q.msgs.shift();
    if (src) q.src = src;
    q.mine = q.mine || !!mine || [p.from, p.to].includes(myCall());
    if (utc >= q.last) { q.last = utc; q.step = p.step; }
    q.first = Math.min(q.first, utc);
    q.done = ORDER.indexOf(q.step) >= 3;
    if (!fresh && Date.now() / 1000 - utc < 90) q.pulses.push({ t0: performance.now() + 120 * q.pulses.length, dir: p.from === a ? 1 : -1 });
    if (q.pulses.length > 6) q.pulses.splice(0, q.pulses.length - 6);
    q.geo = null;                                            // positions again (a grid may have come)
    if (q.mine && sel.auto && !sel.off.has(key)) sel.on.add(key);
    listDirty = true; dirty();
  }
  const ftContactsAdd0 = ftContactsAdd;
  ftContactsAdd = function (list) {
    ftContactsAdd0(list);
    for (const r of list) if (!r.own) addMsg(r.text, r.utc, r.mode, r.src, false);
  };
  const ftMyTx0 = ftMyTx;
  ftMyTx = function (call, m) {
    ftMyTx0(call, m);
    addMsg(m.text, m.utc, 'ft8', null, true);
  };
  function prune() {
    const now = Date.now() / 1000;
    for (const [k, q] of qsos) if (now - q.last > 3600 && !(ctSel && (q.a === ctSel || q.b === ctSel))) { qsos.delete(k); sel.on.delete(k); listDirty = true; }
  }

  // which lines show: ours always (unless turned off), plus the ones clicked in the list
  const sel = { auto: UI.get('g_ours', true), on: new Set(), off: new Set(), live: false };
  const ofSel = (q) => !!ctSel && (q.a === ctSel || q.b === ctSel);
  const shownQ = () => [...qsos.values()].filter((q) => ofSel(q) || sel.on.has(q.key) || (sel.live && !q.done && Date.now() / 1000 - q.last < 120));

  // a station's place: its grid (a solid dot), else its country's (hollow), else nothing
  const ccPos = new Map();
  function countryPos(call) {                               // the mean of the grids heard from its country
    const co = geoCountry(call);
    if (!co) return null;
    if (!ccPos.has(co.cc) || ccPos.get(co.cc).at < Date.now() - 60000) {
      let n = 0, x = 0, y = 0, z = 0;
      for (const c of contacts.values()) {
        const p = c.grid && geoGrid(c.grid), k = p && geoCountry(c.call);
        if (!k || k.cc !== co.cc) continue;
        const v = xyz(p[0], p[1]); x += v[0]; y += v[1]; z += v[2]; n++;
      }
      ccPos.set(co.cc, { at: Date.now(), p: n ? ll([x / n, y / n, z / n]) : null });
    }
    return ccPos.get(co.cc).p;
  }
  function placeOf(call) {
    if (call === myCall() && home) return { p: home, exact: true, me: true };
    const c = contacts.get(call), g = c && c.grid && geoGrid(c.grid);
    if (g) return { p: g, exact: true };
    const p = countryPos(call);
    return p ? { p, exact: false } : null;
  }

  // ── geometry ──
  const xyz = (lat, lon) => [Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD), Math.cos(lat * RAD) * Math.cos(lon * RAD)];
  const ll = (v) => { const l = Math.hypot(...v) || 1; return [Math.asin(v[1] / l) / RAD, Math.atan2(v[0], v[2]) / RAD]; };
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  function slerp(a, b, t, ang) { const s = Math.sin(ang); if (s < 1e-6) return a; const k0 = Math.sin((1 - t) * ang) / s, k1 = Math.sin(t * ang) / s; return [a[0] * k0 + b[0] * k1, a[1] * k0 + b[1] * k1, a[2] * k0 + b[2] * k1]; }
  function sunLL(date) {                                    // the subsolar point (ftmap.js's nightRing's way)
    const d = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
    const g = ((357.528 + 0.9856003 * d) % 360) * RAD, L0 = (280.460 + 0.9856474 * d) % 360;
    const lam = (L0 + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD, eps = (23.439 - 0.0000004 * d) * RAD;
    const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)) / RAD, dec = Math.asin(Math.sin(eps) * Math.sin(lam)) / RAD;
    const gmst = (280.46061837 + 360.98564736629 * d) % 360;
    return [dec, ((((ra - gmst) % 360) + 540) % 360) - 180];
  }

  // ── WebGL ──
  let gl = null;
  try { gl = cv.getContext('webgl2', { antialias: true, alpha: false }); } catch { gl = null; }
  const P = {};
  function prog(vs, fs, names) {
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }
  const H = '#version 300 es\nprecision highp float;\n';
  function initGl() {
    // the background: the canvas black and the atmosphere's glow round the globe's outline
    P.bg = prog(H + 'in vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }',
      H + `uniform vec2 c; uniform float r; out vec4 o;
void main() { float d = length(gl_FragCoord.xy - c) / r; vec3 b = vec3(0.027, 0.035, 0.059);
  float g = d > 1.0 ? exp(-(d - 1.0) * 9.0) * 0.55 : 0.0; o = vec4(b + vec3(0.22, 0.42, 0.95) * g * 0.5, 1.0); }`, ['c', 'r']);
    // the globe: the land texture, the night side from the sun, a rim light
    P.globe = prog(H + 'in vec3 a; in vec2 uv; uniform mat4 mvp; out vec3 n; out vec2 vuv; void main() { n = a; vuv = uv; gl_Position = mvp * vec4(a, 1.0); }',
      H + `in vec3 n; in vec2 vuv; uniform sampler2D tex, ntex, dtex, otex, gtex; uniform vec3 sun, eye, pj; uniform float night, web, nk; uniform vec2 lights;
uniform vec3 on; uniform vec4 detB, ovB, gB; uniform float flt; out vec4 o;
const float PI = 3.14159265;
// a patch (premultiplied, transparent where its tiles are missing) at p, faded at its edges
vec4 sub(sampler2D t, vec4 b, vec2 p, vec2 g1, vec2 g2) {
  float u = p.x; if (u < b.x) u += 1.0;
  vec2 s = 1.0 / (b.zw - b.xy), d = (vec2(u, p.y) - b.xy) * s;
  if (d.x < 0.0 || d.y < 0.0 || d.x > 1.0 || d.y > 1.0) return vec4(0.0);
  vec2 e = min(d, 1.0 - d);
  return textureGrad(t, d, g1 * s, g2 * s) * smoothstep(0.0, 0.02, min(e.x, e.y));
}
// the flat map's CSS filter: invert(1) hue-rotate(180deg) brightness(.85) contrast(.9) saturate(.6)
vec3 darkMap(vec3 c) {
  c = 1.0 - c;
  c = clamp(vec3(dot(c, vec3(-0.574, 1.430, 0.144)), dot(c, vec3(0.426, 0.430, 0.144)), dot(c, vec3(0.426, 1.430, -0.856))), 0.0, 1.0);
  c = clamp((c * 0.85 - 0.5) * 0.9 + 0.5, 0.0, 1.0);
  const float s = 0.6;
  return clamp(vec3(dot(c, vec3(0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s)), dot(c, vec3(0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s)),
    dot(c, vec3(0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s))), 0.0, 1.0);
}
void main() { vec3 N = normalize(n);
  // this pixel's place, in lat/lon (e) and Web Mercator (m); the mesh's uv only for the mip level
  float lat = asin(clamp(N.y, -1.0, 1.0)), la = clamp(lat, -1.4844, 1.4844);
  vec2 e = vec2(atan(N.x, N.z) / (2.0 * PI) + 0.5, 0.5 - lat / PI), m = vec2(e.x, 0.5 - log(tan(PI / 4.0 + la / 2.0)) / (2.0 * PI));
  vec2 gx = dFdx(vuv), gy = dFdy(vuv), k = vec2(1.0, 0.5 / max(cos(la), 0.02)), mx = gx * k, my = gy * k;
  vec3 c = pj.x > 0.5 ? textureGrad(tex, m, mx, my).rgb : textureGrad(tex, e, gx, gy).rgb;
  if (on.x > 0.0) { vec4 d = pj.y > 0.5 ? sub(dtex, detB, m, mx, my) : sub(dtex, detB, e, gx, gy); c = c * (1.0 - d.a) + d.rgb; }
  if (flt > 0.0) c = darkMap(c);
  if (web > 0.0) { float l = dot(c, vec3(0.299, 0.587, 0.114)); c = mix(vec3(l), c, 0.85) * web; }   // muted for the dark page (web: the style's tone)
  float d = dot(N, sun), day = smoothstep(-0.1, 0.1, d), dark = night * (1.0 - day) * (1.0 - 0.6 * lights.y);
  vec3 city = lights.x > 0.0 ? lights.x * max(textureGrad(ntex, e, gx, gy).rgb - 0.08, 0.0) * 1.6 * vec3(1.0, 0.9, 0.7) : vec3(0.0);
  c = mix(c, c * nk + city, dark);
  if (on.y > 0.0) { vec4 L = sub(otex, ovB, m, mx, my) * (1.0 - 0.3 * dark); c = c * (1.0 - L.a) + L.rgb; }   // names, borders, roads
  if (on.z > 0.0) { vec4 G = sub(gtex, gB, m, mx, my); c = c * (1.0 - G.a) + G.rgb; }   // the Maidenhead grid
  c += vec3(0.9, 0.45, 0.15) * 0.07 * night * (1.0 - smoothstep(0.0, 0.1, abs(d)));
  float f = 1.0 - max(dot(N, normalize(eye - N)), 0.0);
  c += vec3(0.25, 0.45, 0.95) * pow(f, 3.5) * 0.38; o = vec4(c, 1.0); }`, ['mvp', 'tex', 'ntex', 'dtex', 'otex', 'sun', 'eye', 'pj', 'night', 'web', 'nk', 'lights', 'on', 'detB', 'ovB', 'gtex', 'gB', 'flt']);
    // the QSO lines: a ribbon facing the camera, a bright core and a soft glow, lights running along it
    P.line = prog(H + `in vec3 a; in vec3 nx; in vec2 ts; uniform mat4 mvp; uniform vec2 vp; uniform float wpx; out vec2 v;
void main() { vec4 p = mvp * vec4(a, 1.0), q = mvp * vec4(nx, 1.0);
  vec2 sp = p.xy / p.w * vp, sq = q.xy / q.w * vp, d = normalize(sq - sp + vec2(1e-6)), nn = vec2(-d.y, d.x);
  p.xy += nn * ts.y * wpx / vp * p.w; v = ts; gl_Position = p; }`,
      H + `in vec2 v; uniform vec3 col; uniform float alpha, drift; uniform vec4 pul[6]; uniform vec3 grow; out vec4 o;
void main() { float s = v.y, core = exp(-s * s * 18.0), glow = exp(-s * s * 3.0);
  float b = (core * 0.9 + glow * 0.28) * alpha, l = 0.0;
  if (grow.y != 0.0) {                                   // a new QSO: drawn up to its head, from the caller
    float u = grow.y > 0.0 ? v.x : 1.0 - v.x, d = grow.x - u;
    if (d < 0.0) discard;
    b *= smoothstep(0.0, 0.05, d) * 0.6 + 0.4;
    l += 1.6 * exp(-d * d / 0.0006) * step(grow.x, 1.0) + 1.4 * grow.z * exp(-(1.0 - u) * (1.0 - u) / 0.0015);
  }
  for (int i = 0; i < 6; i++) { if (pul[i].z <= 0.0) continue; float d = (v.x - pul[i].x) * pul[i].y;
    l += pul[i].z * (d > 0.0 ? exp(-d * d / 0.00025) : exp(d / 0.09)); }
  if (drift >= 0.0) { float d = abs(v.x - drift); l += 0.35 * exp(-d * d / 0.002); }
  vec3 c = col * (b + l * (core * 1.8 + glow * 0.9)) + vec3(1.0) * l * core * 0.7; o = vec4(c, 1.0); }`, ['mvp', 'vp', 'wpx', 'col', 'alpha', 'drift', 'pul', 'grow']);
    // the dots (grid solid, country hollow, this station) and the rings
    P.dot = prog(H + 'in vec3 a; in vec4 c; in float k; uniform mat4 mvp; uniform float s; out vec4 vc; out float vk; void main() { vc = c; vk = k; gl_Position = mvp * vec4(a, 1.0); gl_PointSize = s * (k > 1.5 ? 1.5 : 1.0); }',
      H + `in vec4 vc; in float vk; out vec4 o;
void main() { float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard;
  float ring = smoothstep(0.42, 0.55, r) * (1.0 - smoothstep(0.78, 0.92, r));
  float disc = 1.0 - smoothstep(0.5, 0.62, r), glow = exp(-r * r * 3.0) * 0.5;
  float a = vk > 0.5 && vk < 1.5 ? ring + glow * 0.3 : max(disc, glow) ;
  vec3 c = vk > 1.5 ? mix(vec3(1.0), vc.rgb, smoothstep(0.0, 0.45, r)) : vc.rgb * (1.0 + (1.0 - r) * 0.4);
  o = vec4(c * a * vc.a, 1.0); }`, ['mvp', 's']);
    P.flat = prog(H + 'in vec3 a; uniform mat4 mvp; void main() { gl_Position = mvp * vec4(a, 1.0); }', H + 'uniform vec4 c; out vec4 o; void main() { o = c; }', ['mvp', 'c']);
    // buffers
    const vao = (prg, specs, data) => {
      const v = gl.createVertexArray(); gl.bindVertexArray(v);
      const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const stride = specs.reduce((s, x) => s + x[1], 0) * 4;
      let off = 0;
      for (const [n, size] of specs) { const at = gl.getAttribLocation(prg.p, n); if (at >= 0) { gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, size, gl.FLOAT, false, stride, off); } off += size * 4; }
      gl.bindVertexArray(null);
      return { v, b };
    };
    P.bgv = vao(P.bg, [['a', 2]], new Float32Array([-1, -1, 3, -1, -1, 3]));
    const NLA = 128, NLO = 256, sv = [], si = [];
    for (let i = 0; i <= NLA; i++) for (let j = 0; j <= NLO; j++) { const lat = 90 - i * 180 / NLA, lon = -180 + j * 360 / NLO; sv.push(...xyz(lat, lon), j / NLO, i / NLA); }
    for (let i = 0; i < NLA; i++) for (let j = 0; j < NLO; j++) { const a = i * (NLO + 1) + j, b = a + 1, c = a + NLO + 1, d = c + 1; si.push(a, c, b, b, c, d); }
    P.sph = vao(P.globe, [['a', 3], ['uv', 2]], new Float32Array(sv));
    gl.bindVertexArray(P.sph.v); const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(si), gl.STATIC_DRAW); gl.bindVertexArray(null);
    P.sphN = si.length;
    P.lv = vao(P.line, [['a', 3], ['nx', 3], ['ts', 2]]);
    P.dv = vao(P.dot, [['a', 3], ['c', 4], ['k', 1]]);
    P.fv = vao(P.flat, [['a', 3]]);
    P.tex = gl.createTexture();
    P.blank = gl.createTexture(); P.gtex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, P.blank); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    landTexture();
  }
  // the land: geo.js's Natural Earth outlines into an equirectangular picture, once
  function landTexture() {
    const W = 2048, Hh = 1024, c = document.createElement('canvas'); c.width = W; c.height = Hh;
    const g = c.getContext('2d'), X = (lon) => (lon + 180) / 360 * W, Y = (lat) => (90 - lat) / 180 * Hh;
    g.fillStyle = '#0b1322'; g.fillRect(0, 0, W, Hh);
    g.beginPath();
    for (const r of GEO_LAND) { for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10), y = Y(r[i + 1] / 10); i ? g.lineTo(x, y) : g.moveTo(x, y); } g.closePath(); }
    g.fillStyle = '#1a2436'; g.fill('evenodd');
    g.strokeStyle = '#3a4a66'; g.lineWidth = 1.4; g.stroke();
    g.beginPath();
    for (const r of GEO_LINES) for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10), y = Y(r[i + 1] / 10); i ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.stroke();
    g.strokeStyle = 'rgba(148,163,184,.10)'; g.lineWidth = 1;
    g.beginPath();
    for (let lon = -180; lon <= 180; lon += 15) { g.moveTo(X(lon), 0); g.lineTo(X(lon), Hh); }
    for (let lat = -75; lat <= 75; lat += 15) { g.moveTo(0, Y(lat)); g.lineTo(W, Y(lat)); }
    g.stroke();
    P.offCanvas = c;
    upload(P.tex, c, true);
  }
  function upload(t, c, wrap, pm) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !!pm);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // ── online: imagery, relief and map tiles, and the names, borders and roads over them, all
  // painted on the ground (this browser fetches them; no key or account) ──
  // Two projections: NASA GIBS's EPSG:4326 tiles (512 px in lat/lon, the sphere texture's own:
  // level 3 is 10 × 5 tiles of 36°, each level after halves that) and Esri's Web Mercator tiles
  // (256 px, 2^z × 2^z); the globe's shader maps each pixel to either.
  const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/';
  const gibs = (l) => (z, x, y) => `${GIBS}${l}/${z}/${y}/${x}.${l.includes('Black') ? 'png' : 'jpeg'}`;
  const DAY = gibs('BlueMarble_ShadedRelief_Bathymetry/default/default/500m');
  const TERRAIN = gibs('ASTER_GDEM_Color_Shaded_Relief/default/default/31.25m');
  const NIGHT = gibs('VIIRS_Black_Marble/default/2016-01-01/500m');
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
  const esri = (l) => (z, x, y) => `${ESRI}${l}/MapServer/tile/${z}/${y}/${x}`;
  const NAMES = esri('Reference/World_Boundaries_and_Places'), ROADS = esri('Reference/World_Transportation');
  const OSM = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;   // the flat map's tiles
  // the online styles: the whole-world picture (base), the sharper patch for the part in view (det:
  // its last level, from how many pixels a degree it starts, sized by device pixels or not), the
  // names and roads over them, how much they are muted for the dark page, how dark by night, how close
  const STYLES = {
    web: { base: { eq: true, tile: DAY }, det: { tile: esri('World_Imagery'), max: 16, from: 13, dpr: true }, names: NAMES, roads: ROADS,
      tone: 0.8, nk: 0.2, minD: 1.0006, credit: 'Imagery: Esri World Imagery, NASA GIBS (Blue Marble, Black Marble) · names, borders, roads: Esri' },
    terrain: { base: { eq: true, tile: TERRAIN }, det: { eq: true, tile: TERRAIN, max: 11, from: 13, dpr: true }, names: NAMES, roads: ROADS,
      tone: 0.7, nk: 0.2, minD: 1.006, credit: 'Relief: NASA GIBS (ASTER GDEM, Black Marble) · names, borders, roads: Esri' },
    // Streets: the flat map's OpenStreetMap tiles at the levels Leaflet would pick (CSS pixels,
    // always in view), darkened by the flat map's own filter, so the detail comes as it does there
    map: { base: { tile: OSM, z: 2, fill: '#aad3df' }, det: { tile: OSM, max: 18, from: 0 }, flt: true,
      tone: 1, nk: 0.5, minD: 1.0006, credit: 'Map: © OpenStreetMap contributors · night lights: NASA GIBS Black Marble' },
  };
  const online = () => src in STYLES;
  const tileDeg = (z) => z >= 3 ? 36 / 2 ** (z - 3) : [288, 144, 72][z];
  const tileCols = (z) => Math.ceil(360 / tileDeg(z)), tileRows = (z) => Math.ceil(180 / tileDeg(z));
  const mercY = (lat) => 0.5 - Math.log(Math.tan(Math.PI / 4 + Math.max(-85.05, Math.min(85.05, lat)) * RAD / 2)) / (2 * Math.PI);
  const web = { started: false, base: {}, nightB: null, det: { cur: null, want: '', gen: 0 }, ovl: { cur: null, want: '', gen: 0 } };
  const baseFailed = (b) => b.err >= 10 && !b.ok;
  function img(url) {
    return new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error(url)); i.src = url; });
  }
  // a whole-world picture from one level's tiles, uploaded as they come (at most every 0.4 s):
  // lat/lon (W × W/2) or Web Mercator (2^z tiles of 256 px a side)
  function world(sp, z, W, day) {
    const rows = sp.eq ? tileRows(z) : 2 ** z, cols = sp.eq ? tileCols(z) : 2 ** z, k = sp.eq ? W / 360 * tileDeg(z) : 256;
    const b = { tex: gl.createTexture(), ok: 0, err: 0, n: rows * cols, ready: false };
    const c = document.createElement('canvas'); c.width = sp.eq ? W : cols * 256; c.height = sp.eq ? W / 2 : rows * 256;
    const g = c.getContext('2d');
    if (day && sp.eq) g.drawImage(P.offCanvas, 0, 0, c.width, c.height); else { g.fillStyle = day ? sp.fill || '#232427' : '#000'; g.fillRect(0, 0, c.width, c.height); }
    let due = 0, timer = 0;
    const flush = () => { timer = 0; upload(b.tex, c, true); b.ready = true; dirty(); };
    const later = () => { if (!timer) timer = setTimeout(flush, Math.max(0, due - performance.now())); due = performance.now() + 400; };
    const jobs = [];
    for (let r = 0; r < rows; r++) for (let col = 0; col < cols; col++) {
      jobs.push(img(sp.tile(z, col, r)).then((i) => { g.drawImage(i, col * k, r * k, k, k); b.ok++; later(); att(); }, () => { b.err++; att(); }));
    }
    Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } att(); });
    return b;
  }
  // a style's whole-world picture, loaded the first time it is shown
  const baseOf = (st) => web.base[st] || (web.base[st] = world(STYLES[st].base, STYLES[st].base.z || 3, 4096, true));
  function startWeb() {
    if (!gl || !online()) return;
    baseOf(src);
    if (web.started) return;
    web.started = true;
    P.dtex = gl.createTexture(); P.otex = gl.createTexture();
    web.nightB = world({ eq: true, tile: NIGHT }, 2, 2048, false);
    att();
  }
  // the tiles under the view at the level its zoom needs (scale: device pixels or CSS pixels, so the
  // map's lettering keeps its size): up to 6 × 6 lat/lon tiles or 8 × 8 Mercator ones; null below `from`
  function want(merc, scale, max, from) {
    const pxDeg = M.pxu * scale * RAD;
    if (pxDeg < from) return null;
    const w = cv.clientWidth * scale, h = cv.clientHeight * scale, cap = Math.acos(1 / cam.d) / RAD;
    const extLat = Math.min(h / 2 / pxDeg, cap) * 1.2, extLon = Math.min(180, Math.min(w / 2 / pxDeg, cap) * 1.2 / Math.max(0.15, Math.cos(cam.lat * RAD)));
    let z, x0, x1, y0, y1, n, b;
    if (!merc) {
      z = 4;
      while (z < max && 512 / tileDeg(z) < pxDeg * 0.85) z++;
      let d;
      for (;; z--) {
        d = tileDeg(z);
        x0 = Math.floor((cam.lon - extLon + 180) / d); x1 = Math.floor((cam.lon + extLon + 180) / d);
        y0 = Math.max(0, Math.floor((90 - cam.lat - extLat) / d)); y1 = Math.min(tileRows(z) - 1, Math.floor((90 - cam.lat + extLat) / d));
        if ((x1 - x0 < 6 && y1 - y0 < 6) || z === 4) break;
      }
      if (x1 - x0 > 5) { const m = Math.floor((cam.lon + 180) / d); x0 = m - 2; x1 = m + 3; }
      if (y1 - y0 > 5) { const m = Math.floor((90 - cam.lat) / d); y0 = Math.max(0, m - 2); y1 = Math.min(tileRows(z) - 1, y0 + 5); }
      n = tileCols(z); if (x0 < 0) { x0 += n; x1 += n; }
      b = [x0 * d / 360, y0 * d / 180, (x1 + 1) * d / 360, (y1 + 1) * d / 180];
      return { z, x0, x1, y0, y1, n, px: 512, b };
    }
    // Mercator: a degree of longitude is cos(lat) of a degree on the ground
    const cl = Math.max(0.05, Math.cos(Math.min(85, Math.abs(cam.lat)) * RAD));
    z = 1;
    while (z < max && 256 * 2 ** z / 360 < pxDeg * cl * 0.85) z++;
    for (;; z--) {
      n = 2 ** z;
      x0 = Math.floor((cam.lon - extLon + 180) / 360 * n); x1 = Math.floor((cam.lon + extLon + 180) / 360 * n);
      y0 = Math.max(0, Math.floor(mercY(cam.lat + extLat) * n)); y1 = Math.min(n - 1, Math.floor(mercY(cam.lat - extLat) * n));
      if ((x1 - x0 < 8 && y1 - y0 < 8) || z === 1) break;
    }
    if (x1 - x0 + 1 >= n) { x0 = 0; x1 = n - 1; } else if (x1 - x0 > 7) { const m = Math.floor((cam.lon + 180) / 360 * n); x0 = m - 3; x1 = m + 4; }
    if (y1 - y0 > 7) { const m = Math.floor(mercY(cam.lat) * n); y0 = Math.max(0, m - 3); y1 = Math.min(n - 1, y0 + 7); }
    if (x0 < 0) { x0 += n; x1 += n; }
    return { z, x0, x1, y0, y1, n, px: 256, b: [x0 / n, y0 / n, (x1 + 1) / n, (y1 + 1) / n] };
  }
  // a patch's tiles into one picture, shown as they come (at most every 0.3 s); the old patch stays
  // until the first is in; a tile is its layers drawn in order ([url, opacity] each)
  function loadPatch(slot, tex, key, g, layersOf) {
    if ((slot.cur && slot.cur.key === key) || slot.want === key) return;
    const gen = ++slot.gen; slot.want = key;
    const nc = g.x1 - g.x0 + 1, nr = g.y1 - g.y0 + 1;
    const c = document.createElement('canvas'); c.width = nc * g.px; c.height = nr * g.px;
    const cx = c.getContext('2d');
    let timer = 0;
    const flush = () => { timer = 0; if (gen !== slot.gen) return; upload(tex, c, false, true); slot.cur = { key, b: g.b }; dirty(); };
    const jobs = [];
    for (let y = g.y0; y <= g.y1; y++) for (let x = g.x0; x <= g.x1; x++) {
      const ls = layersOf(x % g.n, y, g.z);
      jobs.push(Promise.all(ls.map(([u]) => img(u).catch(() => null))).then((ims) => {
        if (gen !== slot.gen) return;
        ims.forEach((i, k) => { if (i) { cx.globalAlpha = ls[k][1]; cx.drawImage(i, (x - g.x0) * g.px, (y - g.y0) * g.px, g.px, g.px); } });
        if (!timer) timer = setTimeout(flush, 300);
      }));
    }
    Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } });
  }
  const dropPatch = (slot) => { if (slot.cur || slot.want) { slot.cur = null; slot.want = ''; slot.gen++; dirty(); } };
  // the patches for the view: the style's sharper imagery or map, and the names, borders and roads
  function updateDetail() {
    const base = online() && web.base[src];
    if (!base || !base.ready || !M || mode !== 'globe') return;
    const st = STYLES[src], dpr = window.devicePixelRatio || 1, d = st.det;
    const gd = want(!d.eq, d.dpr ? dpr : 1, d.max, d.from);
    if (!gd) dropPatch(web.det);
    else loadPatch(web.det, P.dtex, `${src}/${gd.z}/${gd.x0}/${gd.x1}/${gd.y0}/${gd.y1}`, gd, (x, y, z) => [[d.tile(z, x, y), 1]]);
    const ov = [layers.roads && st.roads && [st.roads, 0.6], layers.names && st.names && [st.names, 1]].filter(Boolean);
    const go = ov.length ? want(true, 1, 16, 0) : null;
    if (!go) dropPatch(web.ovl);
    else loadPatch(web.ovl, P.otex, `${src}/${ov.length}${layers.names ? 'n' : ''}/${go.z}/${go.x0}/${go.x1}/${go.y0}/${go.y1}`, go, (x, y, z) => ov.map(([f, a]) => [f(z, x, y), a]));
  }
  let detT = 0;
  const detailSoon = () => { clearTimeout(detT); detT = setTimeout(() => { updateDetail(); updateGrid(); }, 450); };
  // ── the Maidenhead grid, drawn here (offline too): fields (20° × 10°), squares (2° × 1°) and
  // subsquares (5′ × 2.5′) as the zoom allows, each labelled where its name fits, painted on the
  // ground as a Web Mercator patch for the part in view (its lettering a steady size on screen)
  const MHU = 'ABCDEFGHIJKLMNOPQR', MHL = 'abcdefghijklmnopqrstuvwx';
  function locator(lat, lon, n) {
    const x = lon + 180, y = lat + 90;
    let s = MHU[Math.floor(x / 20)] + MHU[Math.floor(y / 10)];
    if (n > 2) s += Math.floor(x % 20 / 2) + '' + Math.floor(y % 10);
    if (n > 4) s += MHL[Math.floor(x % 2 * 12)] + MHL[Math.floor(y % 1 * 24)];
    return s;
  }
  const GRID = [{ dx: 20, dy: 10, n: 2, lw: 1.3, a: 0.5, fs: 13, min: 0 }, { dx: 2, dy: 1, n: 4, lw: 0.9, a: 0.3, fs: 11, min: 30 }, { dx: 1 / 12, dy: 1 / 24, n: 6, lw: 0.8, a: 0.28, fs: 10, min: 30 }];
  let grid = null;
  function updateGrid() {
    if (!gl || mode !== 'globe') return;
    if (!layers.grid) { if (grid) { grid = null; dirty(); } return; }
    if (!M) { detailSoon(); return; }
    const dpr = window.devicePixelRatio || 1, pxDeg = M.pxu * RAD, w = cv.clientWidth, h = cv.clientHeight;
    const cap = Math.acos(1 / cam.d) / RAD, clat = Math.max(-85, Math.min(85, cam.lat)), cphi = Math.cos(clat * RAD);
    const clon = ((cam.lon + 180) % 360 + 360) % 360 - 180;
    const extLat = Math.min(h / 2 / pxDeg, cap) * 1.25, extLon = Math.min(180, Math.min(w / 2 / pxDeg, cap) * 1.25 / Math.max(0.15, cphi));
    const lonA = clon - extLon, lonB = clon + extLon, latT = Math.min(85, clat + extLat), latB = Math.max(-85, clat - extLat);
    let u0 = (lonA + 180) / 360, u1 = (lonB + 180) / 360;
    const v0 = mercY(latT), v1 = mercY(latB);
    const s = Math.min(360 * pxDeg * cphi * dpr, 4096 / (u1 - u0), 4096 / (v1 - v0));
    const c = document.createElement('canvas'); c.width = Math.ceil((u1 - u0) * s); c.height = Math.ceil((v1 - v0) * s);
    const g = c.getContext('2d');
    const X = (lon) => ((lon + 180) / 360 - u0) * s, Y = (lat) => (mercY(lat) - v0) * s;
    const cpx = (lat) => s / (360 * Math.max(0.05, Math.cos(lat * RAD)) * pxDeg);   // canvas pixels a CSS pixel, at that latitude
    // the lines: every level whose cells are wide enough on screen (min px)
    for (const L of GRID) {
      const k0 = Math.ceil((lonA + 180) / L.dx), k1 = Math.floor((lonB + 180) / L.dx), j0 = Math.ceil((latB + 90) / L.dy), j1 = Math.floor((latT + 90) / L.dy);
      if (L.dx * pxDeg * cphi < L.min || k1 - k0 > 900 || j1 - j0 > 900) break;
      g.strokeStyle = `rgba(251, 191, 36, ${L.a})`; g.lineWidth = L.lw * cpx(clat);
      g.beginPath();
      for (let k = k0; k <= k1; k++) { const x = X(k * L.dx - 180); g.moveTo(x, 0); g.lineTo(x, c.height); }
      for (let j = j0; j <= j1; j++) { const y = Y(j * L.dy - 90); g.moveTo(0, y); g.lineTo(c.width, y); }
      g.stroke();
    }
    // the names: the finest level whose names fit in its cells
    const fit = GRID.filter((L) => L.n * 7.2 + 8 <= L.dx * pxDeg * cphi * 0.9 && L.fs + 4 <= L.dy * pxDeg * 0.9).pop();
    if (fit) {
      const i0 = Math.floor((lonA + 180) / fit.dx), i1 = Math.floor((lonB + 180) / fit.dx), j0 = Math.floor((latB + 90) / fit.dy), j1 = Math.floor((latT + 90) / fit.dy);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) <= 2500) {
        g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
        for (let j = j0; j <= j1; j++) {
          const lat = (j + 0.5) * fit.dy - 90;
          if (lat > 85 || lat < -85) continue;
          const q = cpx(lat), y = Y(lat);
          g.font = `600 ${(fit.fs * q).toFixed(1)}px "JetBrains Mono", ui-monospace, monospace`;
          g.lineWidth = 3 * q; g.strokeStyle = 'rgba(7, 9, 15, 0.75)'; g.fillStyle = 'rgba(253, 224, 140, 0.85)';
          for (let i = i0; i <= i1; i++) {
            const lon = (i + 0.5) * fit.dx - 180, name = locator(lat, ((lon + 540) % 360) - 180, fit.n), x = X(lon);
            g.strokeText(name, x, y); g.fillText(name, x, y);
          }
        }
      }
    }
    if (u0 < 0) { u0 += 1; u1 += 1; }
    upload(P.gtex, c, false, true);
    grid = { b: [u0, v0, u1, v1] };
    dirty();
  }
  function att() {
    const a = $g('g-att');
    if (!a) return;
    const b = online() && web.base[src];
    a.hidden = !online() || mode !== 'globe';
    if (!b) return;
    const failed = baseFailed(b);
    const loading = !failed && b.ok + b.err < b.n ? ` · loading ${b.ok + b.err}/${b.n}` : '';
    a.innerHTML = failed ? 'The online map did not load (no internet?): the offline outline instead.' : STYLES[src].credit + loading;
    a.classList.toggle('bad', failed);
  }

  // ── the camera: the point under the centre, the distance; drag with inertia, wheel to zoom ──
  const cam = { lat: 0, lon: 0, d: 3.2, ...UI.get('g_cam', {}) }, goal = { ...cam };
  let vel = [0, 0], M = null;
  const FOV = 0.62;
  function matrices(w, h) {
    const e = xyz(cam.lat, cam.lon).map((x) => x * cam.d), z = norm(e);
    const x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    const v = [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1];
    const f = 1 / Math.tan(FOV / 2), asp = w / h, nr = Math.min(0.05, (cam.d - 1) * 0.3), fr = 20;
    const p = [f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (fr + nr) / (nr - fr), -1, 0, 0, 2 * fr * nr / (nr - fr), 0];
    const m = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += p[k * 4 + r] * v[c * 4 + k]; m[c * 4 + r] = s; }
    return { mvp: m, eye: e, f, rpx: Math.tan(Math.asin(1 / cam.d)) * f * h / 2, pxu: f * h / 2 / (cam.d - 1) };
  }
  function project(v, w, h) {
    const m = M.mvp, X = m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12], Y = m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13], Wc = m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15];
    return [(X / Wc * 0.5 + 0.5) * w, (0.5 - Y / Wc * 0.5) * h];
  }
  // how far over the ground the dots and rings sit: enough to clear the mesh from afar, almost on
  // the ground close up (lifted, they would drift off their place as the view comes down)
  const liftNow = () => 1 + Math.min(3e-4, Math.max(2e-5, (cam.d - 1) * 0.01));
  const facing = (v) => dot(v, M.eye) > 1.0;                // on the near side: over the horizon (|v| about 1)
  function easeTo(lat, lon, d) {
    let dl = lon - goal.lon; while (dl > 180) dl -= 360; while (dl < -180) dl += 360;
    goal.lat = Math.max(-80, Math.min(80, lat)); goal.lon = goal.lon + dl; if (d) goal.d = d;
    vel = [0, 0]; dirty();
  }
  const minD = () => online() ? STYLES[src].minD : 1.35;   // as close as the style's tiles stay sharp
  let drag = null;
  cv.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false, t: performance.now() }; vel = [0, 0]; cv.setPointerCapture(e.pointerId); });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) { hover(e); return; }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y, k = 0.25 * (cam.d - 1) / 2.2;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    drag.x = e.clientX; drag.y = e.clientY;
    goal.lon -= dx * k; goal.lat = Math.max(-80, Math.min(80, goal.lat + dy * k));
    cam.lon = goal.lon; cam.lat = goal.lat;
    const now = performance.now(), dt = Math.max(1, now - drag.t); drag.t = now;
    vel = [-dx * k / dt * 16, dy * k / dt * 16];
    dirty();
  });
  cv.addEventListener('pointerup', (e) => {
    const d = drag; drag = null;
    if (d && !d.moved) { const it = pickDot(e); if (it) { selectCall(it.call, true); } }
    UI.set('g_cam', { lat: goal.lat, lon: goal.lon, d: goal.d });
  });
  // the point of the globe under a pixel of the canvas for a camera (lat, lon, d), or null off the globe
  function under(sx, sy, k) {
    const w = cv.clientWidth, h = cv.clientHeight, e = xyz(k.lat, k.lon).map((v) => v * k.d), z = norm(e);
    const x = norm(cross([0, 1, 0], z)), y = cross(z, x), f = 1 / Math.tan(FOV / 2);
    const X = (sx / w * 2 - 1) * (w / h) / f, Y = (1 - sy / h * 2) / f;
    const d = norm([0, 1, 2].map((i) => x[i] * X + y[i] * Y - z[i]));
    const b = dot(e, d), c = dot(e, e) - 1, disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    return t > 0 ? ll(e.map((v, i) => v + d[i] * t)) : null;
  }
  // the wheel: the height over the ground grows or shrinks by a steady step, so the last steps
  // down are as gentle as the first; the point under the cursor stays under it
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    const h0 = goal.d - 1, h1 = Math.max(minD() - 1, Math.min(6, h0 * Math.pow(1.0016, dy)));
    if (Math.abs(h1 - h0) < 1e-9) return;
    // the point under the cursor in the view we are heading to stays under it: a first guess (near
    // the ground the view scales with the height), then corrected by casting the cursor's ray again
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, p = under(sx, sy, goal);
    const next = { lat: goal.lat, lon: goal.lon, d: 1 + h1 };
    if (p) {
      const a = xyz(goal.lat, goal.lon), b = xyz(p[0], p[1]), ang = Math.acos(Math.max(-1, Math.min(1, dot(a, b))));
      if (ang > 1e-9 && ang < Math.PI / 2) { const c = ll(slerp(a, b, Math.max(-1, 1 - h1 / h0), ang)); next.lat = c[0]; next.lon = goal.lon + (((c[1] - goal.lon) % 360) + 540) % 360 - 180; }
      for (let i = 0; i < 4; i++) {
        const q = under(sx, sy, next);
        if (!q) break;
        let dl = p[1] - q[1]; while (dl > 180) dl -= 360; while (dl < -180) dl += 360;
        next.lat += p[0] - q[0]; next.lon += dl;
        if (Math.abs(p[0] - q[0]) + Math.abs(dl) < 1e-9) break;
      }
      if (Math.abs(next.lat) <= 80) { goal.lat = next.lat; goal.lon = next.lon; }
    }
    goal.d = 1 + h1; vel = [0, 0];
    UI.set('g_cam', { lat: goal.lat, lon: goal.lon, d: goal.d });
    dirty();
  }, { passive: false });
  cv.addEventListener('pointerleave', () => { const t = $g('tip'); if (t) t.style.display = 'none'; });

  // ── drawing ──
  let queued = false, lastT = 0, items = [], listDirty = true;
  function dirty() { if (mode === 'map') { req2(); return; } if (!queued && mode === 'globe') { queued = true; requestAnimationFrame(frame); } }
  document.addEventListener('callcolor', dirty);   // a call's grid learned: its colour on the canvas
  function frame(t) {
    queued = false;
    if (mode !== 'globe' || document.hidden || !gl) return;
    const dt = Math.min(0.05, (t - lastT) / 1000 || 0.016); lastT = t;
    let moving = false;
    if (!drag && (Math.abs(vel[0]) + Math.abs(vel[1]) > 0.002)) { goal.lon += vel[0]; goal.lat = Math.max(-80, Math.min(80, goal.lat + vel[1])); vel = vel.map((v) => v * Math.pow(0.05, dt)); moving = true; }
    const k = 1 - Math.exp(-dt / 0.13);
    for (const key of ['lat', 'lon', 'd']) { const d = goal[key] - cam[key]; if (Math.abs(d) > 1e-4) { cam[key] += d * k; moving = true; } else cam[key] = goal[key]; }
    const anim = draw(t);
    if (moving) detailSoon();
    if (moving || anim) dirty();
  }
  const hexRgb = (c) => {
    if (!c || c[0] !== '#') return [0.38, 0.65, 0.98];
    const h = c.length === 4 ? [...c.slice(1)].map((x) => x + x).join('') : c.slice(1);
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  };
  const qColor = (q) => q.mine ? '#60a5fa' : q.src ? srcColor(q.src) : modeHue(q.mode);
  function draw(t) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return false;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    M = matrices(w, h);
    gl.viewport(0, 0, cv.width, cv.height);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
    gl.useProgram(P.bg.p); gl.uniform2f(P.bg.u.c, cv.width / 2, cv.height / 2); gl.uniform1f(P.bg.u.r, M.rpx * dpr);
    gl.bindVertexArray(P.bgv.v); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    const s = sunLL(new Date());
    gl.useProgram(P.globe.p);
    gl.uniformMatrix4fv(P.globe.u.mvp, false, M.mvp); gl.uniform3fv(P.globe.u.sun, xyz(s[0], s[1])); gl.uniform3fv(P.globe.u.eye, M.eye);
    gl.uniform1f(P.globe.u.night, layers.night ? 1 : 0);
    const st = online() ? STYLES[src] : null, base = st && web.base[src], on = !!base && base.ready && !baseFailed(base), nightOn = on && web.nightB && web.nightB.ready;
    const cur = (slot) => on && slot.cur && slot.cur.key.startsWith(src + '/') ? slot.cur : null, det = cur(web.det), ovl = cur(web.ovl);
    gl.uniform1f(P.globe.u.web, on ? st.tone : 0); gl.uniform1f(P.globe.u.nk, on ? st.nk : 0.36);
    const zf = Math.max(0, Math.min(1, (M.pxu * RAD - 30) / 120));   // zoomed in to a region: the night lighter, its lights gone (they are 500 m pixels)
    gl.uniform2f(P.globe.u.lights, nightOn ? 1 - zf : 0, zf);
    gl.uniform3f(P.globe.u.pj, on && !st.base.eq ? 1 : 0, on && !st.det.eq ? 1 : 0, 1);
    const gr = layers.grid && grid;
    gl.uniform3f(P.globe.u.on, det ? 1 : 0, ovl ? 1 : 0, gr ? 1 : 0); gl.uniform1f(P.globe.u.flt, on && st.flt ? 1 : 0);
    if (det) gl.uniform4fv(P.globe.u.detB, det.b);
    if (ovl) gl.uniform4fv(P.globe.u.ovB, ovl.b);
    if (gr) gl.uniform4fv(P.globe.u.gB, grid.b);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, on ? base.tex : P.tex); gl.uniform1i(P.globe.u.tex, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, nightOn ? web.nightB.tex : P.blank); gl.uniform1i(P.globe.u.ntex, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, det ? P.dtex : P.blank); gl.uniform1i(P.globe.u.dtex, 2);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, ovl ? P.otex : P.blank); gl.uniform1i(P.globe.u.otex, 3);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, gr ? P.gtex : P.blank); gl.uniform1i(P.globe.u.gtex, 4);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(P.sph.v); gl.drawElements(gl.TRIANGLES, P.sphN, gl.UNSIGNED_SHORT, 0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false);
    const rc = ringCentre();
    if (layers.rings && rc) rings(rc);
    const anim = layers.lines ? lines(t) : false;
    dots();
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
    labels(w, h);
    if (listDirty) renderList();
    return anim;
  }
  function ringCentre() { const pl = ctSel && placeOf(ctSel); return pl ? pl.p : home; }
  function rings(c) {
    const a = c[0] * RAD, b = c[1] * RAD, v = [], lr = liftNow() - 1e-5;
    for (const km of [1000, 5000, 10000]) {
      const d = km / 6371;
      for (let i = 0; i < 120; i++) for (const j of [i, i + 1]) {
        const br = j / 120 * 2 * Math.PI, la = Math.asin(Math.sin(a) * Math.cos(d) + Math.cos(a) * Math.sin(d) * Math.cos(br));
        const lo = b + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(a), Math.cos(d) - Math.sin(a) * Math.sin(la));
        v.push(...xyz(la / RAD, lo / RAD).map((x) => x * lr));
      }
    }
    gl.useProgram(P.flat.p); gl.uniformMatrix4fv(P.flat.u.mvp, false, M.mvp); gl.uniform4f(P.flat.u.c, 0.24, 0.33, 0.48, 1);
    gl.bindVertexArray(P.fv.v); gl.bindBuffer(gl.ARRAY_BUFFER, P.fv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.LINES, 0, v.length / 3);
  }
  function geoOf(q) {
    if (q.geo) return q.geo;
    const A = placeOf(q.a), B = placeOf(q.b);
    if (!A || !B) return null;
    const va = xyz(...A.p), vb = xyz(...B.p), ang = Math.acos(Math.max(-1, Math.min(1, dot(va, vb))));
    const n = Math.max(8, Math.ceil(ang / RAD / 2)), lift = 0.012 + 0.2 * ang / Math.PI, pts = [];
    for (let i = 0; i <= n; i++) { const t = i / n, p = slerp(va, vb, t, ang), r = 1 + 0.00003 + lift * Math.sin(Math.PI * t); pts.push(p.map((x) => x * r)); }
    const data = new Float32Array((n + 1) * 2 * 8);
    for (let i = 0, o = 0; i <= n; i++) {
      const p = pts[i], q2 = i < n ? pts[i + 1] : pts[i].map((x, k) => 2 * x - pts[i - 1][k]);
      for (const sd of [-1, 1]) { data.set([...p, ...q2, i / n, sd], o); o += 8; }
    }
    q.geo = { A, B, data, n, mid: ll(slerp(va, vb, 0.5, ang)), ang };
    return q.geo;
  }
  function lines(t) {
    const now = performance.now(), sec = Date.now() / 1000;
    let anim = false;
    gl.useProgram(P.line.p);
    gl.uniformMatrix4fv(P.line.u.mvp, false, M.mvp); gl.uniform2f(P.line.u.vp, cv.width / 2, cv.height / 2);
    gl.bindVertexArray(P.lv.v); gl.bindBuffer(gl.ARRAY_BUFFER, P.lv.b);
    for (const q of shownQ()) {
      const gq = geoOf(q);
      if (!gq) continue;
      const age = sec - q.last, fade = ofSel(q) ? Math.max(0.6, q.done ? 1 - Math.max(0, age - 600) / 300 : 1)
        : q.done ? Math.max(0, 1 - Math.max(0, age - 600) / 300) : 1;
      if (fade <= 0) continue;
      gl.bufferData(gl.ARRAY_BUFFER, gq.data, gl.DYNAMIC_DRAW);
      gl.uniform3fv(P.line.u.col, hexRgb(qColor(q)));
      gl.uniform1f(P.line.u.alpha, (q.done ? 0.45 : 0.8) * fade);
      gl.uniform1f(P.line.u.wpx, (q.done ? 2.6 : 4.2) * (window.devicePixelRatio || 1));
      // a new QSO: the line grows from the caller in 1.6 s (eased), then the far end flashes for 0.7 s
      const ga = q.born ? now - q.born : 1e9;
      if (ga < 2300) { const u = Math.min(1, ga / 1600); gl.uniform3f(P.line.u.grow, ga < 1600 ? 1 - Math.pow(1 - u, 3) : 1.01, q.bornDir, ga < 1600 ? 0 : Math.max(0, 1 - (ga - 1600) / 700)); anim = true; }
      else { gl.uniform3f(P.line.u.grow, 0, 0, 0); q.born = 0; }
      const pul = new Float32Array(24);
      q.pulses = q.pulses.filter((p) => now - p.t0 < 2600);
      q.pulses.slice(-6).forEach((p, i) => {
        const u = Math.max(0, Math.min(1.15, (now - p.t0) / 2000));
        pul.set([p.dir > 0 ? u : 1 - u, p.dir, u > 0 ? 1.3 * (1 - Math.max(0, u - 1) / 0.15) : 0, 0], i * 4);
      });
      if (q.pulses.length) anim = true;
      gl.uniform4fv(P.line.u.pul, pul);
      const live = !q.done && sec - q.last < 120;
      gl.uniform1f(P.line.u.drift, live ? (t / 4000) % 1 : -1);
      if (live) anim = true;
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, (gq.n + 1) * 2);
    }
    return anim;
  }
  function dots() {
    const now = Date.now() / 1000, v = [], lf = liftNow();
    items = [];
    const add = (call, pl, col, a) => {
      const p = xyz(...pl.p).map((x) => x * lf), rgb = hexRgb(col);
      v.push(...p, ...rgb, a, pl.me ? 2 : pl.exact ? 0 : 1);
      items.push({ call, p, pl });
    };
    for (const c of visibleContacts()) {
      const pl = placeOf(c.call);
      if (!pl) continue;
      const col = ctColor(c, now);
      add(c.call, pl, col.startsWith('#') ? col : '#60a5fa', c.call === ctSel ? 1 : 0.85);
    }
    for (const q of shownQ()) for (const call of [q.a, q.b]) if (!items.some((i) => i.call === call)) { const pl = placeOf(call); if (pl) add(call, pl, qColor(q), 0.9); }
    if (home) add(myCall() || 'home', { p: home, exact: true, me: true }, '#fde68a', 1);
    if (!v.length) return;
    gl.useProgram(P.dot.p); gl.uniformMatrix4fv(P.dot.u.mvp, false, M.mvp); gl.uniform1f(P.dot.u.s, 14 * (window.devicePixelRatio || 1));
    gl.bindVertexArray(P.dv.v); gl.bindBuffer(gl.ARRAY_BUFFER, P.dv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.POINTS, 0, v.length / 8);
  }
  // callsign labels in the shared call colours (callcolor.js), thinned where they crowd; the near side only
  const pool = new Map();
  function labels(w, h) {
    for (const el of pool.values()) el.dataset.seen = '';
    if (layers.labels) {
      const placed = [], qcalls = new Set(shownQ().flatMap((q) => [q.a, q.b]));
      const order = [...items].sort((a, b) => (b.call === ctSel) - (a.call === ctSel) || qcalls.has(b.call) - qcalls.has(a.call));
      for (const it of order) {
        if (!facing(it.p)) continue;
        const [x, y] = project(it.p, w, h);
        if (x < 0 || y < 0 || x > w || y > h || placed.some((b) => x - 4 < b[2] && x + 12 + it.call.length * 7 > b[0] && Math.abs(b[1] - y) < 15)) continue;
        placed.push([x - 4, y, x + 12 + it.call.length * 7]);
        let el = pool.get(it.call);
        if (!el) { el = document.createElement('div'); el.className = 'g-l'; el.innerHTML = it.pl.me ? `<b>${esc(it.call)}</b>` : callHtml(it.call); labBox.append(el); pool.set(it.call, el); }
        el.dataset.seen = '1';
        el.classList.toggle('sel', it.call === ctSel);
        el.style.transform = `translate(${(x + 9).toFixed(1)}px, ${(y - 8).toFixed(1)}px)`;
      }
    }
    for (const [k, el] of pool) if (!el.dataset.seen) { el.remove(); pool.delete(k); }
  }
  function pickDot(e) {
    if (!M) return null;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 12;
    for (const it of items) { if (!facing(it.p) || it.pl.me) continue; const [px, py] = project(it.p, r.width, r.height); const d = Math.hypot(px - x, py - y); if (d < bd) { bd = d; best = it; } }
    return best;
  }
  const hover = UI.frame((e) => {
    const it = pickDot(e), t = $g('tip');
    cv.style.cursor = it ? 'pointer' : 'grab';
    if (!t) return;
    const c = it && contacts.get(it.call);
    if (!c) { t.style.display = 'none'; return; }
    t.innerHTML = tipHtml(c) + (it.pl.exact ? '' : '<br><i>placed by its country</i>');
    t.style.display = 'block';
    t.style.left = `${Math.min(e.clientX + 14, innerWidth - t.offsetWidth - 8)}px`; t.style.top = `${e.clientY + 14}px`;
  });

  // ── the QSO list: click a row for its line (and the globe eases to it) ──
  const ago = (s) => s < 60 ? 'now' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h`;
  function renderList() {
    listDirty = false;
    prune();
    const now = Date.now() / 1000, list = [...qsos.values()].sort((a, b) => ofSel(b) - ofSel(a) || b.mine - a.mine || b.last - a.last).slice(0, 80);
    $g('g-qn').textContent = qsos.size ? `· ${qsos.size}` : '';
    for (const b of $g('g-qso').querySelectorAll('button[data-q]')) b.classList.toggle('on', (b.dataset.q === 'ours' && sel.auto && !sel.live) || (b.dataset.q === 'live' && sel.live));
    $g('g-ql').innerHTML = list.map((q) => {
      const on = shownQ().includes(q), pl = !!geoOf(q);
      return `<div class="g-qr${on ? ' on' : ''}${q.mine ? ' mine' : ''}${pl ? '' : ' far'}" data-k="${esc(q.key)}" style="--c:${qColor(q)}" title="${pl ? 'Click: its line' : 'No position for one of the calls yet'}">` +
        `<i></i><span class="cs">${callHtml(q.a)} <span class="x">⇄</span> ${callHtml(q.b)}</span><span class="st${q.done ? ' done' : ''}">${STEPS[q.step]}</span><span class="ag">${ago(now - q.last)}</span></div>`;
    }).join('') || '<div class="g-qe">No QSOs heard yet: every exchange the page decodes (ours and other stations\') shows here.</div>';
  }
  $g('g-ql').addEventListener('click', (e) => {
    const r = e.target.closest('.g-qr');
    if (!r) return;
    if (e.target.closest('.callk')) { selectCall(e.target.closest('.callk').dataset.call, true); return; }
    const k = r.dataset.k, q = qsos.get(k), on = shownQ().includes(q);
    if (on) { sel.on.delete(k); sel.off.add(k); } else { sel.on.add(k); sel.off.delete(k); }
    if (!on && q && mode === 'map') focus2d(q);
    else if (!on && q) { const gq = geoOf(q); if (gq) easeTo(gq.mid[0], gq.mid[1], Math.min(6, Math.max(2.2, 1.6 + gq.ang * 1.7))); }
    listDirty = true; dirty();
  });
  $g('g-qso').querySelector('.g-qh').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-q]');
    if (!b) return;
    if (b.dataset.q === 'ours') { sel.auto = true; sel.live = false; sel.on = new Set([...qsos.values()].filter((q) => q.mine).map((q) => q.key)); sel.off.clear(); }
    if (b.dataset.q === 'live') { sel.live = !sel.live; }
    if (b.dataset.q === 'none') { sel.auto = false; sel.live = false; sel.on.clear(); }
    UI.set('g_ours', sel.auto);
    listDirty = true; dirty();
  });
  setInterval(() => { listDirty = true; dirty(); }, 15000);   // ages, fades, the sun

  // ── the flat map (Map): the same QSO lines over it, glowing, a light per message, a new QSO's
  // line drawn from the caller, on a canvas over Leaflet or the offline outline; the QSO list beside ──
  const c2 = $g('g-2d'), g2 = c2.getContext('2d');
  let q2 = false, hooked = false;
  function req2() { if (!q2 && mode === 'map' && !document.hidden) { q2 = true; requestAnimationFrame((t) => { q2 = false; if (draw2d(t)) req2(); }); } }
  const onlineMap = () => mapState.src === 'online' && lmap && !onlineFailed && !$g('map-online').hidden;
  // this view's projection: [x, y] in the box for [lat, lon], and the longitude at its centre
  function proj2(W, H) {
    if (onlineMap()) {
      const b = lmap.getBounds();
      return { c: lmap.getCenter().lng, at: (la, lo) => { const p = lmap.latLngToContainerPoint([la, lo]); return [p.x, p.y]; }, bounds: { w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth() } };
    }
    if (!ov) return null;
    const s = ovScale(W);
    return { c: ov.lon, at: (la, lo) => [W / 2 + (lo - ov.lon) * s, H / 2 - (la - ov.lat) * s],
      bounds: { w: ov.lon - W / 2 / s, e: ov.lon + W / 2 / s, s: ov.lat - H / 2 / s, n: ov.lat + H / 2 / s } };
  }
  function path2(q) {                                         // the great circle, a → b, as [lat, lon] (longitudes unwrapped)
    const A = placeOf(q.a), B = placeOf(q.b);
    if (!A || !B) return null;
    const k = A.p.join() + B.p.join();
    if (!q.g2 || q.g2.k !== k) q.g2 = { k, pts: gcPoints(A.p, B.p, 48), A, B };
    return q.g2;
  }
  const along = (s, f) => { const x = Math.max(0, Math.min(1, f)) * (s.length - 1), i = Math.min(s.length - 2, Math.floor(x)), u = x - i; return [s[i][0] + (s[i + 1][0] - s[i][0]) * u, s[i][1] + (s[i + 1][1] - s[i][1]) * u]; };
  function glowDot(x, y, r, col, a) {
    const gr = g2.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(255, 255, 255, ${a})`); gr.addColorStop(0.25, col); gr.addColorStop(1, 'rgba(0, 0, 0, 0)');
    g2.globalAlpha = Math.min(1, a); g2.fillStyle = gr; g2.beginPath(); g2.arc(x, y, r, 0, 2 * Math.PI); g2.fill(); g2.globalAlpha = 1;
  }
  // the Maidenhead grid on the flat map (Leaflet's Mercator or the outline's lat/lon: lines of a
  // longitude stay upright, of a latitude level, in both), the levels and names as on the globe
  function grid2d(pj, W, H) {
    const bd = pj.bounds, X = (lon) => pj.at(0, lon)[0], Y = (lat) => pj.at(lat, pj.c)[1];
    const wpx = (L, lat) => X(L.dx) - X(0), hpx = (L, lat) => Math.abs(Y(Math.max(-89, lat - L.dy / 2)) - Y(Math.min(89, lat + L.dy / 2)));
    const ink = DARK ? [251, 191, 36] : [194, 65, 12], clat = (bd.s + bd.n) / 2;
    g2.lineWidth = 1;
    for (const L of GRID) {
      const k0 = Math.ceil((bd.w + 180) / L.dx), k1 = Math.floor((bd.e + 180) / L.dx), j0 = Math.ceil((Math.max(-90, bd.s) + 90) / L.dy), j1 = Math.floor((Math.min(90, bd.n) + 90) / L.dy);
      if (wpx(L, clat) < L.min || k1 - k0 > 900 || j1 - j0 > 900) break;
      g2.strokeStyle = `rgba(${ink}, ${L.a + (DARK ? 0 : 0.15)})`; g2.lineWidth = L.lw;
      g2.beginPath();
      for (let k = k0; k <= k1; k++) { const x = Math.round(X(k * L.dx - 180)) + 0.5; g2.moveTo(x, 0); g2.lineTo(x, H); }
      for (let j = j0; j <= j1; j++) { const y = Math.round(Y(j * L.dy - 90)) + 0.5; g2.moveTo(0, y); g2.lineTo(W, y); }
      g2.stroke();
    }
    const fit = GRID.filter((L) => L.n * 7.2 + 8 <= wpx(L, clat) * 0.9 && L.fs + 4 <= hpx(L, clat) * 0.9).pop();
    if (!fit) return;
    const i0 = Math.floor((bd.w + 180) / fit.dx), i1 = Math.floor((bd.e + 180) / fit.dx), j0 = Math.floor((Math.max(-85, bd.s) + 90) / fit.dy), j1 = Math.floor((Math.min(85, bd.n) + 90) / fit.dy);
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 2500) return;
    g2.font = `600 ${fit.fs}px "JetBrains Mono", ui-monospace, monospace`; g2.textAlign = 'center'; g2.textBaseline = 'middle'; g2.lineJoin = 'round';
    g2.lineWidth = 3; g2.strokeStyle = DARK ? 'rgba(7, 9, 15, 0.75)' : 'rgba(255, 255, 255, 0.85)'; g2.fillStyle = DARK ? 'rgba(253, 224, 140, 0.9)' : 'rgba(154, 52, 18, 0.95)';
    for (let j = j0; j <= j1; j++) {
      const lat = (j + 0.5) * fit.dy - 90, y = Y(lat);
      if (y < -10 || y > H + 10 || fit.fs + 4 > hpx(fit, lat) * 0.9) continue;
      for (let i = i0; i <= i1; i++) {
        const lon = (i + 0.5) * fit.dx - 180, x = X(lon), name = locator(lat, ((lon + 540) % 360) - 180, fit.n);
        g2.strokeText(name, x, y); g2.fillText(name, x, y);
      }
    }
    g2.textAlign = 'start'; g2.textBaseline = 'alphabetic';
  }
  function draw2d(t) {
    if (mode !== 'map') return false;
    if (!hooked && lmap) {                                    // Leaflet up: follow its moves; its zoom buttons out of the list's way
      hooked = true;
      lmap.on('move zoom zoomend moveend resize viewreset', req2);
      if (lmap.zoomControl) lmap.zoomControl.setPosition('topright');
    }
    if (listDirty) renderList();
    const dpr = window.devicePixelRatio || 1, W = box.clientWidth, H = box.clientHeight;
    if (!W || !H) return false;
    if (c2.width !== Math.round(W * dpr) || c2.height !== Math.round(H * dpr)) { c2.width = Math.round(W * dpr); c2.height = Math.round(H * dpr); }
    g2.setTransform(dpr, 0, 0, dpr, 0, 0); g2.clearRect(0, 0, W, H);
    const pj = proj2(W, H);
    if (!pj) return false;
    const now = performance.now(), sec = Date.now() / 1000, onMap = new Set(mapItems().map((it) => it.c.call)), named = new Map();
    let anim = false;
    if (layers.grid) grid2d(pj, W, H);
    g2.lineCap = 'round'; g2.lineJoin = 'round';
    for (const q of shownQ()) {
      const gq = path2(q);
      if (!gq) continue;
      const age = sec - q.last, fade = ofSel(q) ? Math.max(0.6, q.done ? 1 - Math.max(0, age - 600) / 300 : 1)
        : q.done ? Math.max(0, 1 - Math.max(0, age - 600) / 300) : 1;
      if (fade <= 0) continue;
      const sh = Math.round((pj.c - gq.pts[gq.pts.length >> 1][1]) / 360) * 360;   // the copy nearest the view's centre
      const ab = gq.pts.map(([la, lo]) => pj.at(la, lo + sh));   // a → b on screen
      let s = ab;
      const col = qColor(q), live = !q.done && age < 120;
      // a new QSO: drawn up to its head, from the caller, then the far end flashes
      const ga = q.born ? now - q.born : 1e9;
      let head = 1, land = 0;
      if (ga < 2300) { const u = Math.min(1, ga / 1600); head = 1 - Math.pow(1 - u, 3); land = ga < 1600 ? 0 : 1 - (ga - 1600) / 700; anim = true; } else q.born = 0;
      const fw = q.bornDir < 0 && ga < 2300 ? s.slice().reverse() : s;
      if (head < 1) { const n = Math.max(2, Math.ceil(head * (fw.length - 1)) + 1); s = fw.slice(0, n - 1).concat([along(fw, head)]); } else s = fw;
      g2.globalCompositeOperation = 'lighter';
      g2.strokeStyle = col;
      for (const [w, a] of [[9, 0.07], [4.5, 0.16], [q.done ? 1.4 : 2, q.done ? 0.5 : 0.85]]) {
        g2.globalAlpha = a * fade; g2.lineWidth = w; g2.beginPath();
        s.forEach(([x, y], i) => (i ? g2.lineTo(x, y) : g2.moveTo(x, y))); g2.stroke();
      }
      g2.globalAlpha = 1;
      if (head < 1) { const [x, y] = s[s.length - 1]; glowDot(x, y, 10, col, 1); }
      if (land > 0) { const [x, y] = fw[fw.length - 1]; glowDot(x, y, 8 + 14 * (1 - land), col, land); }
      q.pulses = q.pulses.filter((p) => now - p.t0 < 2600);
      for (const p of q.pulses.slice(-6)) {                   // a message: a light running from its sender
        const u = (now - p.t0) / 2000;
        if (u < 0 || u > 1.15) continue;
        const f = p.dir > 0 ? Math.min(1, u) : 1 - Math.min(1, u), a = 1.3 * (1 - Math.max(0, u - 1) / 0.15);
        for (let k = 4; k >= 0; k--) { const [x, y] = along(ab, f - p.dir * k * 0.012); glowDot(x, y, 4 + (k ? 2 : 6), col, a * (1 - k / 5)); }
        anim = true;
      }
      if (live) { const [x, y] = along(ab, (t / 4000) % 1); glowDot(x, y, 6, col, 0.45); anim = true; }
      g2.globalCompositeOperation = 'source-over';
      for (const [call, pl, i] of [[q.a, gq.A, 0], [q.b, gq.B, gq.pts.length - 1]]) {   // the ends the map does not show already
        if (onMap.has(call) || (pl.me)) continue;
        const [x, y] = pj.at(gq.pts[i][0], gq.pts[i][1] + sh);
        if (!named.has(call)) named.set(call, [x, y, pl.exact]);
      }
    }
    g2.font = '600 11px "JetBrains Mono", ui-monospace, monospace';
    for (const [call, [x, y, exact]] of named) {
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      g2.beginPath(); g2.arc(x, y, 4.5, 0, 2 * Math.PI);
      g2.lineWidth = 2; g2.strokeStyle = callColor(call); if (exact) { g2.fillStyle = callColor(call); g2.fill(); } g2.stroke();
      if (mapState.labels) {
        g2.lineWidth = 3; g2.strokeStyle = 'rgba(7, 9, 15, 0.85)'; g2.strokeText(call, x + 8, y + 4);
        g2.fillStyle = callColor(call); g2.fillText(call, x + 8, y + 4);
      }
    }
    return anim;
  }
  // a row clicked on the flat map: the map moves to fit its line
  function focus2d(q) {
    const gq = path2(q);
    if (!gq) return;
    const [a, b] = [gq.pts[0], gq.pts[gq.pts.length - 1]], mid = gq.pts[gq.pts.length >> 1];
    if (onlineMap()) { lmap.fitBounds([a, b], { padding: [80, 80], maxZoom: 7 }); return; }
    if (!ov) return;
    const span = Math.max(Math.abs(b[1] - a[1]) * 1.4, Math.abs(b[0] - a[0]) * 2.2, 8);
    ov.lon = mid[1]; ov.lat = mid[0]; ov.z = Math.max(1, Math.min(24, 360 / span));
    renderOffline();
  }
  const renderOffline0 = renderOffline;
  renderOffline = function () { renderOffline0(); req2(); };

  // a card opened anywhere (the decodes, the cards, the log): the globe eases round to its station
  function toStation(call) {
    const pl = placeOf(call);
    if (!pl || mode !== 'globe') return;
    let far = 0;                                              // its farthest QSO partner, to fit the lines
    for (const q of qsos.values()) if (q.a === call || q.b === call) { const g = geoOf(q); if (g) far = Math.max(far, g.ang); }
    easeTo(pl.p[0], pl.p[1], far ? Math.min(6, Math.max(2.4, 1.7 + far * 1.5)) : undefined);
  }
  const selectCall0 = selectCall;
  selectCall = function (call, scroll) {
    selectCall0(call, scroll);
    if (ctSel === call) toStation(call);
    listDirty = true; dirty();
  };
  const ctOpen0 = ctOpen;
  ctOpen = function (call) {
    ctOpen0(call);
    toStation(call);
    listDirty = true; dirty();
  };
  const renderMap0 = renderMap;
  renderMap = function () { renderMap0(); dirty(); };

  // ── Globe or Map ──
  let mode = gl ? UI.get('ft8_view', 'globe') : 'map';
  try { if (gl) initGl(); } catch (e) { console.warn('globe:', e); gl = null; mode = 'map'; }
  const hideIn = [$g('map-paths'), $g('map-src')].map((x) => x && x.closest('label')).filter(Boolean);
  const srcSel = $g('g-src');
  if (!(src in STYLES) && src !== 'off') src = 'web';
  function applyGlobeSrc() {
    box.classList.toggle('g-online', online()); box.classList.toggle('g-map', src === 'map');
    if (online() && mode === 'globe') startWeb();
    if (goal.d < minD()) goal.d = minD();
    att(); detailSoon(); dirty();
  }
  UI.seg(srcSel, src, (v) => { src = v; UI.set('g_src', src); applyGlobeSrc(); });
  function setMode(m) {
    mode = m;
    UI.set('ft8_view', m);
    srcSel.closest('.g-srcl').hidden = m !== 'globe'; grid2.closest('label').hidden = m === 'globe';
    box.classList.toggle('globe-on', m === 'globe');
    panel.classList.toggle('globe-on', m === 'globe');
    for (const l of hideIn) l.hidden = m === 'globe';
    if (m === 'globe') { if (!home && !UI.get('g_cam', null)) easeTo(0, 0); applyGlobeSrc(); }
    else { applySrc(); renderMap0(); req2(); }
  }
  const segSet = UI.seg($g('g-seg'), mode, setMode);
  if (!gl) { const b = $g('g-seg').querySelector('[data-v="globe"]'); b.disabled = true; b.title = 'The globe needs WebGL2'; }
  setMode(mode); segSet(mode);
  // first time: the globe turned to this station
  let homed = false;
  setInterval(() => { if (!homed && home) { homed = true; if (!UI.get('g_cam', null)) easeTo(home[0], home[1], 3.2); else dirty(); } }, 500);
  new ResizeObserver(() => { dirty(); detailSoon(); }).observe(box);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) dirty(); });
  new ResizeObserver(() => req2()).observe(box);

  // a link to a call (the band page's decodes: /ft8#call=K1ABC) opens its card
  function fromHash() {
    const m = /^#call=([A-Z0-9/]+)$/i.exec(location.hash);
    if (!m) return;
    const call = decodeURIComponent(m[1]).toUpperCase();
    if (contacts.has(call)) ctOpen(call); else { const f = $g('filter'); if (f) { f.value = call; f.dispatchEvent(new Event('input')); } }
  }
  addEventListener('hashchange', fromHash);
  setTimeout(fromHash, 600);

  // the past contacts' messages (kept by ftmap.js) as QSOs too, without lights
  for (const c of contacts.values()) for (const m of c.msgs || []) addMsg(m.text, m.utc, 'ft8', m.src, !!m.tx);
  for (const q of qsos.values()) q.pulses = [];
  sel.on = new Set([...qsos.values()].filter((q) => q.mine && sel.auto).map((q) => q.key));
  listDirty = true; dirty();
})();
