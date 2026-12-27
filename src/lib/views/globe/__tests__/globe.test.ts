import { angle, gcPoints, ll, mercY, sunLL, xyz } from '../geom';
import { GRID, locator, nameLevel } from '../maidenhead';
import { landFrom } from '../land';
import { COASTLINES } from '../../../lcd/views/coastlines';
import { qsoFade, type Qso } from '../../../models/qsos';

describe('globe geometry', () => {
  it('xyz and ll are inverses', () => {
    for (const [la, lo] of [[0, 0], [45, 90], [-33.9, 151.2], [64, -150]]) {
      const [a, b] = ll(xyz(la, lo));
      expect(a).toBeCloseTo(la, 9);
      expect(b).toBeCloseTo(lo, 9);
    }
  });
  it('the great circle has no longitude jumps across the dateline', () => {
    const pts = gcPoints([35, 139], [21, -157], 32);
    for (let i = 1; i < pts.length; i++) expect(Math.abs(pts[i][1] - pts[i - 1][1])).toBeLessThan(10);
    expect(pts[pts.length - 1][1]).toBeCloseTo(203, 6);
  });
  it('angle: a quarter of the way round', () => {
    expect(angle(xyz(0, 0), xyz(0, 90))).toBeCloseTo(Math.PI / 2, 9);
  });
  it('mercY: the equator in the middle, north up', () => {
    expect(mercY(0)).toBeCloseTo(0.5, 9);
    expect(mercY(60)).toBeLessThan(0.5);
  });
  it('the sun is between the tropics', () => {
    const [dec] = sunLL(new Date(Date.UTC(2026, 5, 21, 12)));
    expect(dec).toBeGreaterThan(23);
    expect(dec).toBeLessThan(23.5);
  });
});

describe('Maidenhead', () => {
  it('locators', () => {
    expect(locator(42.36, -71.06, 6)).toBe('FN42li');
    expect(locator(-23.5, -46.6, 4)).toBe('GG66');
    expect(locator(51.5, -0.1, 2)).toBe('IO');
  });
  it('names fit: fields when far, subsquares when close', () => {
    expect(nameLevel((L) => [L.dx * 2, L.dy * 2])?.n).toBe(2);        // 2 px a degree
    expect(nameLevel((L) => [L.dx * 2000, L.dy * 2000])?.n).toBe(6);  // 2000 px a degree
    expect(GRID).toHaveLength(3);
  });
});

describe('land', () => {
  it('every coastline becomes a closed ring or an open line, the same as geo.js', () => {
    const { rings, lines } = landFrom(COASTLINES);
    expect(rings.length).toBeGreaterThan(50);
    for (const r of rings) { expect(r[0]).toBe(r[r.length - 2]); expect(r[1]).toBe(r[r.length - 1]); }
    expect(rings.length + lines.length).toBeLessThanOrEqual(COASTLINES.length);
  });
});

describe('qsoFade', () => {
  const q = (done: boolean, ago: number) => ({ done, last: 1000 - ago } as Qso);
  it('a live QSO stays, a finished one fades from 10 to 15 minutes', () => {
    expect(qsoFade(q(false, 3000), 1000, false)).toBe(1);
    expect(qsoFade(q(true, 300), 1000, false)).toBe(1);
    expect(qsoFade(q(true, 750), 1000, false)).toBeCloseTo(0.5, 9);
    expect(qsoFade(q(true, 2000), 1000, false)).toBe(0);
    expect(qsoFade(q(true, 2000), 1000, true)).toBe(0.6);
  });
});
