// Callsign colours from the station's place (doc/plans/callsign-colour/PLAN.md): stations close
// together get similar colours, the same on every page. Framework-free: the bridge's pages get it
// bundled (firmware/esp32-cat-bridge/web/callcolor.ts → spiffs_data/callcolor.js).
//
// The colour is an atlas: anchor colours (an OKLCH hue and lightness each) over the busy regions,
// blended smoothly by distance, plus a small nudge from the callsign so neighbours differ. A
// station whose grid isn't known yet is placed by its call area or its country, and its colour is
// muted to show it's a guess. Calls with no usable prefix get a muted colour from their text.
import { callsignCountry } from '../ft/prefixes';
import { countryCentre } from '../ft/geo';

const RAD = Math.PI / 180;

// ── the atlas ──
// [lat, lon, OKLCH hue°, lightness (on the dark surfaces), region]. Neighbouring anchors get
// clearly different hues; far-apart ones may share one. Fixed: changing it moves every colour.
export const ANCHORS: ReadonlyArray<readonly [number, number, number, number, string]> = [
  // Europe
  [54, -3, 250, 0.76, 'UK, IE'], [46.5, 2.5, 300, 0.74, 'France'], [40, -4, 55, 0.76, 'Iberia'], [51.5, 9, 145, 0.78, 'DE, NL, BE'],
  [42.5, 12.5, 25, 0.72, 'Italy'], [51, 18, 210, 0.78, 'PL, CZ, SK'], [61, 15, 185, 0.82, 'Scandinavia'], [42, 22, 355, 0.76, 'Balkans, GR'],
  [50, 33, 330, 0.76, 'Ukraine'], [57, 42, 275, 0.8, 'Russia (Europe)'], [64, 27, 150, 0.84, 'Finland'], [47.5, 19, 165, 0.8, 'HU, AT, HR'],
  // North America
  [42, -73, 250, 0.78, 'US 1, 2'], [39.5, -77, 215, 0.76, 'US 3'], [33, -84, 185, 0.74, 'US 4'], [41.5, -86, 145, 0.78, 'US 8, 9'],
  [31, -97, 55, 0.74, 'US 5'], [37, -120, 300, 0.76, 'US 6'], [44, -114, 330, 0.8, 'US 7'], [41, -98, 25, 0.76, 'US 0'],
  [46.5, -72, 275, 0.82, 'VE 2, VO'], [44, -79.5, 175, 0.82, 'VE 3'], [52, -112, 355, 0.82, 'VE 4–7'], [64, -152, 25, 0.84, 'Alaska'],
  [18, -70, 145, 0.72, 'Caribbean'], [20, -100, 300, 0.7, 'Mexico'],
  // South America
  [-7, -37, 145, 0.7, 'Brazil NE'], [-21.5, -45, 185, 0.72, 'Brazil SE'], [-28, -51.5, 230, 0.72, 'Brazil S'], [-12, -50, 55, 0.7, 'Brazil centre, N'],
  [-34, -60, 260, 0.7, 'Argentina'], [-33, -71, 300, 0.68, 'Chile'], [0, -76, 25, 0.68, 'Peru, Ecuador, Colombia'], [8, -66, 355, 0.7, 'Venezuela'],
  // Africa, Middle East
  [32, 5, 330, 0.74, 'North Africa'], [10, -5, 55, 0.7, 'West Africa'], [-29, 25, 185, 0.7, 'Southern Africa'], [-2, 37, 300, 0.7, 'East Africa'],
  [28, -16, 145, 0.74, 'Canaries'], [31, 38, 25, 0.76, 'Middle East'], [38.5, 35, 55, 0.78, 'Turkey'],
  // Asia
  [22, 78, 145, 0.74, 'India'], [12, 103, 210, 0.72, 'South-east Asia'], [34, 110, 25, 0.76, 'China'], [37, 127.5, 185, 0.78, 'Korea'],
  [35.8, 139.6, 355, 0.8, 'JA1'], [34.7, 135.5, 55, 0.78, 'JA2, 3'], [32.8, 131, 25, 0.76, 'JA4–6'], [39.5, 140.5, 250, 0.82, 'JA7, 0'], [43.2, 142.8, 300, 0.84, 'JA8'],
  [13, 122, 145, 0.72, 'Philippines'], [-3, 113, 55, 0.7, 'Indonesia'], [56, 61, 145, 0.82, 'Urals'], [55, 85, 210, 0.82, 'Siberia'], [50, 135, 55, 0.82, 'Russian Far East'],
  [43, 70, 300, 0.78, 'Central Asia'],
  // Oceania, the Pacific
  [-33.5, 150, 250, 0.72, 'VK2'], [-37.5, 144.5, 210, 0.72, 'VK3, 7'], [-22, 147, 55, 0.72, 'VK4'], [-32.5, 137, 300, 0.7, 'VK5, 8'], [-30, 117, 25, 0.7, 'VK6'],
  [-41, 174, 145, 0.72, 'New Zealand'], [-15, -170, 185, 0.72, 'Pacific islands'], [20.5, -157, 330, 0.76, 'Hawaii'],
];
const unit = (lat: number, lon: number): [number, number, number] =>
  [Math.cos(lat * RAD) * Math.cos(lon * RAD), Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD)];
const ANCHOR_V = ANCHORS.map(([la, lo, h, L]) => ({ v: unit(la, lo), c: Math.cos(h * RAD), s: Math.sin(h * RAD), L }));

// The muddy yellows (OKLCH 75°–115°: where the old hash's excluded band and the warning colour
// sit): a blended or nudged hue there goes to the nearer edge.
const YELLOW: [number, number] = [75, 115];
function clearOfYellow(h: number): number {
  h = ((h % 360) + 360) % 360;
  return h > YELLOW[0] && h < YELLOW[1] ? (h < (YELLOW[0] + YELLOW[1]) / 2 ? YELLOW[0] : YELLOW[1]) : h;
}

/** A place's colour before the callsign's nudge: the anchors blended by distance (a 700 km
 *  Gaussian, and a faint 3000 km one so empty places get a colour too). */
export function atlas(lat: number, lon: number): { h: number; L: number } {
  const v = unit(lat, lon);
  let x = 0, y = 0, L = 0, W = 0;
  for (const a of ANCHOR_V) {
    const km = 6371 * Math.acos(Math.max(-1, Math.min(1, v[0] * a.v[0] + v[1] * a.v[1] + v[2] * a.v[2])));
    const w = Math.exp(-((km / 700) ** 2)) + 0.01 * Math.exp(-((km / 3000) ** 2)) + 1e-12;
    x += w * a.c; y += w * a.s; L += w * a.L; W += w;
  }
  return { h: clearOfYellow(Math.atan2(y, x) / RAD), L: L / W };
}

// ── OKLCH → sRGB ──
function oklabToLinear(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
const inGamut = (c: number[]) => c.every((v) => v >= -1e-6 && v <= 1 + 1e-6);
/** An OKLCH colour as #rrggbb, its chroma lowered until it fits sRGB (the hue and lightness kept). */
export function oklchHex(L: number, C: number, H: number): string {
  const at = (c: number) => oklabToLinear(L, c * Math.cos(H * RAD), c * Math.sin(H * RAD));
  let rgb = at(C);
  if (!inGamut(rgb)) {
    let lo = 0, hi = C;
    for (let i = 0; i < 16; i++) { const mid = (lo + hi) / 2; if (inGamut(at(mid))) lo = mid; else hi = mid; }
    rgb = at(lo);
  }
  return '#' + rgb.map((v) => {
    v = Math.max(0, Math.min(1, v));
    v = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(v * 255).toString(16).padStart(2, '0');
  }).join('');
}

// ── a station's place ──
/** The centre of a grid's 4-character square ([lat, lon]), or null if it isn't a grid. Six
 *  characters are cut to four, so a station keeps its colour when it sends its subsquare. */
export function gridSquareCentre(grid: string): [number, number] | null {
  const g = (grid || '').slice(0, 4).toUpperCase();
  if (!/^[A-R]{2}[0-9]{2}$/.test(g)) return null;
  return [(g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]) + 0.5, (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2 + 1];
}

// Call areas: where a big country's prefix digit pins down a region. [lat, lon] per digit.
const AREAS: Record<string, Record<number, [number, number]>> = {
  US: { 1: [42.5, -71.8], 2: [41.5, -74.5], 3: [40.3, -77], 4: [33.5, -84], 5: [32, -97], 6: [36.5, -119.5], 7: [43.5, -115], 8: [40.5, -83], 9: [42, -88.5], 0: [41, -98] },
  CA: { 1: [45.5, -63.5], 2: [47, -71.5], 3: [45, -79.5], 4: [50, -97.5], 5: [52, -106], 6: [53.5, -114], 7: [50, -122.5], 8: [62.5, -114.5], 9: [46.5, -66.5] },
  BR: { 1: [-21.5, -42.5], 2: [-22.5, -48.5], 3: [-30, -53], 4: [-19, -44.5], 5: [-26.5, -50.5], 6: [-12.5, -41], 7: [-7.5, -37.5], 8: [-3, -55], 9: [-16, -52] },
  JP: { 1: [35.8, 139.6], 2: [35.2, 137], 3: [34.7, 135.5], 4: [34.5, 133], 5: [33.8, 133.5], 6: [32.5, 130.8], 7: [39.5, 140.5], 8: [43.2, 142.8], 9: [36.6, 136.6], 0: [37, 138.5] },
  AU: { 1: [-35.3, 149.1], 2: [-33, 147], 3: [-37, 144.5], 4: [-22, 145], 5: [-32, 136.5], 6: [-28, 121], 7: [-42, 146.5], 8: [-19, 133] },
  RU: { 1: [59.9, 31], 2: [54.7, 20.5], 3: [55.7, 38], 4: [53, 47], 6: [45, 40], 7: [44, 43], 8: [55, 73], 9: [56, 61], 0: [53, 105] },
  CN: { 1: [39.9, 116.4], 2: [43.5, 126], 3: [39, 114], 4: [34, 119], 5: [27.5, 118.5], 6: [31.5, 114], 7: [24, 112], 8: [27, 104], 9: [36, 103], 0: [38, 85] },
  CL: { 1: [-23.5, -70], 2: [-30, -71], 3: [-33.4, -70.6], 4: [-35.5, -71.5], 5: [-37, -72.5], 6: [-39.5, -72.5], 7: [-43, -73], 8: [-53, -71] },
  NZ: { 1: [-37, 175], 2: [-40.5, 175.5], 3: [-43.5, 171.5], 4: [-45.8, 169.5] },
  ZA: { 1: [-33.9, 18.6], 2: [-33.5, 26], 3: [-28.5, 21.5], 4: [-29, 26.5], 5: [-29.5, 30.5], 6: [-25.8, 28.2] },
};
// US calls of Hawaii, Alaska and Puerto Rico (KH6, AL7, WP4…): their own places, not a mainland area
const US_AWAY: Record<string, [number, number, string]> = { H: [20.5, -157, 'Hawaii'], L: [64, -152, 'Alaska'], P: [18.2, -66.5, 'Puerto Rico'] };
// Canada's VO (Newfoundland, Labrador) and VY (the territories, PEI) calls
const CA_LETTERS: Record<string, [number, number]> = { VO1: [48.5, -56], VO2: [53.5, -62], VY0: [64, -90], VY1: [64, -135], VY2: [46.3, -63.2] };

export interface Place {
  lat: number;
  lon: number;
  /** grid: its own square; area: its country's call area; country: its country's centre */
  how: 'grid' | 'area' | 'country';
  /** for a tooltip: "FN42", "US call area 1", "Germany" */
  label: string;
  cc?: string;
}

/** Where a call is: its grid's square if known, else its call area, else its country's centre. */
export function placeOf(call: string, grid?: string | null): Place | null {
  const g = grid ? gridSquareCentre(grid) : null;
  const co = callsignCountry(call);
  if (g) return { lat: g[0], lon: g[1], how: 'grid', label: grid!.slice(0, 4).toUpperCase(), cc: co?.countryCode };
  if (!co) return null;
  const cc = co.countryCode, base = call.split('/')[0].toUpperCase();
  if (cc === 'US' && /^[AKNW][HLP]\d/.test(base)) { const [la, lo, name] = US_AWAY[base[1]]; return { lat: la, lon: lo, how: 'area', label: name, cc }; }
  if (cc === 'CA' && CA_LETTERS[base.slice(0, 3)]) { const [la, lo] = CA_LETTERS[base.slice(0, 3)]; return { lat: la, lon: lo, how: 'area', label: `${co.country} call area ${base.slice(0, 3)}`, cc }; }
  const m = /^[A-Z0-9]{1,3}?(\d)/.exec(base), A = AREAS[cc];
  if (m && A && A[+m[1]]) { const [la, lo] = A[+m[1]]; return { lat: la, lon: lo, how: 'area', label: `${co.country} call area ${m[1]}`, cc }; }
  const c = countryCentre(cc);
  return c ? { lat: c[0], lon: c[1], how: 'country', label: co.country, cc } : null;
}

// ── the colour ──
// FNV-1a with the MurmurHash3 finisher (as the old text hash): the callsign's nudge
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}
/** The nudge: hue ± up to 12° (five steps), lightness ± 0.045 (three steps). */
export const NUDGE = { hue: 12, light: 0.045 };
export const CHROMA = { known: 0.15, guess: 0.07, none: 0.06 };
/** The light theme's lightness shift (the anchors' lightnesses are for the dark surfaces). */
export const LIGHT_SHIFT = -0.26;

/** A call's colour at a place (null: no place known, the muted text colour). */
export function colorAt(call: string, place: Place | null, dark = true): string {
  const key = call.trim().toUpperCase(), h = hash(key);
  if (!place) return oklchHex(dark ? 0.72 : 0.46, CHROMA.none, clearOfYellow((h >>> 16) % 360));
  const a = atlas(place.lat, place.lon);
  const dh = [-1, -0.5, 0, 0.5, 1][(h >>> 16) % 5] * NUDGE.hue, dl = [-1, 0, 1][h % 3] * NUDGE.light;
  return oklchHex(a.L + dl + (dark ? 0 : LIGHT_SHIFT), place.how === 'grid' ? CHROMA.known : CHROMA.guess, clearOfYellow(a.h + dh));
}

/** A call's colour: from its grid if known, else its call area or country (muted). */
export function callColor(call: string, grid?: string | null, dark = true): string {
  const key = (call || '').trim().toUpperCase();
  if (!key) return '#a3adbf';
  return colorAt(key, placeOf(key, grid), dark);
}

// ── a country's colour, for grouping (the card edges and map dots of /ft8 and FT Contacts) ──
// Not the atlas: its hue drifts slowly over the map, so the countries most heard together (JA, the US,
// EA…) came out nearly one colour. Instead a fixed order of the busiest FT8 countries, each one the
// golden angle (137.5°) round from the one before, so the first ones stay far apart; any other country
// gets a slot from its code. Fixed per country: no list or filter repaints it.
export const COUNTRY_ORDER = ['US', 'JP', 'DE', 'ES', 'IT', 'GB', 'BR', 'RU', 'FR', 'CL', 'AR', 'PL', 'UY', 'UA', 'CA', 'NL',
  'CZ', 'PY', 'SE', 'AU', 'BE',            // the first 21: the golden angle spreads them evenly (South America's neighbours set apart)
  'CN', 'KR', 'FI', 'AT', 'HU', 'CH', 'PT', 'GR', 'RO', 'ID', 'TH', 'ZA', 'MX', 'NZ', 'IN', 'TR', 'DK', 'NO', 'SK', 'HR', 'BG'];
/** A country's colour from its code ("JP"): the same in every list. */
export function countryCodeColor(cc: string, dark = true): string {
  const code = (cc || '').toUpperCase();
  let i = COUNTRY_ORDER.indexOf(code);
  if (i < 0) i = COUNTRY_ORDER.length + (hash(code) % 97);
  const h = clearOfYellow((i * 137.508 + 250) % 360);                     // the station's own yellow stays its own
  const L = [0.74, 0.64, 0.82][i % 3] + (dark ? 0 : LIGHT_SHIFT);        // three lightnesses: a second cue
  return oklchHex(L, 0.15, h);
}
/** The colour of a call's country (from its prefix); null when the prefix is unknown. */
export function countryColor(call: string, dark = true): string | null {
  const co = callsignCountry((call || '').trim().toUpperCase());
  return co ? countryCodeColor(co.countryCode, dark) : null;
}
