// QSOs from FT messages (the bridge's globe, doc/plans/web-app-ui/PLAN.md): a QSO is a pair of
// calls exchanging "TO FROM grid|report|R-report|RR73|73". Each message plays as a light from FROM
// to TO; RR73 or 73 ends it. A QSO first heard just now is "born": its line draws itself from the
// caller. Framework-free: the bridge's globe and the web app's FT map share it.
import { isCallWord } from './gridMemory';

export type QsoStep = 'calling' | 'report' | 'r_report' | 'rr73' | '73';
export const STEP_LABEL: Record<QsoStep, string> = { calling: 'calling', report: 'report', r_report: 'R-report', rr73: 'RR73', '73': '73' };
const ORDER: QsoStep[] = ['calling', 'report', 'r_report', 'rr73', '73'];

export interface QsoMsg { utc: number; from: string; to: string; step: QsoStep }
export interface Pulse { t0: number; dir: 1 | -1 }
export interface Qso {
  /** "A B", the calls sorted */
  key: string;
  a: string;
  b: string;
  mode: string;
  src?: string | null;
  first: number;
  last: number;
  step: QsoStep;
  done: boolean;
  mine: boolean;
  msgs: QsoMsg[];
  /** lights on their way (t0 in the clock's ms), dir 1: a → b */
  pulses: Pulse[];
  /** when its line started drawing itself (ms), and from which end */
  born?: number;
  bornDir?: 1 | -1;
}

const bare = (w: string) => w.replace(/^<|>$/g, '');
/** A message as a QSO step, or null (CQ, QRZ, hashed calls, not two calls). */
export function parseQsoMsg(text: string): { to: string; from: string; step: QsoStep } | null {
  const w = String(text).trim().toUpperCase().split(/\s+/);
  if (w.length < 2 || w[0] === 'CQ' || w[0] === 'QRZ' || w[0].startsWith('<...') || w[1].startsWith('<...')) return null;
  const to = bare(w[0]), from = bare(w[1]), x = w[2] || '';
  if (!isCallWord(to) || !isCallWord(from) || to === from) return null;
  const step: QsoStep = /^R[+-]\d\d$/.test(x) ? 'r_report' : /^[+-]\d\d$/.test(x) ? 'report' : x === 'RR73' || x === 'RRR' ? 'rr73' : x === '73' ? '73' : 'calling';
  return { to, from, step };
}

/** Which lines show: ours (unless turned off), the clicked ones, the live ones, the selected
 *  station's. */
export interface QsoSelection { auto: boolean; on: Set<string>; off: Set<string>; live: boolean }

export interface QsoBookOptions {
  /** seconds (UTC) */
  now?: () => number;
  /** milliseconds, for the animations (performance.now) */
  clock?: () => number;
  myCall?: () => string;
  /** something changed: redraw, re-list */
  onChange?: () => void;
  /** a message newer than this (s) animates */
  liveS?: number;
}

export class QsoBook {
  readonly qsos = new Map<string, Qso>();
  readonly sel: QsoSelection;
  private o: Required<QsoBookOptions>;
  constructor(opts: QsoBookOptions = {}, ours = true) {
    this.o = {
      now: () => Date.now() / 1000,
      clock: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
      myCall: () => '',
      onChange: () => {},
      liveS: 90,
      ...opts,
    };
    this.sel = { auto: ours, on: new Set(), off: new Set(), live: false };
  }

  /** A decoded (or sent) message. True if it changed a QSO. */
  add(text: string, utc: number, mode?: string, src?: string | null, mine = false): boolean {
    const p = parseQsoMsg(text);
    if (!p) return false;
    const [a, b] = [p.from, p.to].sort(), key = `${a} ${b}`;
    const live = this.o.now() - utc < this.o.liveS;
    let q = this.qsos.get(key), fresh = false;
    if (!q) {
      q = { key, a, b, mode: mode || 'ft8', src, first: utc, last: utc, step: 'calling', done: false, mine: false, msgs: [], pulses: [] };
      this.qsos.set(key, q);
      if (live) { q.born = this.o.clock(); q.bornDir = p.from === a ? 1 : -1; fresh = true; }
    }
    if (q.msgs.some((m) => m.utc === utc && m.from === p.from && m.step === p.step)) return false;   // a window sent again
    q.msgs.push({ utc, from: p.from, to: p.to, step: p.step });
    if (q.msgs.length > 16) q.msgs.shift();
    if (src) q.src = src;
    const me = this.o.myCall().toUpperCase();
    q.mine = q.mine || mine || (!!me && (p.from === me || p.to === me));
    if (utc >= q.last) { q.last = utc; q.step = p.step; }
    q.first = Math.min(q.first, utc);
    q.done = ORDER.indexOf(q.step) >= 3;
    if (!fresh && live) q.pulses.push({ t0: this.o.clock() + 120 * q.pulses.length, dir: p.from === a ? 1 : -1 });
    if (q.pulses.length > 6) q.pulses.splice(0, q.pulses.length - 6);
    if (q.mine && this.sel.auto && !this.sel.off.has(key)) this.sel.on.add(key);
    this.o.onChange();
    return true;
  }

  /** Marks the QSOs with this station's call as ours (its call may come after their messages). */
  refreshMine() {
    const me = this.o.myCall().toUpperCase();
    if (!me) return;
    let n = 0;
    for (const q of this.qsos.values()) {
      if (q.mine || (q.a !== me && q.b !== me)) continue;
      q.mine = true; n++;
      if (this.sel.auto && !this.sel.off.has(q.key)) this.sel.on.add(q.key);
    }
    if (n) this.o.onChange();
  }

  /** Drops QSOs not heard for an hour (but not the selected station's). */
  prune(keepCall?: string | null, maxAgeS = 3600) {
    const now = this.o.now();
    let n = 0;
    for (const [k, q] of this.qsos) {
      if (now - q.last > maxAgeS && !(keepCall && (q.a === keepCall || q.b === keepCall))) { this.qsos.delete(k); this.sel.on.delete(k); n++; }
    }
    if (n) this.o.onChange();
  }

  /** The lines to draw: the selected station's, the chosen ones, and with live on the running ones. */
  shown(selCall?: string | null): Qso[] {
    const now = this.o.now();
    return [...this.qsos.values()].filter((q) => (!!selCall && (q.a === selCall || q.b === selCall)) || this.sel.on.has(q.key) || (this.sel.live && !q.done && now - q.last < 120));
  }

  /** The list, the selected station's first, then ours, then the newest. */
  list(selCall?: string | null, max = 80): Qso[] {
    const of = (q: Qso) => (selCall && (q.a === selCall || q.b === selCall) ? 1 : 0);
    return [...this.qsos.values()].sort((x, y) => of(y) - of(x) || +y.mine - +x.mine || y.last - x.last).slice(0, max);
  }

  /** The list's buttons: Ours, All live (a toggle), None. */
  choose(what: 'ours' | 'live' | 'none') {
    const s = this.sel;
    if (what === 'ours') { s.auto = true; s.live = false; s.on = new Set([...this.qsos.values()].filter((q) => q.mine).map((q) => q.key)); s.off.clear(); }
    else if (what === 'live') { s.live = !s.live; }
    else { s.auto = false; s.live = false; s.on.clear(); }
    this.o.onChange();
  }

  /** A row clicked: its line on or off. True if it's on now. */
  toggle(key: string, selCall?: string | null): boolean {
    const q = this.qsos.get(key);
    if (!q) return false;
    const on = this.shown(selCall).includes(q);
    if (on) { this.sel.on.delete(key); this.sel.off.add(key); } else { this.sel.on.add(key); this.sel.off.delete(key); }
    this.o.onChange();
    return !on;
  }
}

/** How much a QSO's line shows: a finished one fades out 10 to 15 minutes after its end (the
 *  selected station's stay at 60 % at least). */
export function qsoFade(q: Qso, sec: number, ofSel: boolean): number {
  const age = sec - q.last;
  return ofSel ? Math.max(0.6, q.done ? 1 - Math.max(0, age - 600) / 300 : 1) : q.done ? Math.max(0, 1 - Math.max(0, age - 600) / 300) : 1;
}
