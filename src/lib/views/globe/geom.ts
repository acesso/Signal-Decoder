// Sphere geometry for the QSO globe and the flat map's QSO lines (doc/plans/web-app-ui/PLAN.md).
// Unit vectors: y up through the north pole, z through lat 0 lon 0, x through lon 90 E.
export type Vec3 = [number, number, number];
export type LatLon = [number, number];

export const RAD = Math.PI / 180;

/** A station's place on the map: its grid (exact) or a guess (its call area or country). */
export interface GlobePlace { p: LatLon; exact: boolean; me?: boolean }

export const xyz = (lat: number, lon: number): Vec3 =>
  [Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD), Math.cos(lat * RAD) * Math.cos(lon * RAD)];
export const ll = (v: readonly number[]): LatLon => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [Math.asin(v[1] / l) / RAD, Math.atan2(v[0], v[2]) / RAD];
};
export const norm = (v: readonly number[]): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
export const cross = (a: readonly number[], b: readonly number[]): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const scale = (v: readonly number[], k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];

/** The point t of the way from a to b along the great circle (ang: the angle between them). */
export function slerp(a: Vec3, b: Vec3, t: number, ang: number): Vec3 {
  const s = Math.sin(ang);
  if (s < 1e-6) return a;
  const k0 = Math.sin((1 - t) * ang) / s, k1 = Math.sin(t * ang) / s;
  return [a[0] * k0 + b[0] * k1, a[1] * k0 + b[1] * k1, a[2] * k0 + b[2] * k1];
}
export const angle = (a: Vec3, b: Vec3) => Math.acos(Math.max(-1, Math.min(1, dot(a, b))));

/** The subsolar point [lat, lon] at a date. */
export function sunLL(date: Date): LatLon {
  const d = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const g = ((357.528 + 0.9856003 * d) % 360) * RAD, L0 = (280.460 + 0.9856474 * d) % 360;
  const lam = (L0 + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD, eps = (23.439 - 0.0000004 * d) * RAD;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)) / RAD, dec = Math.asin(Math.sin(eps) * Math.sin(lam)) / RAD;
  const gmst = (280.46061837 + 360.98564736629 * d) % 360;
  return [dec, ((((ra - gmst) % 360) + 540) % 360) - 180];
}

/** Web Mercator's y (0 at the top, 1 at the bottom) of a latitude. */
export const mercY = (lat: number) =>
  0.5 - Math.log(Math.tan(Math.PI / 4 + Math.max(-85.05, Math.min(85.05, lat)) * RAD / 2)) / (2 * Math.PI);

/** A longitude difference folded into -180..180. */
export const wrap180 = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

/** The great circle from a to b as [lat, lon] points, longitudes unwrapped (no jumps). */
export function gcPoints(a: LatLon, b: LatLon, n = 64): LatLon[] {
  const v = ([la, lo]: LatLon) => [Math.cos(la * RAD) * Math.cos(lo * RAD), Math.cos(la * RAD) * Math.sin(lo * RAD), Math.sin(la * RAD)];
  const va = v(a), vb = v(b);
  const d = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
  if (d < 1e-6) return [a, b];
  const out: LatLon[] = [];
  let prev = a[1];
  for (let i = 0; i <= n; i++) {
    const t = i / n, sa = Math.sin((1 - t) * d) / Math.sin(d), sb = Math.sin(t * d) / Math.sin(d);
    const x = sa * va[0] + sb * vb[0], y = sa * va[1] + sb * vb[1], z = sa * va[2] + sb * vb[2];
    let lon = Math.atan2(y, x) / RAD;
    while (lon - prev > 180) lon -= 360;
    while (lon - prev < -180) lon += 360;
    prev = lon;
    out.push([Math.asin(z) / RAD, lon]);
  }
  return out;
}

/** "#rgb" or "#rrggbb" as 0..1 floats (a blue for anything else). */
export function hexRgb(c: string | undefined): Vec3 {
  if (!c || c[0] !== '#') return [0.38, 0.65, 0.98];
  const h = c.length === 4 ? [...c.slice(1)].map((x) => x + x).join('') : c.slice(1);
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as Vec3;
}
