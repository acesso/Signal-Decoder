// tb_trk's samples: each slot's tone frequency and level, against what the slot should show.
//
//   npx tsx sim/tb_trk_check.ts out/tb_trk.txt        (the Makefile's tb_trk target runs it)
import { readFileSync } from 'node:fs';

const rows = readFileSync(process.argv[2] || 'out/tb_trk.txt', 'utf8').trim().split('\n')
  .map(l => l.trim().split(/\s+/).map(Number)).filter(r => r.length >= 3 && r.every(Number.isFinite));
const slotIq = (slot: number) => {
  const r = rows.filter(x => x[0] === slot);
  return { n: r.length, x: r.slice(Math.floor(r.length / 4)).map(x => [x[1], x[2]]) };   // past the CIC's start
};
let ok = true;
for (const [slot, fs, wantHz, want] of [[0, 12000, 500, 'tone'], [1, 12000, 0, 'tone'], [3, 3000, 2500, 'out of band']] as const) {
  const { n, x } = slotIq(slot);
  let p = 0, cr = 0, ci = 0;
  for (const [i, q] of x) p += i * i + q * q;
  for (let k = 1; k < x.length; k++) {                        // mean of x[k] * conj(x[k - 1])
    const [a, b] = x[k], [c, d] = x[k - 1];
    cr += a * c + b * d; ci += b * c - a * d;
  }
  const lvl = 20 * Math.log10(Math.sqrt(p / x.length) / 32768 + 1e-12);
  const hz = Math.atan2(ci, cr) * fs / (2 * Math.PI);
  const good = want === 'tone' ? Math.abs(hz - wantHz) < 2 && Math.abs(lvl + 6.0) < 0.5   // the input: -6 dBFS
                               : lvl < -40;
  ok &&= good;
  console.log(`slot ${slot}: ${n} samples, ${((hz >= 0 ? '+' : '') + hz.toFixed(1)).padStart(8)} Hz, ${lvl.toFixed(1).padStart(6)} dBFS (${want} at ${wantHz} Hz): ${good ? 'ok' : 'FAIL'}`);
}
// slot 2: 36 dB of gain on nothing (the tone on a CIC null): the floors' DC was -0.625 LSB before the
// gain (-40 LSB after it); rounded, ~1.5 LSB on Q at 36 dB (0.02 LSB before it)
{
  const { n, x } = slotIq(2);
  let dr = 0, di = 0;
  for (const [i, q] of x) { dr += i; di += q; }
  dr /= x.length; di /= x.length;
  const good = x.length > 20 && Math.hypot(dr, di) < 2.0;
  ok &&= good;
  const sg = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2);
  console.log(`slot 2: ${n} samples, DC ${sg(dr)} ${sg(di)}j LSB at 36 dB (rounding): ${good ? 'ok' : 'FAIL'}`);
}
console.log(ok ? 'PASS' : 'FAIL');
