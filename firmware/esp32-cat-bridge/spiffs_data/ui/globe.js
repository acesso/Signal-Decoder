// /ft8's globe and the flat map's QSO lines (doc/plans/bridge-web-ui/PLAN.md, phase 8), modelled
// on Stratolink's dashboard. The drawing is the web app's own (doc/plans/web-app-ui/PLAN.md,
// phase 2): ui/views.js, built from src/lib/views and src/lib/models/qsos.ts. This file is the
// page's side of it: the [ Globe | Map ] toggle, the map styles and layers, the key, the QSO list,
// and the hooks into ftmap.js that feed the QSO book. No new polls: it reads the contacts, the
// station's grid and the decodes the page already has.
// The QSO lines: every QSO the page hears (ours and other stations'), from the decodes ft8.js hands
// ftmap.js (ftContactsAdd) and what we sent (ftMyTx), as a straight line from station to station,
// glowing in its track's shade, a light running from the sender for each message. The map under
// the globe is offline (geo.js's outlines) or online, loaded by this browser from the internet
// (NASA GIBS, Esri, OpenStreetMap), all of it painted on the ground; only callsigns float.
'use strict';
(() => {
  const $g = (id) => document.getElementById(id);
  const box = $g('mapbox'), panel = $g('p-map'), V = window.SDViews;
  if (!box || !panel || !V) return;

  // ── the page's parts: the toggle, the boxes, the overlays ──
  panel.querySelector('.mapbar').insertAdjacentHTML('afterbegin',
    '<span class="ui-seg" id="g-seg" title="The globe, or the flat map"><button data-v="globe">Globe</button><button data-v="map">Map</button></span>' +
    '<label class="g-grid2" title="The Maidenhead locator grid: fields, squares and subsquares as you zoom in"><input type="checkbox" id="g-grid2"> Grid</label>' +
    '<span class="g-srcl" title="Satellite, Terrain and Streets: imagery or relief with names, borders and roads (NASA GIBS, Esri), or the flat map’s OpenStreetMap, loaded by this browser from the internet; Outline: offline, the outlines from the bridge">Globe map ' +
    '<span class="ui-seg" id="g-src">' + V.SOURCES.map((s) => `<button data-v="${s.v}">${s.label}</button>`).join('') + '</span></span>');
  box.insertAdjacentHTML('beforeend', `
    <div id="g-box" class="mapfill"></div><canvas id="g-2d" class="mapfill"></canvas>
    <div class="g-key ui-glassbox" id="g-key"><button class="g-kx" id="g-kx" title="Collapse">▾</button><b>Key</b>
      <div class="g-kb"><span><i class="kd"></i>station (its grid)</span><span><i class="kd h"></i>station (its country)</span>
      <span><i class="kd me"></i>this station</span><span><i class="kl"></i>a QSO, a light per message</span>
      <span><i class="kr"></i>1 000 · 5 000 · 10 000 km round the selected station</span><span><i class="kn"></i>night, the grey line</span></div></div>
    <div class="g-qso ui-glassbox" id="g-qso">
      <div class="g-qh"><b>QSOs</b><span id="g-qn"></span><span class="ui-grow"></span>
        <button data-q="ours" title="Only ours">Ours</button><button data-q="live" title="Every live QSO">All live</button><button data-q="none" title="No lines">None</button></div>
      <div class="g-ql" id="g-ql"></div></div>
    <div class="g-layers" id="g-layers">
      <label><input type="checkbox" data-l="lines"> QSO lines</label><label><input type="checkbox" data-l="rings"> Rings</label>
      <label><input type="checkbox" data-l="night"> Day/night</label><label><input type="checkbox" data-l="labels"> Labels</label>
      <label class="g-web g-names"><input type="checkbox" data-l="names"> Names</label><label class="g-web g-roads"><input type="checkbox" data-l="roads"> Roads</label><label title="The Maidenhead locator grid: fields, squares and subsquares as you zoom in"><input type="checkbox" data-l="grid"> Grid</label></div>`);
  $g('g-kx').onclick = () => { const k = $g('g-key'); k.classList.toggle('shut'); $g('g-kx').textContent = k.classList.contains('shut') ? '▸' : '▾'; UI.set('g_key_shut', k.classList.contains('shut')); };
  if (UI.get('g_key_shut', false)) { $g('g-key').classList.add('shut'); $g('g-kx').textContent = '▸'; }

  // ── the QSO book: the decodes and what we sent ──
  const myCall = () => ($g('st-call') && $g('st-call').value.trim().toUpperCase()) || '';
  let listDirty = true;
  const book = new V.QsoBook({ myCall, onChange: () => { listDirty = true; dirty(); } }, UI.get('g_ours', true));
  const ftContactsAdd0 = ftContactsAdd;
  ftContactsAdd = function (list) {
    ftContactsAdd0(list);
    for (const r of list) if (!r.own) book.add(r.text, r.utc, r.mode, r.src, false);
    placesChanged();
  };
  const ftMyTx0 = ftMyTx;
  ftMyTx = function (call, m) {
    ftMyTx0(call, m);
    book.add(m.text, m.utc, 'ft8', null, true);
  };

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
        const la = p[0] * Math.PI / 180, lo = p[1] * Math.PI / 180;
        x += Math.cos(la) * Math.sin(lo); y += Math.sin(la); z += Math.cos(la) * Math.cos(lo); n++;
      }
      ccPos.set(co.cc, { at: Date.now(), p: n ? [Math.asin(y / Math.hypot(x, y, z)) * 180 / Math.PI, Math.atan2(x, z) * 180 / Math.PI] : null });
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
  const qColor = (q) => q.mine ? '#60a5fa' : q.src ? srcColor(q.src) : modeHue(q.mode);
  const store = { get: (k, d) => UI.get(k, d), set: (k, v) => UI.set(k, v) };

  // ── the globe ──
  const globe = new V.GlobeView($g('g-box'), {
    book, placeOf, home: () => home, myCall, store,
    selected: () => ctSel,
    select: (call) => selectCall(call, true),
    qsoColor: qColor,
    stations: () => {
      const now = Date.now() / 1000;
      return visibleContacts().map((c) => { const col = ctColor(c, now); return { call: c.call, color: col.startsWith('#') ? col : '#60a5fa', alpha: c.call === ctSel ? 1 : 0.85 }; });
    },
    label: (call, me) => { const el = document.createElement('div'); el.innerHTML = me ? `<b>${esc(call)}</b>` : callHtml(call); return el; },
    tip: (call, e, exact) => {
      const t = $g('tip'), c = call && contacts.get(call);
      if (!t) return;
      if (!c) { t.style.display = 'none'; return; }
      t.innerHTML = tipHtml(c) + (exact ? '' : '<br><i>placed by its country</i>');
      t.style.display = 'block';
      t.style.left = `${Math.min(e.clientX + 14, innerWidth - t.offsetWidth - 8)}px`; t.style.top = `${e.clientY + 14}px`;
    },
    land: () => Promise.resolve({ rings: GEO_LAND, lines: GEO_LINES }),
    defaults: { src: mapState.src === 'online' ? 'web' : 'off', layers: { night: mapState.night, labels: mapState.labels } },
  });
  const layers = globe.layers;
  function placesChanged() { globe.placesChanged(); dirty(); }

  // ── the flat map (Map): the same QSO lines on a canvas over Leaflet or the offline outline ──
  const onlineMap = () => mapState.src === 'online' && lmap && !onlineFailed && !$g('map-online').hidden;
  let marked = null, markedAt = 0;
  const overlay = new V.QsoOverlay($g('g-2d'), {
    book, placeOf, qsoColor: qColor, callColor,
    selected: () => ctSel,
    labels: () => mapState.labels,
    grid: () => layers.grid,
    marked: (call) => {                                       // the calls the map shows itself, fresh each frame
      if (!marked || performance.now() - markedAt > 50) { marked = new Set(mapItems().map((it) => it.c.call)); markedAt = performance.now(); }
      return marked.has(call);
    },
    // this view's projection: [x, y] in the box for [lat, lon], and the longitude at its centre
    projection: (W, H) => {
      if (onlineMap()) {
        const b = lmap.getBounds();
        return { c: lmap.getCenter().lng, at: (la, lo) => { const p = lmap.latLngToContainerPoint([la, lo]); return [p.x, p.y]; }, bounds: { w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth() } };
      }
      if (!ov) return null;
      const s = ovScale(W);
      return { c: ov.lon, at: (la, lo) => [W / 2 + (lo - ov.lon) * s, H / 2 - (la - ov.lat) * s], bounds: { w: ov.lon - W / 2 / s, e: ov.lon + W / 2 / s, s: ov.lat - H / 2 / s, n: ov.lat + H / 2 / s } };
    },
  });
  let hooked = false;
  function dirty() {
    if (listDirty) listSoon();
    if (mode === 'map') {
      if (!hooked && lmap) {                                  // Leaflet up: follow its moves; its zoom buttons out of the list's way
        hooked = true;
        lmap.on('move zoom zoomend moveend resize viewreset', overlay.dirty);
        if (lmap.zoomControl) lmap.zoomControl.setPosition('topright');
      }
      overlay.dirty();
    } else globe.dirty();
  }
  document.addEventListener('callcolor', () => dirty());   // a call's grid learned: its colour on the canvas

  // ── the controls ──
  const grid2 = $g('g-grid2');
  const setLayer = (k, v) => {
    globe.setLayer(k, v);
    for (const c of $g('g-layers').querySelectorAll(`[data-l="${k}"]`)) c.checked = v;
    if (k === 'grid') grid2.checked = v;
    dirty();
  };
  grid2.checked = !!layers.grid;
  grid2.onchange = () => setLayer('grid', grid2.checked);
  for (const c of $g('g-layers').querySelectorAll('input')) { c.checked = !!layers[c.dataset.l]; c.onchange = () => setLayer(c.dataset.l, c.checked); }

  // ── the QSO list: click a row for its line (and the view moves to it) ──
  const ago = (s) => s < 60 ? 'now' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h`;
  let listQ = false;
  function listSoon() { if (!listQ) { listQ = true; requestAnimationFrame(renderList); } }
  function renderList() {
    listQ = false;
    book.refreshMine(); book.prune(ctSel);
    listDirty = false;
    const now = Date.now() / 1000, list = book.list(ctSel), shown = new Set(book.shown(ctSel));
    $g('g-qn').textContent = book.qsos.size ? `· ${book.qsos.size}` : '';
    for (const b of $g('g-qso').querySelectorAll('button[data-q]')) b.classList.toggle('on', (b.dataset.q === 'ours' && book.sel.auto && !book.sel.live) || (b.dataset.q === 'live' && book.sel.live));
    $g('g-ql').innerHTML = list.map((q) => {
      const on = shown.has(q), pl = !!placeOf(q.a) && !!placeOf(q.b);
      return `<div class="g-qr${on ? ' on' : ''}${q.mine ? ' mine' : ''}${pl ? '' : ' far'}" data-k="${esc(q.key)}" style="--c:${qColor(q)}" title="${pl ? 'Click: its line' : 'No position for one of the calls yet'}">` +
        `<i></i><span class="cs">${callHtml(q.a)} <span class="x">⇄</span> ${callHtml(q.b)}</span><span class="st${q.done ? ' done' : ''}">${V.STEP_LABEL[q.step]}</span><span class="ag">${ago(now - q.last)}</span></div>`;
    }).join('') || '<div class="g-qe">No QSOs heard yet: every exchange the page decodes (ours and other stations\') shows here.</div>';
  }
  $g('g-ql').addEventListener('click', (e) => {
    const r = e.target.closest('.g-qr');
    if (!r) return;
    if (e.target.closest('.callk')) { selectCall(e.target.closest('.callk').dataset.call, true); return; }
    const q = book.qsos.get(r.dataset.k);
    if (q && book.toggle(q.key, ctSel)) { if (mode === 'map') focus2d(q); else globe.toQso(q); }
  });
  $g('g-qso').querySelector('.g-qh').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-q]');
    if (!b) return;
    book.choose(b.dataset.q);
    UI.set('g_ours', book.sel.auto);
  });
  setInterval(() => { listDirty = true; dirty(); }, 15000);   // ages, fades

  // a row clicked on the flat map: the map moves to fit its line
  function focus2d(q) {
    const gq = overlay.path(q);
    if (!gq) return;
    const [a, b] = [gq.pts[0], gq.pts[gq.pts.length - 1]], mid = gq.pts[gq.pts.length >> 1];
    if (onlineMap()) { lmap.fitBounds([a, b], { padding: [80, 80], maxZoom: 7 }); return; }
    if (!ov) return;
    const span = Math.max(Math.abs(b[1] - a[1]) * 1.4, Math.abs(b[0] - a[0]) * 2.2, 8);
    ov.lon = mid[1]; ov.lat = mid[0]; ov.z = Math.max(1, Math.min(24, 360 / span));
    renderOffline();
  }
  const renderOffline0 = renderOffline;
  renderOffline = function () { renderOffline0(); overlay.dirty(); };

  // a card opened anywhere (the decodes, the cards, the log): the globe eases round to its station
  const selectCall0 = selectCall;
  selectCall = function (call, scroll) {
    selectCall0(call, scroll);
    if (ctSel === call) globe.toStation(call);
    listDirty = true; dirty();
  };
  const ctOpen0 = ctOpen;
  ctOpen = function (call) {
    ctOpen0(call);
    globe.toStation(call);
    listDirty = true; dirty();
  };
  const renderMap0 = renderMap;
  renderMap = function () { renderMap0(); placesChanged(); };

  // ── Globe or Map ──
  let mode = globe.ok ? UI.get('ft8_view', 'globe') : 'map';
  const hideIn = [$g('map-paths'), $g('map-src')].map((x) => x && x.closest('label')).filter(Boolean);
  const srcSel = $g('g-src');
  function applyGlobeSrc() {
    box.classList.toggle('g-online', globe.src !== 'off'); box.classList.toggle('g-map', globe.src === 'map');
    dirty();
  }
  UI.seg(srcSel, globe.src, (v) => { globe.setSource(v); applyGlobeSrc(); });
  function setMode(m) {
    mode = m;
    UI.set('ft8_view', m);
    srcSel.closest('.g-srcl').hidden = m !== 'globe'; grid2.closest('label').hidden = m === 'globe';
    box.classList.toggle('globe-on', m === 'globe');
    panel.classList.toggle('globe-on', m === 'globe');
    for (const l of hideIn) l.hidden = m === 'globe';
    globe.setActive(m === 'globe');
    overlay.setActive(m === 'map');
    if (m === 'globe') { if (!home && !UI.get('g_cam', null)) globe.easeTo(0, 0); applyGlobeSrc(); }
    else { applySrc(); renderMap0(); dirty(); }
  }
  const segSet = UI.seg($g('g-seg'), mode, setMode);
  if (!globe.ok) { const b = $g('g-seg').querySelector('[data-v="globe"]'); b.disabled = true; b.title = 'The globe needs WebGL2'; }
  setMode(mode); segSet(mode);
  // first time: the globe turned to this station (once its grid is known)
  const homeT = setInterval(() => { if (home) { clearInterval(homeT); dirty(); } }, 500);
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
  for (const c of contacts.values()) for (const m of c.msgs || []) book.add(m.text, m.utc, 'ft8', m.src, !!m.tx);
  for (const q of book.qsos.values()) { q.pulses = []; q.born = 0; }
  listDirty = true; dirty();
})();
