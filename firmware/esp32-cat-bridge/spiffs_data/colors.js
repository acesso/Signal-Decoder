// Track and mode colours, the same on every page (doc/plans/bridge-web-ui/PLAN.md): a hue per mode
// (the mode chips, badges and detections, always shown with the mode's name), and each track a
// shade of its mode's hue, by its place among that mode's tracks in the bridge's order
// (GET /tracks): the hue itself, then a lighter and a darker one. The three shades of each family
// were checked apart (normal vision and colour-blind simulations) and against both dark surfaces
// (#07090f, #111622). A fourth track of a family takes the shades again with a pattern
// (trackPattern: dashed, then dotted) as the second cue.
const MODE_HUES = {
  ft8: '#a855f7', ft4: '#06b6d4', ssb: '#f59e0b', js8: '#f97316', wspr: '#f43f5e', cw: '#10b981', data: '#6366f1',
  am: '#f59e0b',                                                     // voice: SSB's
  rtty: '#6366f1', psk: '#6366f1', mfsk: '#6366f1', sstv: '#6366f1', // the other digital modes: Data's
  carrier: '#94a3b8', unknown: '#94a3b8', spot: '#e2e8f0',
};
const MODE_SHADES = {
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
const modeHue = (type) => MODE_HUES[type] || MODE_HUES.unknown;
const trackIsFt = (t) => t.type === 'ft8' || t.type === 'ft4';
// a track's place among the tracks of its hue's family, in the bridge's order
function trackPlace(id, tracks) {
  const t = tracks.find((x) => x.id === id);
  if (!t) return { hue: modeHue('unknown'), k: 0 };
  const hue = modeHue(t.type);
  return { hue, k: Math.max(0, tracks.filter((x) => modeHue(x.type) === hue).findIndex((x) => x.id === id)) };
}
function trackColor(id, tracks) {
  const { hue, k } = trackPlace(id, tracks);
  const s = MODE_SHADES[hue] || [hue];
  return s[k % s.length];
}
// 0 solid, 1 dashed, 2 dotted: the fourth track of a family and on, after the shades ran out
const trackPattern = (id, tracks) => Math.floor(trackPlace(id, tracks).k / 3) % 3;
// a source with no track (/ft8: a channel, the audio input): an FT8 shade past its tracks'
function keyColor(key, tracks) {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const n = tracks.filter((t) => modeHue(t.type) === MODE_HUES.ft8).length;
  return MODE_SHADES[MODE_HUES.ft8][(n + (h % 3)) % 3];
}
