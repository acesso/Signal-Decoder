// Mode hues and track shades (doc/plans/bridge-web-ui/PLAN.md), the same as the bridge's
// firmware/esp32-cat-bridge/spiffs_data/colors.js (a test keeps the two equal). A hue per mode,
// always shown with the mode's name; each track a shade of its mode's hue (the hue, then a lighter
// and a darker one), the fourth and later tracks of a family with a pattern as the second cue.
export const MODE_HUES: Record<string, string> = {
  ft8: '#a855f7', ft4: '#06b6d4', ssb: '#f59e0b', js8: '#f97316', wspr: '#f43f5e', cw: '#10b981', data: '#6366f1',
  am: '#f59e0b',
  rtty: '#6366f1', psk: '#6366f1', mfsk: '#6366f1', sstv: '#6366f1',
  carrier: '#94a3b8', unknown: '#94a3b8', spot: '#e2e8f0',
};
export const MODE_SHADES: Record<string, string[]> = {
  '#a855f7': ['#a855f7', '#e1cdfd', '#e18dfe'],
  '#06b6d4': ['#06b6d4', '#0b6f82', '#b7f0fe'],
  '#f59e0b': ['#f59e0b', '#8d5902', '#ffdeba'],
  '#f97316': ['#f97316', '#fdddcd', '#a74902'],
  '#f43f5e': ['#f43f5e', '#fed1d2', '#fe927e'],
  '#10b981': ['#10b981', '#92ffcc', '#107551'],
  '#6366f1': ['#6366f1', '#c5ceff', '#a795fe'],
  '#94a3b8': ['#94a3b8', '#cbd5e1', '#64748b'],
  '#e2e8f0': ['#e2e8f0', '#e2e8f0', '#e2e8f0'],
};

export interface Track { id: string | number; type: string }

export const modeHue = (type: string) => MODE_HUES[type] || MODE_HUES.unknown;

function trackPlace(id: Track['id'], tracks: Track[]) {
  const t = tracks.find((x) => x.id === id);
  if (!t) return { hue: modeHue('unknown'), k: 0 };
  const hue = modeHue(t.type);
  return { hue, k: Math.max(0, tracks.filter((x) => modeHue(x.type) === hue).findIndex((x) => x.id === id)) };
}
export function trackColor(id: Track['id'], tracks: Track[]): string {
  const { hue, k } = trackPlace(id, tracks);
  const s = MODE_SHADES[hue] || [hue];
  return s[k % s.length];
}
/** 0 solid, 1 dashed, 2 dotted: the fourth track of a family and on, after the shades ran out. */
export const trackPattern = (id: Track['id'], tracks: Track[]) => Math.floor(trackPlace(id, tracks).k / 3) % 3;

/** The web app's tabs: one hue each. The bridge folds RTTY, MFSK and SSTV into its "data" hue
 *  (its tracks); here each has a tab, so each gets its own, checked apart from FT8, FT4 and CW
 *  (normal vision and the colour-blind simulations) and always shown with the mode's name. */
export const APP_MODE_HUES = {
  ft8: MODE_HUES.ft8, ft4: MODE_HUES.ft4, cw: MODE_HUES.cw,
  rtty: '#818cf8', sstv: '#f472b6', mfsk: '#ea580c',
} as const;

const mixRgb = (a: string, b: string, t: number) => {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  return '#' + [16, 8, 0].map((s) => Math.round(((pa >> s) & 255) + (((pb >> s) & 255) - ((pa >> s) & 255)) * t).toString(16).padStart(2, '0')).join('');
};
/**
 * A web app mode's marker shade on the waterfall: k counts its sessions or channels (0, 1, 2… then
 * round again), `light` the second marker of a pair (RTTY's space, CW's second tone). Lifted toward
 * white, so a marker stays clear of the waterfall's dark blue floor; still the mode's hue.
 */
export function appMarkerShade(mode: keyof typeof APP_MODE_HUES, k = 0, light = false): string {
  const hue = APP_MODE_HUES[mode];
  const lift = [0.35, 0.15, 0.55][((k % 3) + 3) % 3] + (light ? 0.3 : 0);
  return mixRgb(hue, '#ffffff', Math.min(0.85, lift));
}
