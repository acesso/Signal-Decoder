// The band view's tracks (band.html; doc/plans/bridge-v3/TRACKS.md): the user's own signals and
// sub-bands, kept on the bridge (GET/POST /tracks, main/tracks.h) so every browser sees the same ones
// and they outlive a reboot. The bridge gives each a tracking slot (tracks first, then the zoom, then
// auto tracking); this file draws them (the cards on the left, their ranges over the waterfall), makes
// them (Shift-drag on the waterfall, Track it on a signal, a spot or a detected entry) and edits them.
// Uses band.js's globals; engines.js runs their browser decoders and recording.
'use strict';
const TTYPES = ['ft8', 'ft4', 'js8', 'wspr', 'ssb', 'cw', 'rtty', 'mfsk', 'psk', 'sstv', 'data', 'unknown'];
const DIGI = ['ft8', 'ft4', 'js8', 'wspr'];                 // sub-bands: whole kHz
const BROWSER_TYPES = ['ft8', 'ft4', 'cw', 'rtty', 'mfsk', 'psk', 'sstv'];  // engines.js
let tracks = [], tEngines = { s3: false, fpga: false }, tCap = null, tracksSeen = false;   // tCap: /tracks capacity
let openId = 0, tHide = false;                               // tHide: the cards out of the I/Q span hidden

const trackById = id => tracks.find(t => t.id === id);
function trackInfo(id) {                                     // selInfo() for an open track
  const t = trackById(id);
  return t ? { lo: t.lo, hi: t.hi, kind: t.type, track: t } : null;
}
function trackAtRf(rf) {                                     // the narrowest track whose range holds rf
  let best = null;
  for (const t of tracks) if (rf >= t.lo && rf <= t.hi && (!best || t.hi - t.lo < best.hi - best.lo)) best = t;
  return best;
}
const trackSlot = t => track && track.slots.find(s => s.on && s.track === t.id) || null;
const trackListening = t => {
  if (!listen) return false;
  if (listen.slot === 's3') return listen.what === (t.lo + t.hi) / 2;   // through the S3: the track's middle
  const s = trackSlot(t);
  return !!(s && listen.slot === s.slot);
};

// ── the bridge ──
async function tracksPost(body) {
  try {
    const r = await fetch('/tracks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { tMsg(await r.text() || 'the bridge refused it'); return null; }
    const j = await r.json();
    tMsg('');
    tracksApply(j);
    return j;
  } catch (e) { tMsg('the bridge is away'); return null; }
}
function tMsg(m) { $('t-msg').textContent = m; }
async function pollTracks() {
  clearTimeout(pollTracks.t);
  try { tracksApply(await getJson('/tracks')); } catch (e) { }
  pollTracks.t = setTimeout(pollTracks, 2000);
}
function tracksApply(j) {
  tracks = j.tracks || [];
  tEngines = j.engines || tEngines;
  tCap = j.capacity || null;
  tracksSeen = true;
  if (sel && sel.track && !trackById(sel.track)) select(null);   // deleted (here or elsewhere)
  renderCards();
  drawOv();
  enginesSync();
}

// ── making one ──
// k: { lo, hi, kind } from a map signal, a spot or a drawn range
async function trackCreate(k, origin) {
  let type = TTYPES.includes(k.kind) ? k.kind : k.kind === 'carrier' ? 'cw' : 'unknown';
  let lo = k.lo, hi = k.hi;
  // a drawn sub-band: the nearest kHz (never finer); the map's own edges are exact already (FT4 on 40 m: 7.047.500)
  if (DIGI.includes(type) && k.drawn) { lo = Math.round(lo / 1000) * 1000; hi = Math.max(lo + 1000, Math.round(hi / 1000) * 1000); }
  else { lo = Math.round(lo / 10) * 10; hi = Math.max(lo + 50, Math.round(hi / 10) * 10); }
  if (hi - lo > 6000) hi = lo + 6000;
  // an SSB track's edge by the carrier is the carrier (as a radio's dial reads it; listening and Talk
  // use it, and dragging it tunes): a spot's carrier, or the map's or a drawn voice's, ~300 Hz past it
  const side = type === 'ssb' ? k.side || bandSide((lo + hi) / 2) : null;
  if (side) {
    const c = Math.round(carrierFor({ lo: k.lo, hi: k.hi, kind: 'ssb', spot: k.spot }, side) / 10) * 10;
    if (side === 'lsb') hi = c; else lo = c;
    if (hi - lo > 6000) { if (side === 'lsb') lo = hi - 6000; else hi = lo + 6000; }
  }
  const named = side ? `${fmtRf(side === 'lsb' ? hi : lo)} ${side.toUpperCase()}` : ['ft8', 'ft4', 'js8'].includes(type) ? fmtRf(lo) : fmtRf(Math.round((lo + hi) / 2));
  const before = new Set(tracks.map(t => t.id));
  const j = await tracksPost({ type, lo, hi, title: `${kindOf(type).n} ${named}`, origin: origin || (k.spot || k.drawn ? 'manual' : 'detected'),
                               follow: ['cw', 'data', 'unknown'].includes(type), skip: true, active: true,
                               listen: type === 'ssb' && k.side ? k.side : undefined });   // SSB: heard on its side
  if (!j) return;
  const nt = tracks.find(t => !before.has(t.id));
  if (nt) select({ track: nt.id });
}
function overlapsTrack(lo, hi) { return tracks.some(t => lo < t.hi && hi > t.lo); }

// ── the panel's place: the open track's card, else the box at the top (a signal or a spot) ──
const panelHome = () => { const p = $('panel'); if (p.nextElementSibling !== $('cards').parentElement) $('cards').parentElement.before(p); p.classList.add('card'); };
function placePanel() {
  openId = sel && sel.track ? sel.track : 0;
  panelHome();                                               // out of the old card first: renderCards may drop it
  renderCards();
  const body = openId && document.querySelector(`.tcard[data-id="${openId}"] .tbody`);
  if (body) { body.prepend($('panel')); $('panel').classList.remove('card'); }
}

// ── the cards ──
function dropTrack(id) {                                     // the card's ✕ and its Delete button
  const t = trackById(id);
  if (!t || !confirm(`Delete the track "${t.title}"? Its decodes and recording in this browser go too.`)) return;
  if (openId === id) select(null);
  engineClear(id); tracksPost({ id, delete: true });
}
// the card's ♪: listen to a track (its slot, else the S3's passband) in its own mode, or stop
function trackListen(id) {
  const t = trackById(id), k = trackInfo(id);
  if (!t) return;
  if (trackListening(t)) listenStop();
  else {
    const s = trackSlot(t);
    if (!s && Math.abs((t.lo + t.hi) / 2 - vfo) > 46000) { tMsg(`${t.title}: out of reach to listen (±46 kHz of the VFO)`); return; }
    listenStart(s ? s.slot : 's3', k, listenModeOf(k));
  }
  renderCards();
}
const kHz = hz => (hz / 1000).toFixed(3);
function cardHead(t) {
  const s = trackSlot(t), kn = kindOf(t.type);
  const marks = [`<span class="mark org">${t.origin === 'detected' ? 'detected' : 'manual'}</span>`];
  if (t.decoder.on) marks.push(`<span class="mark dec" title="decoder: ${t.decoder.engine}">${esc(t.decoder.engine === 'browser' ? 'DEC' : 'DEC ' + t.decoder.engine.toUpperCase())}</span>`);
  if (t.record) marks.push('<span class="mark rec">REC</span>');
  if (!t.skip) marks.push('<span class="mark org" title="auto tracking may use this range">auto ok</span>');
  const on = trackListening(t), far = !on && !s && Math.abs((t.lo + t.hi) / 2 - vfo) > 46000;
  const lis = `<button class="tlis${on ? ' on' : ''}${far ? ' far' : ''}" title="${on ? 'Stop listening' : far ? 'Out of reach to listen (±46 kHz of the VFO)' : 'Listen (' + listenModeOf(trackInfo(t.id)).toUpperCase() + ')'}">${on ? '■' : '♪'}</button>`;
  return `<span class="tt">${esc(t.title)}</span><span class="tf">${rfText(trackInfo(t.id))} · ${fmtW(t.hi - t.lo)}</span>${lis}<button class="tdrop" title="Delete this track">✕</button>
    <span class="ts"><span class="pill" style="--c:${kn.c}">${kn.n}</span>${marks.join('')}<span>${esc(s ? 'slot ' + s.slot : t.state || '')}</span></span>`;
}
function renderCards() {
  const box = $('cards');
  const nOut = tracks.filter(t => t.out).length;
  $('t-count').textContent = tracksSeen ? `· ${tracks.length}${nOut ? ` (${nOut} out of the span)` : ''}` : '';
  $('t-hide-l').hidden = !nOut && !tHide;
  $('t-outn').textContent = nOut === 1 ? 'one' : nOut;
  $('t-hide').checked = tHide;
  renderCap();
  if (!tracksSeen) return;
  if (box.contains($('panel')) && !trackById(openId)) panelHome();
  if (!tracks.length) { if (!box.querySelector('.empty')) box.innerHTML = '<div class="empty sub">None yet.</div>'; return; }
  box.querySelector('.empty')?.remove();
  const want = tracks.map(t => t.id);
  for (const el of [...box.children]) if (!want.includes(+el.dataset.id)) el.remove();
  let prev = null;
  for (const t of tracks) {
    let el = box.querySelector(`.tcard[data-id="${t.id}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tcard'; el.dataset.id = t.id;
      el.innerHTML = '<div class="thead"></div>';
      el.firstChild.onclick = e => {
        if (e.target.closest('.tdrop')) { dropTrack(t.id); return; }
        if (e.target.closest('.tlis')) { trackListen(t.id); return; }
        select(openId === t.id ? null : { track: t.id });
      };
    }
    if (prev ? prev.nextSibling !== el : box.firstChild !== el) prev ? prev.after(el) : box.prepend(el);
    prev = el;
    el.style.setProperty('--c', kindOf(t.type).c);
    el.classList.toggle('out', !!t.out);
    el.title = t.out ? 'Out of the I/Q span (the VFO moved away): no slot and no decoder until it comes back' : '';
    el.hidden = tHide && !!t.out && t.id !== openId;          // the open one stays
    const head = cardHead(t);
    if (el.firstChild.dataset.h !== head) { el.firstChild.innerHTML = head; el.firstChild.dataset.h = head; }
    const open = t.id === openId;
    el.classList.toggle('open', open);
    let body = el.querySelector('.tbody');
    if (open && !body) {
      body = document.createElement('div'); body.className = 'tbody';
      body.innerHTML = `<div class="tset"></div><div class="tdec" id="tdec-${t.id}"></div>`;
      el.append(body);
      engineRender(t.id);
    }
    if (!open && body) { if (body.contains($('panel'))) panelHome(); body.remove(); }
    if (open) renderSettings(t, body.querySelector('.tset'));
  }
}

// the open card's settings: rebuilt when the track changes, not while one of its fields has the focus
function renderSettings(t, el) {
  const { state, slot, ...cfg } = t, a = document.activeElement;
  const key = JSON.stringify([cfg, tEngines, tCap && [tCap.s3.used, tCap.ft8.used, tCap.ft8.track, tCap.fpga.used]]);
  if (el.dataset.k === key || el.contains(a) && (a.tagName === 'SELECT' || a.tagName === 'INPUT' && a.type !== 'checkbox')) return;
  el.dataset.k = key;
  const engs = enginesFor(t.type, t);
  const engOk = engs.some(e => e[0] === t.decoder.engine);
  el.innerHTML = `
    <span>Title</span><input type="text" data-f="title" maxlength="31" value="${esc(t.title)}">
    <span>Type</span><select data-f="type">${TTYPES.map(x => `<option value="${x}"${x === t.type ? ' selected' : ''}>${kindOf(x).n}</option>`).join('')}</select>
    <span>Range</span><span class="rng"><input type="number" data-f="lo" step="0.01" value="${kHz(t.lo)}"> – <input type="number" data-f="hi" step="0.01" value="${kHz(t.hi)}"> kHz</span>
    <span class="chk">
      <label title="Hold a tracking slot even with no decoder or recording on"><input type="checkbox" data-f="active"${t.active ? ' checked' : ''}> Hold a slot</label>
      <label title="The slot re-centres on the signal as it drifts (inside the range)"><input type="checkbox" data-f="follow"${t.follow ? ' checked' : ''}> Follow</label>
      <label title="Auto tracking leaves this range alone"><input type="checkbox" data-f="skip"${t.skip ? ' checked' : ''}> Skip auto</label>
    </span>
    <span>Decoder</span><span class="rng">
      <label><input type="checkbox" data-f="dec"${t.decoder.on ? ' checked' : ''}${engs.length ? '' : ' disabled'}> on</label>
      <select data-f="engine"${engs.length ? '' : ' disabled'}>${engs.map(([v, n, ok, why]) =>
        `<option value="${v}"${v === t.decoder.engine ? ' selected' : ''}${ok ? '' : ' disabled'} title="${ok ? '' : esc(why)}">${n}${ok ? '' : ' (' + esc(why) + ')'}</option>`).join('')}
        ${engOk || !engs.length ? '' : `<option selected disabled>${esc(t.decoder.engine)}</option>`}</select></span>
    ${engs.length ? '' : '<span></span><span class="sub">No decoder for this type yet: listen and record.</span>'}
    ${t.decoder.engine === 'browser' && DEC_OPTS[t.type] ? DEC_OPTS[t.type].map(([k, label, choices]) => `<span>${label}</span>
      <select data-o="${k}">${choices.map(([v, n]) => `<option value="${esc(v)}"${optOf(t, k) === v ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`).join('') : ''}
    <span>Listen</span><select data-f="listen" title="How the ♪ and the panel hear it">${[['', `By its type (${modeFor({ ...trackInfo(t.id), track: null }).toUpperCase()})`], ['usb', 'USB'], ['lsb', 'LSB'], ['cw', 'CW']]
      .map(([v, n]) => `<option value="${v}"${v === (t.listen || '') ? ' selected' : ''}>${n}</option>`).join('')}</select>
    <span>Record</span><span class="rng"><label title="This browser saves the slot's I/Q while the page is open"><input type="checkbox" data-f="record"${t.record ? ' checked' : ''}> on</label>
      <span class="sub" id="trec-${t.id}"></span></span>
    <span></span><span class="row-btns"><button data-a="wav">WAV</button><button data-a="clear">Clear data</button><button data-a="del">Delete track</button></span>`;
  engineRecLabel(t.id);
  const save = body => tracksPost({ id: t.id, ...body });
  el.onchange = e => {
    const o = e.target.dataset.o;                            // a decoder option (engines.js DEC_OPTS): kept with the track
    if (o) { save({ decoder: { opts: { ...(t.decoder.opts || {}), [o]: e.target.value } } }); return; }
    const f = e.target.dataset.f;
    if (!f) return;
    const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (f === 'lo' || f === 'hi') {
      const lo = Math.round(+el.querySelector('[data-f=lo]').value * 1000), hi = Math.round(+el.querySelector('[data-f=hi]').value * 1000);
      if (lo && hi) save({ lo, hi });
    } else if (f === 'dec') save({ decoder: { on: v } });
    else if (f === 'engine') save({ decoder: { engine: v } });
    else if (f === 'type') {
      const ok = enginesFor(v, t).filter(e => e[2]).map(e => e[0]);
      save({ type: v, decoder: { opts: {}, ...(ok.includes(t.decoder.engine) ? {} : { on: t.decoder.on && ok.length > 0, engine: ok[ok.length - 1] || 'browser' }) } });
    } else if (f === 'listen') {                             // heard now: again, the new way
      save({ listen: v }).then(() => { if (trackListening(t)) { const k = trackInfo(t.id); listenStart(listen.slot, k, listenModeOf(k)); } });
    } else save({ [f]: v });
  };
  el.onclick = e => {
    const a = e.target.dataset.a;
    if (a === 'del') dropTrack(t.id);
    if (a === 'wav') engineWav(t.id);
    if (a === 'clear' && confirm('Clear this track\'s decodes and recording in this browser?')) engineClear(t.id);
  };
}
// [value, label, available, why not]: the type, the running design and what is free decide (t: the
// track asking, whose own engine counts as free)
function enginesFor(type, t) {
  const e = [], mine = eng => t && t.type === type && t.decoder.on && t.decoder.engine === eng;
  if (type === 'ft8') {
    // a channel each (3 in the ft8 design from 0.27); the FPGA engine runs on the first channel only
    const f = tCap ? tCap.ft8 : { used: 0, max: 1, tracks: [] }, id = t && t.id;
    const has = !!id && (f.tracks || [f.track]).includes(id), free = f.used < f.max || has;
    const full = f.max > 1 ? `all ${f.max} FT8 channels in use` : 'the FT8 channel is on another track';
    const fpgaBusy = tCap && tCap.fpga.used && tCap.ft8.track !== id;
    e.push(['fpga', 'FPGA (LDPC)', tEngines.fpga && free && !fpgaBusy,
            !tEngines.fpga ? 'needs the ft8 design' : !free ? full : 'the FPGA engine is on another track']);
    e.push(['s3', 'S3 (FT8 channel)', tEngines.s3 && free, tEngines.s3 ? full : 'no FT8 channel in this design']);
  }
  if (type === 'ft4') {
    // FT8 channels 2 and 3 of the ft8 design (channel 1 is the FT8 receiver's): the S3 decodes FT4 there
    const f = tCap ? tCap.ft8 : { max: 0, tracks: [] }, id = t && t.id, tr = f.tracks || [];
    const more = tr.slice(1, f.max), has = !!id && more.includes(id), free = has || more.some(x => !x);
    e.push(['s3', 'S3 (FT8 channel 2-3)', tEngines.s3 && f.max > 1 && free,
            !tEngines.s3 || f.max < 2 ? 'needs the ft8 design' : 'FT8 channels 2 and 3 in use']);
  }
  if (tCap && tCap.s3 && tCap.s3.types.includes(type))
    e.push(['s3', 'S3 (runs without a page)', tCap.s3.used < tCap.s3.max || mine('s3'), `all ${tCap.s3.max} S3 decoders in use`]);
  if (BROWSER_TYPES.includes(type)) e.push(['browser', 'Browser', true]);
  return e;
}
// what is where: every S3 and FPGA decoder is one mode at a fixed cost, so they come in counted places,
// drawn as boxes (a track's colour and title when it has one, dashed when free; a click opens the track)
// PSK Reporter's state (GET /ft8/psk, the S3 bridge's): a line under the FT8 channels, its settings on /ft8
let tPsk = null;
async function pollPsk() {
  try { const r = await fetch('/ft8/psk', { cache: 'no-store' }); tPsk = r.ok ? await r.json() : null; } catch { tPsk = null; }
  renderCap();
}
function pskRow() {
  if (!tPsk) return '';
  const d = tPsk, ready = d.call && d.grid;
  const what = !d.on ? 'off' : !ready ? 'on, no station call and grid: nothing sent' :
    `on as ${d.call} · ${d.spots} spots sent${d.queued ? ` · ${d.queued} queued` : ''}${d.last_error ? ' · error: ' + d.last_error : ''}`;
  return `<div><span class="rk" title="Uploads of the stations the FT8 channels decode (not the browser's decoders)">PSK Reporter</span>` +
    `<a class="rpsk${d.on ? ' on' : ''}${d.last_error || (d.on && !ready) ? ' bad' : ''}" href="/ft8#psk" title="Its settings, status and spots: the FT decodes page">${esc(what)} · settings on /ft8 →</a></div>`;
}
function renderCap() {
  const el = $('t-cap');
  if (!el) return;
  if (!tCap) { el.innerHTML = ''; return; }
  const box = (n, id, sub, title) => {
    const t = id && trackById(id);
    if (!t) return `<span class="rbox free" title="${esc(title || 'free')}"><b>${n}</b><span class="rw">free</span></span>`;
    return `<button class="rbox used${t.id === openId ? ' open' : ''}" data-id="${t.id}" style="--c:${kindOf(t.type).c}" title="${esc(t.title)}${sub ? ' · ' + esc(sub) : ''}${title ? ' · ' + esc(title) : ''}: click to open">` +
      `<b>${n}</b><span class="rw"><span class="rt">${esc(t.title)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`;
  };
  const row = (name, what, boxes, none) => `<div><span class="rk" title="${esc(what)}">${name}</span>` +
    (boxes.length ? `<span class="rboxes">${boxes.join('')}</span>` : `<span class="rnone">${esc(none)}</span>`) + '</div>';
  const f = tCap.ft8 || { max: 0, tracks: [] }, chs = [];
  for (let k = 0; k < f.max; k++) {
    const id = (f.tracks || [])[k], t = id && trackById(id);
    const ft4 = t && t.type === 'ft4';
    const sub = !t ? '' : k === 0 ? `quick + deep · ${t.decoder.engine === 'fpga' && tCap.fpga.max ? 'FPGA' : 'S3'}` : ft4 ? 'FT4 · quick + deep' : 'quick';
    chs.push(box(k + 1, id, sub, k === 0 ? 'channel 1: the full receiver (the deep decoder, the automation, /ft8)'
      : ft4 ? `channel ${k + 1}: FT4, decoded on the S3 (ft8_lib's quick decode, then the deep pass)` : `channel ${k + 1}: ft8_lib's quick decode`));
  }
  const s3 = [];
  for (let k = 0; k < tCap.s3.max; k++) {
    const id = (tCap.s3.tracks || [])[k], t = id && trackById(id);
    s3.push(box(k + 1, id, t ? t.type.toUpperCase() : '', 'S3 decoder'));
  }
  const sl = [];
  for (let k = 0; k < tCap.slots.max; k++) {
    const s = track && track.slots ? track.slots.find(x => x.slot === k) : null;
    if (s && s.on && s.track) sl.push(box(k + 1, s.track, s.rate ? `${s.rate / 1000} kHz` : '', `slot ${k}`));
    else if (s && s.on) sl.push(`<span class="rbox used other" title="slot ${k}: ${s.zoom ? 'the zoom' : 'auto tracking'}"><b>${k + 1}</b><span class="rw"><span class="rt">${s.zoom ? 'zoom' : 'auto'}</span></span></span>`);
    else sl.push(box(k + 1, 0, '', `slot ${k}`));
  }
  const html = row('FT8 channels', 'Tracks set to the FPGA or S3 decoder: channel 1 gets the full receiver, 2 and 3 the quick decode (FT8) or the FT4 decoder', chs, 'none in this design') +
    pskRow() +
    row('S3 decoders', 'CW, RTTY and PSK tracks set to the S3 decoder: they run without a page open', s3, 'none') +
    row('Tracking slots', 'A track holds one while it is held, records or decodes in the browser', sl, 'none in this design (the band design has 4)');
  if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
  el.title = 'The browser decodes as many tracks as this computer keeps up with, while the page is open: those need no place here.';
}
$('t-cap').onclick = e => {
  const b = e.target.closest('button.rbox[data-id]');
  if (b) select(openId === +b.dataset.id ? null : { track: +b.dataset.id });
};

// ── the FPGA design: what the running one gives, and loading another from its flash (GET/POST
// /fpga-mode, as the control page's Tang block): the S3 copies it over the design the FPGA boots,
// checks it, then the Dock's KEY4 starts it ──
const D_CAPS = ['full-span monitor', 'tracking slots', 'FT8 channel', 'station display', 'I/Q ring', 'LDPC engine', 'OSD engine', 'noise canceller'];
const D_HAS = { band: 'the monitor, 4 tracking slots and the FT8 channel', bandlcd: 'the monitor and the station display, no tracking slots',
                ft8: 'FT8 channels (three from 0.27) with the FPGA LDPC, no tracking slots' };
const D_BUSY = ['checking', 'erasing', 'copying', 'verifying'];
let dMode = null, dWait = null;
async function pollDesign() {
  clearTimeout(pollDesign.t);
  try {
    const prev = dMode && dMode.running, m = await getJson('/fpga-mode');
    if (dWait && prev && (!m.running || prev.version !== m.running.version || prev.caps !== m.running.caps)) dWait.started = true;
    dMode = m;
  } catch (e) { }
  renderDesign();
  const busy = dMode && D_BUSY.includes(dMode.switch.state);
  pollDesign.t = setTimeout(pollDesign, busy || (dWait && !dWait.started) ? 1000 : 10000);
}
function renderDesign() {
  const el = $('t-design');
  if (!el || !dMode) return;
  const r = dMode.running, boot = dMode.slots[0], w = dMode.switch;
  const name = r && boot && !boot.empty && boot.version === r.version ? boot.name : r ? ({ 1: 'band', 2: 'ft8' })[r.kind] || 'design' : null;
  const has = r && r.caps >= 0 ? D_CAPS.filter((_, i) => r.caps & (1 << i) && i !== 4).join(', ') + (r.caps & 2 ? '' : ': no tracking slots') : '';
  const seen = new Set([r && `${name} ${r.version}`]);
  const others = dMode.slots.filter(s => s.slot > 0 && !s.empty && !seen.has(`${s.name} ${s.version}`) && seen.add(`${s.name} ${s.version}`));
  const busy = D_BUSY.includes(w.state);
  let html = r ? `FPGA design: <b>${esc(name)} ${esc(r.version)}</b>${has ? ` (${esc(has)})` : ''}` : 'FPGA design: none answers';
  if (others.length) html += ` · load: ${others.map(s => `<button class="dload" data-slot="${s.slot}"${busy ? ' disabled' : ''} title="${esc(D_HAS[s.name] || 'slot ' + s.slot)}">${esc(s.name)} ${esc(s.version)}</button>`).join(' ')}`;
  if (busy) html += `<br>Loading slot ${w.slot}: ${esc(w.state)}… ${w.pct}%`;
  else if (w.state === 'failed' && dWait) html += `<br><span class="bad">Loading slot ${w.slot} failed: ${esc(w.error)}.</span> ` +
    (/slot 0|erase|program/.test(w.error) ? 'The boot design may be broken: do not power the Tang off or press KEY4; load again.' : 'The boot design is untouched.');
  else if (w.state === 'done' && dWait && !dWait.started)
    html += `<br><b>${esc(boot.name)} ${esc(boot.version)} is ready</b> (copied and checked in ${(w.ms / 1000).toFixed(1)} s): press the Dock's reconfigure key (KEY4) to start it.`;
  else if (w.state === 'done' && dWait && dWait.started) html += `<br>${esc(boot.name)} ${esc(boot.version)} is running.`;
  if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; }
}
$('t-design').onclick = async e => {
  const b = e.target.closest('button.dload');
  if (!b || !dMode) return;
  const s = dMode.slots[+b.dataset.slot];
  if (!confirm(`Load ${s.name} ${s.version} (${D_HAS[s.name] || 'slot ' + s.slot})?\n\nThe S3 copies it over the design the FPGA boots and checks it (~15 s); then press the Dock's KEY4 to start it. Tracks keep their settings.`)) return;
  b.disabled = true;
  const r = await fetch('/fpga-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot: s.slot }) });
  if (r.ok) { dMode = await r.json(); dWait = { slot: s.slot, started: false }; renderDesign(); pollDesign(); }
  else { b.disabled = false; alert(await r.text()); }
};
pollDesign();

// ── detected: the map's signals no track covers ──
let detKey = '';
function renderDetected() {
  const ks = live().filter(k => visible(k) && !k.image && !overlapsTrack(k.lo, k.hi)).sort((a, b) => a.lo - b.lo).slice(0, 40);
  $('d-count').textContent = `· ${ks.length}`;
  const key = ks.map(k => `${k.id}:${Math.round(k.lo / 10)}:${Math.round(k.hi / 10)}:${k.kind}`).join() + '|' + (sel && sel.id);
  if (key === detKey) return;
  detKey = key;
  $('detected').innerHTML = ks.map(k => {
    const kn = kindOf(k.kind);
    return `<div class="drow" data-id="${k.id}"${sel && sel.id === k.id ? ' style="background:var(--sel-bg)"' : ''}>
      <span class="pill" style="--c:${kn.c}">${kn.n}${k.side ? ' ' + k.side.toUpperCase() : ''}</span>
      <span class="f">${fmtRf(rfOf(k))}</span><span class="sub" style="margin:0">${fmtW(k.hi - k.lo)}</span>
      <button data-t="${k.id}" title="Make it a track (skip auto on)">Track it</button></div>`;
  }).join('') || '<div class="sub">Nothing new on the map.</div>';
}
$('detected').onclick = e => {
  const b = e.target.closest('button[data-t]');
  if (b) { const k = known.get(+b.dataset.t); if (k) trackCreate(k, 'detected'); return; }
  const r = e.target.closest('.drow');
  if (r) select({ id: +r.dataset.id });
};
setInterval(() => { renderDetected(); renderCards(); }, 1000);
pollPsk();
setInterval(pollPsk, 30000);

// ── over the waterfall: the tracks' ranges, the range being drawn ──
let tDraw = null, tEdge = null;                              // Shift-drag; an open track's edge being dragged
function tracksOv(ctx) {
  ctx.font = '600 11px system-ui, sans-serif';
  for (const t of tracks) {
    let lo = t.lo, hi = t.hi;
    if (tEdge && tEdge.id === t.id) { lo = tEdge.lo; hi = tEdge.hi; }
    const x0 = xOf(lo - vfo), x1 = Math.max(x0 + 2, xOf(hi - vfo));
    if (x1 < 0 || x0 > W) continue;
    const c = kindOf(t.type).c, open = t.id === openId;
    ctx.globalAlpha = open ? 0.16 : 0.08; ctx.fillStyle = c; ctx.fillRect(x0, 0, x1 - x0, WH);
    ctx.globalAlpha = 1; ctx.strokeStyle = c; ctx.lineWidth = open ? 2 : 1;
    ctx.beginPath(); ctx.moveTo(Math.round(x0) + .5, 0); ctx.lineTo(Math.round(x0) + .5, WH);
    ctx.moveTo(Math.round(x1) - .5, 0); ctx.lineTo(Math.round(x1) - .5, WH); ctx.stroke();
    if (open) for (const x of [x0, x1]) { ctx.fillStyle = c; ctx.fillRect(x - 3, WH / 2 - 14, 6, 28); }
    const label = t.title, w = ctx.measureText(label).width + 8;
    const lx = Math.max(0, Math.min(W - w, x0));
    ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(lx, 2, w, 15);
    ctx.fillStyle = c; ctx.fillText(label, lx + 4, 13);
  }
  if (tDraw && tDraw.x1 !== undefined) {
    const a = Math.min(tDraw.x0, tDraw.x1), b = Math.max(tDraw.x0, tDraw.x1);
    ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.fillRect(a, 0, b - a, WH);
    ctx.strokeStyle = '#fff'; ctx.setLineDash([4, 4]); ctx.strokeRect(a + .5, .5, b - a - 1, WH - 1); ctx.setLineDash([]);
    const lo = vfo + offAt(a), hi = vfo + offAt(b);
    ctx.fillStyle = '#fff'; ctx.fillText(`${fmtRf(lo)} – ${fmtRf(hi)} · ${fmtW(hi - lo)}${hi - lo > 6000 ? ' (6 kHz at most)' : ''}`, a + 4, WH - 8);
  }
}
const wfX = e => (e.clientX - wfEl.getBoundingClientRect().left) * W / wfEl.clientWidth;
function edgeAt(x) {                                         // the open track's edge within 5 px of x
  const t = trackById(openId);
  if (!t) return null;
  if (Math.abs(xOf(t.lo - vfo) - x) <= 5) return { id: t.id, side: 'lo', lo: t.lo, hi: t.hi };
  if (Math.abs(xOf(t.hi - vfo) - x) <= 5) return { id: t.id, side: 'hi', lo: t.lo, hi: t.hi };
  return null;
}
// captured on the waterfall's wrapper, before band.js's pan and click
let tJustDrew = 0;
const wfWrap = wfEl.parentElement;
wfWrap.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  const x = wfX(e);
  if (e.shiftKey) { tDraw = { x0: x }; e.stopPropagation(); e.preventDefault(); return; }
  const ed = edgeAt(x);
  if (ed) { tEdge = ed; e.stopPropagation(); e.preventDefault(); }
}, true);
wfWrap.addEventListener('mousemove', e => {
  const x = wfX(e);
  if (!tDraw && !tEdge) wfEl.style.cursor = edgeAt(x) ? 'ew-resize' : e.shiftKey ? 'col-resize' : '';
}, true);
addEventListener('mousemove', e => {
  if (tDraw) { tDraw.x1 = Math.max(0, Math.min(W, wfX(e))); drawOv(); }
  else if (tEdge) {
    const f = Math.round((vfo + offAt(Math.max(0, Math.min(W, wfX(e))))) / 10) * 10;
    if (tEdge.side === 'lo') tEdge.lo = Math.min(f, tEdge.hi - 50); else tEdge.hi = Math.max(f, tEdge.lo + 50);
    drawOv();
  }
});
addEventListener('mouseup', () => {
  if (tDraw) {
    const d = tDraw; tDraw = null; tJustDrew = performance.now(); drawOv();
    if (d.x1 !== undefined && Math.abs(d.x1 - d.x0) >= 3) {
      const a = Math.min(d.x0, d.x1), b = Math.max(d.x0, d.x1), lo = vfo + offAt(a), hi = vfo + offAt(b);
      const k = sigAtWf((a + b) / 2);                        // the type: the map's signal under it, if any
      trackCreate({ lo, hi, kind: k ? k.kind : 'unknown', drawn: true }, 'manual');
    }
  }
  if (tEdge) {
    const ed = tEdge; tEdge = null; tJustDrew = performance.now();
    const t = trackById(ed.id);
    if (t && (t.lo !== ed.lo || t.hi !== ed.hi)) tracksPost({ id: ed.id, lo: ed.lo, hi: Math.min(ed.hi, ed.lo + 6000) }); else drawOv();
  }
});
wfWrap.addEventListener('click', e => { if (performance.now() - tJustDrew < 300) e.stopPropagation(); }, true);

// ── the user's settings, in this browser (view, contrast, speed, volume, kinds shown) ──
function saveSettings() {
  try {
    localStorage.setItem('band.settings', JSON.stringify({ contrast: $('contrast').value, speed: $('speed').value, images: $('images').checked, vol, kinds: [...shown], hideOut: tHide }));
  } catch (e) { }
}
function loadSettings() {
  let s;
  try { s = JSON.parse(localStorage.getItem('band.settings') || 'null'); } catch (e) { }
  if (!s) return;
  if (s.contrast && [...$('contrast').options].some(o => o.value === s.contrast)) { $('contrast').value = s.contrast; [black, range] = s.contrast.split(',').map(Number); }
  if (s.speed && [...$('speed').options].some(o => o.value === s.speed)) { $('speed').value = s.speed; every = +s.speed; }
  if (typeof s.images === 'boolean') $('images').checked = s.images;
  if (typeof s.vol === 'number') vol = s.vol;
  if (typeof s.hideOut === 'boolean') tHide = s.hideOut;
  if (Array.isArray(s.kinds)) {
    shown.clear(); for (const k of s.kinds) if (KINDS[k]) shown.add(k);
    for (const c of $('kinds').children) c.classList.toggle('off', !shown.has(c.dataset.k));
  }
}

$('t-hide').onchange = () => { tHide = $('t-hide').checked; renderCards(); saveSettings(); };
addEventListener('DOMContentLoaded', pollTracks);
