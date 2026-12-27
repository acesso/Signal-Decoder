import { rulerTicks, utcHms, RowClock, RULER_MARKS } from '../timeRuler';
import { placeLabels, type WfLabel } from '../labels';

const T0 = Date.UTC(2026, 11, 27, 12, 0, 30, 400);   // 12:00:30.4

describe('rulerTicks', () => {
  it('rolls with the rows: marks on whole UTC seconds below the newest row', () => {
    const ticks = rulerTicks(T0, 10, 400);              // 10 px a second, 40 s shown
    expect(ticks[0].t).toBe(Math.floor(T0 / 1000));
    expect(ticks[0].y).toBeCloseTo(4, 5);                // 0.4 s below the top
    expect(ticks.every((k, i) => i === 0 || k.y > ticks[i - 1].y)).toBe(true);
    expect(ticks[ticks.length - 1].y).toBeLessThanOrEqual(400);
  });
  it('highlights 5, 10 and 30 s and labels as often as labels fit', () => {
    const ticks = rulerTicks(T0, 10, 400);
    const at = (s: number) => ticks.find((k) => k.t % 60 === s)!;
    expect(at(30).every).toBe(30);
    expect(at(20).every).toBe(10);
    expect(at(25).every).toBe(5);
    expect(at(29).every).toBe(1);
    expect(at(30).long).toBeGreaterThan(at(20).long);
    // 10 px a second: labels every 5 s (50 px apart, at least 26)
    expect(ticks.filter((k) => k.label).map((k) => k.t % 60)).toEqual([30, 25, 20, 15, 10, 5, 0, 55]);
    expect(at(30).label).toBe('12:00:30');
  });
  it('leaves out marks closer than 4 px and labels in minutes when sparse', () => {
    const ticks = rulerTicks(T0, 0.5, 400);              // 0.5 px a second: 800 s shown
    expect(ticks.every((k) => k.every >= 10)).toBe(true);   // 5 s marks would be 2.5 px apart
    expect(ticks.find((k) => k.label)!.label).toMatch(/^\d\d:\d\d$/);
  });
  it('is empty without rows', () => {
    expect(rulerTicks(0, 10, 400)).toEqual([]);
    expect(rulerTicks(T0, 0, 400)).toEqual([]);
  });
  it('formats UTC', () => {
    expect(utcHms(T0)).toBe('12:00:30');
    expect(RULER_MARKS.map((m) => m[0])).toEqual([30, 10, 5, 1]);
  });
});

describe('RowClock', () => {
  it('learns the real pace of rows and places times', () => {
    const c = new RowClock(50);
    expect(c.secPerRow).toBe(0.05);
    for (let i = 0; i <= 50; i++) c.push(1_000_000 + i * 60);   // rows every 60 ms
    expect(c.secPerRow).toBeCloseTo(0.06, 3);
    // 256 rows over 512 px: 2 px a row, 1/0.06 rows a second
    expect(c.pxPerSec(256, 512)).toBeCloseTo(2 / 0.06, 1);
    expect(c.yOf(c.head - 3000, 256, 512)).toBeCloseTo(100, 0);
    c.setNominal(100);
    expect(c.secPerRow).toBe(0.1);
  });
});

describe('placeLabels', () => {
  const plot = { width: 600, height: 300, minHz: 0, maxHz: 3000, yOf: (ms: number) => (T0 - ms) / 1000 * 10 };
  const L = (hz: number, ago: number, text = 'K1ABC'): WfLabel => ({ hz, atMs: T0 - ago * 1000, text, color: '#fff' });
  it('puts a label at its frequency and row', () => {
    const [p] = placeLabels([L(1500, 15)], plot);
    expect(p.x).toBe(300);
    expect(p.y).toBe(150);
  });
  it('leaves out overlaps (the newest kept) and what is off the plot', () => {
    const placed = placeLabels([L(1500, 16, 'OLD'), L(1510, 15, 'NEW'), L(2500, 15, 'FAR'), L(1500, 60), L(-500, 15)], plot);
    expect(placed.map((p) => p.label.text).sort()).toEqual(['FAR', 'NEW']);
  });
  it('keeps a label at the right edge inside the plot', () => {
    const [p] = placeLabels([L(2990, 15, 'PY2XYZ')], plot);
    expect(p.x + p.w).toBeLessThanOrEqual(600);
  });
});
