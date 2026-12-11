// A streaming BPSK31/63/125 decoder (differential BPSK, Varicode), for audio at any rate.
//
//  - the carrier mixed to 0 Hz, then a Hann-windowed FIR one symbol long (close to the matched filter of
//    PSK31's cosine-shaped reversals);
//  - symbol timing: the magnitude averaged at each sample position of the symbol; PSK31's envelope
//    peaks between reversals, so the sample is taken where the average is largest;
//  - the bit: the product of this symbol with the last; no phase change is a 1, a reversal a 0;
//  - AFC: the product squared drops the data, its angle is the carrier's rotation in a symbol (it pulls
//    in within a quarter of the baud rate: 7.8 Hz at 31.25 Bd; the caller finds the carrier first);
//  - squelch: the same squared product, normalised and averaged (1 on a clean signal, ~0 on noise);
//  - Varicode: characters between "00" separators.
import { pskVaricodeChar } from './varicode'

export interface PSKStats {
  /** The carrier as the AFC holds it (Hz in the audio). */
  carrier: number
  /** 0..1: how phase-locked the symbols are (squelch opens above `squelch`). */
  quality: number
  open: boolean
}

export class PSKDecoder {
  private readonly sr: number
  private readonly sps: number                 // samples a symbol
  private readonly baud: number
  private freq: number
  private readonly f0: number
  private phase = 0
  private readonly taps: Float32Array
  private readonly hr: Float32Array
  private readonly hi: Float32Array
  private hp = 0
  private readonly amp: Float32Array            // the average magnitude at each position in the symbol
  private pos = 0
  private best = 0
  private prevR = 0
  private prevI = 0
  private qr = 0
  private qi = 0
  private q = 0
  private lastBit = 1
  private code = ''
  /** AFC on (default) and how far it may pull from the starting carrier (Hz). */
  afc = true
  afcRange: number
  /** The quality over which characters are let through. */
  squelch = 0.35
  onText?: (s: string) => void

  constructor(sampleRate: number, carrier: number, baud = 31.25) {
    this.sr = sampleRate
    this.baud = baud
    this.freq = this.f0 = carrier
    this.afcRange = Math.max(20, baud * 2)
    this.sps = Math.max(4, Math.round(sampleRate / baud))
    const n = this.sps
    this.taps = new Float32Array(n)
    let sum = 0
    for (let i = 0; i < n; i++) { this.taps[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / n); sum += this.taps[i] }
    for (let i = 0; i < n; i++) this.taps[i] /= sum
    this.hr = new Float32Array(n)
    this.hi = new Float32Array(n)
    this.amp = new Float32Array(n)
  }

  get stats(): PSKStats {
    return { carrier: this.freq, quality: this.q, open: this.q > this.squelch }
  }

  processSamples(x: Float32Array): string {
    let out = ''
    const n = this.sps, t = this.taps
    for (let i = 0; i < x.length; i++) {
      const c = Math.cos(this.phase), s = Math.sin(this.phase)
      this.phase += 2 * Math.PI * this.freq / this.sr
      if (this.phase > Math.PI) this.phase -= 2 * Math.PI
      this.hp = (this.hp + 1) % n
      this.hr[this.hp] = x[i] * c
      this.hi[this.hp] = -x[i] * s
      let zr = 0, zi = 0
      for (let k = 0, p = this.hp; k < n; k++, p = p ? p - 1 : n - 1) { zr += t[k] * this.hr[p]; zi += t[k] * this.hi[p] }
      const m = Math.hypot(zr, zi)
      this.amp[this.pos] += 0.02 * (m - this.amp[this.pos])
      if (this.pos === this.best) out += this.symbol(zr, zi)
      if (++this.pos === n) {
        this.pos = 0
        let b = this.best                                    // move the sampling point toward the envelope's peak
        for (let k = 0; k < n; k++) if (this.amp[k] > this.amp[b] * 1.05) b = k
        if (b !== this.best) this.best = (this.best + (((b - this.best + n + n / 2) % n) - n / 2 > 0 ? 1 : n - 1)) % n
      }
    }
    if (out) this.onText?.(out)
    return out
  }

  private symbol(zr: number, zi: number): string {
    const dr = zr * this.prevR + zi * this.prevI               // z · conj(prev)
    const di = zi * this.prevR - zr * this.prevI
    this.prevR = zr; this.prevI = zi
    const mag = dr * dr + di * di
    if (mag < 1e-30) return ''
    const sr = (dr * dr - di * di) / mag, si = 2 * dr * di / mag   // (d / |d|)²: the data gone
    this.qr += 0.05 * (sr - this.qr); this.qi += 0.05 * (si - this.qi)   // averaged as a vector: noise cancels
    this.q = Math.hypot(this.qr, this.qi)
    if (this.afc && this.q > 0.2) {
      const err = Math.atan2(si, sr) / 2 * this.baud / (2 * Math.PI)   // Hz
      this.freq = Math.max(this.f0 - this.afcRange, Math.min(this.f0 + this.afcRange, this.freq + 0.08 * err))
    }
    const bit = dr > 0 ? 1 : 0                                 // no change: 1; a reversal: 0
    let ch = ''
    if (bit === 0 && this.lastBit === 0) {
      if (this.code.length > 1) {
        const c = pskVaricodeChar(this.code.slice(0, -1))
        if (c !== undefined && this.q > this.squelch) ch = c
      }
      this.code = ''
    } else {
      this.code += bit
      if (this.code.length > 14) this.code = ''              // no character is that long: noise
    }
    this.lastBit = bit
    return ch
  }
}
