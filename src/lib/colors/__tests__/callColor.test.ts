import { callColor, colorAt, placeOf, gridSquareCentre, oklchHex, atlas, countryColor } from '../callColor';

// OKLab distance (×100) of two #rrggbb colours: how different they look
function lab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363015581 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675498 * s];
}
const dE = (a: string, b: string) => { const x = lab(a), y = lab(b); return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

describe('callColor', () => {
  it('is stable: the same call and grid, the same colour', () => {
    expect(callColor('K1ABC', 'FN42')).toBe(callColor('k1abc ', 'FN42'));
    expect(callColor('K1ABC', 'FN42ab')).toBe(callColor('K1ABC', 'FN42'));
    expect(callColor('PU7FTW', 'HI22')).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('gives an empty call the neutral text colour', () => {
    expect(callColor('')).toBe('#a3adbf');
  });

  it('gives close stations similar colours and far ones different colours', () => {
    const fn42 = callColor('K1ABC', 'FN42'), fn41 = callColor('K1ABC', 'FN41');
    const pm95 = callColor('K1ABC', 'PM95'), em12 = callColor('K1ABC', 'EM12');
    expect(dE(fn42, fn41)).toBeLessThan(6);
    expect(dE(fn42, pm95)).toBeGreaterThan(15);
    expect(dE(fn42, em12)).toBeGreaterThan(15);
  });

  it('tells two stations in one square apart by a little', () => {
    const calls = ['DL1ABC', 'DL2XYZ', 'DK5QQ', 'DJ9ZZ', 'DO1AA', 'DF3KK'];
    const colours = new Set(calls.map((c) => callColor(c, 'JO31')));
    expect(colours.size).toBeGreaterThan(3);
    for (const c of calls) expect(dE(callColor(c, 'JO31'), callColor(calls[0], 'JO31'))).toBeLessThan(15);
  });

  it('places a station with no grid by its call area, close to its real colour', () => {
    const p = placeOf('W6XYZ');
    expect(p?.how).toBe('area');
    const guess = colorAt('W6XYZ', p!), exact = callColor('W6XYZ', 'CM87');
    expect(dE(guess, exact)).toBeLessThan(15);   // muted, same family
  });

  it('places a station by its country when there are no call areas', () => {
    const p = placeOf('DL1ABC');
    expect(p?.how).toBe('country');
    expect(p?.cc).toBe('DE');
  });

  it('keeps Hawaii and Alaska off the mainland call areas', () => {
    expect(placeOf('KH6AB')?.label).toBe('Hawaii');
    expect(placeOf('AL7XX')?.label).toBe('Alaska');
  });

  it('stays readable on the dark surfaces', () => {
    const grids = ['FN42', 'JO31', 'PM95', 'HI22', 'QF56', 'KP20', 'GG66', 'EM12', 'IO91', 'OL72', 'BL11', 'LK22'];
    for (const g of grids) for (const call of ['K1ABC', 'XX9ZZ', 'N0Q']) {
      const c = callColor(call, g);
      expect(contrast(c, '#07090f')).toBeGreaterThan(4.5);
      expect(contrast(c, '#111622')).toBeGreaterThan(4.5);
    }
  });

  it('stays out of the muddy yellows', () => {
    for (let lat = -60; lat <= 70; lat += 10) for (let lon = -180; lon < 180; lon += 15) {
      const h = atlas(lat, lon).h;
      expect(h <= 75 || h >= 115).toBe(true);
    }
  });

  it('cuts a grid to its square', () => {
    expect(gridSquareCentre('FN42')).toEqual([42.5, -71]);
    expect(gridSquareCentre('RR73')).toEqual([83.5, 175]);
    expect(gridSquareCentre('X')).toBeNull();
  });

  it('writes OKLCH as hex inside sRGB', () => {
    expect(oklchHex(1, 0, 0)).toBe('#ffffff');
    expect(oklchHex(0, 0, 0)).toBe('#000000');
    expect(oklchHex(0.7, 0.4, 145)).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('countryColor', () => {
  it('gives every call of one country the same colour', () => {
    expect(countryColor('JA1ABC')).toBe(countryColor('JH4HMG'));
    expect(countryColor('JA1ABC')).toBe(countryColor('JA0HXV'));
    expect(countryColor('K3QM')).toBe(countryColor('AK6XK'));
  });
  it('tells far countries apart', () => {
    expect(countryColor('JA1ABC')).not.toBe(countryColor('PY2ABC'));
    expect(countryColor('K3QM')).not.toBe(countryColor('DL1ABC'));
  });
  it('is null for an unknown prefix', () => {
    expect(countryColor('')).toBeNull();
  });
});
