// The offline land for the globe and the flat map: the web app's Natural Earth coastlines
// (lcd/views/coastlines.ts, lon, lat in tenths of a degree) as fillable rings and open lines.
// The open lines that share an end are joined; the ones that end on the map's edge are closed
// along it (Antarctica round the south pole), so the land can be filled. The bridge's geo.js
// gets the same rings from scripts/bridge-geo.mjs.
export type Flat = number[];

export interface Land { rings: Flat[]; lines: Flat[] }

type Pt = [number, number];

export function landFrom(coast: readonly (readonly number[])[]): Land {
  const pts = (l: readonly number[]) => { const o: Pt[] = []; for (let i = 0; i < l.length; i += 2) o.push([l[i], l[i + 1]]); return o; };
  const same = (a: Pt, b: Pt) => a[0] === b[0] && a[1] === b[1];
  const rings: Pt[][] = [];
  let open: Pt[][] = [];
  for (const l of coast) { const p = pts(l); (same(p[0], p[p.length - 1]) ? rings : open).push(p); }
  let joined = true;
  while (joined) {
    joined = false;
    outer: for (let i = 0; i < open.length; i++) for (let j = 0; j < open.length; j++) {
      if (i === j) continue;
      const a = open[i], b = open[j];
      let c: Pt[] | null = null;
      if (same(a[a.length - 1], b[0])) c = a.concat(b.slice(1));
      else if (same(a[a.length - 1], b[b.length - 1])) c = a.concat(b.slice(0, -1).reverse());
      if (c) { open = open.filter((_, k) => k !== i && k !== j); open.push(c); joined = true; break outer; }
    }
  }
  const stroke: Pt[][] = [];
  const edge = (p: Pt) => Math.abs(p[0]) === 1800;
  for (const c of open) {
    const s = c[0], e = c[c.length - 1];
    if (same(s, e)) { rings.push(c); continue; }
    if (edge(s) && edge(e)) {
      if (s[0] !== e[0]) rings.push(c.concat([[e[0], -900], [s[0], -900], s]));
      else rings.push(c.concat([s]));
    } else stroke.push(c);
  }
  return { rings: rings.map((r) => r.flat()), lines: stroke.map((r) => r.flat()) };
}

let cached: Promise<Land> | null = null;
/** The land, loaded on first use (the coastlines are a separate chunk). */
export function loadLand(): Promise<Land> {
  return cached ?? (cached = import('../../lcd/views/coastlines').then((m) => landFrom(m.COASTLINES)));
}

/** The land drawn into an equirectangular canvas (W × W/2): the offline globe's texture. */
export function paintLand(land: Land, W = 2048): HTMLCanvasElement {
  const Hh = W / 2, c = document.createElement('canvas');
  c.width = W; c.height = Hh;
  const g = c.getContext('2d')!, X = (lon: number) => (lon + 180) / 360 * W, Y = (lat: number) => (90 - lat) / 180 * Hh;
  g.fillStyle = '#0b1322'; g.fillRect(0, 0, W, Hh);
  g.beginPath();
  for (const r of land.rings) { for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10), y = Y(r[i + 1] / 10); if (i) g.lineTo(x, y); else g.moveTo(x, y); } g.closePath(); }
  g.fillStyle = '#1a2436'; g.fill('evenodd');
  g.strokeStyle = '#3a4a66'; g.lineWidth = W / 1460; g.stroke();
  g.beginPath();
  for (const r of land.lines) for (let i = 0; i < r.length; i += 2) { const x = X(r[i] / 10), y = Y(r[i + 1] / 10); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
  g.stroke();
  g.strokeStyle = 'rgba(148,163,184,.10)'; g.lineWidth = 1;
  g.beginPath();
  for (let lon = -180; lon <= 180; lon += 15) { g.moveTo(X(lon), 0); g.lineTo(X(lon), Hh); }
  for (let lat = -75; lat <= 75; lat += 15) { g.moveTo(0, Y(lat)); g.lineTo(W, Y(lat)); }
  g.stroke();
  return c;
}
