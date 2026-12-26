// /ft8's globe (doc/plans/bridge-web-ui/PLAN.md, phase 8), modelled on Stratolink's dashboard but
// drawn by the page itself, offline, from the map data the bridge already serves (geo.js). A
// [ Globe | Map ] toggle on the Map panel keeps today's map (ftmap.js). The centre of it is the QSO
// lines: every QSO the page hears (ours and other stations'), built from the decodes ft8.js hands
// ftmap.js (ftContactsAdd) and what we sent (ftMyTx), as a straight line from station to station
// (the great circle), lifted by its length, glowing in its track's shade, with a light running
// from the sender to the station it calls for each message. No new polls: it reads the contacts,
// the station's grid and the decodes the page already has.
// The map under it is either offline (geo.js's outlines, from the bridge) or online, loaded by
// this browser from the internet as the flat map's OpenStreetMap tiles are: NASA GIBS imagery
// (Satellite: Blue Marble relief with the ocean's depth; Terrain: ASTER's elevation colours and
// hillshade, to 31 m; Black Marble city lights by night; sharper tiles for the part in view as
// you zoom in) and Natural Earth's borders and country and state names.
'use strict';
(() => {
  const $g = (id) => document.getElementById(id);
  const box = $g('mapbox'), panel = $g('p-map');
  if (!box || !panel) return;
  const RAD = Math.PI / 180;

  // ── the page's parts: the toggle, the canvas, the overlays ──
  panel.querySelector('.mapbar').insertAdjacentHTML('afterbegin',
    '<span class="ui-seg" id="g-seg" title="The globe, or the flat map"><button data-v="globe">Globe</button><button data-v="map">Map</button></span>' +
    '<span class="g-srcl" title="Satellite and Terrain: NASA imagery, borders and country and state names, loaded by this browser from the internet; Outline: offline, the outlines from the bridge">Globe map ' +
    '<span class="ui-seg" id="g-src"><button data-v="web">Satellite</button><button data-v="terrain">Terrain</button><button data-v="off">Outline</button></span></span>');
  box.insertAdjacentHTML('beforeend', `
    <canvas id="g-cv" class="mapfill"></canvas><div id="g-plab"></div><div id="g-lab"></div><div class="g-att" id="g-att"></div>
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
      <label class="g-web"><input type="checkbox" data-l="borders" checked> Borders</label><label class="g-web"><input type="checkbox" data-l="places" checked> Names</label></div>`);
  const cv = $g('g-cv'), labBox = $g('g-lab'), plabBox = $g('g-plab');
  const layers = { lines: true, rings: true, night: mapState.night, labels: mapState.labels, borders: true, places: true, ...UI.get('g_layers', {}) };
  let src = UI.get('g_src', mapState.src === 'online' ? 'web' : 'off');
  for (const c of $g('g-layers').querySelectorAll('input')) {
    c.checked = !!layers[c.dataset.l];
    c.onchange = () => { layers[c.dataset.l] = c.checked; UI.set('g_layers', layers); dirty(); };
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
      H + `in vec3 n; in vec2 vuv; uniform sampler2D tex, ntex, dtex; uniform vec3 sun, eye; uniform float night, web, lights, detOn; uniform vec4 detB; out vec4 o;
void main() { vec3 N = normalize(n); vec3 c = texture(tex, vuv).rgb;
  if (detOn > 0.0) {                                     // the sharper patch for the part in view
    float u = vuv.x; if (u < detB.x) u += 1.0;
    vec2 d = vec2((u - detB.x) / (detB.z - detB.x), (vuv.y - detB.y) / (detB.w - detB.y));
    if (d.x >= 0.0 && d.x <= 1.0 && d.y >= 0.0 && d.y <= 1.0) { vec2 e = min(d, 1.0 - d); c = mix(c, texture(dtex, d).rgb, smoothstep(0.0, 0.02, min(e.x, e.y)) * detOn); }
  }
  if (web > 0.0) { float l = dot(c, vec3(0.299, 0.587, 0.114)); c = mix(vec3(l), c, 0.85) * web; }   // muted for the dark page (web: the style's tone)
  float d = dot(N, sun), day = smoothstep(-0.1, 0.1, d);
  vec3 city = lights > 0.5 ? max(texture(ntex, vuv).rgb - 0.08, 0.0) * 1.6 * vec3(1.0, 0.9, 0.7) : vec3(0.0);
  c = mix(c, c * (web > 0.0 ? 0.2 : 0.36) + city, night * (1.0 - day));
  c += vec3(0.9, 0.45, 0.15) * 0.07 * night * (1.0 - smoothstep(0.0, 0.1, abs(d)));
  float f = 1.0 - max(dot(N, normalize(eye - N)), 0.0);
  c += vec3(0.25, 0.45, 0.95) * pow(f, 3.5) * 0.38; o = vec4(c, 1.0); }`, ['mvp', 'tex', 'ntex', 'dtex', 'sun', 'eye', 'night', 'web', 'lights', 'detOn', 'detB']);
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
    const NLA = 64, NLO = 128, sv = [], si = [];
    for (let i = 0; i <= NLA; i++) for (let j = 0; j <= NLO; j++) { const lat = 90 - i * 180 / NLA, lon = -180 + j * 360 / NLO; sv.push(...xyz(lat, lon), j / NLO, i / NLA); }
    for (let i = 0; i < NLA; i++) for (let j = 0; j < NLO; j++) { const a = i * (NLO + 1) + j, b = a + 1, c = a + NLO + 1, d = c + 1; si.push(a, c, b, b, c, d); }
    P.sph = vao(P.globe, [['a', 3], ['uv', 2]], new Float32Array(sv));
    gl.bindVertexArray(P.sph.v); const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(si), gl.STATIC_DRAW); gl.bindVertexArray(null);
    P.sphN = si.length;
    P.lv = vao(P.line, [['a', 3], ['nx', 3], ['ts', 2]]);
    P.dv = vao(P.dot, [['a', 3], ['c', 4], ['k', 1]]);
    P.fv = vao(P.flat, [['a', 3]]);
    P.bv = vao(P.flat, [['a', 3]]); P.sv = vao(P.flat, [['a', 3]]);
    P.tex = gl.createTexture();
    P.blank = gl.createTexture();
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
  function upload(t, c, wrap) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // ── online: NASA GIBS imagery, Natural Earth borders and places (this browser fetches them) ──
  // GIBS's EPSG:4326 tiles are 512 px in lat/lon, the sphere texture's own projection: level 3 is
  // 10 × 5 tiles of 36°, each level after halves that. No key or account.
  const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/';
  const DAY = (z, r, c) => `${GIBS}BlueMarble_ShadedRelief_Bathymetry/default/default/500m/${z}/${r}/${c}.jpeg`;
  const TERRAIN = (z, r, c) => `${GIBS}ASTER_GDEM_Color_Shaded_Relief/default/default/31.25m/${z}/${r}/${c}.jpeg`;
  // the online styles: their tiles, their last level, how much they are muted for the dark page
  const STYLES = { web: { tile: DAY, max: 7, tone: 0.8, credit: 'Blue Marble' }, terrain: { tile: TERRAIN, max: 11, tone: 0.7, credit: 'ASTER GDEM relief' } };
  const online = () => src in STYLES;
  const NIGHT = (z, r, c) => `${GIBS}VIIRS_Black_Marble/default/2016-01-01/500m/${z}/${r}/${c}.png`;
  const NE = 'https://cdn.jsdelivr.net/';
  const BORDERS = NE + 'npm/world-atlas@2.0.2/countries-50m.json';
  const NEV = NE + 'gh/nvkelso/natural-earth-vector@v5.1.2/geojson/';
  // zoomed in past a continent: state and province names (every country), state lines (1:50m:
  // the nine countries Natural Earth draws them for at that scale)
  const STATES = NEV + 'ne_10m_admin_1_label_points.geojson';
  const STATE_LINES = NEV + 'ne_50m_admin_1_states_provinces_lines.geojson';
  const tileDeg = (z) => z >= 3 ? 36 / 2 ** (z - 3) : [288, 144, 72][z];
  const tileCols = (z) => Math.ceil(360 / tileDeg(z)), tileRows = (z) => Math.ceil(180 / tileDeg(z));
  const web = { started: false, base: {}, nightB: null, countries: [], states: [], nB: 0, nC: 0, nS: 0, det: null, detGen: 0, near: false };
  const baseFailed = (b) => b.err >= 10 && !b.ok;
  function img(url) {
    return new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error(url)); i.src = url; });
  }
  // a whole-world picture from one level's tiles, uploaded as they come (at most every 0.4 s)
  function world(z, W, url, day) {
    const b = { tex: gl.createTexture(), ok: 0, err: 0, n: tileRows(z) * tileCols(z), ready: false };
    const c = document.createElement('canvas'); c.width = W; c.height = W / 2;
    const g = c.getContext('2d'), k = W / 360 * tileDeg(z);
    if (day) g.drawImage(P.offCanvas, 0, 0, W, W / 2); else { g.fillStyle = '#000'; g.fillRect(0, 0, W, W / 2); }
    let due = 0, timer = 0;
    const flush = () => { timer = 0; upload(b.tex, c, true); b.ready = true; dirty(); };
    const later = () => { if (!timer) timer = setTimeout(flush, Math.max(0, due - performance.now())); due = performance.now() + 400; };
    const jobs = [];
    for (let r = 0; r < tileRows(z); r++) for (let col = 0; col < tileCols(z); col++) {
      jobs.push(img(url(z, r, col)).then((i) => { g.drawImage(i, col * k, r * k, k, k); b.ok++; later(); att(); }, () => { b.err++; att(); }));
    }
    Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } att(); });
    b.canvas = c;
    return b;
  }
  // a style's whole-world picture, loaded the first time it is shown
  const baseOf = (st) => web.base[st] || (web.base[st] = world(3, 4096, STYLES[st].tile, true));
  function startWeb() {
    if (!gl || !online()) return;
    baseOf(src);
    if (web.started) return;
    web.started = true;
    P.dtex = gl.createTexture();
    web.nightB = world(2, 2048, NIGHT, false);
    fetch(BORDERS).then((r) => r.json()).then(borders).catch(() => { web.vecErr = true; att(); });
    att();
  }
  function startNear() {
    if (web.near) return;
    web.near = true;
    fetch(STATES).then((r) => r.json()).then((j) => {
      const one = new Map();                                   // one name per state: its main piece's (adm0_sr 1), not an island's
      for (const f of j.features) {
        const q = f.properties, k = q.adm1_code || q.name + '|' + q.admin, sr = q.adm0_sr ?? 9;
        if (!f.geometry || !q.name || (one.has(k) && one.get(k).sr <= sr)) continue;
        one.set(k, { name: q.name, r: q.scalerank ?? 9, sr, p: xyz(f.geometry.coordinates[1], f.geometry.coordinates[0]) });
      }
      web.states = [...one.values()].sort((a, b) => a.r - b.r);
      dirty();
    }).catch(() => {});
    fetch(STATE_LINES).then((r) => r.json()).then((j) => {
      const v = [];
      for (const f of j.features) {
        const g = f.geometry, lines = !g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
        for (const l of lines) for (let k = 0; k + 1 < l.length; k++) v.push(...xyz(l[k][1], l[k][0]).map((x) => x * 1.0004), ...xyz(l[k + 1][1], l[k + 1][0]).map((x) => x * 1.0004));
      }
      gl.bindVertexArray(P.sv.v); gl.bindBuffer(gl.ARRAY_BUFFER, P.sv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      web.nS = v.length / 3; dirty();
    }).catch(() => {});
  }
  // Natural Earth 1:50m countries (TopoJSON): borders (arcs two countries share), coasts (the
  // rest), and each country's name at the centre of its largest piece
  function borders(t) {
    const [sx, sy] = t.transform.scale, [tx, ty] = t.transform.translate;
    const arcs = t.arcs.map((a) => { let x = 0, y = 0; return a.map(([dx, dy]) => { x += dx; y += dy; return [x * sx + tx, y * sy + ty]; }); });
    const uses = new Uint8Array(arcs.length), arcPts = (i) => i < 0 ? arcs[~i].slice().reverse() : arcs[i];
    const ring = (ids) => { const r = []; for (const i of ids) { uses[i < 0 ? ~i : i]++; const a = arcPts(i); r.push(...(r.length ? a.slice(1) : a)); } return r; };
    for (const gm of t.objects.countries.geometries) {
      const polys = gm.type === 'Polygon' ? [gm.arcs] : gm.type === 'MultiPolygon' ? gm.arcs : [];
      let best = null;
      for (const poly of polys) {
        const r = ring(poly[0]);
        for (let k = 1; k < poly.length; k++) ring(poly[k]);
        let a = 0, cx = 0, cy = 0;
        const x0 = r[0][0], ux = (x) => { let d = x - x0; if (d > 180) d -= 360; if (d < -180) d += 360; return x0 + d; };
        for (let k = 0; k + 1 < r.length; k++) { const [x1, y1] = [ux(r[k][0]), r[k][1]], [x2, y2] = [ux(r[k + 1][0]), r[k + 1][1]], f = x1 * y2 - x2 * y1; a += f; cx += (x1 + x2) * f; cy += (y1 + y2) * f; }
        if (Math.abs(a) > 1e-9 && (!best || Math.abs(a) > best.a)) best = { a: Math.abs(a) / 2, lon: cx / (3 * a), lat: cy / (3 * a) };
      }
      if (best && gm.properties && gm.properties.name && best.lat > -80) web.countries.push({ name: gm.properties.name, area: best.a, p: xyz(best.lat, ((best.lon + 540) % 360) - 180) });
    }
    web.countries.sort((a, b) => b.area - a.area);
    const seg = (out, a) => {
      for (let k = 0; k + 1 < a.length; k++) {
        const [x1, y1] = a[k], [x2, y2] = a[k + 1];
        if ((Math.abs(x1) > 179.99 && Math.abs(x2) > 179.99) || (y1 < -89.9 && y2 < -89.9)) continue;   // the map's edge, not a border
        out.push(...xyz(y1, x1).map((v) => v * 1.0004), ...xyz(y2, x2).map((v) => v * 1.0004));
      }
    };
    const b = [], c = [];
    arcs.forEach((a, i) => { if (uses[i]) seg(uses[i] > 1 ? b : c, a); });
    gl.bindVertexArray(P.bv.v); gl.bindBuffer(gl.ARRAY_BUFFER, P.bv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([...b, ...c]), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    web.nB = b.length / 3; web.nC = c.length / 3;
    dirty();
  }
  // the sharper patch: the tiles under the view at the level its zoom needs (up to 6 × 6 tiles of
  // 512 px, up to the style's last level), over the whole-world picture; the old patch stays until the new one is in
  function updateDetail() {
    const base = online() && web.base[src];
    if (!base || !base.ready || !M || mode !== 'globe') return;
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth * dpr, h = cv.clientHeight * dpr;
    const pxDeg = M.pxu * dpr * RAD;
    if (pxDeg < 13) { if (web.det) { web.det = null; dirty(); } return; }
    let z = 4;
    while (z < STYLES[src].max && 512 / tileDeg(z) < pxDeg * 0.85) z++;   // the last level: Blue Marble 7 (500 m), ASTER 11 (31 m)
    const cap = Math.acos(1 / cam.d) / RAD;
    const extLat = Math.min(h / 2 / pxDeg, cap) * 1.2, extLon = Math.min(180, Math.min(w / 2 / pxDeg, cap) * 1.2 / Math.max(0.15, Math.cos(cam.lat * RAD)));
    let c0, c1, r0, r1, d;
    for (;; z--) {
      d = tileDeg(z);
      c0 = Math.floor((cam.lon - extLon + 180) / d); c1 = Math.floor((cam.lon + extLon + 180) / d);
      r0 = Math.max(0, Math.floor((90 - cam.lat - extLat) / d)); r1 = Math.min(tileRows(z) - 1, Math.floor((90 - cam.lat + extLat) / d));
      if ((c1 - c0 < 6 && r1 - r0 < 6) || z === 4) break;
    }
    if (c1 - c0 > 5) { const m = Math.floor((cam.lon + 180) / d); c0 = m - 2; c1 = m + 3; }
    if (r1 - r0 > 5) { const m = Math.floor((90 - cam.lat) / d); r0 = Math.max(0, m - 2); r1 = Math.min(tileRows(z) - 1, r0 + 5); }
    const cols = tileCols(z); if (c0 < 0) { c0 += cols; c1 += cols; }
    const key = `${src}/${z}/${c0}/${c1}/${r0}/${r1}`, tile = STYLES[src].tile;
    if (web.det && web.det.key === key) return;
    const gen = ++web.detGen, nc = c1 - c0 + 1, nr = r1 - r0 + 1;
    const c = document.createElement('canvas'); c.width = nc * 512; c.height = nr * 512;
    const g = c.getContext('2d'), W = base.canvas.width, sc = W / 360;
    // under it: the whole-world picture's part, so a missing tile still shows
    for (const sh of [0, -W]) g.drawImage(base.canvas, c0 * d * sc + sh, r0 * d * sc, nc * d * sc, nr * d * sc, 0, 0, c.width, c.height);
    // shown as its tiles come (at most every 0.3 s); the old patch stays until the first is in
    let timer = 0;
    const flush = () => { timer = 0; if (gen !== web.detGen) return; upload(P.dtex, c, false); web.det = { key, b: [c0 * d / 360, r0 * d / 180, (c1 + 1) * d / 360, (r1 + 1) * d / 180] }; dirty(); };
    const jobs = [];
    for (let r = r0; r <= r1; r++) for (let col = c0; col <= c1; col++)
      jobs.push(img(tile(z, r, col % cols)).then((i) => { if (gen !== web.detGen) return; g.drawImage(i, (col - c0) * 512, (r - r0) * 512); if (!timer) timer = setTimeout(flush, 300); }, () => {}));
    Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } });
  }
  let detT = 0;
  const detailSoon = () => { clearTimeout(detT); detT = setTimeout(updateDetail, 450); };
  function att() {
    const a = $g('g-att');
    if (!a) return;
    const b = online() && web.base[src];
    a.hidden = !online() || mode !== 'globe';
    if (!b) return;
    const failed = baseFailed(b);
    const loading = !failed && b.ok + b.err < b.n ? ` · loading ${b.ok + b.err}/${b.n}` : '';
    a.innerHTML = failed ? 'The online map did not load (no internet?): the offline outline instead.'
      : `Imagery: NASA GIBS (${STYLES[src].credit}, Black Marble) · Natural Earth${loading}${web.vecErr ? ' · borders did not load' : ''}`;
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
  const facing = (v) => dot(v, M.eye) > 1.0;                // on the near side: over the horizon (|v| about 1)
  function easeTo(lat, lon, d) {
    let dl = lon - goal.lon; while (dl > 180) dl -= 360; while (dl < -180) dl += 360;
    goal.lat = Math.max(-80, Math.min(80, lat)); goal.lon = goal.lon + dl; if (d) goal.d = d;
    vel = [0, 0]; dirty();
  }
  const minD = () => src === 'terrain' ? 1.012 : src === 'web' ? 1.06 : 1.35;   // as close as the style's tiles stay sharp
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
  cv.addEventListener('wheel', (e) => { e.preventDefault(); goal.d = Math.max(minD(), Math.min(7, goal.d * Math.pow(1.0012, e.deltaY * (e.deltaMode === 1 ? 16 : 1)))); dirty(); }, { passive: false });
  cv.addEventListener('pointerleave', () => { const t = $g('tip'); if (t) t.style.display = 'none'; });

  // ── drawing ──
  let queued = false, lastT = 0, items = [], listDirty = true;
  function dirty() { if (!queued && mode === 'globe') { queued = true; requestAnimationFrame(frame); } }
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
    const base = online() && web.base[src], on = !!base && base.ready && !baseFailed(base), nightOn = on && web.nightB && web.nightB.ready;
    gl.uniform1f(P.globe.u.web, on ? STYLES[src].tone : 0); gl.uniform1f(P.globe.u.lights, nightOn ? 1 : 0);
    gl.uniform1f(P.globe.u.detOn, on && web.det && web.det.key.startsWith(src + '/') ? 1 : 0);
    if (web.det) gl.uniform4fv(P.globe.u.detB, web.det.b);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, on ? base.tex : P.tex); gl.uniform1i(P.globe.u.tex, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, nightOn ? web.nightB.tex : P.blank); gl.uniform1i(P.globe.u.ntex, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, on && web.det ? P.dtex : P.blank); gl.uniform1i(P.globe.u.dtex, 2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(P.sph.v); gl.drawElements(gl.TRIANGLES, P.sphN, gl.UNSIGNED_SHORT, 0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false);
    if (online() && layers.borders && web.nB) {
      gl.useProgram(P.flat.p); gl.uniformMatrix4fv(P.flat.u.mvp, false, M.mvp); gl.bindVertexArray(P.bv.v);
      gl.uniform4f(P.flat.u.c, 0.42, 0.45, 0.5, 1); gl.drawArrays(gl.LINES, 0, web.nB);
      gl.uniform4f(P.flat.u.c, 0.16, 0.2, 0.26, 1); gl.drawArrays(gl.LINES, web.nB, web.nC);
      if (web.nS && M.pxu * RAD > 9) { gl.bindVertexArray(P.sv.v); gl.uniform4f(P.flat.u.c, 0.2, 0.22, 0.27, 1); gl.drawArrays(gl.LINES, 0, web.nS); }
    }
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
    const a = c[0] * RAD, b = c[1] * RAD, v = [];
    for (const km of [1000, 5000, 10000]) {
      const d = km / 6371;
      for (let i = 0; i < 120; i++) for (const j of [i, i + 1]) {
        const br = j / 120 * 2 * Math.PI, la = Math.asin(Math.sin(a) * Math.cos(d) + Math.cos(a) * Math.sin(d) * Math.cos(br));
        const lo = b + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(a), Math.cos(d) - Math.sin(a) * Math.sin(la));
        v.push(...xyz(la / RAD, lo / RAD).map((x) => x * 1.001));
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
    for (let i = 0; i <= n; i++) { const t = i / n, p = slerp(va, vb, t, ang), r = 1 + 0.0015 + lift * Math.sin(Math.PI * t); pts.push(p.map((x) => x * r)); }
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
    const now = Date.now() / 1000, v = [];
    items = [];
    const add = (call, pl, col, a) => {
      const p = xyz(...pl.p).map((x) => x * 1.0015), rgb = hexRgb(col);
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
    placedAll = [];
    if (layers.labels) {
      const placed = placedAll, qcalls = new Set(shownQ().flatMap((q) => [q.a, q.b]));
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
    places(w, h, placedAll);
  }
  // country, state and province names (online), thinned against the callsigns and each other; more as you zoom
  const ppool = new Map();
  let placedAll = [];
  function places(w, h, placed) {
    for (const el of ppool.values()) el.dataset.seen = '';
    if (online() && layers.places && mode === 'globe') {
      const pxDeg = M.pxu * RAD, zoom = Math.log2(pxDeg * 360 / 256), en = norm(M.eye);
      // not under the panels over the globe (the QSO list, the key, the layers, the credit)
      const br = box.getBoundingClientRect(), under = [];
      for (const id of ['g-qso', 'g-key', 'g-layers', 'g-att']) {
        const e = $g(id);
        if (!e || e.hidden || !e.offsetWidth) continue;
        const r = e.getBoundingClientRect();
        under.push([r.left - br.left - 4, r.top - br.top - 4, r.right - br.left + 4, r.bottom - br.top + 4]);
      }
      const put = (key, p, text, cls, wpx) => {
        const f = dot(p, en);
        if (f < 0.3) return false;
        const [x, y] = project(p, w, h);
        if (x < 0 || y < 0 || x > w || y > h) return false;
        const x0 = cls.includes('cty') ? x - wpx / 2 : x - 3, x1 = x0 + wpx;
        if (placed.some((b) => x0 < b[2] && x1 > b[0] && Math.abs(b[1] - y) < 14)) return false;
        if (under.some((r) => x1 > r[0] && x0 < r[2] && y + 7 > r[1] && y - 7 < r[3])) return false;
        placed.push([x0, y, x1]);
        let el = ppool.get(key);
        if (!el) { el = document.createElement('div'); el.className = 'g-pl ' + cls; el.textContent = text; plabBox.append(el); ppool.set(key, el); }
        el.dataset.seen = '1';
        el.style.opacity = Math.min(1, (f - 0.3) * 4).toFixed(2);
        el.style.transform = `translate(${x0.toFixed(1)}px, ${(y - 7).toFixed(1)}px)`;
        return true;
      };
      if (zoom > 3.6) startNear();
      let n = 0;
      for (const c of web.countries) {                       // big enough on screen for its name
        if (c.area * pxDeg * pxDeg < 2600 || n > 40) continue;
        n += put('c' + c.name, c.p, c.name, 'cty', c.name.length * 7.2 + 8);
      }
      n = 0;
      if (zoom > 3.6) for (const st of web.states) {             // states and provinces, more as it zooms
        if (st.r > zoom || n > 40) break;
        n += put('s' + st.name + st.p[0], st.p, st.name, 'cty st', st.name.length * 6.4 + 8);
      }
    }
    for (const [k, el] of ppool) if (!el.dataset.seen) { el.remove(); ppool.delete(k); }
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
    if (!on && q) { const gq = geoOf(q); if (gq) easeTo(gq.mid[0], gq.mid[1], Math.min(6, Math.max(2.2, 1.6 + gq.ang * 1.7))); }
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
    box.classList.toggle('g-online', online());
    if (online() && mode === 'globe') startWeb();
    if (goal.d < minD()) goal.d = minD();
    att(); detailSoon(); dirty();
  }
  UI.seg(srcSel, src, (v) => { src = v; UI.set('g_src', src); applyGlobeSrc(); });
  function setMode(m) {
    mode = m;
    UI.set('ft8_view', m);
    srcSel.closest('.g-srcl').hidden = m !== 'globe';
    box.classList.toggle('globe-on', m === 'globe');
    panel.classList.toggle('globe-on', m === 'globe');
    for (const l of hideIn) l.hidden = m === 'globe';
    if (m === 'globe') { if (!home && !UI.get('g_cam', null)) easeTo(0, 0); applyGlobeSrc(); }
    else { applySrc(); renderMap0(); }
  }
  const segSet = UI.seg($g('g-seg'), mode, setMode);
  if (!gl) { const b = $g('g-seg').querySelector('[data-v="globe"]'); b.disabled = true; b.title = 'The globe needs WebGL2'; }
  setMode(mode); segSet(mode);
  // first time: the globe turned to this station
  let homed = false;
  setInterval(() => { if (!homed && home) { homed = true; if (!UI.get('g_cam', null)) easeTo(home[0], home[1], 3.2); else dirty(); } }, 500);
  new ResizeObserver(() => { dirty(); detailSoon(); }).observe(box);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) dirty(); });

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
