// Generates firmware/esp32-cat-bridge/spiffs_data/geo.js (the /ft8 page's offline map and
// callsign countries) from the web app's coastlines.ts and prefixes.ts: node scripts/bridge-geo.mjs
import fs from 'fs';
const R = new URL('..', import.meta.url).pathname;   // the repo
const t = fs.readFileSync(R + 'src/lib/lcd/views/coastlines.ts', 'utf8');
const lines = JSON.parse(t.slice(t.indexOf('= [') + 2).replace(/\];?\s*$/, ']').replace(/,\s*\]$/, ']'));
const pts = (l) => { const o = []; for (let i = 0; i < l.length; i += 2) o.push([l[i], l[i + 1]]); return o; };
const same = (a, b) => a[0] === b[0] && a[1] === b[1];
let rings = [], open = [];
for (const l of lines) { const p = pts(l); (same(p[0], p[p.length - 1]) ? rings : open).push(p); }
// join open chains that share an end
let joined = true;
while (joined) {
  joined = false;
  outer: for (let i = 0; i < open.length; i++) for (let j = 0; j < open.length; j++) {
    if (i === j) continue;
    const a = open[i], b = open[j];
    let c = null;
    if (same(a[a.length - 1], b[0])) c = a.concat(b.slice(1));
    else if (same(a[a.length - 1], b[b.length - 1])) c = a.concat(b.slice(0, -1).reverse());
    if (c) { open = open.filter((_, k) => k !== i && k !== j); open.push(c); joined = true; break outer; }
  }
}
const stroke = [];
for (const c of open) {
  const s = c[0], e = c[c.length - 1];
  if (same(s, e)) { rings.push(c); continue; }
  const edge = (p) => Math.abs(p[0]) === 1800;
  if (edge(s) && edge(e)) {
    if (s[0] !== e[0]) {          // across the map (Antarctica): close round the south pole
      rings.push(c.concat([[e[0], -900], [s[0], -900], s]));
    } else rings.push(c.concat([s]));  // along the dateline
  } else stroke.push(c);
}
const flat = (r) => r.flat();
const a = fs.readFileSync(R + 'src/lib/ft/prefixes.ts', 'utf8');
const alloc = a.slice(a.indexOf('const ALLOC'), a.indexOf('];', a.indexOf('const ALLOC')) + 2)
  .replace('const ALLOC: Array<[string, string]> =', 'const ALLOC =');
const out = `// Map and callsign data for the FT decodes page (/ft8), generated from the web app's
// src/lib/lcd/views/coastlines.ts (Natural Earth 1:110m coastline, public domain; open
// lines joined and closed along the map's edge, so land can be filled) and
// src/lib/ft/prefixes.ts (callsign prefix -> country) by scripts/bridge-geo.mjs. Lon, lat in
// tenths of a degree.
'use strict';
const GEO_LAND = ${JSON.stringify(rings.map(flat))};
const GEO_LINES = ${JSON.stringify(stroke.map(flat))};
${alloc}
const GEO_PREFIX = new Map();
for (const [spec, cc] of ALLOC) {
  const [a, b] = spec.split('-');
  if (!b) { GEO_PREFIX.set(a, cc); continue; }
  for (let c = a.charCodeAt(a.length - 1); c <= b.charCodeAt(b.length - 1); c++) GEO_PREFIX.set(a.slice(0, -1) + String.fromCharCode(c), cc);
}
let geoNames = null;
const geoCache = new Map();
// {cc, name, flag} for a callsign, from its prefix (longest match), or null
function geoCountry(call) {
  const base = call.split('/')[0].toUpperCase();
  if (geoCache.has(base)) return geoCache.get(base);
  let r = null;
  for (let n = Math.min(3, base.length); n >= 1 && !r; n--) {
    const cc = GEO_PREFIX.get(base.slice(0, n));
    if (!cc) continue;
    let name = cc;
    try { geoNames = geoNames || new Intl.DisplayNames(['en'], { type: 'region' }); name = geoNames.of(cc) || cc; } catch { /* old browser */ }
    r = { cc, name, flag: String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) };
  }
  geoCache.set(base, r);
  return r;
}
// a 4- or 6-character locator's centre as [lat, lon], or null
function geoGrid(grid) {
  const g = (grid || '').toUpperCase();
  if (!/^[A-R]{2}[0-9]{2}([A-X]{2})?$/.test(g)) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2;
  let lat = (g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]);
  if (g.length === 6) { lon += (g.charCodeAt(4) - 65) / 12 + 1 / 24; lat += (g.charCodeAt(5) - 65) / 24 + 1 / 48; }
  else { lon += 1; lat += 0.5; }
  return [lat, lon];
}
const RAD = Math.PI / 180;
function geoKm(a, b) {
  const s = Math.sin((b[0] - a[0]) * RAD / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin((b[1] - a[1]) * RAD / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(s));
}
function geoBearing(a, b) {
  const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD);
  const x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
`;
fs.writeFileSync(R + 'firmware/esp32-cat-bridge/spiffs_data/geo.js', out);
console.log('rings', rings.length, 'stroke', stroke.length, 'bytes', out.length);
