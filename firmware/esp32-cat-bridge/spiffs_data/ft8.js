// The FT decodes page (/ft8): polls GET /ft8/decodes, keeps the messages every FT channel the
// bridge decodes itself (FT8 channel 1 quick then deep, channels 2-3 quick, or FT4 quick then deep) heard while it is open,
// tagged with their track (GET /tracks), and draws channel 1's receiver over its last 80 windows.
'use strict';

const POLL_MS = 3000;
const MAX_ROWS = 600;
const STATION_S = 600;
const BUDGET_S = 1.5;

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } },
};

let rows = [];               // {wkey, utc, ch, track, src, mode, seq, dt, hz, score, snr, text, own, via}, newest window first
const seenWindows = new Map();   // wkey (mode:utc:ch) -> its state then ("p" pending, "f" final, and its count)
const pendingWins = new Set();   // wkeys whose deep pass is still running
let seq = 0;
let trackList = [];          // GET /tracks: titles and types
let ch1Track = 0;            // the track on FT8 channel 1 (its receiver: the tiles, charts, automation)
const hidden = new Set(JSON.parse(store.get('ft8_hide', '[]')));   // sources not shown (src keys)
let history = [];            // [utc, decoded, candidates, used, after_ms, dt_ms, drift_ms, quick_ms]
let rxOn = true;
let workedCalls = new Set();   // calls in the bridge's QSO log (its last 100)
let online = true;

const pad = (n) => String(n).padStart(2, '0');
const hms = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const hm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const signed = (v, digits = 1) => (v > 0 ? '+' : '') + v.toFixed(digits);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Callsign colours: callColor() and colorMessage() come from callcolor.js (shared with the band monitor).

// ── Message parsing ───────────────────────────────────────────────────────

const GRID = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/;
const GRID_RE = GRID;
function words(text) { return text.trim().split(/\s+/); }
// The sender: the second word, or for a CQ the first word after CQ with a digit.
function sender(text) {
  const w = words(text);
  if (w.length < 2) return null;
  let c = null;
  if (w[0] === 'CQ') c = w.slice(1).find((x) => /\d/.test(x) && !GRID.test(x)) || null;
  else c = w[1];
  if (c && /^<[^.].*>$/.test(c)) c = c.slice(1, -1);   // a hashed call shown by name: <PI26SANTA>
  if (!c || c.startsWith('<') || !/\d/.test(c) || c.length < 3) return null;
  return c;
}
// a callsign a standard message carries (prefix, area digit, up to 3 letters, /P /R)
const STD_CALL = /^(?=[A-Z0-9]{0,2}[A-Z])[A-Z0-9]{1,2}[0-9][A-Z]{0,3}(\/[PR])?$/;
// what the bridge can answer: a standard call, or a longer one (PI26SANTA, PJ4/K1ABC; the bridge
// takes it once its receivers decoded it as a callsign, not a free text's word)
const isCall = (c) => STD_CALL.test(c) || (c.length <= 11 && /^[A-Z0-9][A-Z0-9/]*[A-Z0-9]$/.test(c) && /\d/.test(c) && /[A-Z]/.test(c) && !GRID.test(c) && c !== 'RR73');
function gridOf(text) {
  const w = words(text);
  const last = w[w.length - 1];
  return GRID.test(last) && last !== 'RR73' ? last : '';
}
function kind(text, mycall) {
  const w = words(text);
  if (mycall && w[0] === mycall) return 'tome';
  if (w[0] === 'CQ') return 'cq';
  const last = w[w.length - 1];
  if (last === 'RR73' || last === '73' || last === 'RRR') return 'end';
  return '';
}

// ── Polling ───────────────────────────────────────────────────────────────

// ── Sources: a track's FT8 channel, or channel 1 on the audio input ───────

// a window's source key: the track it came from, else its channel (no track: the dial, or audio)
const srcOf = (w) => (w.track ? `t${w.track}` : w.ch === 1 && !w.dial_rf_hz ? 'audio' : `c${w.ch}`);
function srcName(src) {
  if (src === 'audio') return 'Audio input';
  if (src[0] === 'c') return `Channel ${src.slice(1)}`;
  const t = trackList.find((x) => `t${x.id}` === src);
  return t ? t.title : `Track ${src.slice(1)}`;
}
function srcColor(src) {         // a track's colour (colors.js, every page's), else one from its name
  const t = src[0] === 't' && trackList.find((x) => `t${x.id}` === src);
  return t ? trackColor(t.id, trackList) : keyColor(src, trackList);
}
async function pollTracks() {
  try {
    const d = await (await fetch('/tracks', { cache: 'no-store' })).json();
    trackList = d.tracks || [];
    ch1Track = d.capacity && d.capacity.ft8 ? d.capacity.ft8.track || 0 : 0;
    showRxOf();
    showMessages();
    fillTxTracks();
    if (psk) showPsk();        // the spots' track names
  } catch { /* next poll */ }
}
let lastCh1 = null;              // channel 1's newest window (its dial, track)
function showRxOf() {
  const w = lastCh1, src = w ? srcOf(w) : ch1Track ? `t${ch1Track}` : null;
  const dial = w && w.dial_rf_hz ? ` · ${(w.dial_rf_hz / 1e6).toFixed(3)} MHz` : '';
  $('rx-of').innerHTML = src ? `FT8 channel 1 receiver: <b style="color:${srcColor(src)}">${esc(srcName(src))}</b>${dial} (the tiles, charts and automation below)`
    : 'FT8 channel 1 receiver';
}

// one window's messages into rows: new, or again with the deep pass's (in place of the quick ones)
function takeWindow(w) {
  const mode = w.mode || 'ft8', key = `${mode}:${w.utc}:${w.ch || 1}`, state = `${w.pending ? 'p' : 'f'}${w.messages.length}`;
  if (seenWindows.get(key) === state) return false;
  seenWindows.set(key, state);
  if (w.pending) pendingWins.add(key); else pendingWins.delete(key);
  const src = srcOf(w), ch = w.ch || 1;
  rows = rows.filter((r) => r.wkey !== key);
  const fresh = w.messages.map((m) => ({ wkey: key, utc: w.utc, ch, track: w.track || 0, src, mode, seq: seq++, dt: m.dt - 0.5, hz: m.hz,
                                         score: m.score, snr: m.snr, text: m.text, own: !!w.loop, via: m.via || 'quick' }));
  rows = fresh.concat(rows);
  if (typeof ftContactsAdd === 'function') ftContactsAdd(fresh);
  return true;
}

async function poll() {
  try {
    const d = await (await fetch('/ft8/decodes', { cache: 'no-store' })).json();
    online = true;
    rxOn = d.on;
    let added = false;
    const wins = (d.recent || []).map((w) => ({ ...w, ch: w.ch || 1 }))
      .concat((d.channels || []).flatMap((c) => c.recent.map((w) => ({ ...w, ch: w.ch || c.ch }))));
    for (const w of wins.sort((a, b) => a.utc - b.utc)) added = takeWindow(w) || added;
    if (d.recent && d.recent[0]) { lastCh1 = { ...d.recent[0], ch: 1 }; showRxOf(); }
    // newest window first; in a window the channels in order, each in its decode order
    rows.sort((a, b) => b.utc - a.utc || a.ch - b.ch || a.seq - b.seq);
    if (rows.length > MAX_ROWS) rows.length = MAX_ROWS;
    for (const k of seenWindows.keys()) if (!rows.some((r) => r.wkey === k) && seenWindows.size > 64) seenWindows.delete(k);
    history = d.history || [];
    showState(d);
    showTiles(d);
    drawCharts();
    if (added) { showMessages(); showStations(); }
  } catch {
    online = false;
    showState(null);
  }
}

function showState(d) {
  const el = $('state');
  const state = d ? d.state : 'down';
  const label = { listening: 'Listening', decoding: 'Decoding', waiting_for_clock: 'Waiting for NTP', no_audio: 'No audio', benchmark: 'Benchmark', off: 'Off', down: 'Bridge unreachable' }[state] || state;
  el.textContent = label;
  el.className = `badge ${state}`;
  $('rx-toggle').textContent = rxOn ? 'Turn receiver off' : 'Turn receiver on';
}

function showTiles(d) {
  const last = d.recent[0];
  $('t-dec').textContent = last ? last.decoded : '–';
  $('t-dec-s').textContent = last ? `decodes, ${last.used} of ${last.candidates} candidates tried` : 'decodes';
  $('t-stn').textContent = d.stations_10min;
  // the quick decode (ft8_lib, to the automation at once), the deep pass after it, and both
  const fin = d.recent.find((w) => !w.pending) || last;   // a window whose deep pass is done
  const after = fin ? fin.done_at_s - 15 : null;
  const quick = fin ? (fin.quick_at_s ?? fin.done_at_s) - 15 : null;
  const deep = after !== null && quick !== null && fin.quick_at_s ? after - quick : null;
  const a = $('t-after');
  a.textContent = quick === null ? '–' : `${quick.toFixed(2)} s`;
  a.style.color = quick !== null && quick > BUDGET_S ? 'var(--bad)' : '';
  // means over the last 20 windows that had a deep pass
  const hs = history.slice(-20).filter((h) => h[7] !== undefined && h[4] - h[7] > 50);
  const mean = (f) => hs.reduce((t, h) => t + f(h), 0) / hs.length / 1000;
  $('t-after-s').textContent = `after the window, budget ${BUDGET_S} s` + (hs.length ? `; mean ${mean((h) => h[7]).toFixed(2)} s` : '');
  $('t-deep').textContent = deep === null ? '–' : `${deep.toFixed(1)} s`;
  $('t-deep-s').textContent = deep === null ? 'no deep pass' : `after the quick decode${hs.length ? `; mean ${mean((h) => h[4] - h[7]).toFixed(1)} s` : ''}`;
  $('t-total').textContent = after === null ? '–' : `${after.toFixed(1)} s`;
  $('t-total-s').textContent = `after the window, both passes${hs.length ? `; mean ${mean((h) => h[4]).toFixed(1)} s` : ''}`;
  const dt = $('t-dt');
  dt.textContent = d.mean_dt === null ? '–' : `${signed(d.mean_dt, 2)} s`;
  dt.style.color = d.mean_dt !== null && Math.abs(d.mean_dt) > 0.5 ? 'var(--bad)' : '';
  $('t-win').textContent = d.windows;
  $('t-win-s').textContent = `since start, ${d.cores} cores`;
  $('t-drift').textContent = last ? `${last.drift_ms} ms` : '–';
}

// ── Charts (inline SVG) ───────────────────────────────────────────────────

const SVGNS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

// One chart: x = the windows (oldest left), y from lo to hi with `ticks`.
// draw(g, x, y, bw) adds the marks; tipFor(i) gives the hover text.
function chart(svg, { lo, hi, ticks, fmt, draw, ref }) {
  svg.innerHTML = '';
  const W = svg.clientWidth || 400, H = svg.clientHeight || 120;
  const L = 34, R = 6, T = 6, B = 18;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const n = Math.max(history.length, 1), slots = 80;
  const bw = (W - L - R) / slots;
  const x = (i) => L + (slots - n + i) * bw;          // the newest on the right edge
  const y = (v) => T + (H - T - B) * (1 - (Math.min(Math.max(v, lo), hi) - lo) / (hi - lo || 1));
  const axis = el('g', {}, svg);
  for (const t of ticks) {
    el('line', { x1: L, x2: W - R, y1: y(t), y2: y(t), stroke: 'var(--grid)', 'stroke-width': 1 }, axis);
    const lab = el('text', { x: L - 6, y: y(t) + 4, 'text-anchor': 'end', 'font-size': 11, fill: 'var(--muted)' }, axis);
    lab.textContent = fmt(t);
  }
  if (history.length) {
    const first = el('text', { x: x(0), y: H - 4, 'font-size': 11, fill: 'var(--muted)' }, axis);
    first.textContent = hm(history[0][0] * 1000);
    if (W - R - x(0) > 70) {  // no second label on top of the first while the history is short
      const lastLab = el('text', { x: W - R, y: H - 4, 'text-anchor': 'end', 'font-size': 11, fill: 'var(--muted)' }, axis);
      lastLab.textContent = hm(history[history.length - 1][0] * 1000);
    }
  }
  if (ref !== undefined)
    el('line', { x1: L, x2: W - R, y1: y(ref), y2: y(ref), stroke: 'var(--warn)', 'stroke-width': 1.5, 'stroke-dasharray': '4 3' }, svg);
  draw(el('g', {}, svg), x, y, bw);
  // hover: a column per window, wider than the mark
  const hit = el('g', {}, svg);
  history.forEach((h, i) => {
    const r = el('rect', { x: x(i), y: T, width: Math.max(bw, 1), height: H - T - B, fill: 'transparent' }, hit);
    r.addEventListener('mousemove', (e) => tip(e, h));
    r.addEventListener('mouseleave', () => { $('tip').style.display = 'none'; });
  });
}

function tip(e, h) {
  const [utc, dec, cand, used, after, dt, drift, quick = after] = h;
  const t = $('tip');
  t.innerHTML = `<b>${hms(utc * 1000)}</b><br>${dec} decoded · ${used}/${cand} candidates<br>` +
    `quick ${(quick / 1000).toFixed(2)} s${after - quick > 50 ? ` · deep ${((after - quick) / 1000).toFixed(1)} s · total ${(after / 1000).toFixed(1)} s` : ''}<br>DT ${dec ? signed(dt / 1000, 2) + ' s' : '–'} · drift ${drift} ms`;
  t.style.display = 'block';
  const x = Math.min(e.clientX + 14, window.innerWidth - t.offsetWidth - 8);
  t.style.left = `${x}px`;
  t.style.top = `${e.clientY + 14}px`;
}

function niceMax(v, step) { return Math.max(step, Math.ceil(v / step) * step); }

function drawCharts() {
  const maxCand = niceMax(Math.max(0, ...history.map((h) => h[3])), 10);
  chart($('c-dec'), {
    lo: 0, hi: maxCand, ticks: [0, maxCand / 2, maxCand], fmt: (v) => String(v),
    draw(g, x, y, bw) {
      const w = Math.max(bw - 1, 1);
      history.forEach((h, i) => {
        el('rect', { x: x(i), y: y(h[3]), width: w, height: y(0) - y(h[3]), fill: 'var(--mark2)', rx: 1 }, g);
        if (h[1]) el('rect', { x: x(i), y: y(h[1]), width: w, height: y(0) - y(h[1]), fill: 'var(--mark)', rx: 1 }, g);
      });
    },
  });
  const maxAfter = Math.max(2, ...history.map((h) => h[4] / 1000));
  chart($('c-after'), {
    lo: 0, hi: Math.ceil(maxAfter), ticks: [0, 1, Math.ceil(maxAfter)].filter((v, i, a) => a.indexOf(v) === i), fmt: (v) => `${v} s`,
    ref: BUDGET_S, draw(g, x, y, bw) {
      // a bar per window: the quick decode (solid), the deep pass on top of it (light): the total
      const w = Math.max(bw - 1, 1);
      history.forEach((h, i) => {
        const q = (h[7] ?? h[4]) / 1000, t = h[4] / 1000;
        if (t > q) el('rect', { x: x(i), y: y(t), width: w, height: y(q) - y(t), fill: 'var(--mark2)', rx: 1 }, g);
        el('rect', { x: x(i), y: y(q), width: w, height: y(0) - y(q), fill: 'var(--mark)', rx: 1 }, g);
      });
    },
  });
  chart($('c-dt'), {
    lo: -1, hi: 1, ticks: [-1, -0.5, 0, 0.5, 1], fmt: (v) => signed(v, 1),
    draw(g, x, y, bw) {
      el('rect', { x: 34, y: y(0.5), width: 80 * bw, height: y(-0.5) - y(0.5), fill: 'var(--grid)', opacity: 0.6 }, g);
      line(g, x, y, bw, (h) => (h[1] ? h[5] / 1000 : null));
    },
  });
}

function line(g, x, y, bw, val, stroke = 'var(--mark)') {
  let d = '';
  history.forEach((h, i) => {
    const v = val(h);
    if (v === null) return;
    d += `${d ? 'L' : 'M'}${(x(i) + bw / 2).toFixed(1)},${y(v).toFixed(1)}`;
  });
  if (d) el('path', { d, fill: 'none', stroke, 'stroke-width': 2, 'stroke-linejoin': 'round' }, g);
}

// ── Messages and stations ─────────────────────────────────────────────────

const shownRow = (r) => !hidden.has(r.src);

// the filter: a button per source heard (and the tracks on the FT8 channels now), its messages counted
function showSources() {
  const counts = new Map();
  for (const r of rows) counts.set(r.src, (counts.get(r.src) || 0) + 1);
  for (const t of trackList) if ((t.type === 'ft8' || t.type === 'ft4') && t.decoder && t.decoder.on && t.decoder.engine !== 'browser' && !counts.has(`t${t.id}`)) counts.set(`t${t.id}`, 0);
  const srcs = [...counts.keys()].sort((a, b) => srcName(a).localeCompare(srcName(b)));
  const html = srcs.length ? `<span class="k">Show</span>` + srcs.map((s) =>
    `<button type="button" data-src="${esc(s)}" class="${hidden.has(s) ? 'off' : ''}" style="--c:${srcColor(s)}" title="${hidden.has(s) ? 'Hidden: click to show' : 'Click to hide'}">${esc(srcName(s))}<span class="n">${counts.get(s)}</span></button>`).join('')
    : '<span class="k">No FT channel decoding yet: an FT8 track with its decoder on the FPGA or the S3 (band page)</span>';
  if ($('srcs').dataset.h !== html) { $('srcs').innerHTML = html; $('srcs').dataset.h = html; }
}
$('srcs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (!b) return;
  const s = b.dataset.src;
  if (hidden.has(s)) hidden.delete(s); else hidden.add(s);
  store.set('ft8_hide', JSON.stringify([...hidden]));
  showMessages(); showStations();
});

function showMessages() {
  showSources();
  const mycall = $('mycall').value.trim().toUpperCase();
  const f = $('filter').value.trim().toUpperCase();
  const cqOnly = $('cq-only').checked;
  const body = $('msgs');
  const keep = (r) => {
    if (!shownRow(r)) return false;
    if (cqOnly && kind(r.text, mycall) !== 'cq') return false;
    return !f || r.text.toUpperCase().includes(f);
  };
  // the window separators: the time, then each source's count in it (of those shown)
  const per = new Map();
  for (const r of rows) if (keep(r)) {
    const k = `${r.mode}:${r.utc}`, m = per.get(k) || new Map();
    m.set(r.src, (m.get(r.src) || 0) + 1);
    per.set(k, m);
  }
  let html = '', prev = null, shown = 0;
  for (const [idx, r] of rows.entries()) {
    if (!keep(r)) continue;
    const wk = `${r.mode}:${r.utc}`;
    if (wk !== prev) {
      const counts = [...per.get(wk)].map(([s, n]) => `<span class="wc" style="--c:${srcColor(s)}">${esc(srcName(s))} ${n}</span>`).join('');
      const pend = rows.some((x) => x.mode === r.mode && x.utc === r.utc && pendingWins.has(x.wkey) && shownRow(x));
      html += `<tr class="winsep"><td colspan="6"><b>${hms(r.utc * 1000)}</b>${r.mode !== 'ft8' ? `<span class="tag">${esc(r.mode.toUpperCase())}</span>` : ''}${counts}${pend ? '<span class="pend">deep pass running…</span>' : ''}</td></tr>`;
      prev = wk;
    }
    const k = kind(r.text, mycall);
    const quick = pendingWins.has(r.wkey);
    const cls = [k, r.own ? 'own' : '', quick ? 'quick' : ''].filter(Boolean).join(' ');
    const snrCls = r.snr === undefined ? '' : r.snr >= -10 ? ' strong' : r.snr < -18 ? ' weak' : '';
    const dtCls = Math.abs(r.dt) > 0.5 ? ' off' : '';
    const how = r.mode === 'ft4' ? (r.via === 'deep' ? 'the FT4 deep pass' : 'ft8_lib FT4 (quick)')
      : r.ch === 1 ? (r.via === 'deep' ? 'the deep decoder' : 'ft8_lib (quick)') : 'ft8_lib (quick)';
    const canAnswer = k === 'cq' && !r.own && (r.ch === 1 || r.mode === 'ft4' || r.track) && isCall(sender(r.text) || '');   // FT8: channel 1's dial; FT4: its channel's
    html += `<tr class="${cls}"><td>${hms(r.utc * 1000)}</td>` +
      `<td class="trk"><span style="--c:${srcColor(r.src)}" title="${esc(srcName(r.src))} · FT8 channel ${r.ch} · ${how}">${esc(srcName(r.src))}</span></td>` +
      `<td class="num${snrCls}">${r.snr === undefined ? '' : signed(r.snr, 0)}</td>` +
      `<td class="num${dtCls}">${signed(r.dt, 1)}</td><td class="num">${Math.round(r.hz)}</td><td class="msg">${r.own ? '<span class="tag" title="The bridge\'s own transmission, decoded from the TX loop">TX</span>' : ''}${k === 'cq' ? '<b class="cqw">CQ</b> ' + colorMessage(r.text.trim().slice(2)) : colorMessage(r.text)}${canAnswer ? (queued.has(`${r.mode === 'ft4' ? 'FT4' : 'FT8'}:${sender(r.text)}`) ? ' <span class="tag" title="In the answer queue">queued</span>' : ` <button type="button" class="answer" data-i="${idx}" title="Answer this CQ in the next window, or queue it while a QSO runs">↩</button>`) : ''}</td></tr>`;
    shown++;
  }
  body.innerHTML = shown ? html : `<tr><td colspan="6" class="empty">${rows.length ? 'Nothing matches.' : 'Waiting for the next window…'}</td></tr>`;
}

function showStations() {
  const now = Date.now() / 1000;
  const by = new Map();
  for (const r of rows) {
    if (now - r.utc > STATION_S || r.own || !shownRow(r)) continue;
    const c = sender(r.text);
    if (!c) continue;
    const s = by.get(c) || { call: c, n: 0, last: 0, grid: '', cq: false, snr: null };
    s.n++;
    s.last = Math.max(s.last, r.utc);
    if (!s.grid) s.grid = gridOf(r.text);
    if (r.text.trim().startsWith('CQ ')) s.cq = true;
    if (r.snr !== undefined && (s.snr === null || r.snr > s.snr)) s.snr = r.snr;
    by.set(c, s);
  }
  const list = [...by.values()].sort((a, b) => b.last - a.last);
  $('stations').innerHTML = list.length
    ? list.map((s) => {
      const snrCls = s.snr === null ? '' : s.snr >= -10 ? ' strong' : s.snr < -18 ? ' weak' : '';
      const p = pskCalls.get(s.call);
      const pm = p ? ` <span class="pskmark" title="${p.sent ? `Spotted to PSK Reporter at ${hm(p.sent * 1000)}` : 'Queued for PSK Reporter'}">PSK</span>` : '';
      return `<tr><td class="msg">${callHtml(s.call)}${s.cq ? ' <span class="cqmark" title="Called CQ">CQ</span>' : ''}${pm}</td>` +
        `<td class="grid">${esc(s.grid)}</td><td class="num${snrCls}">${s.snr === null ? '' : signed(s.snr, 0)}</td><td class="num">${s.n}</td><td class="num">${hm(s.last * 1000)}</td></tr>`;
    }).join('')
    : '<tr><td colspan="5" class="empty">None yet.</td></tr>';
}

// ── PSK Reporter (GET/POST /ft8/psk) ──────────────────────────────────────

let psk = null;                  // GET /ft8/psk
const pskCalls = new Map();      // call -> {sent (s, 0 queued), rf_hz}: marks the stations list

function ago(s) {
  const m = Math.round(s / 60);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

function showPsk() {
  const d = psk;
  if (!d) return;
  const ready = d.call && d.grid;
  const btn = $('psk-on');
  btn.textContent = d.on ? 'Reporting: on' : 'Reporting: off';
  btn.classList.toggle('on', d.on);
  $('psk-as').innerHTML = ready ? `as <b>${esc(d.call)}</b> ${esc(d.grid)}${d.antenna ? ` · ${esc(d.antenna)}` : ''}`
    : '<span class="bad">No station call and grid: nothing is sent until they are saved under <a href="#st-call">Transmit</a>.</span>';
  if (document.activeElement !== $('psk-ant') && !$('psk-ant').dataset.dirty) $('psk-ant').value = d.antenna || '';
  if (d.call) $('psk-map').href = `https://pskreporter.info/pskmap.html?preset&callsign=${encodeURIComponent(d.call)}&txrx=rx&mode=FT8&timerange=3600`;
  const st = [];
  st.push(`Queued <b>${d.queued}</b>`);
  st.push(`Sent <b>${d.spots}</b> spots in <b>${d.packets}</b> packets`);
  if (d.by_ch && (d.by_ch[1] || d.by_ch[2])) st.push(`by channel <b>${d.by_ch.join(' / ')}</b>`);
  if (d.last_sent) st.push(`Last packet <b>${hm(d.last_sent * 1000)}</b> (${ago(d.now - d.last_sent)})`);
  if (d.on && d.next_at) st.push(d.next_at > d.now ? `Next <b>≈ ${hm(d.next_at * 1000)}</b>${d.queued ? '' : ' if anything is queued'}` : 'Next <b>soon</b>');
  if (d.last_error) st.push(`<span class="bad">Last error: ${esc(d.last_error)}</span>`);
  if (!d.on) st.push('Off: nothing is queued or sent');
  $('psk-stats').innerHTML = st.map((x) => `<span>${x}</span>`).join('');
  pskCalls.clear();
  for (const r of d.recent || []) if (!pskCalls.has(r.call)) pskCalls.set(r.call, r);
  const list = d.recent || [];
  for (const r of list) if (r.grid) callGridLearn(r.call, r.grid);
  $('psk-spots').innerHTML = list.length ? list.map((r) => {
    const src = r.track ? `t${r.track}` : `c${r.ch}`;
    const snrCls = r.snr >= -10 ? ' strong' : r.snr < -18 ? ' weak' : '';
    return `<tr data-call="${esc(r.call)}" title="Show its messages"><td>${hm(r.utc_s * 1000)}</td>` +
      `<td class="trk"><span style="--c:${srcColor(src)}" title="FT8 channel ${r.ch}">${esc(srcName(src))}</span></td>` +
      `<td class="msg">${callHtml(r.call)}${r.mode && r.mode !== 'FT8' ? `<span class="tag">${esc(r.mode)}</span>` : ''}</td><td class="grid">${esc(r.grid)}</td>` +
      `<td class="num">${(r.rf_hz / 1e6).toFixed(6)}</td><td class="num${snrCls}">${signed(r.snr, 0)}</td>` +
      (r.sent ? `<td>${hm(r.sent * 1000)}</td>` : '<td class="qd">queued</td>') + '</tr>';
  }).join('') : `<tr><td colspan="7" class="empty">${d.on ? 'No spots yet: the next decoded windows bring them.' : 'Reporting is off.'}</td></tr>`;
  showStations();
  if (typeof ftContactsShow === 'function') ftContactsShow();
}

async function pollPsk() {
  try { psk = await (await fetch('/ft8/psk', { cache: 'no-store' })).json(); showPsk(); } catch { /* the next poll */ }
}
async function postPsk(body) {
  const r = await fetch('/ft8/psk', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json().catch(async () => ({ error: await r.text().catch(() => '') }));
  if (!r.ok) throw new Error(d.error || `${r.status}`);
  return d;
}
$('psk-on').addEventListener('click', async () => {
  if (!psk) return;
  if (!psk.on && !(psk.call && psk.grid)) { $('psk-status').innerHTML = '<span class="bad">Save the station call and grid under Transmit first.</span>'; return; }
  try {
    psk = await postPsk({ on: !psk.on });
    $('psk-status').textContent = psk.on ? 'On: the first packet goes about a minute after spots start coming, then one every 5 minutes.' : 'Off: the queue is dropped.';
    showPsk();
  } catch (e) { $('psk-status').innerHTML = `<span class="bad">${esc(e.message)}</span>`; }
});
$('psk-ant').addEventListener('input', () => { $('psk-ant').dataset.dirty = '1'; });
$('psk-ant-save').addEventListener('click', async () => {
  try {
    psk = await postPsk({ antenna: $('psk-ant').value.trim() });
    delete $('psk-ant').dataset.dirty;
    $('psk-status').textContent = psk.antenna ? `Antenna saved: ${psk.antenna}` : 'No antenna sent.';
    showPsk();
  } catch (e) { $('psk-status').innerHTML = `<span class="bad">${esc(e.message)}</span>`; }
});
$('psk-test').addEventListener('click', async () => {
  $('psk-status').textContent = 'Sending to the test listener…';
  try {
    const d = await postPsk({ test: true });
    $('psk-status').innerHTML = d.test_sent
      ? `Test packet sent: ${d.spots} spots, ${d.bytes} bytes. PSK Reporter shows what it parsed on <a href="https://pskreporter.info/cgi-bin/psk-analysis.pl" target="_blank" rel="noopener">its analysis page ↗</a> (not stored, not on the map).`
      : `<span class="bad">Not sent: ${esc(d.error || 'failed')}</span>`;
  } catch (e) { $('psk-status').innerHTML = `<span class="bad">Not sent: ${esc(e.message)}</span>`; }
});
$('psk-spots').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-call]');
  if (!tr) return;
  $('filter').value = tr.dataset.call;
  showMessages();
  $('msgs').closest('.card').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// ── Transmit (GET/POST /ft8/tx, /ft8/station) ─────────────────────────────

let txActive = false;
const ACTIVE = new Set(['scheduled', 'keying', 'sending', 'finishing']);

// the TX tracks (one per mode, shared with the automation): GET/POST /ft8/tx track_ft8, track_ft4
let txTrk = { ft8: 0, ft4: 0 };
const TX_TRK = [['ft8', 'tx-trk8'], ['ft4', 'tx-trk4']];
function fillTxTracks() {
  for (const [m, id] of TX_TRK) {
    const sel = $(id);
    if (document.activeElement === sel) continue;          // not while it is open
    const html = [`<option value="0">Auto${m === 'ft8' ? ' (channel 1)' : ''}</option>`].concat(trackList.filter((t) => t.type === m).map((t) =>
      `<option value="${t.id}">${esc(t.title || m.toUpperCase())} · ${(t.lo / 1e6).toFixed(4)}–${(t.hi / 1e6).toFixed(4)}</option>`)).join('');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = String(txTrk[m] || 0);
  }
}
function showTxTracks(t) {
  if (!t.tx_ft8 || !t.tx_ft4) return;
  txTrk = { ft8: t.tx_ft8.track, ft4: t.tx_ft4.track };
  fillTxTracks();
  const part = (n, x) => !x.track ? '' : x.error ? `<span class="bad">${n}: ${esc(x.error)}</span>`
    : `${n} on ${(x.dial_hz / 1e6).toFixed(4)} MHz`;
  $('tx-trk-status').innerHTML = [part('FT8', t.tx_ft8), part('FT4', t.tx_ft4)].filter(Boolean).join(' · ');
}
for (const [m, id] of TX_TRK) {
  $(id).addEventListener('change', async () => {
    const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify({ [`track_${m}`]: Number($(id).value) }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { $('tx-trk-status').innerHTML = `<span class="bad">${esc(d.error || r.statusText)}</span>`; return; }
    showTx(d);
  });
}

function showTx(t) {
  showTxTracks(t);
  const el = $('tx-status');
  if (t.error && t.state === 'failed') { el.innerHTML = `<span class="bad">${esc(t.error)}</span>`; return; }
  if (t.state === 'idle') { el.textContent = 'Idle.'; return; }
  const when = t.window_utc ? hms(t.window_utc * 1000) : '';
  const what = `${esc(t.mode || 'FT8')} <b>${colorMessage(t.msg)}</b> at ${t.hz} Hz${t.dry ? ' (dry, no RF)' : ' <b>on air</b>'}`;
  const label = { scheduled: `Scheduled for ${when}`, keying: `Keying for ${when}`, sending: 'Sending', finishing: 'Un-keying, checking', done: `Sent at ${when}` }[t.state] || t.state;
  const parts = [`${label}: ${what}`];
  if (t.state !== 'scheduled' && t.state !== 'keying') {
    parts.push(t.ptt_confirmed ? '<span class="good">PTT confirmed</span>' : 'PTT not confirmed');
    if (t.ta) {
      const v = { no_audio: '<span class="bad">no audio at the radio (loop mode?)</span>', gated: '<span class="bad">the carrier dropped out (gated)</span>', ok: '<span class="good">audio OK</span>' }[t.ta.verdict] || '';
      parts.push(`TX audio: ${v} (mic ${t.ta.mic_peak}, envelope ${t.ta.env_peak}, clip ${t.ta.clip_pct}%, gated ${t.ta.gated_pct}%)`);
    }
  }
  if (t.state === 'done') {
    if (t.own_decode) parts.push(`<span class="good">decoded from the TX loop: DT ${signed(t.own_decode.dt, 2)} s, ${Math.round(t.own_decode.hz)} Hz</span>`);
    if (!t.rx_confirmed) parts.push('<span class="bad">RX not confirmed by the radio</span>');
    if (t.on_air_blocked) parts.push('<span class="bad">on air is blocked until a dry run shows audio at the radio</span>');
  }
  el.innerHTML = parts.join(' · ');
}

let lastTx = null;
// a hand transmission going on: the panel's Hz and Dry are its own (the automation's are in its panel)
function reflectTx(t) {
  if (!t || t.by !== 'hand' || !ACTIVE.has(t.state)) return;
  if (document.activeElement !== $('tx-hz') && String(t.hz) !== $('tx-hz').value) { $('tx-hz').value = t.hz; store.set('ft8_tx_hz', String(t.hz)); }
  if ($('tx-dry').checked !== !!t.dry) { $('tx-dry').checked = !!t.dry; store.set('ft8_tx_dry', t.dry ? '1' : '0'); }
  $('tx-send').classList.toggle('air', !$('tx-dry').checked);
}
// Hz or Dry changed with a hand transmission waiting for its window: it follows (up to 3 s before it)
async function txFollow(body) {
  if (!lastTx || lastTx.by !== 'hand' || lastTx.state !== 'scheduled') return;
  const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('tx-status').innerHTML = `<span class="bad">Not changed: ${esc(d.error || r.statusText)}</span>`; return; }
  lastTx = d;
  showTx(d);
  reflectTx(d);
}
$('tx-hz').addEventListener('change', () => { const hz = Number($('tx-hz').value); if (hz >= 200 && hz <= 2900) txFollow({ hz }); });
$('tx-dry').addEventListener('change', () => txFollow({ dry: $('tx-dry').checked }));

async function pollTx() {
  try {
    const t = await (await fetch('/ft8/tx', { cache: 'no-store' })).json();
    lastTx = t;
    showTx(t);
    reflectTx(t);
    txActive = ACTIVE.has(t.state);
    $('tx-stop').disabled = $('au-txstop').disabled = !txActive;   // Stop only interrupts a transmission
    // what this station sent, once on its way: my card in Contacts
    if (t.msg && t.window_utc && ['sending', 'finishing', 'done'].includes(t.state) && typeof ftMyTx === 'function')
      ftMyTx(t.call || $('st-call').value.trim().toUpperCase(), { utc: t.window_utc, text: t.msg, hz: t.hz, dry: !!t.dry });
    if (!$('st-call').value && t.call) $('st-call').value = t.call;
    if (!$('st-grid').value && t.grid) $('st-grid').value = t.grid;
  } catch { /* the next poll */ }
}

$('st-save').addEventListener('click', async () => {
  const call = $('st-call').value.trim().toUpperCase(), grid = $('st-grid').value.trim().toUpperCase();
  const r = await fetch('/ft8/station', { method: 'POST', body: JSON.stringify({ call, grid }) });
  const d = await r.json();
  $('tx-status').innerHTML = r.ok ? `Station saved: <b>${esc(d.call)}</b> ${esc(d.grid)}` : `<span class="bad">${esc(d.error || 'not saved')}</span>`;
  if (r.ok && !$('mycall').value) { $('mycall').value = d.call; store.set('ft8_mycall', d.call); }
  if (r.ok) pollPsk();
});
$('tx-cq').addEventListener('click', () => {
  $('tx-msg').value = `CQ ${$('st-call').value.trim().toUpperCase()} ${$('st-grid').value.trim().toUpperCase().slice(0, 4)}`.trim();
});
$('tx-dry').addEventListener('change', () => $('tx-send').classList.toggle('air', !$('tx-dry').checked));
$('tx-send').addEventListener('click', async () => {
  const msg = $('tx-msg').value.trim().toUpperCase();
  const dry = $('tx-dry').checked;
  if (!msg) return;
  // "next" to a station heard: the next window of the other half from its own (it does not listen while it sends)
  let parity = $('tx-parity').value, half = '';
  const mode = $('tx-mode').value;
  const to = msg.split(/\s+/)[0];
  if (parity === 'next' && to !== 'CQ') {
    const heard = rows.find((r) => !r.own && sender(r.text) === to && rowFt4(r) === (mode === 'FT4'));   // newest first
    if (heard) { parity = otherHalf(heard); half = ` (${to} sends in the ${parity === 'odd' ? 'even' : 'odd'} half)`; }
  }
  const body = { msg, mode, hz: Number($('tx-hz').value) || 1500, parity, dry };
  const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('tx-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || r.statusText)}</span>`; return; }
  showTx(d);
  txActive = true;
  $('tx-stop').disabled = $('au-txstop').disabled = false;
});
$('tx-stop').addEventListener('click', async () => {
  const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify({ stop: true }) });
  showTx(await r.json());
});

// ── Radio (GET/POST /ft8/radio) ───────────────────────────────────────────

function showRadio(r) {
  $('rd-dial').textContent = r.vfo_hz ? `${(r.vfo_hz / 1e6).toFixed(6)} MHz` : 'dial unknown';
  const m = $('rd-mode');
  m.textContent = r.keyed ? (r.diag === 1 ? 'TX (dry)' : 'TX') : (r.mode === 2 ? 'USB' : r.mode < 0 ? 'mode ?' : `MD${r.mode}`);
  m.className = `badge ${r.keyed ? 'no_audio' : r.mode === 2 ? 'listening' : 'waiting_for_clock'}`;
}

async function pollRadio() {
  try { showRadio(await (await fetch('/ft8/radio', { cache: 'no-store' })).json()); } catch { /* next poll */ }
}

async function setRadio(body, what) {
  $('rd-status').textContent = `Setting ${what}…`;
  try {
    const r = await fetch('/ft8/radio', { method: 'POST', body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) { $('rd-status').innerHTML = `<span class="bad">${esc(d.error || r.statusText)}</span>`; return; }
    showRadio(d);
    $('rd-status').innerHTML = `<span class="good">Set: ${(d.vfo_hz / 1e6).toFixed(6)} MHz ${d.usb ? 'USB' : ''}</span>. A new band needs a TUNE and the TX level set before transmitting on air.`;
  } catch { $('rd-status').innerHTML = '<span class="bad">The bridge did not answer.</span>'; }
}

// TUNE by hand (POST /tune): a 5 s carrier for the antenna tuner, on the FT8 dial (the bridge hops
// the dial there and back when the receiver sits off it) or on rf_hz; GET /tune says how it went.
async function tuneNow(rfHz, out, btn) {
  const where = rfHz ? `${(rfHz / 1e6).toFixed(4)} MHz` : 'the FT8 dial';
  btn.disabled = true;
  out.textContent = 'TUNE: starting…';
  try {
    const r = await fetch('/tune', { method: 'POST', body: JSON.stringify(rfHz ? { rf_hz: rfHz } : {}) });
    const d = await r.json();
    if (!r.ok) { out.innerHTML = `<span class="bad">TUNE refused: ${esc(d.error || r.statusText)}</span>`; btn.disabled = false; return; }
    out.textContent = 'TUNE: carrier on (5 s)…';
    for (let i = 0; i < 30; i++) {
      await new Promise(res => setTimeout(res, 500));
      const t = await (await fetch('/tune', { cache: 'no-store' })).json();
      if (!t.running) {
        out.innerHTML = t.result === 'ok' ? `<span class="good">TUNE done on ${where}.</span>` : `<span class="bad">TUNE: ${esc(t.result)}</span>`;
        break;
      }
    }
  } catch { out.innerHTML = '<span class="bad">The bridge did not answer.</span>'; }
  btn.disabled = false;
}

// TX control (GET/POST /tx-control): this station or the web app, never both.
let txOwner = null;
function showTxControl(c) {
  txOwner = c.owner;
  const b = $('txc-btn');
  b.textContent = c.owner === 'bridge' ? 'TX: this station' : 'TX: the web app';
  b.style.color = c.owner === 'bridge' ? 'var(--good)' : 'var(--warn)';
  b.style.borderColor = b.style.color;
}
async function pollTxControl() {
  try { showTxControl(await (await fetch('/tx-control', { cache: 'no-store' })).json()); } catch { /* next */ }
}
$('txc-btn').addEventListener('click', async () => {
  const next = txOwner === 'bridge' ? 'client' : 'bridge';
  const r = await fetch('/tx-control', { method: 'POST', body: JSON.stringify({ owner: next }) });
  const d = await r.json();
  if (!r.ok) { $('rd-status').innerHTML = `<span class="bad">${esc(d.error || 'refused')}</span>`; return; }
  showTxControl(d);
  $('rd-status').textContent = next === 'client' ? 'TX control is with the web app.' : 'TX control is with this station.';
});

async function pollIq() {
  try { const c = await (await fetch('/iq-config', { cache: 'no-store' })).json(); $('iq-on').checked = c.enabled !== false; } catch { /* next */ }
}
$('iq-on').addEventListener('change', async () => {
  const on = $('iq-on').checked;
  await fetch('/iq-config', { method: 'POST', body: JSON.stringify({ enabled: on }) });
  $('rd-status').textContent = `I/Q processing ${on ? 'on' : 'off'}: the bridge is restarting…`;
});

$('rd-40').addEventListener('click', () => setRadio({ band: '40m', mode: 'USB' }, '40 m'));
$('rd-15').addEventListener('click', () => setRadio({ band: '15m', mode: 'USB' }, '15 m'));
$('rd-usb').addEventListener('click', () => setRadio({ mode: 'USB' }, 'USB'));
$('rd-tune').addEventListener('click', () => tuneNow(null, $('rd-status'), $('rd-tune')));
$('rd-set').addEventListener('click', () => {
  const khz = Number($('rd-khz').value);
  if (!khz) return;
  setRadio({ hz: Math.round(khz * 1000) }, `${khz} kHz`);
});

// ── Automatic QSOs (GET/POST /ft8/auto) and the log ───────────────────────

let auOn = false;
function showSchedule(s) {
  if (!s) return;
  if (document.activeElement !== $('au-after')) $('au-after').value = s.after_min;
  if (document.activeElement !== $('au-before')) $('au-before').value = s.before_min;
  $('au-sched').checked = s.on;
  const span = s.day_from ? `15 m today ${hm(s.day_from * 1000)}–${hm(s.day_until * 1000)}` : 'no grid: set the station grid';
  const next = s.next_switch ? ` · next switch ${hm(s.next_switch * 1000)}` : '';
  const doing = s.switching ? ` · <b>changing band: ${esc(s.note || 'starting')}</b>`
    : s.listening_s ? ` · listening ${s.listening_s} s after the change` : (s.note ? ` · last change: ${esc(s.note)}` : '');
  $('au-sched-status').innerHTML = s.on ? `Wants <b>${esc(s.band_now || '?')}</b> now · ${span}${next}${doing}` : 'Band schedule off: the dial stays where it is.';
}

function showAuto(a) {
  auOn = a.on;
  showSchedule(a.schedule);
  const tb = $('au-on');
  tb.textContent = a.on ? (a.dry ? 'Automation: on (dry)' : 'Automation: on air') : 'Automation: off';
  tb.classList.toggle('on', a.on);
  tb.classList.toggle('air', a.on && !a.dry);
  const el = $('au-status');
  if (!a.on) {
    el.innerHTML = a.stopped_because ? `Off: <span class="bad">${esc(a.stopped_because)}</span>` : 'Off.';
    showListening(a);
    return;
  }
  if (document.activeElement !== $('au-every')) $('au-every').value = a.cq_every_min;
  if (document.activeElement !== $('au-hz') && String(a.tx_hz) !== $('au-hz').value) { $('au-hz').value = a.tx_hz; store.set('ft8_au_hz', String(a.tx_hz)); }
  if (document.activeElement !== $('au-cq')) $('au-cq').value = a.cq_even ? 'even' : 'odd';
  if ($('au-dry').checked !== a.dry) { $('au-dry').checked = a.dry; store.set('ft8_au_dry', a.dry ? '1' : '0'); }
  if (a.ft8_on !== undefined) {
    $('au-ft8').checked = a.ft8_on;
    $('au-ft4').checked = a.ft4_on;
    if (document.activeElement !== $('au-cqmode')) $('au-cqmode').value = a.cq_mode;
    store.set('ft8_au_modes', `${a.ft8_on ? 1 : 0}${a.ft4_on ? 1 : 0}${a.cq_mode}`);
  }
  const nextCq = !a.them && a.next_cq ? ` · next CQ ${hms(a.next_cq * 1000)}` : '';
  const qso = a.them ? `QSO with <b>${callHtml(a.them)}</b>: ${esc(a.step)} (${a.tries}/${a.repeats})` : `${esc(a.step)}${nextCq}`;
  const f4 = a.ft4 || {};
  const nextCq4 = !f4.them && f4.next_cq ? ` · next CQ ${hms(f4.next_cq * 1000)}` : '';
  const qso4 = f4.them ? `QSO with <b>${callHtml(f4.them)}</b>: ${esc(f4.step)} (${f4.tries}/${f4.repeats})` : `${esc(f4.step || '')}${nextCq4}`;
  const line8 = `FT8 · ${qso} · last sent <b>${a.last_tx ? colorMessage(a.last_tx) : '–'}</b> · ${esc(a.why)}`;
  const line4 = `FT4 · ${qso4} · last sent <b>${f4.last_tx ? colorMessage(f4.last_tx) : '–'}</b> · ${esc(f4.why || '')}`;
  const lines = [a.ft8_on !== false ? line8 : '', a.ft4_on ? line4 : ''].filter(Boolean);
  el.innerHTML = `<span class="good">On${a.dry ? ' (dry, no RF)' : ', on air'}</span> · ${a.tx_hz} Hz · CQ ${a.cq_even ? 'even' : 'odd'}` +
    ` on ${esc((a.cq_mode || 'ft8').toUpperCase())} · ${a.qsos} QSOs this session<br>${lines.join('<br>')}` +
    (a.listen && a.listen.length ? `<br>Listening for the next CQ of ${a.listen.map((l) => callHtml(l.call)).join(', ')}` : '');
  showQueue(a);
  showListening(a);
}

// The answer queue: the CQs picked while something ran, in order, each with its ×
function showQueue(a) {
  const el = $('au-queue'), q = a.on && Array.isArray(a.queue) ? a.queue : [], max = a.queue_max || 8;
  queued = new Set(q.map((e) => `${e.mode}:${e.call}`));
  el.hidden = !a.on;   // shown while automation runs, empty or not
  const slots = Array.from({ length: max }, (_, i) => `<i class="${i < q.length ? 'on' : ''}"></i>`).join('');
  const next = q.findIndex((e) => !e.busy);   // the one answered when the station goes idle
  const head = `<div class="qhead"><b>Answer queue</b> <span class="qslots" title="${q.length} of ${max} places taken">${slots}</span> ` +
    `<span class="qn">${q.length}/${max}</span>` +
    (q.length ? '<span class="qhint">answered in order as the station goes idle; no CQ meanwhile</span>'
              : '<span class="qhint">empty: a ↩ on a CQ while a QSO runs waits here</span>') +
    (q.length > 1 ? '<button type="button" class="qx qclear" data-call="*" title="Empty the queue">Clear all</button>' : '') + '</div>';
  el.innerHTML = head + (q.length ? '<div class="qlist">' + q.map((e, i) =>
    `<div class="qitem${e.busy ? ' qbusy' : ''}${i === next ? ' qnext' : ''}" title="${e.busy ? 'heard working someone since its CQ: after the others' : `its CQ heard ${e.heard_s} s ago`}">` +
    `<span class="qpos">${i + 1}</span>` +
    `<span class="qmain"><span class="qcall">${callHtml(e.call)}</span>` +
    `<span class="qsub"><span class="tag">${esc(e.mode)}</span>${e.grid ? esc(e.grid) + ' · ' : ''}${signed(e.snr, 0)} dB · ` +
    `${e.busy ? 'busy' : i === next ? 'next' : `${Math.round(e.heard_s || 0)} s ago`}</span></span>` +
    `<button type="button" class="qx" data-call="${esc(e.call)}" title="Out of the queue">×</button></div>`).join('') + '</div>' : '');
}
let queued = new Set();
let listening = new Map(), listenKey = '';   // the stations whose next CQ the automation answers (call -> {track, since_s})
function showListening(a) {
  const l = a.on && Array.isArray(a.listen) ? a.listen : [];
  const key = l.map((x) => `${x.call}:${x.track}`).join(',');
  listening = new Map(l.map((x) => [x.call, x]));
  if (key !== listenKey) { listenKey = key; if (typeof ftContactsShow === 'function') ftContactsShow(); }
}
// track > 0: only there; 0: any track; -1: stop listening
async function listenFor(call, track) {
  const body = track < 0 ? { unlisten: call } : { listen: call, track };
  const r = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('au-status').innerHTML = `<span class="bad">Not listening: ${esc(d.error || r.statusText)}</span>`; return; }
  showAuto(d);
}
$('au-queue').addEventListener('click', async (ev) => {
  const b = ev.target.closest('.qx');
  if (!b) return;
  ev.stopPropagation();
  const r = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify({ unqueue: b.dataset.call }) });
  if (r.ok) showAuto(await r.json());
});

async function pollAuto() {
  try { showAuto(await (await fetch('/ft8/auto', { cache: 'no-store' })).json()); } catch { /* next poll */ }
}

async function postAuto(body) {
  const r = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('au-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || r.statusText)}</span>`; pollAuto(); return; }
  showAuto(d);
}

$('au-on').addEventListener('click', () => {
  if (auOn) { postAuto({ on: false }); return; }
  const dry = $('au-dry').checked;
  postAuto({ on: true, dry, cq_every_min: Number($('au-every').value), tx_hz: Number($('au-hz').value) || 1500, cq: $('au-cq').value, schedule: $('au-sched').checked,
             ft8: $('au-ft8').checked, ft4: $('au-ft4').checked, cq_mode: $('au-cqmode').value });
});
$('au-txstop').addEventListener('click', async () => {        // the transmission only: automation stays on
  const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify({ stop: true }) });
  showTx(await r.json());
});
$('au-sched').addEventListener('change', () => postAuto({ schedule: $('au-sched').checked }));
$('au-every').addEventListener('change', () => postAuto({ cq_every_min: Number($('au-every').value) }));
// a running session's Hz, CQ half and Dry (the transmission waiting for its window follows them)
$('au-hz').addEventListener('change', () => { const hz = Number($('au-hz').value); if (auOn && hz >= 200 && hz <= 2900) postAuto({ tx_hz: hz }); });
$('au-cq').addEventListener('change', () => { if (auOn) postAuto({ cq: $('au-cq').value }); });
$('au-dry').addEventListener('change', () => { if (auOn) postAuto({ dry: $('au-dry').checked }); });
// the modes: kept in this browser, and a running session's changed at once
const saveModes = () => store.set('ft8_au_modes', `${$('au-ft8').checked ? 1 : 0}${$('au-ft4').checked ? 1 : 0}${$('au-cqmode').value}`);
$('au-ft8').addEventListener('change', () => { saveModes(); if (auOn) postAuto({ ft8: $('au-ft8').checked }); });
$('au-ft4').addEventListener('change', () => { saveModes(); if (auOn) postAuto({ ft4: $('au-ft4').checked }); });
$('au-cqmode').addEventListener('change', () => { saveModes(); if (auOn) postAuto({ cq_mode: $('au-cqmode').value }); });
{
  const m = store.get('ft8_au_modes', '');
  if (/^[01][01](ft8|ft4|both)$/.test(m)) { $('au-ft8').checked = m[0] === '1'; $('au-ft4').checked = m[1] === '1'; $('au-cqmode').value = m.slice(2); }
  const tm = store.get('ft8_tx_mode', '');
  if (tm === 'FT8' || tm === 'FT4') $('tx-mode').value = tm;
  $('tx-mode').addEventListener('change', () => store.set('ft8_tx_mode', $('tx-mode').value));
}
$('au-after').addEventListener('change', () => postAuto({ after_min: Number($('au-after').value) }));
$('au-before').addEventListener('change', () => postAuto({ before_min: Number($('au-before').value) }));

const adif = (rec, f) => { const m = rec.match(new RegExp(`<${f}:(\\d+)>`, 'i')); return m ? rec.substr(m.index + m[0].length, Number(m[1])) : ''; };
async function pollLog() {
  try {
    const d = await (await fetch('/ft8/log?last=100', { cache: 'no-store' })).json();
    $('log-count').textContent = `${d.count} QSOs in the bridge's log (room for ${d.capacity}).`;
    showExport(d);
    workedCalls = new Set(d.records.map((r) => adif(r, 'CALL')).filter(Boolean));
    for (const r of d.records) if (adif(r, 'CALL') && adif(r, 'GRIDSQUARE')) callGridLearn(adif(r, 'CALL'), adif(r, 'GRIDSQUARE'));
    const rows = [...d.records].reverse().map((r) => {
      const date = adif(r, 'QSO_DATE'), time = adif(r, 'TIME_OFF');
      return `<tr><td class="num">${esc(`${date.slice(6, 8)}/${date.slice(4, 6)} ${time.slice(0, 2)}:${time.slice(2, 4)}`)}</td>` +
        `<td class="msg">${adif(r, 'CALL') ? callHtml(adif(r, 'CALL')) : ''}</td><td>${esc(adif(r, 'GRIDSQUARE'))}</td><td class="num">${esc(adif(r, 'RST_SENT'))}</td>` +
        `<td class="num">${esc(adif(r, 'RST_RCVD'))}</td><td>${esc(adif(r, 'BAND'))}</td><td>${esc(adif(r, 'SUBMODE') || adif(r, 'MODE'))}</td></tr>`;
    });
    $('log').innerHTML = rows.length ? rows.join('') : '<tr><td colspan="7" class="empty">No QSOs yet.</td></tr>';
  } catch { /* next poll */ }
}

// The ADIF export: since the last one by default (the bridge keeps its time), any time picked by hand.
// The field holds the exact time (to the second) until it is edited; an export marks itself the last one.
let logExported = -1, logSinceS = 0;
const localInput = (s) => { const d = new Date(s * 1000); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
function showExport(d) {
  const last = d.last_export || 0;
  if (last !== logExported) {   // a new last export (this page's, or another's): the field follows it
    logExported = last;
    logSinceS = last;
    $('log-since').value = last ? localInput(last) : '';
  }
  const when = last ? new Date(last * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
  $('log-export-status').textContent = last ? `last export ${when} · ${d.new} new since` : `never exported · ${d.count} QSOs`;
}
$('log-since').addEventListener('change', () => {
  const v = $('log-since').value;
  logSinceS = v ? Math.floor(new Date(v).getTime() / 1000) : 0;
});
function exportAdif(since) {
  const a = document.createElement('a');
  a.href = `/ft8/log.adi?since=${since}&mark=1`;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(pollLog, 1500);   // the new last export
}
$('log-export').addEventListener('click', () => exportAdif(logSinceS));
$('log-export-all').addEventListener('click', () => exportAdif(0));

// ── Answering a CQ by hand ────────────────────────────────────────────────
// With automation on, the sequencer takes the station and carries the QSO
// through; with it off, one message by hand from the transmit panel's settings.

// a row's slot parity: the other half from it is where an answer goes (FT8 15 s, FT4 7.5 s)
const rowFt4 = (r) => r.mode === 'ft4';
const otherHalf = (r) => (Math.round(r.utc * 1000) / (rowFt4(r) ? 7500 : 15000)) % 2 === 0 ? 'odd' : 'even';

async function answer(r) {
  const call = sender(r.text), grid = gridOf(r.text);
  if (!call) return;
  const mode = rowFt4(r) ? 'FT4' : 'FT8';
  if (auOn) {
    const res = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify({ answer: call, grid, mode, window_ms: Math.round(r.utc * 1000), snr: r.snr ?? -10, track: r.track || 0 }) });
    const d = await res.json();
    if (res.ok) showAuto(d);   // answering now (the automation line), or in the queue line
    else $('au-status').innerHTML = `<span class="bad">Not answered: ${esc(d.error || res.statusText)}</span>`;
    return;
  }
  const me = $('st-call').value.trim().toUpperCase(), myGrid = $('st-grid').value.trim().toUpperCase().slice(0, 4);
  const msg = `${call} ${me} ${myGrid}`.trim();
  const dry = $('tx-dry').checked;
  const parity = otherHalf(r);
  $('tx-msg').value = msg;
  $('tx-mode').value = mode;
  const res = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify({ msg, mode, hz: Number($('tx-hz').value) || 1500, parity, dry }) });
  const d = await res.json();
  if (!res.ok) { $('tx-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || res.statusText)}</span>`; return; }
  lastTx = d;
  showTx(d);
  txActive = true;
}

$('msgs').addEventListener('click', (e) => {
  const b = e.target.closest('button.answer');
  if (b) answer(rows[Number(b.dataset.i)]);
});

// ── Clock and controls ────────────────────────────────────────────────────

function tick() {
  const now = Date.now();
  $('clock').textContent = hms(now);
  $('winbar').style.width = `${((now % 15000) / 15000) * 100}%`;
}

$('rx-toggle').addEventListener('click', async () => {
  try {
    const r = await fetch('/ft8/rx', { method: 'POST', body: JSON.stringify({ on: !rxOn }) });
    const d = await r.json();
    rxOn = d.on;
    showState(d);
  } catch { /* the next poll shows it */ }
});

$('tz-btn').addEventListener('click', async () => {
  const offset = -new Date().getTimezoneOffset();
  try {
    await fetch('/time', { method: 'POST', body: JSON.stringify({ utc_offset_min: offset }) });
    $('tz-btn').textContent = `LCD: UTC${offset >= 0 ? '+' : '−'}${Math.abs(offset / 60)}`;
  } catch { $('tz-btn').textContent = 'LCD time zone: failed'; }
});

$('mycall').value = store.get('ft8_mycall', '');
// the transmit and automation panels' Hz and Dry, kept in this browser (a reload or a firmware upgrade keeps them)
for (const [id, key] of [['tx-hz', 'ft8_tx_hz'], ['au-hz', 'ft8_au_hz']]) {
  const v = store.get(key, '');
  if (v) $(id).value = v;
  $(id).addEventListener('change', () => store.set(key, $(id).value));
}
for (const [id, key] of [['tx-dry', 'ft8_tx_dry'], ['au-dry', 'ft8_au_dry']]) {
  const v = store.get(key, '');
  if (v) $(id).checked = v === '1';
  $(id).addEventListener('change', () => store.set(key, $(id).checked ? '1' : '0'));
}
$('tx-send').classList.toggle('air', !$('tx-dry').checked);
// a callsign anywhere (messages, stations, PSK, log, the transmit and automation lines): its card, open
document.addEventListener('click', (e) => {
  const c = e.target.closest('.callk');
  if (!c || !c.dataset.call || (e.target.closest('.cc') && !e.target.closest('.cc table'))) return;
  e.stopPropagation();
  if (typeof ctOpen === 'function') ctOpen(c.dataset.call);
}, true);
$('mycall').addEventListener('input', () => { store.set('ft8_mycall', $('mycall').value.trim().toUpperCase()); showMessages(); });
$('filter').addEventListener('input', showMessages);
$('cq-only').addEventListener('change', showMessages);
$('clear-btn').addEventListener('click', () => { rows = []; pendingWins.clear(); showMessages(); showStations(); });
window.addEventListener('resize', drawCharts);

tick();
setInterval(tick, 250);
poll();
setInterval(poll, POLL_MS);
pollTx();
setInterval(() => { if (txActive || Math.random() < 0.2) pollTx(); }, 1000);
pollRadio();
setInterval(pollRadio, 3000);
pollTxControl();
setInterval(pollTxControl, 3000);
pollIq();
pollAuto();
setInterval(pollAuto, 2000);
pollLog();
setInterval(pollLog, 30000);
pollTracks();
setInterval(pollTracks, 10000);
pollPsk();
setInterval(pollPsk, 10000);
showMessages();
showStations();
