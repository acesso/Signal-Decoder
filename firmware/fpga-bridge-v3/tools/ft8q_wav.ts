// The FPGA's FT8 channel samples (GET /fpga-iq: "FT8Q") as 12 kHz USB audio, a 16-bit WAV that
// WSJT-X's jt9 reads: the reference for the bridge's own decoder on exactly the samples its
// spectrogram saw.
//
//   npx tsx tools/ft8q_wav.ts in.bin out.wav [--gain dB]
//
// The channel's 0 Hz is audio 1600 Hz; it is 3.2 kHz complex, so the audio covers 150..3050 Hz (the
// FIR's passband). The resampler is scipy.signal.resample_poly's (a Kaiser-windowed sinc, beta 5).
import { readFileSync, writeFileSync } from 'node:fs';

function load(path: string) {
  const b = readFileSync(path);
  if (b.toString('latin1', 0, 4) !== 'FT8Q') throw new Error(`${path}: not FT8Q`);
  const utc = b.readBigInt64LE(4), n = b.readUInt32LE(12), fs = b.readUInt32LE(16);
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const o = 20 + i * 6;
    re[i] = b.readIntLE(o, 3);
    im[i] = b.readIntLE(o + 3, 3);
  }
  return { utc, fs, re, im };
}

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 200; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;

/** scipy.signal.resample_poly(x, up, down) on a real array. */
function resamplePoly(x: Float64Array, up: number, down: number): Float64Array {
  const g = gcd(up, down);
  up /= g; down /= g;
  const nOut = Math.ceil(x.length * up / down);
  const halfLen = 10 * Math.max(up, down), fc = 1 / Math.max(up, down), nt = 2 * halfLen + 1, beta = 5.0;
  const h = new Float64Array(nt);
  let sum = 0;
  for (let i = 0; i < nt; i++) {                            // firwin(nt, fc, window=('kaiser', 5.0))
    const m = i - halfLen, r = 2 * i / (nt - 1) - 1;
    const sinc = m === 0 ? 1 : Math.sin(Math.PI * fc * m) / (Math.PI * fc * m);
    h[i] = fc * sinc * besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / besselI0(beta);
    sum += h[i];
  }
  for (let i = 0; i < nt; i++) h[i] = h[i] / sum * up;
  // the filter's middle on each output sample: output n is the upsampled stream at n * down, delayed
  // by halfLen (what upfirdn and resample_poly's trimming come to)
  const y = new Float64Array(nOut);
  for (let n = 0; n < nOut; n++) {
    const t = n * down + halfLen;                            // the upsampled index the filter ends on
    let acc = 0;
    for (let k = t % up; k < nt; k += up) {                  // only the taps on real (not inserted zero) samples
      const j = (t - k) / up;
      if (j >= 0 && j < x.length) acc += h[k] * x[j];
    }
    y[n] = acc;
  }
  return y;
}

function toAudio(re: Float64Array, im: Float64Array, fs: number, gainDb: number): Int16Array {
  const [up, down] = fs === 3200 ? [15, 4] : [12000, fs];
  const yr = resamplePoly(re, up, down), yi = resamplePoly(im, up, down);
  const a = new Float64Array(yr.length);
  let ss = 0;
  for (let i = 0; i < a.length; i++) {
    const ph = 2 * Math.PI * 1600.0 * i / 12000.0;
    a[i] = yr[i] * Math.cos(ph) - yi[i] * Math.sin(ph);      // the real part of y e^(j 2 pi 1600 t)
    ss += a[i] * a[i];
  }
  const rms = Math.sqrt(ss / a.length) || 1.0, g = 3000.0 * 10 ** (gainDb / 20) / rms;   // noise well inside 16 bits
  return Int16Array.from(a, v => Math.trunc(Math.max(-32767, Math.min(32767, v * g))));
}

function wav(samples: Int16Array, rate: number): Buffer {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(samples[i], 44 + i * 2);
  return b;
}

const args = process.argv.slice(2);
const gi = args.indexOf('--gain');
const gain = gi >= 0 ? parseFloat(args[gi + 1]) : 0;
if (gi >= 0) args.splice(gi, 2);
if (args.length !== 2) { console.log('usage: tools/ft8q_wav.ts in.bin out.wav [--gain dB]'); process.exit(2); }
const { utc, fs, re, im } = load(args[0]);
writeFileSync(args[1], wav(toAudio(re, im, fs, gain), 12000));
let p2 = 0, peak = 0;
for (let i = 0; i < re.length; i++) { const m2 = re[i] * re[i] + im[i] * im[i]; p2 += m2; peak = Math.max(peak, Math.sqrt(m2)); }
console.log(`${args[1]}: utc ${utc}, ${re.length} samples, rms ${Math.sqrt(p2 / re.length).toFixed(0)}, peak ${peak.toFixed(0)}`);
