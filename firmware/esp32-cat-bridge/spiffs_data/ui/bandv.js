// /v2/band: the band monitor's new view (doc/plans/bridge-web-ui/PLAN.md, phases 1-4). The page
// runs the classic page's scripts unchanged (band.js, tracks.js, engines.js, decoders.js: the
// rings, the WebGL waterfall, the polls and sockets, the tracks, TX and listening), so the two
// views never drift; this file only replaces how some of it is drawn. Their top-level functions
// are global (classic scripts), so assigning one here changes what they call: drawSpec, tracksOv,
// cardHead, wfHeight, balloon, pskRow, renderCap, wfGl and glDraw. No new polls or sockets: all
// of it reads what band.js and tracks.js already fetch.
'use strict';
(() => {
  const g = (id) => document.getElementById(id);
  const S = window.devicePixelRatio || 1;
  UI.links();
  g('classic').href = UI.classicHref();

  // ── the mode hues (colors.js) on the map's kinds and the chips ──
  for (const [k, v] of Object.entries(KINDS)) v.c = modeHue(k);
  for (const [k, v] of Object.entries(KINDS_MORE)) v.c = modeHue(k);
  KINDS.spot.c = MODE_HUES.spot;
  g('kinds').innerHTML = Object.entries(KINDS).filter(([k]) => k !== 'spot')
    .map(([k, v]) => `<span class="chip${shown.has(k) ? '' : ' off'}" data-k="${k}" style="--c:${v.c}" title="${v.n}: show or hide">${v.n}</span>`).join('');

  // ── the canvases' fonts: Inter for labels, JetBrains Mono for numbers ──
  const setFont = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font');
  for (const c of [canv.top, canv.spec, canv.ov]) {
    const ctx = c.getContext('2d');
    Object.defineProperty(ctx, 'font', {
      get() { return setFont.get.call(this); },
      set(v) { setFont.set.call(this, /^600|^700|bold/.test(v) ? v.replace(/system-ui, sans-serif/, 'Inter, system-ui, sans-serif') : v.replace(/system-ui, sans-serif/, '"JetBrains Mono", ui-monospace, monospace')); },
    });
  }

  // ── the palettes: inferno from the canvas black, or turbo; the one LUT band.js reads ──
  const PALS = {
    inferno: (t) => {
      const st = [[0, 7, 9, 15], [.13, 30, 12, 70], [.28, 84, 15, 109], [.43, 136, 34, 106], [.58, 186, 54, 85],
                  [.71, 227, 89, 51], [.83, 249, 140, 10], [.93, 249, 201, 50], [1, 252, 255, 164]];
      let k = 0;
      while (k < st.length - 2 && t > st[k + 1][0]) k++;
      const a = st[k], b = st[k + 1], u = (t - a[0]) / (b[0] - a[0]);
      return [1, 2, 3].map((c) => a[c] + (b[c] - a[c]) * u);
    },
    turbo: (t) => {                                          // Google's Turbo, its polynomial fit; the floor eased into the canvas black
      const r = 0.13572138 + t * (4.61539260 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))));
      const gg = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))));
      const b = 0.10667330 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))));
      const f = Math.min(1, t / 0.12), base = [7, 9, 15];
      return [r, gg, b].map((v, i) => base[i] + (Math.max(0, Math.min(1, v)) * 255 - base[i]) * f);
    },
  };
  let pal = UI.get('pal', 'inferno');
  function setPal(name) {
    pal = PALS[name] ? name : 'inferno';
    for (let i = 0; i < 256; i++) { const c = PALS[pal](i / 255); LUT[i * 3] = c[0]; LUT[i * 3 + 1] = c[1]; LUT[i * 3 + 2] = c[2]; }
    if (glTex) glTex.palKey = '';
    g('pal').value = g('pal2').value = pal;
    const stops = [0, .25, .5, .75, 1].map((t) => `rgb(${PALS[pal](t).map(Math.round).join(',')}) ${t * 100}%`);
    g('palbar').style.background = `linear-gradient(90deg, ${stops.join(',')})`;
    UI.set('pal', pal);
    if (ringN) redrawWf();
    if (window.T3D) T3D.request();
  }
  for (const id of ['pal', 'pal2']) g(id).onchange = (e) => setPal(e.target.value);
  setPal(pal);

  // ── the contrast: the presets in the toolbar, black and range in the drawer (a "Custom" preset) ──
  const custom = UI.get('custom', null);
  const cOpt = document.createElement('option');
  cOpt.textContent = 'Custom';
  if (custom) { cOpt.value = custom; g('contrast').append(cOpt); }
  function showContrast() {
    g('blk').value = black; g('rng').value = range;
    g('blk-o').textContent = `${black > 0 ? '+' : ''}${black} dB`; g('rng-o').textContent = `${range} dB`;
  }
  function sliders() {
    black = +g('blk').value; range = +g('rng').value;
    const v = `${black},${range}`;
    const preset = [...g('contrast').options].find((o) => o !== cOpt && o.value === v);
    if (preset) { cOpt.remove(); g('contrast').value = v; }
    else { cOpt.value = v; if (!cOpt.parentElement) g('contrast').append(cOpt); g('contrast').value = v; UI.set('custom', v); }
    makeIdx(); redrawWf(); showContrast(); saveSettings();
    if (window.T3D) T3D.request();
  }
  g('blk').oninput = g('rng').oninput = sliders;
  g('contrast').addEventListener('change', () => { showContrast(); if (window.T3D) T3D.request(); });

  // ── the layout: the waterfall fills the viewport (band.js sizes the canvases from this) ──
  const wrap = g('wfwrap');
  wfHeight = () => Math.max(120, Math.min(ROWS, Math.floor(wrap.clientHeight)));
  addEventListener('resize', () => relayout());
  const layout0 = layout;
  layout = function () { layout0(); drawTimeRuler(); };

  // ── the spectrum: a gradient under the live trace, a slow peak hold ──
  let peak = new Float32Array(0), peakAt = 0;
  const peakOn = () => g('peak').checked;
  g('peak').checked = UI.get('peak', true);
  g('peak').onchange = () => { UI.set('peak', g('peak').checked); peak = new Float32Array(0); drawSpec(); };
  drawSpec = function () {
    const c = canv.spec, ctx = c.getContext('2d'), w = c.width, h = c.height;
    ctx.clearRect(0, 0, w, h);
    if (!w || !h) return;
    const top = 60, bot = -10, y = (db) => (top - db) / (top - bot) * h;
    ctx.lineWidth = 1;
    ctx.font = `${10 * S}px system-ui, sans-serif`;
    for (const db of [0, 10, 20, 30, 40, 50]) {
      const yy = Math.round(y(db)) + .5;
      ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.05)';
      ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w, yy); ctx.stroke();
      if (db % 20 === 0) { ctx.fillStyle = 'rgba(163,173,191,.7)'; ctx.fillText(db ? `+${db} dB` : 'floor', 6 * S, yy - 3 * S); }
    }
    const z = zoomOn(), n = Math.min(4, z ? zoom.n : ringN);
    if (!n) return;
    const pts = new Float32Array(W);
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
      pts[x] = (sum / n - 32) * 0.75;
    }
    // the peak hold: the highest level each pixel saw, falling 6 dB a second
    const now = performance.now();
    if (peakOn()) {
      if (peak.length !== W) { peak = pts.slice(); peakAt = now; }
      const fall = Math.min(60, (now - peakAt) / 1000 * 6);
      peakAt = now;
      for (let x = 0; x < W; x++) peak[x] = Math.max(pts[x], peak[x] - fall);
    }
    const X = (x) => x / W * w;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(56,189,248,.35)'); grad.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.beginPath(); ctx.moveTo(0, h);
    for (let x = 0; x < W; x++) ctx.lineTo(X(x), y(pts[x]));
    ctx.lineTo(w, h); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    if (peakOn()) {
      ctx.beginPath();
      for (let x = 0; x < W; x++) x ? ctx.lineTo(X(x), y(peak[x])) : ctx.moveTo(0, y(peak[x]));
      ctx.strokeStyle = 'rgba(224,242,254,.28)'; ctx.lineWidth = 1 * S; ctx.stroke();
    }
    ctx.beginPath();
    for (let x = 0; x < W; x++) x ? ctx.lineTo(X(x), y(pts[x])) : ctx.moveTo(0, y(pts[x]));
    ctx.strokeStyle = '#e0f2fe'; ctx.lineWidth = 1.25 * S; ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(56,189,248,.6)'; ctx.shadowBlur = 6 * S; ctx.stroke(); ctx.shadowBlur = 0;
    // the tracks' passbands on the spectrum too, faint
    for (const t of tracks) {
      const x0 = xOf(t.lo - vfo) / W * w, x1 = xOf(t.hi - vfo) / W * w;
      if (x1 < 0 || x0 > w) continue;
      ctx.fillStyle = trackColor(t.id, tracks); ctx.globalAlpha = t.id === openId ? 0.14 : 0.07;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h); ctx.globalAlpha = 1;
    }
  };

  // ── curtains: each track's passband in its shade, a pill on top, its pattern on the edges ──
  const pillPath = (ctx, x, y, w, h) => { const r = h / 2; ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); };
  tracksOv = function (ctx) {
    ctx.font = '600 10px system-ui, sans-serif';
    let lane = [];                                           // the pills' x ranges, a second row when they overlap
    for (const t of tracks) {
      let lo = t.lo, hi = t.hi;
      if (tEdge && tEdge.id === t.id) { lo = tEdge.lo; hi = tEdge.hi; }
      const x0 = xOf(lo - vfo), x1 = Math.max(x0 + 2, xOf(hi - vfo));
      if (x1 < 0 || x0 > W) continue;
      const c = trackColor(t.id, tracks), open = t.id === openId, pat = trackPattern(t.id, tracks);
      ctx.globalAlpha = open ? 0.16 : t.out ? 0.04 : 0.11; ctx.fillStyle = c; ctx.fillRect(x0, 0, x1 - x0, WH);
      ctx.globalAlpha = open ? 1 : 0.8; ctx.strokeStyle = c; ctx.lineWidth = open ? 2 : 1;
      ctx.setLineDash(pat === 1 ? [6, 4] : pat === 2 ? [2, 3] : []);
      ctx.beginPath(); ctx.moveTo(Math.round(x0) + .5, 0); ctx.lineTo(Math.round(x0) + .5, WH);
      ctx.moveTo(Math.round(x1) - .5, 0); ctx.lineTo(Math.round(x1) - .5, WH); ctx.stroke(); ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      if (open) for (const x of [x0, x1]) { ctx.fillStyle = c; pillPath(ctx, x - 3, WH / 2 - 16, 6, 32); ctx.fill(); }
      const label = t.type === 'ssb' ? `${kindOf(t.type).n} ${rfText(trackInfo(t.id))}` : t.title;
      const w = ctx.measureText(label).width + 22, lx = Math.max(2, Math.min(W - w - 2, (x0 + x1) / 2 - w / 2));
      const row = lane.some(([a, b]) => lx < b + 4 && lx + w > a - 4) ? 1 : 0;
      lane.push([lx, lx + w]);
      const ly = 6 + row * 22;
      ctx.fillStyle = 'rgba(10,13,20,.82)'; pillPath(ctx, lx, ly, w, 18); ctx.fill();
      ctx.strokeStyle = c; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = c; ctx.beginPath(); ctx.arc(lx + 9, ly + 9, 3, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = '#e6e9f0'; ctx.fillText(label, lx + 16, ly + 13);
    }
    if (tDraw && tDraw.x1 !== undefined) {
      const a = Math.min(tDraw.x0, tDraw.x1), b = Math.max(tDraw.x0, tDraw.x1);
      ctx.fillStyle = 'rgba(224,242,254,.10)'; ctx.fillRect(a, 0, b - a, WH);
      ctx.strokeStyle = '#e0f2fe'; ctx.setLineDash([4, 4]); ctx.strokeRect(a + .5, .5, b - a - 1, WH - 1); ctx.setLineDash([]);
      const lo = vfo + offAt(a), hi = vfo + offAt(b);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = '#e0f2fe'; ctx.fillText(`${fmtRf(lo)} – ${fmtRf(hi)} · ${fmtW(hi - lo)}${hi - lo > 6000 ? ' (6 kHz at most)' : ''}`, a + 6, WH - 10);
    }
  };

  // ── the crosshair readout (glass, top right of the waterfall) and + Track ──
  const hud = g('hud'), xh = g('xh'), xv = xh.children[0], xhh = xh.children[1];
  let at = null;                                            // { rf, k } under the cursor (kept when it leaves, for the button)
  const rps = () => zoomOn() ? zoom.rate / 512 : map && !map.active ? 10 : 46.9 / every;
  function levelAt(x, y) {                                  // dB over the floor of the row y px down, at pixel x
    const z = zoomOn();
    if (z ? y >= zoom.n : y >= ringN) return null;
    let m = 0;
    if (z) { const off = ((zoom.head - y + ROWS) % ROWS) * ZB; for (let b = Math.max(0, zx0[x]); b < Math.min(ZB, zx1[x]); b++) if (zring[off + b] > m) m = zring[off + b]; }
    else { const off = rowAt(y) * NB; for (let b = px0[x]; b < px1[x]; b++) if (ring[off + b] > m) m = ring[off + b]; }
    return (m - 32) * 0.75;
  }
  function hudShow(rf, db, ageS) {
    hud.hidden = false;
    g('hud-f').innerHTML = `${fmtRf(rf)}`;
    g('hud-l').innerHTML = db === null ? '–' : `${db >= 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} <small>dB/floor</small>`;
    g('hud-t').innerHTML = ageS === null ? '–' : `−${ageS < 10 ? ageS.toFixed(1) : Math.round(ageS)} <small>s</small>`;
  }
  window.bvHud = hudShow;                                   // terrain.js's picking shows the same readout
  canv.wf.addEventListener('mousemove', (e) => {
    if (document.body.classList.contains('d3')) return;
    const r = canv.wf.getBoundingClientRect(), x = Math.max(0, Math.min(W - 1, Math.floor((e.clientX - r.left) * W / r.width))), y = Math.floor((e.clientY - r.top) * WH / r.height);
    const rf = vfo + offAt(x);
    at = { rf, k: sigAtWf(x), x };
    xh.classList.add('on'); xv.style.left = `${e.clientX - r.left}px`; xhh.style.top = `${e.clientY - r.top}px`;
    hudShow(rf, levelAt(x, y), y / rps());
  });
  canv.wf.addEventListener('mouseleave', () => xh.classList.remove('on'));
  window.bvAt = (v) => { at = v; };
  function addTrack() {
    if (!at || !vfo) return;
    const k = at.k && !overlapsTrack(at.k.lo, at.k.hi) ? at.k : null;
    if (k) { trackCreate(k, 'manual'); return; }
    const f = Math.round(at.rf / 10) * 10;
    trackCreate({ lo: f - 250, hi: f + 250, kind: 'unknown', spot: f }, 'manual');
  }
  g('hud-add').onclick = addTrack;
  addEventListener('keydown', (e) => {
    if ((e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.metaKey && !e.altKey && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && xh.classList.contains('on')) addTrack();
  });
  // the classic page's balloon over the waterfall said only the frequency on an empty spot: the readout has it
  const balloon0 = balloon;
  balloon = (e, html) => balloon0(e, html && e && e.target === canv.wf && html.includes('click to look at this spot') ? null : html);

  // ── the rolling time ruler: each row's UTC in gutters beside the waterfall ──
  // The rows carry no time: the newest row's is taken when it arrives (the monitor's rows, or the
  // slot's when zoomed, each at its own rate), and row y is y / (rows a second) older. The marks sit
  // on whole UTC seconds, so they roll down with the rows: every second when there is room, and
  // highlighted at 5, 10 and 30 s (longer and brighter each), labelled as often as they fit.
  // Redrawn when rows arrive, so it stops with Pause.
  const TSTEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  let tRing = 0, tZoom = 0, seenRW = -1, seenZW = -1;
  const rowHead = () => zoomOn() ? tZoom : tRing;
  function rowTick() {
    let moved = false;
    if (ringW !== seenRW) { if (seenRW >= 0 || ringN) tRing = Date.now(); seenRW = ringW; moved = true; }
    if (zringW !== seenZW) { tZoom = Date.now(); seenZW = zringW; moved = true; }
    return moved;
  }
  const trl = g('trl'), trr = g('trr');
  const MARKS = [                                            // [every s, tick length L, R, colour]
    [30, 16, 14, 'rgba(96,165,250,.95)'], [10, 11, 10, 'rgba(224,242,254,.8)'], [5, 7, 7, 'rgba(163,173,191,.7)'], [1, 3, 3, 'rgba(163,173,191,.35)'],
  ];
  function drawTimeRuler() {
    const h = WH;
    for (const [c, w] of [[trl, 66], [trr, 14]]) {
      if (c.width !== Math.round(w * S) || c.height !== Math.round(h * S)) { c.width = Math.round(w * S); c.height = Math.round(h * S); c.style.height = `${h}px`; }
    }
    const L = trl.getContext('2d'), R = trr.getContext('2d');
    for (const [ctx, w] of [[L, 66], [R, 14]]) { ctx.setTransform(S, 0, 0, S, 0, 0); ctx.clearRect(0, 0, w, h); }
    const r = rps(), head = rowHead(), n = Math.min(h, zoomOn() ? zoom.n : ringN);
    if (!head || !r || !n) return;
    const top = head / 1000;
    const first = MARKS.findIndex(([e]) => e * r < 4);       // marks closer than 4 px: left out
    const marks = first < 0 ? MARKS : MARKS.slice(0, Math.max(1, first));
    const fine = marks[marks.length - 1][0];
    const lab = [5, 10, 30, 60, 120, 300].find((e) => e * r >= 26) || 600;   // labels at least 26 px apart
    L.font = '10px "JetBrains Mono", ui-monospace, monospace'; L.textBaseline = 'middle'; L.textAlign = 'right';
    for (let t = Math.floor(top / fine) * fine; ; t -= fine) {
      const y = Math.round((top - t) * r) + 0.5;
      if (y > n) break;
      const m = marks.find(([e]) => t % e === 0);
      if (!m) continue;
      const [e, ll, rl, col] = m;
      L.strokeStyle = R.strokeStyle = col; L.lineWidth = R.lineWidth = e >= 30 ? 1.5 : 1;
      L.beginPath(); L.moveTo(66 - ll, y); L.lineTo(66, y); L.stroke();
      R.beginPath(); R.moveTo(0, y); R.lineTo(rl, y); R.stroke();
      if (t % lab === 0 && y > 6 && y < n - 5) {
        L.fillStyle = e >= 30 ? '#bfdbfe' : e >= 10 ? '#e6e9f0' : 'rgba(163,173,191,.9)';
        L.font = `${e >= 30 ? '600 ' : ''}10px "JetBrains Mono", ui-monospace, monospace`;
        L.fillText(lab >= 60 ? hms(t * 1000).slice(0, 5) : hms(t * 1000), 66 - ll - 3, y);
      }
    }
  }
  setInterval(() => { if (rowTick() && !document.body.classList.contains('d3')) drawTimeRuler(); }, 60);
  window.bvTime = { head: rowHead, rps, steps: TSTEPS };

  // ── the VFO: step it up and down (CAT, as Set), the steps a press of each added up ──
  const vstep = g('vstep');
  vstep.value = String(UI.get('vstep', 1000));
  vstep.onchange = () => UI.set('vstep', +vstep.value);
  let vWant = 0, vTimer = 0;
  async function vSend() {
    const hz = vWant;
    g('vmsg').textContent = 'tuning…';
    try {
      const r = await fetch('/ft8/radio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hz }) });
      if (!r.ok) { const j = await r.json().catch(() => null); g('vmsg').textContent = (j && j.error) || `the bridge said ${r.status}`; return; }
      g('vmsg').textContent = '';
      await pollVfo(true);
      g('vfo').innerHTML = `${fmtRf(hz)}<small>${esc(vfoSrc)}</small>`;
    } catch { g('vmsg').textContent = 'the bridge did not answer'; }
    vWant = 0;
  }
  function vStep(dir) {
    if (!vfo) return;
    const st = +vstep.value, from = vWant || vfo;
    vWant = Math.max(1e6, Math.min(30e6, (Math.round(from / st) + dir) * st));
    g('vfo').innerHTML = `${fmtRf(vWant)}<small>…</small>`;
    clearTimeout(vTimer); vTimer = setTimeout(vSend, 450);
  }
  g('vdn').onclick = () => vStep(-1);
  g('vup').onclick = () => vStep(1);

  // ── the header: the live pill, pause, the settings popover, 2D | 3D ──
  let seenW = -1, seenS3 = -1;
  const live = UI.live(g('live'), () => paused ? 'Paused' : map && map.active ? 'Live · FPGA' : 'Live · S3', () => g('state').textContent || 'Waiting', 2500);
  setInterval(() => {
    if (!paused && (ringW !== seenW || s3wf.n !== seenS3)) { if (seenW >= 0) live.beat(); }
    seenW = ringW; seenS3 = s3wf.n;
  }, 400);
  g('pause').addEventListener('click', () => g('pause').classList.toggle('on', paused));
  UI.pop(g('setbtn'), g('setpop'));
  g('fps').value = String(UI.get('fps', 60));
  g('fps').onchange = () => { UI.set('fps', +g('fps').value); if (window.T3D) T3D.fps(+g('fps').value); };

  // ── the sidebar: the track cards' head, their pattern, the PSK Reporter card, the telemetry ──
  const recent = (t) => {                                   // decodes of the track in the last 3 minutes (the FT8 channels)
    const now = Date.now() / 1000;
    return ft8.wins.reduce((n, w) => n + (w.track === t.id && now - w.utc < 180 ? w.messages.length : 0), 0);
  };
  cardHead = function (t) {
    const s = trackSlot(t), kn = kindOf(t.type), k = trackInfo(t.id);
    const marks = [`<span class="pill" style="--c:${kn.c}">${kn.n}</span>`];
    if (t.decoder.on) {
      const e = t.decoder.engine;
      marks.push(`<span class="mark dec ${e === 'fpga' ? 'fpga' : e === 's3' ? 's3' : ''}" title="decoder: ${esc(e)}">DEC ${esc(e === 'browser' ? 'BROWSER' : e.toUpperCase())}</span>`);
    }
    marks.push(t.origin === 'detected' ? '<span class="mark org">DETECTED</span>' : '<span class="mark man">MANUAL</span>');
    if (t.record) marks.push('<span class="mark rec">REC</span>');
    if (!t.skip) marks.push('<span class="mark org" title="auto tracking may use this range">AUTO OK</span>');
    if (s) marks.push(`<span class="mark org">SLOT ${s.slot}</span>`);
    else if (t.out) marks.push(`<span class="mark org" title="${esc(t.state || '')}">OUT OF SPAN</span>`);
    else if (t.state && t.state !== 'on') marks.push(`<span class="tstate" title="${esc(t.state)}">${esc(t.state)}</span>`);
    const on = trackListening(t), far = !on && !s && Math.abs((t.lo + t.hi) / 2 - vfo) > 46000;
    const lis = `<button class="tlis${on ? ' on' : ''}${far ? ' far' : ''}" title="${on ? 'Stop listening' : far ? 'Out of reach to listen (±46 kHz of the VFO)' : 'Listen (' + listenModeOf(k).toUpperCase() + ')'}">${on ? '■' : '♪'}</button>`;
    const n = trackIsFt(t) ? recent(t) : -1;
    const act = n < 0 ? '<span class="tact"></span>' : `<span class="tact${n ? ' on' : ''}" title="decodes in the last 3 minutes"><i></i>${n}</span>`;
    return `<span class="tt">${esc(t.title)}</span>${lis}<button class="tdrop" title="Delete this track">✕</button>
      <span class="tf">${rfText(k)} <span class="tw">· ${fmtW(t.hi - t.lo)}</span></span>${act}
      <span class="ts">${marks.join('')}</span>`;
  };
  const renderCards0 = renderCards;
  renderCards = function () {
    renderCards0();
    for (const el of g('cards').children) {
      if (!el.dataset.id) continue;
      const p = trackPattern(+el.dataset.id, tracks);
      el.classList.toggle('pat1', p === 1); el.classList.toggle('pat2', p === 2);
    }
  };
  pskRow = () => '';                                       // its own card
  const renderCap0 = renderCap;
  renderCap = function () { renderCap0(); renderPsk(); };
  const ago = (s) => s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`;
  function renderPsk() {
    const d = tPsk, el = g('psk');
    if (!d) { el.innerHTML = '<dt>Status</dt><dd>not read yet</dd>'; return; }
    const ready = d.call && d.grid;
    g('psk-n').textContent = d.on ? `· ${d.spots}` : '';
    const rows = [['Status', !d.on ? 'off' : ready ? `on as ${esc(d.call)} · ${esc(d.grid)}` : '<span class="bad">no call and grid: nothing sent</span>']];
    if (d.on) {
      rows.push(['Spots sent', `${d.spots}${d.queued ? ` · ${d.queued} queued` : ''}`]);
      if (d.last_sent && d.now) rows.push(['Last upload', ago(d.now - d.last_sent)]);
      if (d.next_at && d.now && d.next_at > d.now) rows.push(['Next', `in ${Math.round((d.next_at - d.now) / 60)} min`]);
      rows.push(['Errors', d.last_error ? `<span class="bad">${esc(d.last_error)}</span>` : 'none']);
    }
    rows.push(['', `<a href="/v2/ft8#psk">settings and spots →</a>`]);
    const html = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
    if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
  }
  function renderTele() {
    const r = dMode && dMode.running, boot = dMode && dMode.slots && dMode.slots[0];
    const name = r ? (boot && boot.version === r.version ? boot.name : ({ 1: 'band', 2: 'ft8' })[r.kind] || 'design') : null;
    const ch1 = tracks.find((t) => trackIsFt(t) && t.decoder.on && t.decoder.engine !== 'browser');
    const dec = ch1 ? (ch1.decoder.engine === 'fpga' ? 'FPGA LDPC' : 'S3') : 'no FT8 channel';
    const html = `<span class="dot${r ? ' good' : ''}"></span><b>${r ? `${esc(name)} ${esc(r.version)}` : 'no FPGA'}</b>·<span>${dec}</span>·<span>${fmtW(view.span)}</span>`;
    const el = g('tele');
    if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; el.title = 'The FPGA design running, the FT8 channel 1 decoder, the span shown'; }
  }

  // the decodes: every FT8 and FT4 window band.js polls (/ft8/decodes), newest first
  let decKey = '';
  // the calls in the shared call colours (callcolor.js, as /ft8 and the web app); a click opens the
  // call's card on the FT8 page (one tab, reused)
  g('decs').addEventListener('click', (e) => {
    const c = e.target.closest('.callk');
    if (c) window.open(`/v2/ft8#call=${encodeURIComponent(c.dataset.call)}`, 'ft8');
  });
  function renderDecodes(force) {
    const rows = [];
    for (const w of ft8.wins) for (const m of w.messages) rows.push({ w, m });
    rows.sort((a, b) => b.w.utc - a.w.utc || a.m.hz - b.m.hz);
    const key = rows.length + ':' + (rows[0] ? rows[0].w.utc + rows[0].m.text : '') + ':' + tracks.map((t) => t.id).join();
    g('dec-n').textContent = rows.length || '';
    if (!force && key === decKey) return;
    decKey = key;
    if (!g('tab-dec').classList.contains('on') && !force) return;
    g('decs').innerHTML = rows.slice(0, 300).map(({ w, m }) => {
      const mode = (w.mode || 'ft8').toUpperCase(), c = w.track && trackById(w.track) ? trackColor(w.track, tracks) : modeHue(w.mode || 'ft8');
      const rf = (w.dial || w.dial_rf_hz || ft8.dial) + m.hz, cq = /^CQ /.test(m.text);
      return `<tr class="${cq ? 'cq' : ''}"><td class="m">${hms(w.utc * 1000)}</td><td><span class="mdot" style="--c:${c}"></span>${mode}</td>` +
        `<td class="m r">${fmtRf(rf)}</td><td class="m r${m.snr < 0 ? ' neg' : ''}">${m.snr > 0 ? '+' : ''}${m.snr}</td><td class="m r">${(m.dt - 0.5).toFixed(1)}</td>` +
        `<td class="msg">${colorMessage(m.text)}</td></tr>`;
    }).join('') || '<tr><td colspan="6" class="bv-empty">No FT8 or FT4 decodes in the windows the bridge keeps.</td></tr>';
  }

  // ── the drawer: tabs, collapse, its height (kept) ──
  const body = document.body;
  const setDrawer = (h) => { body.style.setProperty('--drawer-h', `${h}px`); };
  setDrawer(UI.get('drawer_h', 220));
  body.classList.toggle('dclosed', UI.get('drawer_closed', false));
  const dcol = g('dcol');
  const paintCol = () => { dcol.textContent = body.classList.contains('dclosed') ? '▴' : '▾'; dcol.title = body.classList.contains('dclosed') ? 'Open the drawer' : 'Collapse the drawer'; };
  paintCol();
  dcol.onclick = (e) => { e.stopPropagation(); body.classList.toggle('dclosed'); UI.set('drawer_closed', body.classList.contains('dclosed')); paintCol(); relayout(); };
  UI.tabs(g('dtabs'), 'band_tab', () => {
    if (body.classList.contains('dclosed')) { body.classList.remove('dclosed'); UI.set('drawer_closed', false); paintCol(); relayout(); }
    renderDecodes(true);
  });
  g('dsize').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = g('drawer').getBoundingClientRect().height;
    const mv = (ev) => { setDrawer(Math.max(90, Math.min(innerHeight * 0.7, h0 - (ev.clientY - y0)))); relayout(); };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); UI.set('drawer_h', Math.round(g('drawer').getBoundingClientRect().height)); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  });
  document.querySelector('[data-layout-reset]').addEventListener('click', () => { for (const k of ['drawer_h', 'drawer_closed', 'band_tab']) try { localStorage.removeItem('ui.' + k); } catch { /* */ } }, true);

  // ── the status bar ──
  function renderStatus() {
    const mon = map ? (map.active ? `<span class="dot good"></span>monitor <b>FPGA</b>` : s3wf.ws ? `<span class="dot good"></span>monitor <b>S3 FFT</b>` : `<span class="dot bad"></span>monitor <b>none</b>`) : '<span class="dot"></span>monitor <b>…</b>';
    const sl = track ? (track.active ? `<span class="dot good"></span>slots <b>${track.slots.filter((s) => s.on).length}/${track.slots.length}</b>` : '<span class="dot"></span>slots <b>none</b>') : '';
    const sp = map && map.active ? `spectra <b>${map.spectra}</b>` : `S3 spectra <b>${s3wf.n}</b>`;
    const html = [mon, sl, sp, `rows/s <b>${rowsPerSec.toFixed(1)}</b>`, `bins <b>${(zoomOn() ? zoom.rate / 2048 : BIN).toFixed(1)} Hz</b>`,
      `levels <b>dB over the floor</b>`, `drawn <b>${gl ? (body.classList.contains('d3') ? 'WebGL2 3D' : 'WebGL2') : 'canvas 2D'}</b>`].filter(Boolean).join('<span>·</span>');
    const el = g('status');
    if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
  }
  setInterval(() => { renderTele(); renderStatus(); renderDecodes(false); }, 1000);

  // ── the WebGL context: band.js's, with a depth buffer for the 3D view ──
  wfGl = function () {
    if (glTried) return !!gl;
    glTried = true;
    if (new URLSearchParams(location.search).get('gl') === '0') return false;
    const opts = { antialias: true, depth: true, alpha: false, preserveDrawingBuffer: false };
    try {
      gl = document.createElement('canvas').getContext('webgl2', opts);
      if (!gl || gl.getParameter(gl.MAX_TEXTURE_SIZE) < NB) { gl = null; return false; }
      glInit();
    } catch (e) { console.warn('waterfall: canvas 2D, WebGL2 failed:', e); gl = null; return false; }
    try {
      gl = canv.wf.getContext('webgl2', opts);
      canv.wf.addEventListener('webglcontextlost', (e) => { e.preventDefault(); glP = null; if (window.T3D) T3D.lost(); });
      canv.wf.addEventListener('webglcontextrestored', () => { glInit(); glProg = gl.getParameter(gl.CURRENT_PROGRAM); if (window.T3D) T3D.restored(); redrawWf(); });
      glInit();
      glProg = gl.getParameter(gl.CURRENT_PROGRAM);
      return true;
    } catch (e) { gl = null; return false; }
  };
  let glProg = null;
  const glDraw2d = glDraw;
  glDraw = function () {
    if (!glP || gl.isContextLost()) return;
    if (window.T3D && T3D.on) { T3D.request(); return; }
    gl.useProgram(glProg);
    glDraw2d();
  };
  window.bv = { glProg: () => glProg, relayout: () => relayout(), recentDecodes: recent };

  showContrast();
  addEventListener('DOMContentLoaded', () => { showContrast(); setTimeout(() => relayout(), 0); });
})();
