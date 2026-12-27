import { GridMemory, gridOfMessage, KEEP_S, MAX_CALLS } from '../gridMemory';

class Mem { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null; } setItem(k: string, v: string) { this.m.set(k, v); } }

describe('gridOfMessage', () => {
  it('gives the grid to the call before it', () => {
    expect(gridOfMessage('CQ K1ABC FN42')).toEqual({ call: 'K1ABC', grid: 'FN42' });
    expect(gridOfMessage('CQ DX K1ABC FN42')).toEqual({ call: 'K1ABC', grid: 'FN42' });
    expect(gridOfMessage('PU7FTW K1ABC FN42')).toEqual({ call: 'K1ABC', grid: 'FN42' });
    expect(gridOfMessage('K1ABC FN42')).toEqual({ call: 'K1ABC', grid: 'FN42' });
  });
  it('has no grid in reports, sign-offs and hashed calls', () => {
    expect(gridOfMessage('PU7FTW K1ABC -12')).toBeNull();
    expect(gridOfMessage('PU7FTW K1ABC RR73')).toBeNull();
    expect(gridOfMessage('PU7FTW <K1ABC> FN42')).toBeNull();
    expect(gridOfMessage('CQ FN42')).toBeNull();
  });
});

describe('GridMemory', () => {
  let t = 1_800_000_000;
  const now = () => t;
  beforeEach(() => { jest.useFakeTimers(); t = 1_800_000_000; });
  afterEach(() => jest.useRealTimers());

  it('learns, tells the change once, and keeps a 4-character grid', () => {
    const m = new GridMemory(new Mem(), 'g', now), seen: string[] = [];
    m.onChange((c) => seen.push(c));
    expect(m.learn('k1abc', 'FN42ab')).toBe(true);
    expect(m.learn('K1ABC', 'FN42')).toBe(false);
    expect(m.get('K1ABC')).toBe('FN42');
    expect(m.learnMessage('CQ K1ABC FN43')).toBe(true);
    expect(seen).toEqual(['K1ABC', 'K1ABC']);
  });

  it('refuses a grid far outside the call\'s country', () => {
    const m = new GridMemory(new Mem(), 'g', now);
    expect(m.learn('DL1ABC', 'PM95')).toBe(false);   // a German call in Japan: a bad decode
    expect(m.learn('DL1ABC', 'JO31')).toBe(true);
    expect(m.learn('PU7FTW', 'HI22')).toBe(true);
  });

  it('saves after a pause and loads it back', () => {
    const s = new Mem(), a = new GridMemory(s, 'g', now);
    a.learn('K1ABC', 'FN42');
    expect(s.getItem('g')).toBeNull();
    jest.advanceTimersByTime(2100);
    expect(new GridMemory(s, 'g', now).get('K1ABC')).toBe('FN42');
  });

  it('forgets after 30 days', () => {
    const s = new Mem(), a = new GridMemory(s, 'g', now);
    a.learn('K1ABC', 'FN42');
    a.save();
    t += KEEP_S + 1;
    expect(new GridMemory(s, 'g', now).get('K1ABC')).toBeNull();
  });

  it('keeps the newest calls when full', () => {
    const s = new Mem(), a = new GridMemory(s, 'g', now);
    for (let i = 0; i < MAX_CALLS + 5; i++) a.learn(`K${i % 10}A${String.fromCharCode(65 + (i % 26))}${i}`, 'FN42', t + i);
    a.save();
    expect(a.size).toBe(MAX_CALLS);
    expect(a.get('K0AA0')).toBeNull();
  });

  it('takes another tab\'s grids on reload', () => {
    const s = new Mem(), a = new GridMemory(s, 'g', now), b = new GridMemory(s, 'g', now), seen: string[] = [];
    b.onChange((c) => seen.push(c));
    a.learn('K1ABC', 'FN42'); a.save();
    b.reload();
    expect(b.get('K1ABC')).toBe('FN42');
    expect(seen).toEqual(['K1ABC']);
  });

  it('survives a broken store', () => {
    const s = new Mem(); s.setItem('g', '{oops');
    expect(new GridMemory(s, 'g', now).size).toBe(0);
    expect(new GridMemory(null, 'g', now).learn('K1ABC', 'FN42')).toBe(true);
  });
});
