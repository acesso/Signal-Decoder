import { resolveLayout, moveBefore, shiftWeight, toggle, MIN_WEIGHT } from '../panels';

const defs = [{ id: 'out', weight: 2 }, { id: 'sig', weight: 3 }, { id: 'opt', weight: 1.5, wide: false }];

describe('panels', () => {
  it('starts in page order with the page weights', () => {
    expect(resolveLayout(defs, null)).toEqual({ order: ['out', 'sig', 'opt'], weights: { out: 2, sig: 3, opt: 1.5 }, wide: [], collapsed: [] });
  });
  it('keeps a saved order, drops gone panels and places new ones after their page neighbour', () => {
    const l = resolveLayout([...defs, { id: 'map' }], { order: ['opt', 'gone', 'out', 'out'], weights: { out: 0.01, sig: 4 }, collapsed: ['sig', 'gone'] });
    expect(l.order).toEqual(['opt', 'map', 'out', 'sig']);
    expect(l.weights).toEqual({ out: 2, sig: 4, opt: 1.5, map: 1 });
    expect(l.collapsed).toEqual(['sig']);
  });
  it('moves a panel before another or to the end', () => {
    expect(moveBefore(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveBefore(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
    expect(moveBefore(['a', 'b', 'c'], 'b', 'b')).toEqual(['a', 'b', 'c']);
  });
  it('shifts width between neighbours within the limits', () => {
    const w = shiftWeight({ a: 1, b: 1 }, 'a', 'b', 5);
    expect(w.a + w.b).toBeCloseTo(2);
    expect(w.b).toBeCloseTo(MIN_WEIGHT);
  });
  it('toggles a list entry', () => {
    expect(toggle(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggle(['a', 'b'], 'a')).toEqual(['b']);
    expect(toggle(['a'], 'a', true)).toEqual(['a']);
  });
});
