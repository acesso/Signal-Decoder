// The band view's browser engines (band.html; doc/plans/bridge-v3/TRACKS.md): for each track with its
// decoder on the browser engine, or recording on, this page reads the track's slot I/Q
// (/fpga-track/iq?slot=k&v=2: the first sample's UTC in the header) about every 0.6 s and
//  - decodes it: FT8/FT4 with ft8_lib's WASM in a worker (ftworker.js), one window at a time on the UTC
//    clock, a range wider than ft8_lib's 3 kHz in overlapping pieces; CW, RTTY, MFSK (fldigi's 4-128),
//    PSK31/63/125 and SSTV with the web app's decoders (decoders.js, BandDecoders), each with its options
//    (DEC_OPTS, kept on the bridge with the track);
//  - records it: the complex samples, at the slot's rate, in 5 s chunks (30 min kept), as a float WAV.
// The audio for a decoder: the track's centre mixed to 0 Hz, a low-pass to its width, then up to where
// the decoder listens (FT8/FT4: the range's low edge at 0 Hz, 12 kHz; the others: the centre at a
// quarter of the slot's rate; SSTV at 1.7 kHz). CW, RTTY, MFSK and PSK retune on the signal (AFC) inside
// the range.
// Everything stays in this browser (IndexedDB 'band-view'): decodes and recordings; it stops with the
// page and starts again when a page opens (the tracks are on the bridge).
'use strict';

// ── IndexedDB: 'rec' {track, t0, rate, rf, n, data}, 'dec' {track, kind: 'ft'|'text', utc, ...} ──
let idbP = null;
function idb() {
  if (!idbP) idbP = new Promise((res, rej) => {
    const r = indexedDB.open('band-view', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('rec', { autoIncrement: true }).createIndex('track', 'track');
      d.createObjectStore('dec', { autoIncrement: true }).createIndex('track', 'track');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return idbP;
}
async function idbTx(store, mode, fn) {
  const d = await idb();
  return new Promise(res => {
    const tx = d.transaction(store, mode), out = fn(tx.objectStore(store));
    tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    tx.onerror = tx.onabort = () => res(undefined);
  });
}
const idbAdd = (store, v) => idbTx(store, 'readwrite', s => { s.add(v); });
const idbAll = (store, track) => idbTx(store, 'readonly', s => s.index('track').getAll(track)).then(v => v || []);
const idbCount = (store, track) => idbTx(store, 'readonly', s => s.index('track').count(track)).then(v => v || 0);
function idbDrop(store, track, keep) {                     // the oldest beyond `keep` (0: all)
  return idbTx(store, 'readwrite', s => {
    const ix = s.index('track');
    ix.count(track).onsuccess = e => {
      let extra = e.target.result - keep;
      if (extra <= 0) return;
      ix.openKeyCursor(IDBKeyRange.only(track)).onsuccess = ev => {
        const c = ev.target.result;
        if (!c || extra-- <= 0) return;
        s.delete(c.primaryKey); c.continue();
      };
    };
  });
}
const REC_CHUNK_S = 5, REC_CHUNKS = 360;                    // 30 min
const DEC_KEEP = 500;                                       // decode entries kept a track

// ── ft8_lib in a worker ──
let ftw = null, ftSeq = 0;
const ftWait = new Map();
function ftDecode(samples, rate, ft4) {
  if (!ftw) {
    ftw = new Worker('/ftworker.js');
    ftw.onmessage = e => { const f = ftWait.get(e.data.id); ftWait.delete(e.data.id); if (f) f(e.data); };
  }
  return new Promise(res => { const id = ++ftSeq; ftWait.set(id, res); ftw.postMessage({ id, samples, rate, ft4 }, [samples.buffer]); });
}

// ── a small FFT (radix 2, in place) for the AFC ──
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const p = i + k, q = p + len / 2, tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
const AFC_N = 2048;
const AFC_WIN = (() => { const w = new Float32Array(AFC_N); for (let i = 0; i < AFC_N; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / AFC_N); return w; })();
// ── the browser decoders' options, by type: [key, label, [[value, label]...], default] ──
const MFSK_MODES = {                                        // fldigi's (the web app's presets)
  mfsk4: { n: 32, baud: 3.906, depth: 5, name: 'MFSK4' },   mfsk8: { n: 32, baud: 7.813, depth: 5, name: 'MFSK8' },
  mfsk16: { n: 16, baud: 15.625, depth: 10, name: 'MFSK16' }, mfsk32: { n: 16, baud: 31.25, depth: 10, name: 'MFSK32' },
  mfsk64: { n: 16, baud: 62.5, depth: 10, name: 'MFSK64' },  mfsk128: { n: 16, baud: 125, depth: 20, name: 'MFSK128' },
};
const RTTY_MODES = { '45/170': [45.45, 170], '50/170': [50, 170], '75/170': [75, 170], '50/450': [50, 450], '50/850': [50, 850], '75/850': [75, 850] };
const DEC_OPTS = {
  cw: [['wpm', 'Speed', [['12', 'from 12 WPM'], ['20', 'from 20 WPM'], ['30', 'from 30 WPM'], ['40', 'from 40 WPM']], '20'],
       ['bw', 'Filter', [['n', 'narrow'], ['m', 'normal'], ['w', 'wide']], 'm']],
  rtty: [['mode', 'Mode', Object.keys(RTTY_MODES).map(k => [k, `${RTTY_MODES[k][0]} Bd, ${RTTY_MODES[k][1]} Hz`]), '45/170'],
         ['rev', 'Shift', [['n', 'normal'], ['r', 'reversed']], 'n']],
  mfsk: [['mode', 'Mode', Object.entries(MFSK_MODES).map(([k, m]) => [k, `${m.name} (${Math.round(m.n * m.baud)} Hz)`]), 'mfsk16']],
  psk: [['baud', 'Mode', [['31', 'BPSK31'], ['63', 'BPSK63'], ['125', 'BPSK125']], '31']],
  sstv: [['mode', 'Mode', [['auto', 'auto (VIS)'], ...BandDecoders.SSTV_MODE_NAMES.map(m => [m.id, m.name])], 'auto']],
};
const optOf = (t, k) => { const o = DEC_OPTS[t.type] && DEC_OPTS[t.type].find(x => x[0] === k), v = t.decoder.opts && t.decoder.opts[k];
                          return o && o[2].some(c => c[0] === v) ? v : o ? o[3] : undefined; };
const pskBaud = t => ({ 31: 31.25, 63: 62.5, 125: 125 })[optOf(t, 'baud')];
function combFor(t) {                                       // the tones around the centre the AFC looks for
  if (t.type === 'cw') return [0];
  if (t.type === 'rtty') { const sh = RTTY_MODES[optOf(t, 'mode')][1]; return [-sh / 2, sh / 2]; }
  if (t.type === 'mfsk') { const m = MFSK_MODES[optOf(t, 'mode')]; return Array.from({ length: m.n }, (_, i) => (i - (m.n - 1) / 2) * m.baud); }
  if (t.type === 'psk') return [0];                         // on the squared signal: one line at twice the carrier
  return null;                                              // no AFC (SSTV)
}

// ── the runs: one a track while it decodes in this browser or records ──
const runs = new Map();
const NT = 129;
function lowpass(fc) {                                      // fc: cycles a sample; a Blackman-windowed sinc
  const h = new Float32Array(NT), M = (NT - 1) / 2;
  let sum = 0;
  for (let n = 0; n < NT; n++) {
    const t = n - M, w = 0.42 - 0.5 * Math.cos(2 * Math.PI * n / (NT - 1)) + 0.08 * Math.cos(4 * Math.PI * n / (NT - 1));
    h[n] = (t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t)) * w;
    sum += h[n];
  }
  for (let n = 0; n < NT; n++) h[n] /= sum;
  return h;
}
function enginesSync() {
  for (const t of tracks) {
    const dec = t.decoder.on && t.decoder.engine === 'browser' && BROWSER_TYPES.includes(t.type);
    let r = runs.get(t.id);
    if (!dec && !t.record) { if (r) runStop(r); continue; }
    if (!r) {
      r = { id: t.id, next: null, slot: -1, chain: null, cfg: '', lines: [], text: '', status: '', polling: false,
            rec: null, recChunks: null, lastWin: null, hist: false, textSaved: 0, pics: [] };
      runs.set(t.id, r);
      runHistory(r);
    }
    r.t = t; r.wantDec = dec; r.wantRec = t.record;
    const cfg = [t.type, t.lo, t.hi, JSON.stringify(t.decoder.opts || {})].join();
    if (r.cfg !== cfg) { r.cfg = cfg; r.chain = null; }
    if (!dec || t.out) r.chain = null;              // out of the I/Q span: its decoder goes too
    if (!t.record && r.rec) recFlush(r);
    const s = trackSlot(t), slot = s ? s.slot : -1;
    if (slot !== r.slot) { r.slot = slot; r.next = null; r.chain = null; }
    r.status = slot < 0 ? (t.state || 'waiting for a slot') : `slot ${slot}`;
    if (slot >= 0 && !r.polling) runPoll(r);
    engineRender(t.id);
  }
  for (const [id, r] of runs) if (!trackById(id)) runStop(r);
}
function runStop(r) {
  if (r.rec) recFlush(r);
  runSaveText(r);
  runs.delete(r.id);
  engineRender(r.id);
}
async function runPoll(r) {
  r.polling = true;
  while (runs.get(r.id) === r && r.slot >= 0) {
    try {
      const slot = r.slot;
      const resp = await fetch(`/fpga-track/iq?slot=${slot}&v=2${r.next !== null ? '&from=' + r.next : ''}`, { cache: 'no-store' });
      if (resp.ok && slot === r.slot && runs.get(r.id) === r) runChunk(r, await resp.arrayBuffer());
    } catch (e) { }
    await new Promise(res => setTimeout(res, 600));
  }
  r.polling = false;
}
function runChunk(r, buf) {
  if (buf.byteLength < 28) return;
  const dv = new DataView(buf);
  if (buf.byteLength !== 28 + 4 * dv.getUint32(4, true)) return;   // a whole reply only
  const start = dv.getUint32(0, true), n = dv.getUint32(4, true), rate = dv.getUint32(8, true), hz = dv.getInt32(12, true);
  const dc = dv.getInt16(16, true) / 256, gain = dv.getUint8(18);
  let utc = Number(dv.getBigInt64(20, true));
  if (!n) return;
  const gap = r.next !== null && start !== r.next;
  r.next = (start + n) >>> 0;
  if (!utc) utc = Date.now() - n * 1000 / rate - 300;      // the bridge has no NTP time: this browser's clock
  const sc = 1 / (32768 * 4 ** gain), raw = new Int16Array(buf, 28, 2 * n), x = new Float32Array(2 * n);
  for (let i = 0; i < 2 * n; i++) x[i] = (raw[i] + dc) * sc;
  if (r.wantRec) recPush(r, x, rate, utc, vfo + hz);
  if (r.wantDec) try { decPush(r, x, rate, vfo + hz, utc, gap); } catch (e) { r.status = 'decoder error: ' + e.message; console.warn(e); }
}

// ── decoding ──
function chainNew(r, rate) {
  const t = r.t, ft = t.type === 'ft8' || t.type === 'ft4', width = t.hi - t.lo;
  const sstv = t.type === 'sstv';
  const c = { rate, type: t.type, ft, p1: 0, p2: 0, xr: new Float32Array(NT), xi: new Float32Array(NT), xp: 0,
              centre: (t.lo + t.hi) / 2, audio: ft ? 0 : sstv ? 1700 : rate / 4, slotRf: 0, comb: combFor(t) };
  c.half = ft ? width / 2 + 100 : sstv ? Math.min(rate / 2 - 1750, width / 2 + 100) : Math.min(rate / 4 - 50, width / 2 + 100);
  c.h = lowpass(c.half / rate);
  const D = BandDecoders;
  if (ft) {
    c.P = t.type === 'ft4' ? 7500 : 15000;
    c.wlen = Math.round(c.P * rate / 1000); c.wr = c.wi = null; c.w = -1; c.fill = 0;
  } else {
    if (c.comb) { c.psd = new Float32Array(AFC_N); c.afcBuf = new Float32Array(2 * AFC_N); c.afcFill = 0; c.afcN = 0; c.afcAt = 0; }
    if (t.type === 'cw') {
      c.dec = new D.CWDecoder(rate, c.audio, +optOf(t, 'wpm'), { n: 16, m: 8, w: 4 }[optOf(t, 'bw')]);
      c.dec.onText = s => runText(r, s);                     // the characters and the word spaces
    } else if (t.type === 'rtty') {
      const [baud, shift] = RTTY_MODES[optOf(t, 'mode')];
      c.dec = new D.RTTYDecoder(rate, { centerFreq: c.audio, carrierShift: shift, baudRate: baud, bitsPerChar: 5, parity: 'none',
                                        stopBits: 1.5, reverseShift: optOf(t, 'rev') === 'r' });
    } else if (t.type === 'mfsk') {
      const m = MFSK_MODES[optOf(t, 'mode')], bps = Math.log2(m.n);
      const L = Math.round(rate / m.baud);                  // samples a symbol; four decoders a quarter symbol apart
      const chans = c.comb.map((o, i) => ({ id: String(i), freq: c.audio + o, color: '#fff', label: String(i) }));
      const opts = { bitOrder: 'msb', oversampleFactor: 1, syncMode: 'free', charBits: 8, stopBitSymbols: 1, useGrayCode: true };
      c.phases = [0, 1, 2, 3].map(p => ({ skip: Math.round(p * L / 4), dec: new D.MFSKDecoder(rate, chans, m.baud, opts),
                                         ids: [], pw: [], off: 0, cur: D.makeFECCursor(bps, m.depth), recent: '' }));
    } else if (t.type === 'psk') {
      c.dec = new D.PSKDecoder(rate, c.audio, pskBaud(t));
    } else if (sstv) {
      c.dec = new D.SSTVStream(rate, optOf(t, 'mode'));
      c.dec.onPicture = p => sstvSave(r, p);
    }
  }
  return c;
}
function decPush(r, x, rate, slotRf, utc, gap) {
  if (!r.chain || r.chain.rate !== rate) r.chain = chainNew(r, rate);
  const c = r.chain, n = x.length / 2, h = c.h;
  if (c.comb) afcPush(r, c, x, slotRf);
  const ref = c.centre - c.audio;                           // the RF heard at 0 Hz
  const d1 = 2 * Math.PI * (slotRf - c.centre) / rate, d2 = 2 * Math.PI * (c.centre - ref) / rate;
  const audio = new Float32Array(n), br = c.ft ? new Float32Array(n) : null, bi = c.ft ? new Float32Array(n) : null;
  for (let i = 0; i < n; i++) {
    const a = x[2 * i], b = x[2 * i + 1], c1 = Math.cos(c.p1), s1 = Math.sin(c.p1);
    c.p1 += d1; if (c.p1 > Math.PI) c.p1 -= 2 * Math.PI; else if (c.p1 < -Math.PI) c.p1 += 2 * Math.PI;
    c.xp = (c.xp + 1) % NT;
    c.xr[c.xp] = a * c1 - b * s1; c.xi[c.xp] = a * s1 + b * c1;
    let yr = 0, yi = 0;
    for (let k = 0, p = c.xp; k < NT; k++, p = p ? p - 1 : NT - 1) { yr += h[k] * c.xr[p]; yi += h[k] * c.xi[p]; }
    if (c.ft) { br[i] = yr; bi[i] = yi; continue; }        // FT8/FT4: the baseband, cut into ft8_lib's pieces per window
    const c2 = Math.cos(c.p2), s2 = Math.sin(c.p2);
    c.p2 += d2; if (c.p2 > Math.PI) c.p2 -= 2 * Math.PI; else if (c.p2 < -Math.PI) c.p2 += 2 * Math.PI;
    audio[i] = yr * c2 - yi * s2;
  }
  if (c.ft) ftPush(r, c, br, bi, utc);
  else if (c.type === 'rtty' || c.type === 'psk') { const s = c.dec.processSamples(audio); if (s) runText(r, s); }
  else if (c.type === 'cw') c.dec.processSamples(audio);
  else if (c.type === 'mfsk') mfskPush(r, c, audio);
  else if (c.type === 'sstv') { c.dec.processSamples(audio); sstvLive(r); }
}
// AFC: the slot's spectrum, averaged; the comb of the type's tones with the most power inside the range
function afcPush(r, c, x, slotRf) {
  c.slotRf = slotRf;                                       // a following slot moves: the average fades fast enough
  const sq = c.type === 'psk';                             // BPSK squared: the data gone, a line at twice the carrier
  for (let i = 0; i < x.length; i += 2) {
    const a = x[i], b = x[i + 1];
    c.afcBuf[2 * c.afcFill] = sq ? a * a - b * b : a; c.afcBuf[2 * c.afcFill + 1] = sq ? 2 * a * b : b;
    if (++c.afcFill < AFC_N) continue;
    c.afcFill = 0;
    const re = new Float32Array(AFC_N), im = new Float32Array(AFC_N);
    for (let k = 0; k < AFC_N; k++) { re[k] = c.afcBuf[2 * k] * AFC_WIN[k]; im[k] = c.afcBuf[2 * k + 1] * AFC_WIN[k]; }
    fft(re, im);
    for (let k = 0; k < AFC_N; k++) c.psd[k] = c.psd[k] * 0.8 + (re[k] * re[k] + im[k] * im[k]) * 0.2;
    c.afcN++;
  }
  if (c.afcN < 3 || performance.now() - c.afcAt < 2000) return;
  c.afcAt = performance.now();
  const bw = c.rate / AFC_N, t = r.t, comb = c.comb;
  const K = sq ? 2 : 1;
  const P = f => {                                         // power at RF f (linear between bins); PSK: at twice its offset
    let b = K * (f - slotRf) / bw;
    if (b < -AFC_N / 2 || b > AFC_N / 2 - 1) return 0;
    if (b < 0) b += AFC_N;
    const k = Math.floor(b), u = b - k;
    return c.psd[k] * (1 - u) + c.psd[(k + 1) % AFC_N] * u;
  };
  const lo = t.lo - comb[0], hi = t.hi - comb[comb.length - 1];
  const vals = [];
  for (let f = t.lo; f <= t.hi; f += bw / K) vals.push(P(f));
  vals.sort((a, b) => a - b);
  const floor = vals[Math.floor(vals.length / 2)] || 1e-30;
  let best = 0, bf = 0;
  for (let f = Math.min(lo, hi); f <= Math.max(lo, hi); f += 0.5) {
    let s = 0;
    for (const o of comb) s += P(f + o);
    if (s > best) { best = s; bf = f; }
  }
  if (best > 4 * floor * comb.length) {                    // 6 dB over the floor
    c.afcLock = true;
    if (c.type === 'psk') {                                // PSK holds the carrier itself; the squared line moves it only
      const b = pskBaud(t), at = c.centre + c.dec.stats.carrier - c.audio;   // when they disagree by over a quarter baud
      if (Math.abs(bf - at) <= b / 4) return;              // (half a baud off reads as locked: each symbol turned 180°)
      c.centre = bf;
      c.dec = new BandDecoders.PSKDecoder(c.rate, c.audio, b);
    } else if (Math.abs(bf - c.centre) > 1) c.centre = bf;
  } else c.afcLock = c.type === 'psk' && c.dec.stats.open;
}
function ftPush(r, c, br, bi, utc) {
  let w = Math.floor(utc / c.P), pos = Math.round((utc - w * c.P) * c.rate / 1000);
  for (let i = 0; i < br.length; i++, pos++) {
    if (pos >= c.wlen) { pos -= c.wlen; w++; }
    if (w !== c.w) {
      if (c.wr && w > c.w) ftWindow(r, c);
      c.w = w; c.wr = new Float32Array(c.wlen); c.wi = new Float32Array(c.wlen); c.fill = 0;
    }
    c.wr[pos] = br[i]; c.wi[pos] = bi[i]; c.fill++;
  }
}
// a window's pieces for ft8_lib (it searches 200-3000 Hz): [ref, mid] — the RF at 0 Hz of the audio, and the
// piece's middle; one piece up to 2.9 kHz (the range's low edge at 0 Hz), else 2.8 kHz pieces 200 Hz apart
function ftPieces(lo, hi) {
  if (hi - lo <= 2900) return [[lo, null]];
  const out = [];
  for (let a = lo; ; a += 2600) {
    if (a + 2800 >= hi) { const b = Math.max(lo, hi - 2800); out.push([b - 200, b + 1400]); break; }
    out.push([a - 200, a + 1400]);
  }
  return out;
}
const FT_LP = lowpass(1500 / 12000);
function ftAudio(c, ref, mid) {                            // the window's baseband as ft8_lib's audio, ref at 0 Hz
  const n = c.wlen, wr = c.wr, wi = c.wi, out = new Float32Array(n);
  if (mid === null) {                                      // one piece: already cut to the range
    const d = 2 * Math.PI * (c.centre - ref) / c.rate;
    for (let i = 0; i < n; i++) { const p = d * i; out[i] = wr[i] * Math.cos(p) - wi[i] * Math.sin(p); }
    return out;
  }
  const h = c.rate === 12000 ? FT_LP : lowpass(1500 / c.rate), M = (NT - 1) / 2;
  const d1 = 2 * Math.PI * (c.centre - mid) / c.rate, d2 = 2 * Math.PI * (mid - ref) / c.rate;
  const vr = new Float32Array(n), vi = new Float32Array(n);
  for (let i = 0; i < n; i++) { const p = d1 * i, cs = Math.cos(p), sn = Math.sin(p); vr[i] = wr[i] * cs - wi[i] * sn; vi[i] = wr[i] * sn + wi[i] * cs; }
  for (let i = 0; i < n; i++) {                            // the piece's middle at 0 Hz, ±1.5 kHz kept, then up to ref
    let yr = 0, yi = 0;
    const k0 = Math.max(0, i + M - n + 1), k1 = Math.min(NT, i + M + 1);
    for (let k = k0; k < k1; k++) { const j = i + M - k; yr += h[k] * vr[j]; yi += h[k] * vi[j]; }
    const p = d2 * i;
    out[i] = yr * Math.cos(p) - yi * Math.sin(p);
  }
  return out;
}
async function ftWindow(r, c) {
  const w = c.w, fill = c.fill, P = c.P;
  if (fill < 0.8 * c.wlen) { r.lastWin = { utc: w * P, n: null, note: 'a partial window (a start or a gap): skipped' }; engineRender(r.id); return; }
  const best = new Map();                                  // the pieces overlap: each message once, its best SNR
  for (const [ref, mid] of ftPieces(r.t.lo, r.t.hi)) {
    const res = await ftDecode(ftAudio(c, ref, mid), c.rate, c.type === 'ft4');
    if (res.error) { r.status = 'decoder error: ' + res.error; engineRender(r.id); return; }
    for (const m of res.msgs) {
      const l = { track: r.id, kind: 'ft', utc: w * P, rf: Math.round(ref + m.freq), snr: Math.round(m.snr), dt: m.dt, text: m.msg };
      const b = best.get(l.text);
      if (!b || l.snr > b.snr) best.set(l.text, l);
    }
  }
  const lines = [...best.values()].sort((a, b) => a.rf - b.rf);
  r.lastWin = { utc: w * P, n: lines.length };
  r.lines = lines.concat(r.lines).slice(0, 200);
  for (const l of lines) idbAdd('dec', l);
  if (lines.length) idbDrop('dec', r.id, DEC_KEEP);
  engineRender(r.id);
}
function mfskPush(r, c, audio) {
  let best = null, bs = -1;
  for (const ph of c.phases) {
    let a = audio;
    if (ph.skip) { const k = Math.min(ph.skip, a.length); ph.skip -= k; a = a.subarray(k); }
    if (!a.length) continue;
    for (const s of ph.dec.processSamples(a)) { ph.ids.push(s.symbolIndex); ph.pw.push(s.powers); }
    if (ph.ids.length > 4000) { ph.ids.splice(0, 2000); ph.pw.splice(0, 2000); ph.off += 2000; }
    const { newChars } = BandDecoders.decodeMFSKWithFECIncremental(ph.ids, ph.pw, ph.cur, ph.off);
    ph.fresh = newChars;
    ph.recent = (ph.recent + newChars).slice(-120);
    const score = (ph.recent.match(/[A-Za-z0-9 .,]/g) || []).length - 2 * (ph.recent.match(/[^\x20-\x7e\n]/g) || []).length;
    if (score > bs) { bs = score; best = ph; }
  }
  if (best && best.fresh) runText(r, best.fresh);            // the timing that reads best
}
// SSTV: the picture as it arrives (the open card, a few times a second), and each finished one kept
const SSTV_KEEP = 12;
function sstvLive(r) {
  const now = performance.now();
  if (now - (r.liveAt || 0) < 400) return;
  r.liveAt = now;
  engineRender(r.id);
}
function sstvUrl(p) {
  const cv = document.createElement('canvas');
  cv.width = p.width; cv.height = p.height;
  cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(p.data), p.width, p.height), 0, 0);
  return cv.toDataURL('image/jpeg', 0.8);
}
function sstvSave(r, p) {
  const pic = { track: r.id, kind: 'sstv', utc: Date.now(), mode: p.name, lines: p.lines, total: p.total, via: p.via, url: sstvUrl(p) };
  r.pics = [pic].concat(r.pics).slice(0, SSTV_KEEP);
  idbAdd('dec', pic);
  idbDrop('dec', r.id, DEC_KEEP);
  engineRender(r.id);
}
function runText(r, s) {
  r.text = (r.text + s).slice(-4000);
  if (!runText.t) runText.t = setTimeout(() => { runText.t = null; for (const x of runs.values()) runSaveText(x); }, 10000);
  engineRender(r.id);
}
function runSaveText(r) {
  const fresh = r.text.length >= r.textSaved ? r.text.slice(r.textSaved) : '';
  r.textSaved = r.text.length;
  if (!fresh) return;
  idbAdd('dec', { track: r.id, kind: 'text', type: r.t.type, utc: Date.now(), text: fresh });
  idbDrop('dec', r.id, DEC_KEEP);
}
async function runHistory(r) {                              // what this browser kept from earlier visits
  const items = await idbAll('dec', r.id);
  const ft = items.filter(i => i.kind === 'ft').reverse(), tx = items.filter(i => i.kind === 'text');
  r.pics = items.filter(i => i.kind === 'sstv').reverse().concat(r.pics).slice(0, SSTV_KEEP);
  r.lines = r.lines.concat(ft).slice(0, 200);
  const old = tx.map(i => i.text).join('');
  if (old) { r.text = (old + (old.endsWith('\n') ? '' : '\n') + r.text).slice(-4000); r.textSaved = r.text.length; }
  engineRender(r.id);
}

// ── recording ──
function recPush(r, x, rate, utc, rf) {
  if (r.rec && r.rec.rate !== rate) recFlush(r);
  if (!r.rec) r.rec = { rate, t0: utc, rf, parts: [], n: 0 };
  r.rec.parts.push(x); r.rec.n += x.length / 2;
  if (r.rec.n >= REC_CHUNK_S * rate) recFlush(r);
}
async function recFlush(r) {
  const c = r.rec;
  r.rec = null;
  if (!c || !c.n) return;
  const data = new Float32Array(2 * c.n);
  let o = 0;
  for (const p of c.parts) { data.set(p, o); o += p.length; }
  await idbAdd('rec', { track: r.id, t0: c.t0, rate: c.rate, rf: Math.round(c.rf), n: c.n, data });
  await idbDrop('rec', r.id, REC_CHUNKS);
  r.recChunks = await idbCount('rec', r.id);
  engineRecLabel(r.id);
}
async function engineRecLabel(id) {
  const el = $('trec-' + id);
  if (!el) return;
  const r = runs.get(id);
  if (r && r.recChunks === null) r.recChunks = await idbCount('rec', id);
  const n = r ? r.recChunks : await idbCount('rec', id);
  el.textContent = n ? `${(n * REC_CHUNK_S / 60).toFixed(1)} min kept here` : '';
}
async function engineWav(id) {
  const r = runs.get(id);
  if (r && r.rec) await recFlush(r);
  const items = await idbAll('rec', id);
  if (!items.length) { tMsg('Nothing recorded in this browser yet.'); return; }
  const rate = items[items.length - 1].rate, parts = items.filter(i => i.rate === rate);
  const frames = parts.reduce((a, p) => a + p.n, 0), bytes = frames * 8;
  const h = new DataView(new ArrayBuffer(58)), str = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); h.setUint32(4, 50 + bytes, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 18, true); h.setUint16(20, 3, true); h.setUint16(22, 2, true);   // IEEE float, 2 channels: I, Q
  h.setUint32(24, rate, true); h.setUint32(28, rate * 8, true); h.setUint16(32, 8, true); h.setUint16(34, 32, true); h.setUint16(36, 0, true);
  str(38, 'fact'); h.setUint32(42, 4, true); h.setUint32(46, frames, true);
  str(50, 'data'); h.setUint32(54, bytes, true);
  const blob = new Blob([h.buffer, ...parts.map(p => p.data)], { type: 'audio/wav' });
  const t = trackById(id), when = new Date(parts[0].t0).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(t ? t.title : 'track').replace(/[^\w.-]+/g, '_')}_${when}Z_${parts[0].rf}Hz_${rate}sps_iq.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function engineClear(id) {
  const r = runs.get(id);
  if (r) { r.rec = null; r.lines = []; r.text = ''; r.textSaved = 0; r.recChunks = 0; r.lastWin = null; r.pics = []; }
  await idbDrop('rec', id, 0); await idbDrop('dec', id, 0);
  engineRecLabel(id); engineRender(id);
}

// ── the open card's decoder box ──
// the S3's decoders (GET /tracks/text): the open card's text, read while it is open
const S3_TYPES = ['cw', 'rtty', 'psk'], s3Text = new Map();
async function s3Poll() {
  const t = trackById(openId);
  if (t && t.decoder.on && t.decoder.engine === 's3' && S3_TYPES.includes(t.type)) {
    const had = s3Text.get(t.id);
    try {
      const j = await getJson(`/tracks/text?id=${t.id}${had ? '&after=' + had.seq : ''}`);
      const text = (had && j.seq >= had.seq ? had.text : '') + (j.text || '');
      s3Text.set(t.id, { ...j, text: text.slice(-4000) });
      engineRender(t.id);
    } catch (e) { }
  }
  setTimeout(s3Poll, 1500);
}
setTimeout(s3Poll, 1500);
function engineRender(id) {
  const el = $('tdec-' + id), t = trackById(id);
  if (!el || !t) return;
  const r = runs.get(id), kn = kindOf(t.type);
  let head = '', body = '';
  if (t.decoder.on && t.decoder.engine === 's3' && S3_TYPES.includes(t.type)) {   // the S3's own CW, RTTY, PSK
    const s = s3Text.get(id);
    head = 'Decoding on the S3 (runs without this page)' + (!s ? '' : ` · ${esc(s.state)}` +
           (s.lock && s.hz ? ` · on ${fmtRf(s.hz)}` : '') + (t.type === 'cw' && s.wpm ? ` · ${s.wpm} WPM` : '') +
           (t.type === 'psk' && s.lock ? ` · quality ${Math.round(s.quality * 100)} %` : ''));
    body = `<div class="txt">${s && s.text ? esc(s.text) : '<span style="color:var(--muted)">Nothing decoded yet.</span>'}</div>`;
  } else if (t.decoder.on && t.decoder.engine !== 'browser') {
    head = `Decoding on the ${t.decoder.engine === 'fpga' ? 'FPGA (LDPC) and the S3' : 'S3'}: its messages are under Decodes above.`;
  } else if (!t.decoder.on && !t.record) head = '';
  else {
    const what = r && r.wantDec ? `${kn.n} decoder in this browser` : 'Recording in this browser';
    const st = !r ? 'starting' : r.status;
    let extra = '';
    if (r && r.wantDec && r.chain && r.chain.comb) extra = r.chain.afcLock ? ` · on ${fmtRf(r.chain.centre)}` : ' · looking for the signal';
    if (r && r.wantDec && r.chain && t.type === 'psk') extra += ` · quality ${Math.round(r.chain.dec.stats.quality * 100)} %`;
    if (r && r.wantDec && r.chain && t.type === 'sstv') {
      const cur = r.chain.dec.current();
      extra = ` · ${esc(r.chain.dec.status)}${cur ? ` · line ${cur.lines} of ${cur.total}` : ''}`;
    }
    if (r && r.lastWin) extra = ` · ${hms(r.lastWin.utc)}: ${r.lastWin.n === null ? r.lastWin.note : r.lastWin.n + ' decodes'}`;
    head = `${what} · ${esc(st)}${extra}`;
    if (r && r.wantDec) {
      if (t.type === 'ft8' || t.type === 'ft4') {
        body = `<div class="msgs">${r.lines.slice(0, 60).map(m => `<div><span>${hms(m.utc)} ${String(m.snr).padStart(3)}</span>${colorMessage(m.text)}</div>`).join('') ||
                '<div style="color:var(--muted)">No decodes yet (one each window).</div>'}</div>`;
      } else if (t.type === 'sstv') {
        body = `<canvas class="sstv"></canvas><div class="gal" data-k="${r.pics.map(p => p.utc).join()}"></div>`;
      } else body = `<div class="txt">${esc(r.text) || '<span style="color:var(--muted)">Nothing decoded yet.</span>'}</div>`;
    }
  }
  const html = (head ? `<div class="sub">${head}</div>` : '') + body;
  if (el.dataset.h !== html) {
    el.dataset.h = html;
    const box = el.querySelector('.txt'), atEnd = !box || box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    el.innerHTML = html;
    const nb = el.querySelector('.txt');
    if (nb && atEnd) nb.scrollTop = nb.scrollHeight;
    const gal = el.querySelector('.gal');                  // the kept pictures: newest first, click for full size
    if (gal && r) gal.innerHTML = r.pics.map(p => `<a href="${p.url}" download="sstv-${new Date(p.utc).toISOString().replace(/[:.]/g, '-').slice(0, 19)}Z.jpg" title="${esc(p.mode)} · ${hms(p.utc)} UTC · ${p.lines}/${p.total} lines (${esc(p.via)})"><img src="${p.url}"></a>`).join('');
  }
  const cv = el.querySelector('canvas.sstv'), cur = r && r.chain && t.type === 'sstv' ? r.chain.dec.current() : null;
  if (cv) {                                                // the picture being received (or the last one kept)
    if (cur) {
      if (cv.width !== cur.width || cv.height !== cur.height) { cv.width = cur.width; cv.height = cur.height; }
      cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(cur.data), cur.width, cur.height), 0, 0);
    } else if (!cv.dataset.shown && r && r.pics[0]) {
      cv.dataset.shown = 1;
      const im = new Image();
      im.onload = () => { cv.width = im.width; cv.height = im.height; cv.getContext('2d').drawImage(im, 0, 0); };
      im.src = r.pics[0].url;
    }
  }
}
addEventListener('pagehide', () => { for (const r of runs.values()) { if (r.rec) recFlush(r); runSaveText(r); } });
