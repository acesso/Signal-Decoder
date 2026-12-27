import fs from 'node:fs';
import path from 'node:path';
import { MODE_HUES, MODE_SHADES, trackColor, trackPattern } from '../tracks';

describe('tracks', () => {
  it('matches the bridge colors.js', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../../firmware/esp32-cat-bridge/spiffs_data/colors.js'), 'utf8');
    // eslint-disable-next-line no-new-func
    const b = new Function(src + '; return { MODE_HUES, MODE_SHADES };')();
    expect(b.MODE_HUES).toEqual(MODE_HUES);
    expect(b.MODE_SHADES).toEqual(MODE_SHADES);
  });
  it('shades a family in order, then patterns', () => {
    const t = [1, 2, 3, 4].map((id) => ({ id, type: 'ft8' })).concat([{ id: 5, type: 'cw' }]);
    expect(t.map((x) => trackColor(x.id, t))).toEqual(['#a855f7', '#e1cdfd', '#e18dfe', '#a855f7', '#10b981']);
    expect(trackPattern(4, t)).toBe(1);
    expect(trackPattern(5, t)).toBe(0);
  });
});
