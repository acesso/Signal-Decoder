// The call → grid memory (doc/plans/callsign-colour/PLAN.md): the grid each station last sent,
// so its colour comes from its place on every page and visit. Learned from the decodes; a grid
// that doesn't fit the call's country (a bit-error decode) is not learned. Kept in the browser's
// localStorage under one key, 30 days, at most 3000 calls; tabs of one origin share it.
import { callsignCountry } from '../ft/prefixes';
import { latLonPlausibleForCountry } from '../ft/geo';
import { gridSquareCentre } from '../colors/callColor';

export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export const GRID_KEY = 'callgrid';
export const KEEP_S = 30 * 86400;
export const MAX_CALLS = 3000;

const GRID4 = /^[A-R]{2}[0-9]{2}$/;
/** A 4-character grid in a message ("RR73" is FT8's sign-off, not the grid it looks like). */
export const isGrid4 = (w: string) => GRID4.test(w) && w !== 'RR73';
/** A word that is a callsign: letters and a digit, not a grid, a report or a sign-off. */
export function isCallWord(w: string): boolean {
  return /\d/.test(w) && /[A-Z]/.test(w) && w.length >= 3 && /^[A-Z0-9/]+$/.test(w) && !/^[A-R]{2}[0-9]{2}([A-X]{2})?$/.test(w)
    && !/^R?[+-]\d+$/.test(w) && !['RR73', 'RRR', '73'].includes(w);
}

/** The call and grid a message carries, if it does: the grid belongs to the call just before it
 *  ("CQ K1ABC FN42", "CQ DX K1ABC FN42", "PU7FTW K1ABC FN42", "K1ABC FN42"). */
export function gridOfMessage(text: string): { call: string; grid: string } | null {
  const w = String(text).trim().toUpperCase().split(/\s+/);
  for (let i = w.length - 1; i > 0; i--) {
    if (!isGrid4(w[i])) continue;
    const c = w[i - 1];
    return c && !c.startsWith('<') && isCallWord(c) ? { call: c, grid: w[i] } : null;
  }
  return null;
}

export class GridMemory {
  private m = new Map<string, [string, number]>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private subs = new Set<(call: string) => void>();
  constructor(private store: KeyValue | null, private key = GRID_KEY, private now = () => Date.now() / 1000) {
    this.load();
  }

  private load() {
    let o: Record<string, [string, number]> = {};
    try { o = JSON.parse(this.store?.getItem(this.key) || '{}') || {}; } catch { o = {}; }
    const old = this.now() - KEEP_S;
    this.m = new Map(Object.entries(o).filter(([, v]) => Array.isArray(v) && isGrid4(v[0]) && v[1] >= old));
  }

  /** Another tab of this origin changed it: take its entries, report the calls whose grid moved. */
  reload() {
    const before = new Map(this.m);
    this.load();
    for (const [c, v] of this.m) if (before.get(c)?.[0] !== v[0]) this.subs.forEach((f) => f(c));
  }

  get(call: string): string | null {
    return this.m.get(call.trim().toUpperCase())?.[0] ?? null;
  }

  /** Learn a call's grid (cut to 4 characters). True if its grid changed (a new colour). */
  learn(call: string, grid: string, t = this.now()): boolean {
    const c = call.trim().toUpperCase(), g = (grid || '').slice(0, 4).toUpperCase();
    if (!c || !isGrid4(g)) return false;
    const co = callsignCountry(c), p = gridSquareCentre(g);
    if (co && p && !latLonPlausibleForCountry(co.countryCode, p)) return false;
    const was = this.m.get(c);
    this.m.set(c, [g, Math.max(t, was?.[1] ?? 0)]);
    if (was && was[0] === g) { this.saveSoon(); return false; }
    this.saveSoon();
    this.subs.forEach((f) => f(c));
    return true;
  }

  /** Learn from a decoded message, if it carries a grid. */
  learnMessage(text: string, t?: number): boolean {
    const r = gridOfMessage(text);
    return r ? this.learn(r.call, r.grid, t) : false;
  }

  onChange(f: (call: string) => void): () => void {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }

  get size() { return this.m.size; }

  private saveSoon() {
    if (this.timer || !this.store) return;
    this.timer = setTimeout(() => { this.timer = null; this.save(); }, 2000);
  }

  /** Written now: the newest MAX_CALLS calls of the last 30 days. */
  save() {
    if (!this.store) return;
    const old = this.now() - KEEP_S;
    const keep = [...this.m].filter(([, v]) => v[1] >= old).sort((a, b) => b[1][1] - a[1][1]).slice(0, MAX_CALLS);
    this.m = new Map(keep);
    try { this.store.setItem(this.key, JSON.stringify(Object.fromEntries(keep))); } catch { /* full or private: kept for this page */ }
  }
}
