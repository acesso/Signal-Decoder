/**
 * PSK decoder tests: BPSK31/63/125 synthesised as PSK31 sends it (a phase reversal for each 0, the
 * envelope a cosine across it; no change for a 1), with noise and the carrier off the decoder's start.
 */
import { PSKDecoder } from '../decoder'
import { PSK_VARICODE, pskVaricodeBits, pskVaricodeChar } from '../varicode'

function gauss(seed: { s: number }): number {                // a deterministic normal sample
  const r = () => { seed.s = (seed.s * 1103515245 + 12345) & 0x7fffffff; return (seed.s + 1) / 0x80000001 }
  return Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r())
}

function synth(text: string, opts: { sr: number; f: number; baud: number; snrDb: number; preamble?: number }): Float32Array {
  const { sr, f, baud, snrDb } = opts
  const bits = '0'.repeat(opts.preamble ?? 32) + pskVaricodeBits(text) + '0'.repeat(32)
  const sps = sr / baud, n = Math.round(bits.length * sps)
  const out = new Float32Array(n)
  const noise = Math.sqrt(0.5 / 10 ** (snrDb / 10) * (sr / 2) / 2500)   // SNR in 2.5 kHz (the signal's power 0.5)
  const seed = { s: 7 }
  let sign = 1
  for (let k = 0; k < bits.length; k++) {
    const rev = bits[k] === '0'
    for (let i = Math.round(k * sps); i < Math.round((k + 1) * sps) && i < n; i++) {
      const u = (i - k * sps) / sps
      const a = rev ? sign * Math.cos(Math.PI * u) : sign
      out[i] = a * Math.cos(2 * Math.PI * f * i / sr) + noise * gauss(seed)
    }
    if (rev) sign = -sign
  }
  return out
}

function decode(x: Float32Array, sr: number, f: number, baud: number): { text: string; dec: PSKDecoder } {
  const dec = new PSKDecoder(sr, f, baud)
  let text = ''
  for (let o = 0; o < x.length; o += 1024) text += dec.processSamples(x.subarray(o, o + 1024))
  return { text, dec }
}

const MSG = 'CQ CQ DE PA3TEST PA3TEST pse k  The quick brown fox 0123456789.'

describe('PSK Varicode', () => {
  it('has 128 distinct codes without "00", each starting and ending with 1', () => {
    expect(new Set(PSK_VARICODE).size).toBe(128)
    for (const c of PSK_VARICODE) { expect(c).toMatch(/^1([01]*1)?$/); expect(c).not.toContain('00') }
  })
  it('round-trips', () => {
    expect(pskVaricodeChar('1')).toBe(' ')
    expect(pskVaricodeChar('11')).toBe('e')
    expect(pskVaricodeBits('e ')).toBe('11001' + '00')
  })
})

describe('PSKDecoder', () => {
  // the AFC pulls in within a quarter of the baud rate (the page's spectrum AFC gets it that close first)
  it.each([31.25, 62.5, 125])('decodes BPSK at %s Bd, the carrier baud/8 off, 10 dB SNR', baud => {
    const sr = 3000, f = 750 + baud / 8
    const x = synth(MSG, { sr, f, baud, snrDb: 10 })
    const { text, dec } = decode(x, sr, 750, baud)
    expect(text).toContain('PA3TEST pse k  The quick brown fox 0123456789.')
    expect(Math.abs(dec.stats.carrier - f)).toBeLessThan(1)
  })
  it('decodes BPSK31 at 12 kHz', () => {
    const x = synth(MSG, { sr: 12000, f: 1500, baud: 31.25, snrDb: 10 })
    expect(decode(x, 12000, 1500, 31.25).text).toContain('The quick brown fox')
  })
  it('reads most of it at 0 dB SNR in 2.5 kHz', () => {
    const x = synth(MSG.repeat(2), { sr: 3000, f: 752, baud: 31.25, snrDb: 0 })
    expect(decode(x, 3000, 750, 31.25).text).toContain('quick brown fox')
  })
  it('stays quiet on noise', () => {
    const seed = { s: 3 }, x = new Float32Array(3000 * 20)
    for (let i = 0; i < x.length; i++) x[i] = 0.3 * gauss(seed)
    const { text, dec } = decode(x, 3000, 750, 31.25)
    expect(text.length).toBeLessThan(5)
    expect(dec.stats.open).toBe(false)
  })
})
