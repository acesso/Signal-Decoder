// The contact cards' shared pieces (doc/plans/web-app-ui/PLAN.md, phase 2): the edge colour of a
// card (and its map pin) by the chosen mode, and the facts line's formats. Plain TypeScript, no
// framework: the web app's FTContactsPanel and FTLeafletMap use it. The bridge's /ft8 cards
// (ftmap.js ctColor) have the same country colour (callCountryColor) and SNR steps.
import { countryColor } from '../colors/callColor';
import { isConfirmedQSO, isPartialQSO, type Contact, type ContactMsg } from '../ft/parser';

/** How a card's edge and its map pin are coloured. */
export type EdgeMode = 'country' | 'callsign' | 'snr' | 'age' | 'worked' | 'distance';

export const EDGE_MODES: ReadonlyArray<{ key: EdgeMode; label: string; title: string }> = [
  { key: 'country', label: 'country', title: 'Colour by country: every station of one country shares a colour' },
  { key: 'callsign', label: 'callsign', title: 'Colour of the callsign itself (where the station is: its locator, else its call area)' },
  { key: 'snr', label: 'SNR', title: 'Colour by the last SNR heard: ≥ −5, −6…−12, −13…−18, weaker' },
  { key: 'age', label: 'age', title: 'Fades toward the background the longer since last heard' },
  { key: 'worked', label: 'worked', title: 'Green = confirmed QSO, amber = handshake only, grey = never worked (needs My Callsign)' },
  { key: 'distance', label: 'distance', title: 'Dims with distance from my own station (needs My Callsign located)' },
];

/** No colour known (no prefix, nothing heard). */
export const NO_COLOR = '#8a909c';
/** The map's and the cards' dark background, for fading toward it. */
export const MAP_BG = '#0a0d14';
export const WORKED_COLOR = { full: '#16a34a', partial: '#ca8a04', none: '#6f7a8e' } as const;

/** The SNR steps (the bridge's /ft8 map key): the lowest SNR of each step and its colour. */
export const SNR_STEPS: ReadonlyArray<readonly [number, string, string]> = [
  [-5, '#1b7837', '≥ −5 dB'],
  [-12, '#5aae61', '−6 … −12'],
  [-18, '#d9a03f', '−13 … −18'],
  [-Infinity, '#c2410c', '< −18'],
];
export function snrStepColor(snr: number | null | undefined): string {
  const v = snr ?? -30;
  for (const [lo, c] of SNR_STEPS) if (v >= lo) return c;
  return SNR_STEPS[SNR_STEPS.length - 1][1];
}

/** Blend two #rrggbb colours (t = 0: a, 1: b). */
export function mixHex(a: string, b: string, t: number): string {
  const c = Math.max(0, Math.min(1, t));
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (p: number, s: number) => (p >> s) & 255;
  const out = [16, 8, 0].map((s) => Math.round(ch(pa, s) + (ch(pb, s) - ch(pa, s)) * c));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** What a card's edge colour can depend on. */
export interface EdgeFacts {
  call: string;
  /** the callsign's own colour (the atlas) */
  color: string;
  snr: number | null;
  /** since last heard */
  ageMs: number;
  distanceKm: number | null;
  /** the farthest of the contacts shown, for the distance mode */
  maxDistanceKm: number;
  /** a QSO with my call: null when my call is not set */
  worked: 'full' | 'partial' | 'none' | null;
}

const AGE_FADE_MS = 30 * 60_000;

/** A card's edge (and map pin) colour in a mode. */
export function edgeColor(mode: EdgeMode, f: EdgeFacts): string {
  switch (mode) {
    case 'country': return countryColor(f.call) ?? NO_COLOR;
    case 'snr': return snrStepColor(f.snr);
    case 'age': return mixHex(f.color, MAP_BG, f.ageMs / AGE_FADE_MS);
    case 'worked': return f.worked ? WORKED_COLOR[f.worked] : f.color;
    case 'distance':
      return f.distanceKm === null || f.maxDistanceKm <= 0 ? f.color : mixHex(f.color, MAP_BG, (f.distanceKm / f.maxDistanceKm) * 0.75);
    default: return f.color;
  }
}

/** A stored mode, or the default (country) for anything else (the old 'default' is the callsign). */
export function edgeModeOf(v: string | null | undefined): EdgeMode {
  if (v === 'default') return 'callsign';
  return EDGE_MODES.some((m) => m.key === v) ? (v as EdgeMode) : 'country';
}

/** "16 834 km": thin groups, as on the bridge's cards. */
export const fmtKm = (km: number): string => `${Math.round(km).toLocaleString('en').replace(/,/g, ' ')} km`;

/** The initial great-circle bearing from a to b, 0–359°. */
export function bearingDeg(a: readonly [number, number], b: readonly [number, number]): number {
  const R = Math.PI / 180, φ1 = a[0] * R, φ2 = b[0] * R, dλ = (b[1] - a[1]) * R;
  const y = Math.sin(dλ) * Math.cos(φ2), x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return (Math.round(Math.atan2(y, x) / R) + 360) % 360;
}

/** Time since last heard, as on the bridge's cards: "now", "12 min", "2 h 49". */
export function ago(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

/** An SNR with its sign: "+4", "−12" (a true minus). */
export const signedDb = (v: number): string => (v > 0 ? `+${Math.round(v)}` : Math.round(v) < 0 ? `−${Math.abs(Math.round(v))}` : '0');

/** A contact's last message of its own (role tx): its SNR is the card's. */
export function lastSent(c: Contact): ContactMsg | null {
  let l: ContactMsg | null = null;
  for (const m of c.msgs) if (m.role === 'tx' && (!l || m.windowStart >= l.windowStart)) l = m;
  return l;
}

/** A web app contact's edge colour (its card and its map pin). */
export function contactEdge(mode: EdgeMode, c: Contact, myCall: string, distanceKm: number | null, maxDistanceKm: number, now = Date.now()): string {
  const my = myCall.trim().toUpperCase();
  const last = lastSent(c);
  return edgeColor(mode, {
    call: c.callsign, color: c.color, snr: last ? last.snr : null, ageMs: now - c.lastSeen.getTime(), distanceKm, maxDistanceKm,
    worked: !my ? null : isConfirmedQSO(c, my) ? 'full' : isPartialQSO(c, my) ? 'partial' : 'none',
  });
}
