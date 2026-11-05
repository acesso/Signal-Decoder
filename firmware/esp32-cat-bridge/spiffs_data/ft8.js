// The FT8 receiver's page (/ft8): polls GET /ft8/decodes, keeps the messages
// heard while it is open, and draws the receiver's last 80 windows.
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

let rows = [];               // {utc, dt, hz, score, text}, newest first
const seenWindows = new Set();
let history = [];            // [utc, decoded, candidates, used, after_ms, dt_ms, drift_ms]
let rxOn = true;
let online = true;

const pad = (n) => String(n).padStart(2, '0');
const hms = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const hm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const signed = (v, digits = 1) => (v > 0 ? '+' : '') + v.toFixed(digits);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ── Callsign colours: the web app's (src/lib/ft/callsignColor.ts) ─────────
// FNV-1a with the MurmurHash3 finisher; 40 hues less the muddy yellows,
// 3 saturations x 3 lightnesses, so a call has the same colour here as there.

const USABLE_HUES = [...Array(40).keys()].map((i) => Math.round(i * 9)).filter((h) => h < 50 || h > 92);
const darkScheme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
const colorCache = new Map();
function callColor(call) {
  const key = call.trim().toUpperCase();
  const dark = !darkScheme || darkScheme.matches;
  const ck = (dark ? 'd' : 'l') + key;
  if (colorCache.has(ck)) return colorCache.get(ck);
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; h >>>= 0;
  const hue = USABLE_HUES[(h >>> 16) % USABLE_HUES.length];
  const sat = 68 + ((h >>> 8) % 3) * 15;
  const light = 60 + (h % 3) * 9 - (dark ? 0 : 30);  // the web app's are for a dark background
  const c = `hsl(${hue} ${sat}% ${light}%)`;
  colorCache.set(ck, c);
  return c;
}
const isCallWord = (w) => /\d/.test(w) && /[A-Z]/.test(w) && w.length >= 3 && !GRID_RE.test(w) && !/^R?[+-]\d+$/.test(w) && !['RR73', 'RRR', '73'].includes(w);
// The message with each callsign in its colour (hashed <...> calls left plain).
function colorMessage(text) {
  return text.trim().split(/\s+/).map((w) => {
    const bare = w.replace(/^<|>$/g, '');
    if (w.startsWith('<...')) return esc(w);
    return isCallWord(bare) ? `<span style="color:${callColor(bare)}">${esc(w)}</span>` : esc(w);
  }).join(' ');
}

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
  if (!c || c.startsWith('<') || !/\d/.test(c) || c.length < 3) return null;
  return c;
}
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

async function poll() {
  try {
    const d = await (await fetch('/ft8/decodes', { cache: 'no-store' })).json();
    online = true;
    rxOn = d.on;
    let added = false;
    for (const w of [...d.recent].reverse()) {   // oldest first, so newer rows end up on top
      if (seenWindows.has(w.utc)) continue;
      seenWindows.add(w.utc);
      const fresh = w.messages.map((m) => ({ utc: w.utc, dt: m.dt - 0.5, hz: m.hz, score: m.score, snr: m.snr, text: m.text, own: !!w.loop }));
      rows = fresh.concat(rows);
      added = true;
    }
    if (rows.length > MAX_ROWS) rows.length = MAX_ROWS;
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
  const after = last ? last.done_at_s - 15 : null;
  const a = $('t-after');
  a.textContent = after === null ? '–' : `${after.toFixed(2)} s`;
  a.style.color = after !== null && after > BUDGET_S ? 'var(--bad)' : '';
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
  const [utc, dec, cand, used, after, dt, drift] = h;
  const t = $('tip');
  t.innerHTML = `<b>${hms(utc * 1000)}</b><br>${dec} decoded · ${used}/${cand} candidates<br>` +
    `decode +${(after / 1000).toFixed(2)} s · DT ${dec ? signed(dt / 1000, 2) + ' s' : '–'}<br>drift ${drift} ms`;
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
    ref: BUDGET_S, draw: (g, x, y, bw) => line(g, x, y, bw, (h) => h[4] / 1000),
  });
  chart($('c-dt'), {
    lo: -1, hi: 1, ticks: [-1, -0.5, 0, 0.5, 1], fmt: (v) => signed(v, 1),
    draw(g, x, y, bw) {
      el('rect', { x: 34, y: y(0.5), width: 80 * bw, height: y(-0.5) - y(0.5), fill: 'var(--grid)', opacity: 0.6 }, g);
      line(g, x, y, bw, (h) => (h[1] ? h[5] / 1000 : null));
    },
  });
}

function line(g, x, y, bw, val) {
  let d = '';
  history.forEach((h, i) => {
    const v = val(h);
    if (v === null) return;
    d += `${d ? 'L' : 'M'}${(x(i) + bw / 2).toFixed(1)},${y(v).toFixed(1)}`;
  });
  if (d) el('path', { d, fill: 'none', stroke: 'var(--mark)', 'stroke-width': 2, 'stroke-linejoin': 'round' }, g);
}

// ── Messages and stations ─────────────────────────────────────────────────

function showMessages() {
  const mycall = $('mycall').value.trim().toUpperCase();
  const f = $('filter').value.trim().toUpperCase();
  const cqOnly = $('cq-only').checked;
  const body = $('msgs');
  let html = '', prev = null, shown = 0;
  for (const [idx, r] of rows.entries()) {
    const k = kind(r.text, mycall);
    if (cqOnly && k !== 'cq') continue;
    if (f && !r.text.toUpperCase().includes(f)) continue;
    const cls = [k, r.own ? 'own' : '', prev !== null && prev !== r.utc ? 'newwin' : ''].filter(Boolean).join(' ');
    const snrCls = r.snr === undefined ? '' : r.snr >= -10 ? ' strong' : r.snr < -18 ? ' weak' : '';
    const dtCls = Math.abs(r.dt) > 0.5 ? ' off' : '';
    html += `<tr class="${cls}"><td>${hms(r.utc * 1000)}</td><td class="num${snrCls}">${r.snr === undefined ? '' : signed(r.snr, 0)}</td>` +
      `<td class="num${dtCls}">${signed(r.dt, 1)}</td><td class="num">${Math.round(r.hz)}</td><td class="msg">${r.own ? '<span class="tag" title="The bridge\'s own transmission, decoded from the TX loop">TX</span>' : ''}${k === 'cq' ? '<b class="cqw">CQ</b> ' + colorMessage(r.text.trim().slice(2)) : colorMessage(r.text)}${k === 'cq' && !r.own && sender(r.text) ? ` <button type="button" class="answer" data-i="${idx}" title="Answer this CQ in the next window">↩</button>` : ''}</td></tr>`;
    prev = r.utc;
    shown++;
  }
  body.innerHTML = shown ? html : `<tr><td colspan="5" class="empty">${rows.length ? 'Nothing matches.' : 'Waiting for the next window…'}</td></tr>`;
}

function showStations() {
  const now = Date.now() / 1000;
  const by = new Map();
  for (const r of rows) {
    if (now - r.utc > STATION_S || r.own) continue;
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
      return `<tr><td class="msg"><span style="color:${callColor(s.call)}">${esc(s.call)}</span>${s.cq ? ' <span class="cqmark" title="Called CQ">CQ</span>' : ''}</td>` +
        `<td class="grid">${esc(s.grid)}</td><td class="num${snrCls}">${s.snr === null ? '' : signed(s.snr, 0)}</td><td class="num">${s.n}</td><td class="num">${hm(s.last * 1000)}</td></tr>`;
    }).join('')
    : '<tr><td colspan="5" class="empty">None yet.</td></tr>';
}

// ── Transmit (GET/POST /ft8/tx, /ft8/station) ─────────────────────────────

let txActive = false;
const ACTIVE = new Set(['scheduled', 'keying', 'sending', 'finishing']);

function showTx(t) {
  const el = $('tx-status');
  if (t.error && t.state === 'failed') { el.innerHTML = `<span class="bad">${esc(t.error)}</span>`; return; }
  if (t.state === 'idle') { el.textContent = 'Idle.'; return; }
  const when = t.window_utc ? hms(t.window_utc * 1000) : '';
  const what = `<b>${esc(t.msg)}</b> at ${t.hz} Hz${t.dry ? ' (dry, no RF)' : ' <b>on air</b>'}`;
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

async function pollTx() {
  try {
    const t = await (await fetch('/ft8/tx', { cache: 'no-store' })).json();
    showTx(t);
    txActive = ACTIVE.has(t.state);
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
});
$('tx-cq').addEventListener('click', () => {
  $('tx-msg').value = `CQ ${$('st-call').value.trim().toUpperCase()} ${$('st-grid').value.trim().toUpperCase().slice(0, 4)}`.trim();
});
$('tx-dry').addEventListener('change', () => $('tx-send').classList.toggle('air', !$('tx-dry').checked));
$('tx-send').addEventListener('click', async () => {
  const msg = $('tx-msg').value.trim().toUpperCase();
  const dry = $('tx-dry').checked;
  if (!msg) return;
  if (!dry && !confirm(`Transmit on air?\n\n${msg}\n\nThe radio keys at the next window.`)) return;
  const body = { msg, hz: Number($('tx-hz').value) || 1500, parity: $('tx-parity').value, dry };
  const r = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('tx-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || r.statusText)}</span>`; return; }
  showTx(d);
  txActive = true;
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
  const what = next === 'client'
    ? 'Give TX control to the web app? This station then cannot transmit (automation stays off).'
    : 'Take TX control for this station? The web app then cannot transmit through the bridge.';
  if (!confirm(what)) return;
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
  if (!confirm(`Turn I/Q processing ${on ? 'on' : 'off'}? The bridge restarts to apply it (about 15 s).`)) { $('iq-on').checked = !on; return; }
  await fetch('/iq-config', { method: 'POST', body: JSON.stringify({ enabled: on }) });
  $('rd-status').textContent = `I/Q processing ${on ? 'on' : 'off'}: the bridge is restarting…`;
});

$('rd-40').addEventListener('click', () => setRadio({ band: '40m', mode: 'USB' }, '40 m'));
$('rd-15').addEventListener('click', () => setRadio({ band: '15m', mode: 'USB' }, '15 m'));
$('rd-usb').addEventListener('click', () => setRadio({ mode: 'USB' }, 'USB'));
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
  const el = $('au-status');
  if (!a.on) {
    el.innerHTML = a.stopped_because ? `Off: <span class="bad">${esc(a.stopped_because)}</span>` : 'Off.';
    return;
  }
  if (document.activeElement !== $('au-every')) $('au-every').value = a.cq_every_min;
  const nextCq = !a.them && a.next_cq ? ` · next CQ ${hms(a.next_cq * 1000)}` : '';
  const qso = a.them ? `QSO with <b>${esc(a.them)}</b>: ${esc(a.step)} (${a.tries}/${a.repeats})` : `${esc(a.step)}${nextCq}`;
  el.innerHTML = `<span class="good">On${a.dry ? ' (dry, no RF)' : ', on air'}</span> · ${qso} · last sent <b>${esc(a.last_tx || '–')}</b> · ${esc(a.why)} · ${a.qsos} QSOs this session`;
}

async function pollAuto() {
  try { showAuto(await (await fetch('/ft8/auto', { cache: 'no-store' })).json()); } catch { /* next poll */ }
}

async function postAuto(body) {
  const r = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) { $('au-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || r.statusText)}</span>`; return; }
  showAuto(d);
}

$('au-start').addEventListener('click', () => {
  const dry = $('au-dry').checked;
  const tuneNote = $('au-sched').checked ? '\n\nWith the band schedule it first tunes (a 5 s carrier) and sets the TX level, and again at each band change.' : '';
  if (!dry && !confirm(`Start automatic QSOs on air?\n\nThe bridge will call and answer stations by itself under your callsign until stopped.${tuneNote}`)) return;
  postAuto({ on: true, dry, cq_every_min: Number($('au-every').value), tx_hz: Number($('au-hz').value) || 1500, cq: $('au-cq').value, schedule: $('au-sched').checked });
});
$('au-stop').addEventListener('click', () => postAuto({ on: false }));
$('au-sched').addEventListener('change', () => postAuto({ schedule: $('au-sched').checked }));
$('au-every').addEventListener('change', () => postAuto({ cq_every_min: Number($('au-every').value) }));
$('au-after').addEventListener('change', () => postAuto({ after_min: Number($('au-after').value) }));
$('au-before').addEventListener('change', () => postAuto({ before_min: Number($('au-before').value) }));
$('au-dry').addEventListener('change', () => $('au-start').classList.toggle('air', !$('au-dry').checked));

const adif = (rec, f) => { const m = rec.match(new RegExp(`<${f}:(\\d+)>`, 'i')); return m ? rec.substr(m.index + m[0].length, Number(m[1])) : ''; };
async function pollLog() {
  try {
    const d = await (await fetch('/ft8/log?last=100', { cache: 'no-store' })).json();
    $('log-count').textContent = `${d.count} QSOs in the bridge's log (room for ${d.capacity}).`;
    const rows = [...d.records].reverse().map((r) => {
      const date = adif(r, 'QSO_DATE'), time = adif(r, 'TIME_OFF');
      return `<tr><td class="num">${esc(`${date.slice(6, 8)}/${date.slice(4, 6)} ${time.slice(0, 2)}:${time.slice(2, 4)}`)}</td>` +
        `<td class="msg" style="color:${callColor(adif(r, 'CALL'))}">${esc(adif(r, 'CALL'))}</td><td>${esc(adif(r, 'GRIDSQUARE'))}</td><td class="num">${esc(adif(r, 'RST_SENT'))}</td>` +
        `<td class="num">${esc(adif(r, 'RST_RCVD'))}</td><td>${esc(adif(r, 'BAND'))}</td></tr>`;
    });
    $('log').innerHTML = rows.length ? rows.join('') : '<tr><td colspan="6" class="empty">No QSOs yet.</td></tr>';
  } catch { /* next poll */ }
}

// ── Answering a CQ by hand ────────────────────────────────────────────────
// With automation on, the sequencer takes the station and carries the QSO
// through; with it off, one message by hand from the transmit panel's settings.

async function answer(r) {
  const call = sender(r.text), grid = gridOf(r.text);
  if (!call) return;
  if (auOn) {
    const res = await fetch('/ft8/auto', { method: 'POST', body: JSON.stringify({ answer: call, grid, window: r.utc, snr: r.snr ?? -10 }) });
    const d = await res.json();
    $('au-status').innerHTML = res.ok ? `Answering <b>${esc(call)}</b> in the next window…` : `<span class="bad">Not answered: ${esc(d.error || res.statusText)}</span>`;
    if (res.ok) showAuto(d);
    return;
  }
  const me = $('st-call').value.trim().toUpperCase(), myGrid = $('st-grid').value.trim().toUpperCase().slice(0, 4);
  const msg = `${call} ${me} ${myGrid}`.trim();
  const dry = $('tx-dry').checked;
  const parity = (r.utc / 15) % 2 === 0 ? 'odd' : 'even';  // the other half of the minute
  if (!dry && !confirm(`Answer on air?\n\n${msg}`)) return;
  $('tx-msg').value = msg;
  const res = await fetch('/ft8/tx', { method: 'POST', body: JSON.stringify({ msg, hz: Number($('tx-hz').value) || 1500, parity, dry }) });
  const d = await res.json();
  if (!res.ok) { $('tx-status').innerHTML = `<span class="bad">Refused: ${esc(d.error || res.statusText)}</span>`; return; }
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
$('mycall').addEventListener('input', () => { store.set('ft8_mycall', $('mycall').value.trim().toUpperCase()); showMessages(); });
$('filter').addEventListener('input', showMessages);
$('cq-only').addEventListener('change', showMessages);
$('clear-btn').addEventListener('click', () => { rows = []; showMessages(); showStations(); });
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
showMessages();
showStations();
