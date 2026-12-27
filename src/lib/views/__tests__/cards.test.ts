import { edgeColor, edgeModeOf, snrStepColor, fmtKm, bearingDeg, ago, signedDb, mixHex, NO_COLOR, WORKED_COLOR, MAP_BG, type EdgeFacts } from '../cards';
import { countryColor } from '../../colors/callColor';
import { answerCq, answerReady, offerAnswer, setAnswerReady } from '../../ft/answerChannel';

const f = (o: Partial<EdgeFacts> = {}): EdgeFacts => ({ call: 'JA1ABC', color: '#ff0000', snr: -10, ageMs: 0, distanceKm: null, maxDistanceKm: 0, worked: null, ...o });

describe('edgeColor', () => {
  it('groups by country', () => {
    expect(edgeColor('country', f())).toBe(countryColor('JA1ABC'));
    expect(edgeColor('country', f({ call: 'JH4HMG' }))).toBe(edgeColor('country', f()));
    expect(edgeColor('country', f({ call: '' }))).toBe(NO_COLOR);
  });
  it('uses the bridge SNR steps', () => {
    expect(snrStepColor(-5)).toBe('#1b7837');
    expect(snrStepColor(-12)).toBe('#5aae61');
    expect(snrStepColor(-12.4)).toBe('#d9a03f');
    expect(snrStepColor(-19)).toBe('#c2410c');
    expect(snrStepColor(null)).toBe('#c2410c');
    expect(edgeColor('snr', f({ snr: -16 }))).toBe('#d9a03f');
  });
  it('keeps the callsign colour, fades by age and distance, marks worked', () => {
    expect(edgeColor('callsign', f())).toBe('#ff0000');
    expect(edgeColor('age', f({ ageMs: 0 }))).toBe('#ff0000');
    expect(edgeColor('age', f({ ageMs: 3_600_000 }))).toBe(MAP_BG);
    expect(edgeColor('distance', f({ distanceKm: 100, maxDistanceKm: 100 }))).toBe(mixHex('#ff0000', MAP_BG, 0.75));
    expect(edgeColor('distance', f())).toBe('#ff0000');
    expect(edgeColor('worked', f({ worked: 'full' }))).toBe(WORKED_COLOR.full);
    expect(edgeColor('worked', f({ worked: null }))).toBe('#ff0000');
  });
  it('reads a stored mode, the old default as the callsign, else country', () => {
    expect(edgeModeOf('snr')).toBe('snr');
    expect(edgeModeOf('default')).toBe('callsign');
    expect(edgeModeOf(null)).toBe('country');
    expect(edgeModeOf('bogus')).toBe('country');
  });
});

describe('card formats', () => {
  it('formats as the bridge cards do', () => {
    expect(fmtKm(16834.4)).toBe('16 834 km');
    expect(ago(30_000)).toBe('now');
    expect(ago(12 * 60_000)).toBe('12 min');
    expect(ago((2 * 60 + 49) * 60_000)).toBe('2 h 49');
    expect(signedDb(4)).toBe('+4');
    expect(signedDb(-12)).toBe('−12');
    expect(signedDb(0)).toBe('0');
  });
  it('gives the initial bearing', () => {
    expect(bearingDeg([0, 0], [10, 0])).toBe(0);
    expect(bearingDeg([0, 0], [0, 10])).toBe(90);
    expect(bearingDeg([0, 0], [-10, 0])).toBe(180);
    expect(bearingDeg([0, 0], [0, -10])).toBe(270);
  });
});

describe('answerChannel', () => {
  it('passes ↩ to the panel that offers it, and is not ready without one', () => {
    const got: string[] = [];
    setAnswerReady(true);
    expect(answerReady()).toBe(false);
    const withdraw = offerAnswer((c) => got.push(c));
    setAnswerReady(true);
    expect(answerReady()).toBe(true);
    answerCq('ji1hac');
    expect(got).toEqual(['JI1HAC']);
    withdraw();
    expect(answerReady()).toBe(false);
    answerCq('K1ABC');
    expect(got).toEqual(['JI1HAC']);
  });
});
