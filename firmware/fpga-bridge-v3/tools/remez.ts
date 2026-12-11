// Parks-McClellan (Remez exchange) design of a linear-phase bandpass FIR: the algorithm of Janovetz's
// remez.c, the one scipy.signal.remez runs, step for step, so the taps match scipy's to the last bits.
// Only the bandpass type (even symmetry) is here: the FT8 channel's FIR is all that needs it.

const GRID_DENSITY = 16, MAX_ITER = 25;

function computeA(freq: number, r: number, ad: Float64Array, x: Float64Array, y: Float64Array): number {
  let denom = 0, numer = 0;
  const xc = Math.cos(2 * Math.PI * freq);
  for (let i = 0; i <= r; i++) {
    let c = xc - x[i];
    if (Math.abs(c) < 1.0e-7) { numer = y[i]; denom = 1; break; }
    c = ad[i] / c;
    denom += c;
    numer += c * y[i];
  }
  return numer / denom;
}

function calcParms(r: number, ext: Int32Array, grid: Float64Array, d: Float64Array, w: Float64Array,
                   ad: Float64Array, x: Float64Array, y: Float64Array): void {
  for (let i = 0; i <= r; i++) x[i] = Math.cos(2 * Math.PI * grid[ext[i]]);
  const ld = Math.floor((r - 1) / 15) + 1;                  // skips around to avoid round errors
  for (let i = 0; i <= r; i++) {
    let denom = 1.0;
    const xi = x[i];
    for (let j = 0; j < ld; j++)
      for (let k = j; k <= r; k += ld) if (k !== i) denom *= 2.0 * (xi - x[k]);
    if (Math.abs(denom) < 0.00001) denom = 0.00001;
    ad[i] = 1.0 / denom;
  }
  let numer = 0, denom = 0, sign = 1;
  for (let i = 0; i <= r; i++) {
    numer += ad[i] * d[ext[i]];
    denom += sign * ad[i] / w[ext[i]];
    sign = -sign;
  }
  const delta = numer / denom;
  sign = 1;
  for (let i = 0; i <= r; i++) { y[i] = d[ext[i]] - sign * delta / w[ext[i]]; sign = -sign; }
}

function search(r: number, ext: Int32Array, gridsize: number, e: Float64Array): void {
  const found: number[] = [];
  if ((e[0] > 0.0 && e[0] > e[1]) || (e[0] < 0.0 && e[0] < e[1])) found.push(0);
  for (let i = 1; i < gridsize - 1; i++)
    if ((e[i] >= e[i - 1] && e[i] > e[i + 1] && e[i] > 0.0) || (e[i] <= e[i - 1] && e[i] < e[i + 1] && e[i] < 0.0)) {
      if (found.length >= 2 * r) throw new Error('remez: too many extremal frequencies');
      found.push(i);
    }
  const j = gridsize - 1;
  if ((e[j] > 0.0 && e[j] > e[j - 1]) || (e[j] < 0.0 && e[j] < e[j - 1])) {
    if (found.length >= 2 * r) throw new Error('remez: too many extremal frequencies');
    found.push(j);
  }
  if (found.length < r + 1) throw new Error('remez: not enough extremal frequencies');
  let extra = found.length - (r + 1);
  while (extra > 0) {
    let up = e[found[0]] > 0.0, l = 0, alt = true;
    for (let k = 1; k < found.length; k++) {
      if (Math.abs(e[found[k]]) < Math.abs(e[found[l]])) l = k;   // the smallest error so far
      if (up && e[found[k]] < 0.0) up = false;
      else if (!up && e[found[k]] > 0.0) up = true;
      else { alt = false; break; }                           // two that do not alternate
    }
    if (alt && extra === 1) l = Math.abs(e[found[found.length - 1]]) < Math.abs(e[found[0]]) ? found.length - 1 : 0;
    found.splice(l, 1);
    extra--;
  }
  for (let i = 0; i <= r; i++) ext[i] = found[i];
}

function isDone(r: number, ext: Int32Array, e: Float64Array): boolean {
  let min = Math.abs(e[ext[0]]), max = min;
  for (let i = 1; i <= r; i++) {
    const c = Math.abs(e[ext[i]]);
    if (c < min) min = c;
    if (c > max) max = c;
  }
  return (max - min) / max < 0.0001;
}

/** scipy.signal.remez(numtaps, bands, desired, weight=weight, fs=fs) for a bandpass filter. */
export function remez(numtaps: number, bandsHz: number[], desired: number[], weight: number[], fs: number): Float64Array {
  const numband = desired.length;
  const bands = bandsHz.map(b => b / fs);
  let r = Math.floor(numtaps / 2);                          // the number of extrema
  if (numtaps % 2) r++;
  let gridsize = 0;
  for (let i = 0; i < numband; i++) gridsize += Math.trunc(2 * r * GRID_DENSITY * (bands[2 * i + 1] - bands[2 * i]) + 0.5);
  const grid = new Float64Array(gridsize), d = new Float64Array(gridsize), w = new Float64Array(gridsize), e = new Float64Array(gridsize);
  const ext = new Int32Array(r + 1), taps = new Float64Array(r + 1);
  const x = new Float64Array(r + 1), y = new Float64Array(r + 1), ad = new Float64Array(r + 1);

  // the dense grid
  const delf = 0.5 / (GRID_DENSITY * r);
  let j = 0;
  for (let band = 0; band < numband; band++) {
    let lowf = bands[2 * band];
    const highf = bands[2 * band + 1], k = Math.trunc((highf - lowf) / delf + 0.5);
    for (let i = 0; i < k; i++) { d[j] = desired[band]; w[j] = weight[band]; grid[j] = lowf; lowf += delf; j++; }
    grid[j - 1] = highf;
  }
  for (let i = 0; i <= r; i++) ext[i] = Math.trunc(i * (gridsize - 1) / r);   // the initial guess
  if (numtaps % 2 === 0)                                    // even length: the cos(pi f) factor out
    for (let i = 0; i < gridsize; i++) { const c = Math.cos(Math.PI * grid[i]); d[i] /= c; w[i] *= c; }

  let iter = 0;
  for (; iter < MAX_ITER; iter++) {
    calcParms(r, ext, grid, d, w, ad, x, y);
    for (let i = 0; i < gridsize; i++) e[i] = w[i] * (d[i] - computeA(grid[i], r, ad, x, y));
    search(r, ext, gridsize, e);
    if (isDone(r, ext, e)) break;
  }
  if (iter === MAX_ITER) throw new Error(`remez: no convergence in ${MAX_ITER} iterations`);

  // the frequency response's samples, then frequency sampling
  for (let i = 0; i <= Math.floor(numtaps / 2); i++) {
    const c = numtaps % 2 ? 1 : Math.cos(Math.PI * i / numtaps);
    taps[i] = computeA(i / numtaps, r, ad, x, y) * c;
  }
  const h = new Float64Array(numtaps), M = (numtaps - 1.0) / 2.0;
  const kmax = numtaps % 2 ? M : numtaps / 2 - 1;
  for (let n = 0; n < numtaps; n++) {
    let val = taps[0];
    const xx = 2 * Math.PI * (n - M) / numtaps;
    for (let k = 1; k <= kmax; k++) val += 2.0 * taps[k] * Math.cos(xx * k);
    h[n] = val / numtaps;
  }
  return h;
}
