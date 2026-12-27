import { QsoBook, parseQsoMsg } from '../qsos';

describe('parseQsoMsg', () => {
  it('reads the steps', () => {
    expect(parseQsoMsg('PU7FTW K1ABC FN42')).toEqual({ to: 'PU7FTW', from: 'K1ABC', step: 'calling' });
    expect(parseQsoMsg('K1ABC PU7FTW -12')?.step).toBe('report');
    expect(parseQsoMsg('PU7FTW K1ABC R-08')?.step).toBe('r_report');
    expect(parseQsoMsg('K1ABC PU7FTW RR73')?.step).toBe('rr73');
    expect(parseQsoMsg('PU7FTW K1ABC 73')?.step).toBe('73');
  });
  it('is not a QSO: CQ, QRZ, hashed calls, one call', () => {
    expect(parseQsoMsg('CQ K1ABC FN42')).toBeNull();
    expect(parseQsoMsg('QRZ K1ABC')).toBeNull();
    expect(parseQsoMsg('<...> K1ABC FN42')).toBeNull();
    expect(parseQsoMsg('K1ABC K1ABC')).toBeNull();
    expect(parseQsoMsg('K1ABC')).toBeNull();
  });
});

describe('QsoBook', () => {
  let now = 1_800_000_000, clock = 1000;
  const book = (me = 'PU7FTW') => new QsoBook({ now: () => now, clock: () => clock, myCall: () => me });
  beforeEach(() => { now = 1_800_000_000; clock = 1000; });

  it('pairs both directions into one QSO and follows its step', () => {
    const b = book();
    b.add('W1AW K1ABC FN42', now - 30);
    b.add('K1ABC W1AW -10', now - 15);
    b.add('W1AW K1ABC RR73', now);
    expect(b.qsos.size).toBe(1);
    const q = b.qsos.get('K1ABC W1AW')!;
    expect(q.step).toBe('rr73');
    expect(q.done).toBe(true);
    expect(q.msgs).toHaveLength(3);
  });

  it('is born when first heard live, and lights later messages', () => {
    const b = book();
    b.add('W1AW K1ABC FN42', now - 5);
    const q = b.qsos.get('K1ABC W1AW')!;
    expect(q.born).toBe(1000);
    expect(q.bornDir).toBe(1);          // from K1ABC (a) to W1AW (b)
    expect(q.pulses).toHaveLength(0);
    b.add('K1ABC W1AW -10', now);
    expect(q.pulses).toEqual([{ t0: 1000, dir: -1 }]);
  });

  it('neither births nor lights old messages, and skips a window sent again', () => {
    const b = book();
    expect(b.add('W1AW K1ABC FN42', now - 600)).toBe(true);
    expect(b.add('W1AW K1ABC FN42', now - 600)).toBe(false);
    const q = b.qsos.get('K1ABC W1AW')!;
    expect(q.born).toBeUndefined();
    expect(q.pulses).toHaveLength(0);
  });

  it('shows ours by default, the chosen ones, the live ones and the selected station\'s', () => {
    const b = book();
    b.add('PU7FTW K1ABC FN42', now);
    b.add('W1AW DL1XYZ JO31', now);
    b.add('JA1AAA VK2BBB -05', now);
    expect(b.shown().map((q) => q.key)).toEqual(['K1ABC PU7FTW']);
    expect(b.shown('W1AW').map((q) => q.key).sort()).toEqual(['DL1XYZ W1AW', 'K1ABC PU7FTW']);
    b.choose('live');
    expect(b.shown()).toHaveLength(3);
    b.choose('none');
    expect(b.shown()).toHaveLength(0);
    expect(b.toggle('JA1AAA VK2BBB')).toBe(true);
    expect(b.shown().map((q) => q.key)).toEqual(['JA1AAA VK2BBB']);
    b.choose('ours');
    expect(b.shown().map((q) => q.key)).toEqual(['K1ABC PU7FTW']);
  });

  it('lists the selected station first, then ours, then the newest', () => {
    const b = book();
    b.add('W1AW DL1XYZ JO31', now - 50);
    b.add('PU7FTW K1ABC FN42', now - 100);
    b.add('JA1AAA VK2BBB -05', now);
    expect(b.list('W1AW').map((q) => q.key)).toEqual(['DL1XYZ W1AW', 'K1ABC PU7FTW', 'JA1AAA VK2BBB']);
  });

  it('prunes after an hour, but keeps the selected station\'s', () => {
    const b = book();
    b.add('W1AW DL1XYZ JO31', now);
    b.add('JA1AAA VK2BBB -05', now);
    now += 3700;
    b.prune('W1AW');
    expect([...b.qsos.keys()]).toEqual(['DL1XYZ W1AW']);
  });
});

describe('refreshMine', () => {
  it('a QSO becomes ours once the station call is known', () => {
    let me = '';
    const book = new QsoBook({ now: () => 1000, myCall: () => me });
    book.add('K1ABC PU7FTW HI22', 900);
    expect(book.qsos.get('K1ABC PU7FTW')!.mine).toBe(false);
    me = 'PU7FTW';
    book.refreshMine();
    expect(book.qsos.get('K1ABC PU7FTW')!.mine).toBe(true);
    expect(book.shown().map((q) => q.key)).toEqual(['K1ABC PU7FTW']);
  });
});
