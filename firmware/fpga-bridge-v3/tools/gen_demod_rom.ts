// Writes the FT8 demodulator's tables (rtl/ft8_demod.v), the same values as the model's integer path
// (esp32-cat-bridge/main/ft8_deep.c, ft8d_ds_mode 3), read with $readmemh:
//
//   rtl/dm_sin.hex     512 x 36  {sin, cos}(2 pi i / 1024) * 131071, 18 bits each (the mixer and the
//                                symbols' twiddles; i + 512 is minus i)
//   rtl/dm_h1.hex       32 x 18  stage 1's taps 0 .. N1 / 2 - 1 (3.2 kHz, a Kaiser-windowed sinc, beta
//                                6, cut 100 Hz; tap N1 - 1 - t is tap t)
//   rtl/dm_h2.hex      128 x 18  stage 2's N2 taps (200 Hz, the FFT path's taper: a raised-cosine
//                                kernel, flat to 31.25 Hz and 0 from 37.5, Kaiser beta 4)
// Each filter has a unit gain at 0 Hz in 1/131072 and is symmetric.
//
// The arithmetic follows the C model's step for step (doubles, then floats, then lroundf), so the
// taps are the model's bit for bit. Run from firmware/fpga-bridge-v3: npx tsx tools/gen_demod_rom.ts
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const N1 = 64, N2 = 65;
const FS = 3200, DS_FS = 200, CUT1 = 100;
const f32 = Math.fround;
const lround = (x: number) => Math.sign(x) * Math.floor(Math.abs(x) + 0.5);   // C's lround (half away from 0)

function besselI0(x: number): number {
  let s = 1, t = 1;
  for (let k = 1; k < 60; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; if (t < s * 1e-17) break; }
  return s;
}

function stage1(n: number): number[] {
  const h: number[] = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = i - (n - 1) / 2, x = 2 * CUT1 / FS;
    let v = t === 0 ? x : Math.sin(Math.PI * x * t) / (Math.PI * t);
    const r = 2 * t / (n - 1);
    v *= besselI0(6 * Math.sqrt(1 - r * r)) / besselI0(6);
    h.push(f32(v)); sum += v;
  }
  return h.map(v => f32(v / f32(sum)));
}

function stage2(n: number): number[] {
  const fm = 34.375, dl = 3.125, h: number[] = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = (i - (n - 1) / 2) / DS_FS, a = 2 * fm * t, b = 4 * dl * t;
    let v = (a === 0 ? 1 : Math.sin(Math.PI * a) / (Math.PI * a)) *
      (Math.abs(Math.abs(b) - 1) < 1e-9 ? Math.PI / 4 : Math.cos(Math.PI * b / 2) / (1 - b * b));
    const r = 2.0 * (i - (n - 1) / 2) / (n - 1);
    v *= besselI0(4 * Math.sqrt(1 - r * r)) / besselI0(4);
    h.push(f32(v)); sum += v;
  }
  return h.map(v => f32(v / f32(sum)));
}

const quant = (h: number[]) => h.map((_, i) => lround(f32(h[Math.min(i, h.length - 1 - i)] * 131072)));
const hex18 = (v: number) => (v & 0x3FFFF).toString(16).toUpperCase().padStart(5, '0');

const sin = Array.from({ length: 1024 }, (_, i) => lround(Math.sin(2 * Math.PI * i / 1024) * 131071));
const sc = Array.from({ length: 512 }, (_, i) =>
  ((BigInt(sin[i] & 0x3FFFF) << 18n) | BigInt(sin[(i + 256) & 1023] & 0x3FFFF)).toString(16).toUpperCase().padStart(9, '0'));
for (let i = 0; i < 512; i++)       // the other half: minus
  if (sin[i + 512] !== -sin[i] || sin[(i + 768) & 1023] !== -sin[(i + 256) & 1023]) throw new Error(`sin ${i}: not odd`);
const h1 = quant(stage1(N1)), h2 = quant(stage2(N2));
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(here, '../rtl/dm_sin.hex'), sc.join('\n') + '\n');
writeFileSync(join(here, '../rtl/dm_h1.hex'), h1.slice(0, N1 / 2).map(hex18).join('\n') + '\n');
writeFileSync(join(here, '../rtl/dm_h2.hex'), [...h2, ...new Array(128 - N2).fill(0)].map(hex18).join('\n') + '\n');
