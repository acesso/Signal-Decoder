// The Maidenhead locator grid as the globe and the flat map draw it: fields (20° × 10°),
// squares (2° × 1°) and subsquares (5′ × 2.5′), each level shown once its cells are wide
// enough on screen, the names of the finest level whose names fit.
const MHU = 'ABCDEFGHIJKLMNOPQR', MHL = 'abcdefghijklmnopqrstuvwx';

/** The locator of a place, n characters (2, 4 or 6). */
export function locator(lat: number, lon: number, n: number): string {
  const x = lon + 180, y = lat + 90;
  let s = MHU[Math.floor(x / 20)] + MHU[Math.floor(y / 10)];
  if (n > 2) s += Math.floor(x % 20 / 2) + '' + Math.floor(y % 10);
  if (n > 4) s += MHL[Math.floor(x % 2 * 12)] + MHL[Math.floor(y % 1 * 24)];
  return s;
}

export interface GridLevel {
  /** cell size, degrees */
  dx: number;
  dy: number;
  /** characters in its names */
  n: number;
  /** line width (CSS px), alpha, font size */
  lw: number;
  a: number;
  fs: number;
  /** drawn once a cell is this many CSS px wide */
  min: number;
}

export const GRID: readonly GridLevel[] = [
  { dx: 20, dy: 10, n: 2, lw: 1.3, a: 0.5, fs: 13, min: 0 },
  { dx: 2, dy: 1, n: 4, lw: 0.9, a: 0.3, fs: 11, min: 30 },
  { dx: 1 / 12, dy: 1 / 24, n: 6, lw: 0.8, a: 0.28, fs: 10, min: 30 },
];

/** The finest level whose names fit cells w × h CSS px (w, h of that level's cells). */
export function nameLevel(cell: (L: GridLevel) => [number, number]): GridLevel | undefined {
  return GRID.filter((L) => { const [w, h] = cell(L); return L.n * 7.2 + 8 <= w * 0.9 && L.fs + 4 <= h * 0.9; }).pop();
}

export const GRID_INK = 'rgba(251, 191, 36, A)';
export const GRID_FONT = (px: number) => `600 ${px.toFixed(1)}px "JetBrains Mono", ui-monospace, monospace`;
