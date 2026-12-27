// The FT decodes page's map and contact cards (/ft8): every station the page has heard
// (ft8.js hands it the messages: ftContactsAdd), kept in this browser for 24 hours, on a
// world map from the station's locator (POST /ft8/station) with great-circle paths and
// the night side, and as cards. The map is Leaflet with OpenStreetMap tiles, loaded by
// the browser from the internet; offline, or when those cannot load, the bridge's own
// outline map (geo.js: Natural Earth 1:110m) on a canvas.
'use strict';

const CT_KEEP_S = 86400;     // contacts kept this long (this browser)
const CT_MAX = 800;
const CT_MSGS = 12;          // messages kept per contact
const CT_CARDS = 300;        // cards drawn at most
const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/';
const LEAFLET_JS_SRI = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';
const LEAFLET_CSS_SRI = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
const DARK = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;

const contacts = new Map();  // call -> {call, grid, first, last, n, snr, best, srcs: {src: utc}, cq, msgs: [{utc, text, snr, src, hz}]}
let ctSel = null;            // the selected call
let ctDirty = false;
let home = null;             // [lat, lon] of the station's locator
const mapState = {
  span: Number(store.get('map_span', '3600')),
  color: store.get('map_colour', 'country'),   // was map_color: a new key, so the country grouping shows once
  paths: store.get('map_paths', 'sel'),
  labels: store.get('map_labels', '1') === '1',
  night: store.get('map_night', '1') === '1',
  src: store.get('map_src', 'online'),
};

// ── Contacts ──────────────────────────────────────────────────────────────

function ftContactsAdd(list) {
  let changed = false;
  for (const r of list) {
    if (r.own) continue;
    const call = sender(r.text);
    if (!call) continue;
    let c = contacts.get(call);
    if (!c) { c = { call, grid: '', first: r.utc, last: r.utc, n: 0, snr: null, best: null, srcs: {}, cq: false, msgs: [] }; contacts.set(call, c); }
    if (c.msgs.some((m) => m.utc === r.utc && m.text === r.text)) continue;   // the deep pass sends a window again
    c.msgs.push({ utc: r.utc, text: r.text, snr: r.snr, src: r.src, hz: Math.round(r.hz) });
    c.msgs.sort((a, b) => a.utc - b.utc);
    if (c.msgs.length > CT_MSGS) c.msgs.splice(0, c.msgs.length - CT_MSGS);
    c.n++;
    if (r.utc >= c.last) { c.last = r.utc; if (r.snr !== undefined) c.snr = r.snr; }
    c.first = Math.min(c.first, r.utc);
    if (r.snr !== undefined && (c.best === null || r.snr > c.best)) c.best = r.snr;
    c.srcs[r.src] = Math.max(c.srcs[r.src] || 0, r.utc);
    const g = gridOf(r.text);
    if (g) { c.grid = g; callGridLearn(call, g); }
    if (r.text.trim().startsWith('CQ ')) { c.cq = true; if (r.utc >= (c.cqAt || 0)) { c.cqAt = r.utc; c.cqSrc = r.src; } }
    changed = true;
  }
  if (changed) { ctDirty = true; ftContactsShow(); }
}

// What this station sent (GET /ft8/tx, once on its way), as my own card: first in the list, its own colour.
function ftMyTx(call, m) {
  if (!call) return;
  let c = contacts.get(call);
  if (!c) { c = { call, grid: '', first: m.utc, last: m.utc, n: 0, snr: null, best: null, srcs: {}, cq: false, msgs: [] }; contacts.set(call, c); }
  c.mine = true;
  if (c.msgs.some((x) => x.utc === m.utc && x.text === m.text)) return;
  c.msgs.push({ utc: m.utc, text: m.text, hz: Math.round(m.hz), tx: true, dry: m.dry });
  c.msgs.sort((a, b) => a.utc - b.utc);
  if (c.msgs.length > CT_MSGS) c.msgs.splice(0, c.msgs.length - CT_MSGS);
  c.n++;
  c.last = Math.max(c.last, m.utc);
  c.first = Math.min(c.first, m.utc);
  const g = gridOf(m.text);
  if (g) { c.grid = g; callGridLearn(call, g); }
  if (m.text.trim().startsWith('CQ ')) c.cq = true;
  ctDirty = true;
  ctSave();
  ftContactsShow();
}

function ctPrune() {
  const now = Date.now() / 1000;
  for (const [k, c] of contacts) if (now - c.last > CT_KEEP_S) contacts.delete(k);
  if (contacts.size > CT_MAX) {
    const old = [...contacts.values()].sort((a, b) => a.last - b.last).slice(0, contacts.size - CT_MAX);
    for (const c of old) contacts.delete(c.call);
  }
}
function ctSave() {
  if (!ctDirty) return;
  ctDirty = false;
  ctPrune();
  store.set('ft8_contacts', JSON.stringify([...contacts.values()]));
}
function ctLoad() {
  try {
    for (const c of JSON.parse(store.get('ft8_contacts', '[]'))) if (c && c.call && c.msgs) { contacts.set(c.call, c); if (c.grid) callGridLearn(c.call, c.grid); }
  } catch { /* none */ }
  ctPrune();
}

const lastSrc = (c) => Object.entries(c.srcs).sort((a, b) => b[1] - a[1])[0][0];
const where = (c) => geoGrid(c.grid);
// where a call's colour comes from, for its card's tooltip
function placeTip(call) {
  const p = callPlace(call);
  return !p ? 'Colour: no known prefix' : p.how === 'grid' ? `Colour from its locator ${p.label}` : `Colour from ${p.label} (muted: no locator heard yet)`;
}
function ctColor(c, now) {
  if (c.mine) return 'var(--mark)';
  if (!Object.keys(c.srcs).length) return '#8a909c';
  if (mapState.color === 'country') return callCountryColor(c.call) || '#8a909c';   // one colour per country (the atlas at its centre)
  if (mapState.color === 'snr') {
    const v = c.snr ?? -30;
    return v >= -5 ? '#1b7837' : v >= -12 ? '#5aae61' : v >= -18 ? '#d9a03f' : '#c2410c';
  }
  if (mapState.color === 'age') {
    const a = now - c.last;
    return a < 120 ? '#1d4ed8' : a < 600 ? '#4f7fe0' : a < 3600 ? '#8aa8e6' : '#a7b0bf';
  }
  return srcColor(lastSrc(c));
}
function ctAgo(s) {
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)}`;
}
const fmtKm = (km) => `${Math.round(km).toLocaleString('en').replace(/,/g, ' ')} km`;

function visibleContacts() {
  const now = Date.now() / 1000;
  const f = $('ct-find').value.trim().toUpperCase(), cqOnly = $('ct-cq').checked;
  return [...contacts.values()].filter((c) => {
    if (c.mine) return false;                                  // my own card: first, apart (renderCards)
    if (now - c.last > mapState.span) return false;
    if (!Object.keys(c.srcs).some((s) => !hidden.has(s))) return false;
    if (cqOnly && !c.cq) return false;
    if (!f) return true;
    const co = geoCountry(c.call);
    return c.call.includes(f) || c.grid.toUpperCase().startsWith(f) || (co && co.name.toUpperCase().includes(f));
  });
}

let renderQueued = false;
function ftContactsShow() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderCards(); renderMap(); });
}

function renderCards() {
  const now = Date.now() / 1000;
  const list = visibleContacts();
  const dist = (c) => { const p = where(c); return p && home ? geoKm(home, p) : null; };
  const sorts = {
    last: (a, b) => b.last - a.last,
    far: (a, b) => (dist(b) ?? -1) - (dist(a) ?? -1),
    near: (a, b) => (dist(a) ?? 1e9) - (dist(b) ?? 1e9),
    snr: (a, b) => (b.best ?? -99) - (a.best ?? -99),
    msgs: (a, b) => b.n - a.n,
    call: (a, b) => a.call.localeCompare(b.call),
  };
  list.sort(sorts[$('ct-sort').value] || sorts.last);
  const placed = list.filter(where).length;
  // first my own card (what this station sent), then a card opened from elsewhere that the filters hide
  // (or one not heard in this browser: what is known of it)
  const mine = [...contacts.values()].filter((c) => c.mine).sort((a, b) => b.last - a.last).slice(0, 1);
  const front = [...mine];
  if (ctSel && !list.some((c) => c.call === ctSel) && !mine.some((c) => c.call === ctSel))
    front.push(contacts.get(ctSel) || { call: ctSel, grid: '', first: 0, last: 0, n: 0, snr: null, best: null, srcs: {}, cq: false, msgs: [], stub: true });
  list.unshift(...front);
  $('ct-count').textContent = `· ${list.length} heard in ${spanName()}${list.length > CT_CARDS ? `, the first ${CT_CARDS} shown` : ''}`;
  $('map-count').textContent = `· ${placed} of ${list.length} placed (a locator heard)`;
  const html = list.slice(0, CT_CARDS).map((c) => {
    const p = where(c), co = geoCountry(c.call), col = ctColor(c, now);
    const km = p && home ? geoKm(home, p) : null;
    const marks = [c.mine ? '<span class="mymark" title="What this station sent">MY TX</span>' : '',
      c.cq && !c.mine ? '<span class="cqmark" title="Called CQ">CQ</span>' : '',
      pskCalls.has(c.call) ? '<span class="pskmark" title="Spotted to PSK Reporter">PSK</span>' : '',
      workedCalls.has(c.call) ? '<span class="wkd" title="In the bridge\'s QSO log">QSO</span>' : '',
      listening.has(c.call) ? `<span class="lsnmark" title="${esc(listenTitle(listening.get(c.call)))}">LISTEN</span>` : ''].join('');
    const srcs = Object.keys(c.srcs).sort((a, b) => c.srcs[b] - c.srcs[a])
      .map((s) => `<span style="--c:${srcColor(s)}">${esc(srcName(s))}</span>`).join('');
    const last = c.msgs[c.msgs.length - 1];
    let more = '';
    if (c.call === ctSel) {
      more = '<table>' + msgGroups(c.msgs).map((g) => { const m = g[0]; return `<tr${g.length > 1 ? ` title="${esc(groupTitle(g))}"` : ''}><td>${hms(m.utc * 1000)}${g.length > 1 ? ` <span class="rep">×${g.length}</span>` : ''}</td><td class="num">${m.snr === undefined ? '' : signed(m.snr, 0)}</td>` +
        `<td class="num">${m.hz}</td><td class="trk">${m.tx ? `<span class="tag" title="${m.dry ? 'Dry run: no RF' : 'Sent on air'}">${m.dry ? 'DRY' : 'TX'}</span>` : `<span style="--c:${srcColor(m.src)}">${esc(srcName(m.src))}</span>`}</td><td class="msg">${colorMessage(m.text)}</td></tr>`; }).join('') + '</table>' +
        `<div class="cc-act"><button type="button" data-act="msgs">Its messages</button>${c.mine ? '' : listenCtl(c)}` +
        `<a href="https://www.qrz.com/db/${encodeURIComponent(c.call)}" target="_blank" rel="noopener">QRZ ↗</a>` +
        `<a href="https://pskreporter.info/pskmap.html?preset&callsign=${encodeURIComponent(c.call)}&timerange=3600" target="_blank" rel="noopener">PSK Reporter ↗</a></div>`;
    }
    return `<div class="cc${c.call === ctSel ? ' sel' : ''}${c.mine ? ' mine' : ''}" data-call="${esc(c.call)}" style="--c:${col}">` +
      `<div class="cc-h"><span class="cc-call callk" data-call="${esc(c.call)}" style="color:${callColor(c.call)}" title="${esc(placeTip(c.call))}">${esc(c.call)}</span>${co ? `<span title="${esc(co.name)}">${co.flag}</span>` : ''}${marks}<span class="cc-age" title="${c.last ? `Last ${c.mine ? 'sent' : 'heard'} ${hms(c.last * 1000)}; first ${hms(c.first * 1000)}` : 'Not heard in this browser'}">${c.last ? ctAgo(now - c.last) : '–'}</span></div>` +
      `<div class="cc-l">${co ? esc(co.name) : 'Unknown prefix'}${c.grid ? ` · <b>${esc(c.grid)}</b>` : c.mine ? '' : ' · no locator heard'}</div>` +
      (c.mine ? `<div class="cc-l">${c.n} message${c.n === 1 ? '' : 's'} sent while a page was open</div>`
        : c.stub ? '<div class="cc-l">Not heard in this browser</div>'
        : `<div class="cc-l">${km !== null ? `<b>${fmtKm(km)}</b> · ${Math.round(geoBearing(home, p))}° · ` : ''}SNR <b>${c.snr === null ? '–' : signed(c.snr, 0)}</b>${c.best !== null && c.best !== c.snr ? ` (best ${signed(c.best, 0)})` : ''} · ${c.n} msg${c.n === 1 ? '' : 's'}</div>`) +
      `<div class="cc-m" title="${esc(last ? last.text : '')}">${last ? colorMessage(last.text) : ''}</div>` +
      `<div class="trk">${srcs}</div>${more}</div>`;
  }).join('');
  const el = $('ct-cards');
  el.innerHTML = html || `<div class="empty">${contacts.size ? 'None in this time or filter.' : 'No stations heard yet: they collect while this page is open.'}</div>`;
}

// Listening for a contact's next CQ (the automation answers it at once, on the track it calls on):
// on any track, or one it was heard on; by default the track of its last CQ
const listenPick = new Map();   // call -> the track picked in its card ('0': any)
function listenTitle(l) {
  const t = l.track && trackList.find((x) => x.id === l.track);
  return `Its next CQ ${l.track ? `on ${t ? t.title : 'track ' + l.track}` : 'on any track'} is answered at once, on the track it calls on (listening ${ctAgo(l.since_s)})`;
}
function listenCtl(c) {
  if (listening.has(c.call))
    return `<button type="button" data-act="unlisten" class="lsn on" title="${esc(listenTitle(listening.get(c.call)))}">Listening… stop</button>`;
  const trks = Object.keys(c.srcs || {}).filter((s) => s[0] === 't').map((s) => trackList.find((x) => `t${x.id}` === s))
    .filter((t) => t && (t.type === 'ft8' || t.type === 'ft4'));
  const def = listenPick.get(c.call) ?? (c.cqSrc && c.cqSrc[0] === 't' && trks.some((t) => `t${t.id}` === c.cqSrc) ? c.cqSrc.slice(1) : '0');
  const sel = trks.length ? `<select class="lsn-trk" data-call="${esc(c.call)}" title="Where its CQ is listened for">` +
    `<option value="0"${def === '0' ? ' selected' : ''}>any track</option>` +
    trks.map((t) => `<option value="${t.id}"${String(t.id) === def ? ' selected' : ''}>${esc(t.title)}</option>`).join('') + '</select>' : '';
  return `<button type="button" data-act="listen" class="lsn" title="${auOn ? 'Answer its next CQ at once (the slot right after it), on the track it calls on: automation carries the QSO through' : 'Needs automation on: it answers the CQ'}"${auOn ? '' : ' disabled'}>Listen for CQ</button>${sel}`;
}
$('ct-cards').addEventListener('change', (e) => {
  const s = e.target.closest('select.lsn-trk');
  if (s) listenPick.set(s.dataset.call, s.value);
});

// A card's messages, newest first, consecutive repeats together (a step sent again, a CQ called
// again): the same text, kind (TX, dry, heard) and source, at about the same audio Hz.
function msgGroups(msgs) {
  const groups = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i], g = groups[groups.length - 1], h = g && g[0];
    if (h && h.text === m.text && !!h.tx === !!m.tx && !!h.dry === !!m.dry && h.src === m.src && Math.abs((h.hz || 0) - (m.hz || 0)) <= 10) g.push(m);
    else groups.push([m]);
  }
  return groups;
}
// a group's hover: every time it went out or was heard (with its SNR), newest first
function groupTitle(g) {
  return `${g.length} times, ${hms(g[g.length - 1].utc * 1000)} to ${hms(g[0].utc * 1000)}:\n` +
    g.map((m) => `${hms(m.utc * 1000)}${m.snr === undefined ? '' : `  ${signed(m.snr, 0)} dB`}  ${m.hz} Hz`).join('\n');
}

function spanName() { const o = $('map-span').selectedOptions[0]; return o ? `the last ${o.textContent}` : ''; }

// a callsign clicked anywhere on the page: its card, open (Contacts expanded), scrolled to and flashed
function ctOpen(call) {
  const panel = $('p-contacts');
  if (panel && panel.classList.contains('pcollapsed')) { const b = panel.querySelector('.phead button[title="Expand"]'); if (b) b.click(); }
  ctSel = call;
  renderCards();
  renderMap();
  const card = [...$('ct-cards').querySelectorAll('.cc')].find((x) => x.dataset.call === call);
  if (!card) return;
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
}

function selectCall(call, scroll) {
  ctSel = ctSel === call ? null : call;
  ftContactsShow();
  if (ctSel && scroll) requestAnimationFrame(() => { const c = $('ct-cards').querySelector('.cc.sel'); if (c) c.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
}

$('ct-cards').addEventListener('click', (e) => {
  const card = e.target.closest('.cc');
  if (!card) return;
  if (e.target.closest('a')) return;
  if (e.target.closest('select')) return;
  const b = e.target.closest('button[data-act]');
  if (b && b.dataset.act === 'listen') {
    const sel = card.querySelector('select.lsn-trk');
    listenFor(card.dataset.call, sel ? Number(sel.value) : 0);
    return;
  }
  if (b && b.dataset.act === 'unlisten') { listenFor(card.dataset.call, -1); return; }
  if (b) {
    $('filter').value = card.dataset.call;
    showMessages();
    $('msgs').closest('.card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (e.target.closest('table')) return;
  selectCall(card.dataset.call, false);
});

// ── The map: what both kinds draw ─────────────────────────────────────────

const RADG = Math.PI / 180;
function julian(ms) { return ms / 86400000 + 2440587.5; }
// the night side as a ring of [lat, lon] (the web app's FTLeafletMap.tsx way: the subsolar point)
function nightRing(date) {
  const jd = julian(date.getTime()), d = jd - 2451545.0;
  const L0 = (280.460 + 0.9856474 * d) % 360, g = ((357.528 + 0.9856003 * d) % 360) * RADG;
  const lam = (L0 + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RADG, eps = (23.439 - 0.0000004 * d) * RADG;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)) / RADG, dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const gmst = (280.46061837 + 360.98564736629 * d) % 360;
  const sunLon = ((((ra - gmst) % 360) + 540) % 360) - 180;
  const ring = [], td = Math.tan(dec);
  for (let lon = -180; lon <= 180; lon += 2) ring.push([Math.abs(td) < 1e-9 ? 0 : Math.atan(-Math.cos((lon - sunLon) * RADG) / td) / RADG, lon]);
  if (dec < 0) ring.push([90, 180], [90, -180]); else ring.push([-90, 180], [-90, -180]);
  return ring;
}
// the great circle from a to b as [lat, lon] points, longitudes unwrapped (no jumps)
function gcPoints(a, b, n = 64) {
  const v = ([la, lo]) => [Math.cos(la * RADG) * Math.cos(lo * RADG), Math.cos(la * RADG) * Math.sin(lo * RADG), Math.sin(la * RADG)];
  const va = v(a), vb = v(b);
  const d = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
  if (d < 1e-6) return [a, b];
  const out = [];
  let prev = a[1];
  for (let i = 0; i <= n; i++) {
    const t = i / n, sa = Math.sin((1 - t) * d) / Math.sin(d), sb = Math.sin(t * d) / Math.sin(d);
    const x = sa * va[0] + sb * vb[0], y = sa * va[1] + sb * vb[1], z = sa * va[2] + sb * vb[2];
    let lon = Math.atan2(y, x) / RADG;
    while (lon - prev > 180) lon -= 360;
    while (lon - prev < -180) lon += 360;
    prev = lon;
    out.push([Math.asin(z) / RADG, lon]);
  }
  return out;
}
function mapItems() {
  const now = Date.now() / 1000;
  return visibleContacts().map((c) => ({ c, p: where(c), color: ctColor(c, now) })).filter((i) => i.p)
    .sort((a, b) => (a.c.call === ctSel) - (b.c.call === ctSel) || a.c.last - b.c.last);   // the newest and the selected on top
}
function tipHtml(c) {
  const p = where(c), co = geoCountry(c.call);
  const km = p && home ? geoKm(home, p) : null;
  const last = c.msgs[c.msgs.length - 1];
  return `<b>${esc(c.call)}</b> ${co ? `${co.flag} ${esc(co.name)}` : ''}<br>${esc(c.grid)}${km !== null ? ` · ${fmtKm(km)} · ${Math.round(geoBearing(home, p))}°` : ''}<br>` +
    `SNR ${c.snr === null ? '–' : signed(c.snr, 0)} · ${c.n} msgs · ${hms(c.last * 1000)}<br>${last ? esc(last.text) : ''}`;
}
function showLegend() {
  const L = {
    country: () => {          // the countries heard, most stations first
      const n = new Map();
      for (const c of visibleContacts()) {
        const co = geoCountry(c.call), k = co ? co.name : 'Unknown prefix';
        const e = n.get(k) || { n: 0, c: callCountryColor(c.call) || '#8a909c', flag: co ? co.flag : '' };
        e.n++; n.set(k, e);
      }
      const all = [...n].sort((a, b) => b[1].n - a[1].n), top = all.slice(0, 10);
      return top.map(([k, e]) => `<span class="dot" style="--c:${e.c}" title="${e.n} station${e.n === 1 ? '' : 's'}">${e.flag} ${esc(k)}</span>`)
        .concat(all.length > top.length ? [`<span>+${all.length - top.length} more</span>`] : []);
    },
    track: () => [...new Set([...contacts.values()].filter((c) => Object.keys(c.srcs).length).map(lastSrc))].map((s) => `<span class="dot" style="--c:${srcColor(s)}">${esc(srcName(s))}</span>`),
    snr: () => [['#1b7837', '≥ −5 dB'], ['#5aae61', '−6 … −12'], ['#d9a03f', '−13 … −18'], ['#c2410c', '< −18']].map(([c, t]) => `<span class="dot" style="--c:${c}">${t}</span>`),
    age: () => [['#1d4ed8', '< 2 min'], ['#4f7fe0', '< 10 min'], ['#8aa8e6', '< 1 h'], ['#a7b0bf', 'older']].map(([c, t]) => `<span class="dot" style="--c:${c}">${t}</span>`),
  };
  $('map-legend').innerHTML = (L[mapState.color] || L.track)().join('') + (home ? '<span class="dot" style="--c:#ffd33d">this station</span>' : '');
}

function renderMap() {
  showLegend();
  if (mapState.src === 'online' && lmap) renderOnline(); else if (mapState.src !== 'online' || onlineFailed) renderOffline();
}

// ── Online: Leaflet and OpenStreetMap ─────────────────────────────────────

let lmap = null, llayer = null, onlineFailed = false, tileOk = 0, tileErr = 0, lstarting = false;
function loadLeaflet() {
  return new Promise((res, rej) => {
    if (window.L) { res(window.L); return; }
    const css = document.createElement('link');
    Object.assign(css, { rel: 'stylesheet', href: LEAFLET + 'leaflet.css', integrity: LEAFLET_CSS_SRI, crossOrigin: '' });
    document.head.appendChild(css);
    const sc = document.createElement('script');
    Object.assign(sc, { src: LEAFLET + 'leaflet.js', integrity: LEAFLET_JS_SRI, crossOrigin: '' });
    const t = setTimeout(() => rej(new Error('timed out')), 10000);
    sc.onload = () => { clearTimeout(t); if (window.L) res(window.L); else rej(new Error('no Leaflet')); };
    sc.onerror = () => { clearTimeout(t); rej(new Error('could not load')); };
    document.head.appendChild(sc);
  });
}
function note(html) { const n = $('map-note'); n.hidden = !html; n.innerHTML = html || ''; }

async function startOnline() {
  $('map-online').hidden = false;
  $('map-offline').hidden = true;
  if (lmap) { lmap.invalidateSize(); ftContactsShow(); return; }
  if (lstarting) return;                // a second call while Leaflet loads (the page opening on the map)
  lstarting = true;
  note('Loading the online map…');
  try {
    await loadLeaflet();
  } catch (e) {
    lstarting = false;
    onlineFailed = true;
    note(`The online map could not load (${esc(e.message)}: no internet?): the offline outline instead.`);
    startOffline(true);
    return;
  }
  note('');
  let v = null;
  try { v = JSON.parse(store.get('map_view', 'null')); } catch { v = null; }
  lmap = L.map('map-online', { worldCopyJump: true, minZoom: 1, maxZoom: 12, zoomSnap: 0.5, preferCanvas: true });
  lmap.setView(v ? v.c : [home ? home[0] + 10 : 15, home ? home[1] - 20 : -40], v ? v.z : 2);
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(lmap);
  tiles.on('tileload', () => { tileOk++; if (tileErr) note(''); });
  tiles.on('tileerror', () => {
    tileErr++;
    if (!tileOk && tileErr >= 6) note('The map tiles do not load (no internet?): choose Map: Offline outline.');
  });
  lmap.on('moveend', () => { const c = lmap.getCenter(); store.set('map_view', JSON.stringify({ c: [c.lat, c.lng], z: lmap.getZoom() })); });
  llayer = L.layerGroup().addTo(lmap);
  new ResizeObserver(() => { if (lmap) lmap.invalidateSize(); }).observe($('mapbox'));
  ftContactsShow();
}

function renderOnline() {
  llayer.clearLayers();
  if (mapState.night) for (const k of [-360, 0, 360])
    L.polygon(nightRing(new Date()).map(([a, o]) => [a, o + k]), { stroke: false, fillColor: '#000', fillOpacity: DARK ? 0.3 : 0.16, interactive: false }).addTo(llayer);
  const items = mapItems();
  if (home && mapState.paths !== 'none') for (const it of items) {
    const sel = it.c.call === ctSel;
    if (mapState.paths === 'sel' && !sel) continue;
    L.polyline(gcPoints(home, it.p), { color: it.color, weight: sel ? 2.5 : 1.2, opacity: sel ? 0.9 : 0.45, interactive: false }).addTo(llayer);
  }
  for (const it of items) {
    const sel = it.c.call === ctSel;
    L.circleMarker(it.p, { radius: sel ? 8 : 6, color: sel ? '#000' : '#fff', weight: sel ? 2 : 1.5, fillColor: it.color, fillOpacity: 0.95 })
      .bindTooltip(tipHtml(it.c), { className: 'mtip', direction: 'top', offset: [0, -6] })
      .on('click', () => selectCall(it.c.call, true)).addTo(llayer);
    if (mapState.labels) L.marker(it.p, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'mlabel', html: esc(it.c.call), iconSize: null, iconAnchor: [-7, 6] }) }).addTo(llayer);
  }
  if (home) L.circleMarker(home, { radius: 7, color: '#222', weight: 2, fillColor: '#ffd33d', fillOpacity: 1 }).bindTooltip('This station', { direction: 'top' }).addTo(llayer);
}

// ── Offline: the outline map on a canvas ──────────────────────────────────

const cv = $('map-offline');
let ov = null;               // {lon, lat, z}: the centre, zoom 1 = the whole width is 360°
let ovItems = [], ovHover = null, ovDrag = null;
try { ov = JSON.parse(store.get('map_view_off', 'null')); } catch { ov = null; }

function startOffline(auto) {
  $('map-online').hidden = true;
  cv.hidden = false;
  if (!auto) note('');
  if (!ov) ov = { lon: home ? home[1] - 20 : -30, lat: 15, z: 1 };
  renderOffline();
}
function ovScale(W) { return ov.z * W / 360; }
function ovClamp(W, H) {
  ov.z = Math.max(1, Math.min(24, ov.z));
  const s = ovScale(W), half = H / 2 / s;
  ov.lat = half >= 90 ? 0 : Math.max(-90 + half, Math.min(90 - half, ov.lat));
  ov.lon = ((ov.lon + 540) % 360) - 180;
}
function renderOffline() {
  if (cv.hidden) return;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  ovClamp(W, H);
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const s = ovScale(W);
  const X = (lon) => W / 2 + (lon - ov.lon) * s, Y = (lat) => H / 2 - (lat - ov.lat) * s;
  g.fillStyle = DARK ? '#1b2a33' : '#aad3df';
  g.fillRect(0, 0, W, H);
  const offs = [-360, 0, 360];
  // land, coast
  g.fillStyle = DARK ? '#2e3539' : '#f2efe9';
  g.strokeStyle = DARK ? '#5c6b74' : '#8fa3ad';
  g.lineWidth = 0.8;
  for (const k of offs) {
    if (X(-180 + k) > W || X(180 + k) < 0) continue;
    g.beginPath();
    for (const r of GEO_LAND) {
      for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10 + k), y = Y(r[i + 1] / 10); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
      g.closePath();
    }
    g.fill('evenodd');
    g.stroke();
    g.beginPath();
    for (const r of GEO_LINES) for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10 + k), y = Y(r[i + 1] / 10); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
    g.stroke();
  }
  // graticule every 30°
  g.strokeStyle = DARK ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.07)';
  g.beginPath();
  for (let lon = -540; lon <= 540; lon += 30) { g.moveTo(X(lon), Y(90)); g.lineTo(X(lon), Y(-90)); }
  for (let lat = -60; lat <= 60; lat += 30) { g.moveTo(0, Y(lat)); g.lineTo(W, Y(lat)); }
  g.stroke();
  if (mapState.night) {
    const ring = nightRing(new Date());
    g.fillStyle = DARK ? 'rgba(0,0,0,.35)' : 'rgba(0,0,0,.16)';
    for (const k of offs) { g.beginPath(); ring.forEach(([a, o], i) => (i ? g.lineTo(X(o + k), Y(a)) : g.moveTo(X(o + k), Y(a)))); g.closePath(); g.fill(); }
  }
  const items = mapItems();
  ovItems = [];
  // the copy of a point nearest the centre
  const near = (lon) => { let l = lon; while (l - ov.lon > 180) l -= 360; while (l - ov.lon < -180) l += 360; return l; };
  if (home && mapState.paths !== 'none') for (const it of items) {
    const sel = it.c.call === ctSel;
    if (mapState.paths === 'sel' && !sel) continue;
    const pts = gcPoints([home[0], near(home[1])], [it.p[0], it.p[1]]);
    g.strokeStyle = it.color;
    g.globalAlpha = sel ? 0.9 : 0.45;
    g.lineWidth = sel ? 2.5 : 1.2;
    g.beginPath();
    pts.forEach(([a, o], i) => (i ? g.lineTo(X(o), Y(a)) : g.moveTo(X(o), Y(a))));
    g.stroke();
    g.globalAlpha = 1;
  }
  g.font = '600 11px system-ui, sans-serif';
  for (const it of items) {
    const sel = it.c.call === ctSel, x = X(near(it.p[1])), y = Y(it.p[0]), r = sel ? 8 : 6;
    if (x < -20 || x > W + 20 || y < -20 || y > H + 20) continue;
    g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI);
    g.fillStyle = it.color; g.fill();
    g.lineWidth = sel ? 2 : 1.5; g.strokeStyle = sel ? '#000' : '#fff'; g.stroke();
    ovItems.push({ x, y, c: it.c });
    if (mapState.labels) {
      g.lineWidth = 3; g.strokeStyle = DARK ? '#000' : '#fff'; g.strokeText(it.c.call, x + r + 2, y + 4);
      g.fillStyle = DARK ? '#f2f4f7' : '#111'; g.fillText(it.c.call, x + r + 2, y + 4);
    }
  }
  if (home) {
    const x = X(near(home[1])), y = Y(home[0]);
    g.beginPath(); g.arc(x, y, 7, 0, 2 * Math.PI); g.fillStyle = '#ffd33d'; g.fill(); g.lineWidth = 2; g.strokeStyle = '#222'; g.stroke();
  }
  g.fillStyle = DARK ? 'rgba(255,255,255,.55)' : 'rgba(0,0,0,.5)';
  g.font = '11px system-ui, sans-serif';
  g.fillText('Natural Earth outlines (offline)', 8, H - 8);
}
function ovPick(ev) {
  const r = cv.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let best = null, bd = 10;
  for (const it of ovItems) { const d = Math.hypot(it.x - x, it.y - y); if (d < bd) { bd = d; best = it; } }
  return best;
}
cv.addEventListener('pointerdown', (e) => { ovDrag = { x: e.clientX, y: e.clientY, lon: ov.lon, lat: ov.lat, moved: false }; cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointermove', (e) => {
  if (ovDrag) {
    const s = ovScale(cv.clientWidth), dx = e.clientX - ovDrag.x, dy = e.clientY - ovDrag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) ovDrag.moved = true;
    if (ovDrag.moved) { ov.lon = ovDrag.lon - dx / s; ov.lat = ovDrag.lat + dy / s; renderOffline(); }
    return;
  }
  const it = ovPick(e), t = $('tip');
  cv.style.cursor = it ? 'pointer' : 'grab';
  if (!it) { t.style.display = 'none'; return; }
  t.innerHTML = tipHtml(it.c);
  t.style.display = 'block';
  t.style.left = `${Math.min(e.clientX + 14, window.innerWidth - t.offsetWidth - 8)}px`;
  t.style.top = `${e.clientY + 14}px`;
});
cv.addEventListener('pointerup', (e) => {
  const d = ovDrag;
  ovDrag = null;
  store.set('map_view_off', JSON.stringify(ov));
  if (d && !d.moved) { const it = ovPick(e); if (it) selectCall(it.c.call, true); }
});
cv.addEventListener('pointerleave', () => { $('tip').style.display = 'none'; });
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = cv.getBoundingClientRect(), W = cv.clientWidth, H = cv.clientHeight;
  const s0 = ovScale(W), mx = e.clientX - r.left, my = e.clientY - r.top;
  const lon = ov.lon + (mx - W / 2) / s0, lat = ov.lat - (my - H / 2) / s0;
  ov.z *= e.deltaY < 0 ? 1.25 : 0.8;
  ovClamp(W, H);
  const s1 = ovScale(W);
  ov.lon = lon - (mx - W / 2) / s1;
  ov.lat = lat + (my - H / 2) / s1;
  renderOffline();
  store.set('map_view_off', JSON.stringify(ov));
}, { passive: false });
cv.addEventListener('dblclick', () => { ov = { lon: home ? home[1] - 20 : -30, lat: 15, z: 1 }; renderOffline(); store.set('map_view_off', JSON.stringify(ov)); });
new ResizeObserver(() => renderOffline()).observe($('mapbox'));

// ── Controls ──────────────────────────────────────────────────────────────

function applySrc() {
  if (mapState.src === 'online' && !onlineFailed) startOnline(); else startOffline(false);
}
$('map-span').value = String(mapState.span);
$('map-color').value = mapState.color;
$('map-paths').value = mapState.paths;
$('map-labels').checked = mapState.labels;
$('map-night').checked = mapState.night;
$('map-src').value = mapState.src;
$('ct-sort').value = store.get('ct_sort', 'last');
$('map-span').addEventListener('change', () => { mapState.span = Number($('map-span').value); store.set('map_span', mapState.span); ftContactsShow(); });
$('map-color').addEventListener('change', () => { mapState.color = $('map-color').value; store.set('map_colour', mapState.color); ftContactsShow(); });
$('map-paths').addEventListener('change', () => { mapState.paths = $('map-paths').value; store.set('map_paths', mapState.paths); ftContactsShow(); });
$('map-labels').addEventListener('change', () => { mapState.labels = $('map-labels').checked; store.set('map_labels', mapState.labels ? '1' : '0'); ftContactsShow(); });
$('map-night').addEventListener('change', () => { mapState.night = $('map-night').checked; store.set('map_night', mapState.night ? '1' : '0'); ftContactsShow(); });
$('map-src').addEventListener('change', () => { mapState.src = $('map-src').value; store.set('map_src', mapState.src); onlineFailed = false; applySrc(); });
$('ct-sort').addEventListener('change', () => { store.set('ct_sort', $('ct-sort').value); ftContactsShow(); });
$('ct-find').addEventListener('input', ftContactsShow);
$('ct-cq').addEventListener('change', ftContactsShow);
$('ct-clear').addEventListener('click', () => { contacts.clear(); ctSel = null; ctDirty = true; ctSave(); ftContactsShow(); });
$('srcs').addEventListener('click', () => ftContactsShow());

// the map's height: drag the bar under it
{
  const box = $('mapbox'), h = Number(store.get('map_h', '0'));
  if (h) box.style.height = `${h}px`;
  $('map-resize').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = box.offsetHeight;
    const mv = (ev) => { box.style.height = `${Math.max(200, h0 + ev.clientY - y0)}px`; };
    const up = () => { document.removeEventListener('pointermove', mv); document.removeEventListener('pointerup', up); store.set('map_h', box.offsetHeight); };
    document.addEventListener('pointermove', mv);
    document.addEventListener('pointerup', up);
  });
}

async function pollHome() {
  try {
    const d = await (await fetch('/ft8/station', { cache: 'no-store' })).json();
    if (d.call && d.grid) callGridLearn(d.call, d.grid);   // my own colour from my own grid
    const p = geoGrid(d.grid);
    if (p && (!home || p[0] !== home[0] || p[1] !== home[1])) { home = p; ftContactsShow(); }
  } catch { /* next time */ }
}

ctLoad();
pollHome();
setInterval(pollHome, 60000);
setInterval(ctSave, 20000);
window.addEventListener('beforeunload', () => { ctDirty = true; ctSave(); });
setInterval(ftContactsShow, 30000);     // ages, the night side
applySrc();
ftContactsShow();
