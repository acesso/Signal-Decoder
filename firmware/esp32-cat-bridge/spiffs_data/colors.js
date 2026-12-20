// Track colours, the same on every page (/ft8's, the reference): the FT8 and FT4 tracks in the
// bridge's order (GET /tracks), then the others, through one palette. A mode's colour (the band
// map's kinds, band.js) stays on its pills and detections; a track wears its own.
const TRACK_PALETTE = ['#2a6fdb', '#c2410c', '#15803d', '#9333ea', '#b45309', '#0e7490', '#be185d', '#4d7c0f'];
const trackIsFt = (t) => t.type === 'ft8' || t.type === 'ft4';
function trackColor(id, tracks) {
  const order = [...tracks.filter(trackIsFt), ...tracks.filter((t) => !trackIsFt(t))].map((t) => t.id);
  const i = order.indexOf(id);
  return TRACK_PALETTE[(i >= 0 ? i : id) % TRACK_PALETTE.length];
}
// a source with no track (/ft8: a channel, the audio input): a palette colour from its name, after the tracks'
function keyColor(key, tracks) {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TRACK_PALETTE[(h + tracks.filter(trackIsFt).length) % TRACK_PALETTE.length];
}
