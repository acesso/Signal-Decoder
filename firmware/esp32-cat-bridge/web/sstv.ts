// SSTV for the band view's tracks (spiffs_data/engines.js): the web app's VIS detector, sync-timing
// detector and line decoders (src/lib/sstv), driven without WebAudio, as its audio processor does:
// listen for a VIS header (or, tuned in late, the mode from the spacing of the sync pulses), then
// decode lines until the picture is full, the mode's length has passed (VIS: the length is known), or
// no line came for 6 s. The page's audio is already cut to the track, so there is no silence test.
import { SSTVDecoder } from '../../../src/lib/sstv/decoder'
import { VISDetector } from '../../../src/lib/sstv/vis-detector'
import { SyncIntervalDetector } from '../../../src/lib/sstv/sync-interval-detector'
import { SSTV_MODES } from '../../../src/lib/sstv/constants'
import { transmittedLines } from '../../../src/lib/sstv/encoder'

type Mode = keyof typeof SSTV_MODES
export const SSTV_MODE_NAMES: { id: string; name: string }[] = Object.entries(SSTV_MODES).map(([id, m]) => ({ id, name: (m as { name: string }).name }))

export interface SSTVPicture { mode: string; name: string; width: number; height: number; data: Uint8ClampedArray; lines: number; total: number; via: string }

const STALL_MS = 6000, TOLERANCE = 1.15

export class SSTVStream {
  private readonly sr: number
  private readonly fixed: Mode | null
  private vis: VISDetector | null
  private sync: SyncIntervalDetector | null
  private dec: SSTVDecoder | null = null
  private mode: Mode | null = null
  private via = ''
  private t = 0                                  // ms of audio seen (the clock: samples, not the wall)
  private startedAt = 0
  private lastLine = 0
  private lastLineAt = 0
  private visConfirmed = false
  /** A picture finished (full, timed out or stalled). */
  onPicture?: (p: SSTVPicture) => void
  status = 'listening for VIS'

  constructor(sampleRate: number, mode: string = 'auto') {
    this.sr = sampleRate
    this.fixed = mode !== 'auto' && mode in SSTV_MODES ? mode as Mode : null
    this.vis = this.fixed ? null : new VISDetector(sampleRate)
    this.sync = this.fixed ? null : new SyncIntervalDetector(sampleRate)
    if (this.fixed) this.begin(this.fixed, 'fixed mode')
  }

  private begin(mode: Mode, via: string) {
    this.mode = mode; this.via = via
    this.dec = new SSTVDecoder(this.sr, mode, true)
    this.dec.start()
    this.startedAt = this.lastLineAt = this.t; this.lastLine = 0
    this.visConfirmed = via === 'VIS'
    this.status = `${(SSTV_MODES[mode] as { name: string }).name} (${via})`
  }

  /** The picture being received (null while listening). */
  current(): SSTVPicture | null {
    if (!this.dec || !this.mode) return null
    const { width, height } = this.dec.getDimensions(), st = this.dec.getStats()
    return { mode: this.mode, name: (SSTV_MODES[this.mode] as { name: string }).name, width, height,
             data: this.dec.getImageData(), lines: st.currentLine, total: st.totalLines, via: this.via }
  }

  private finish() {
    const p = this.current()
    if (p && p.lines > 4) this.onPicture?.({ ...p, data: new Uint8ClampedArray(p.data) })
    if (this.fixed) { this.begin(this.fixed, 'fixed mode'); return }
    this.dec = null; this.mode = null
    this.vis?.reset(); this.sync?.reset()
    this.status = 'listening for VIS'
  }

  processSamples(x: Float32Array): void {
    // The decoder finds about one line sync a call: it was made for the web app's 4096-sample (85 ms at
    // 48 kHz) chunks. Fed the page's 0.5 s pieces whole, Scottie lost a line in four (two lines read as one).
    const step = Math.max(64, Math.round(this.sr * 0.08))
    for (let i = 0; i < x.length; i += step) this.chunk(x.subarray(i, Math.min(x.length, i + step)))
  }

  private chunk(x: Float32Array): void {
    this.t += x.length * 1000 / this.sr
    if (!this.dec) {
      let m: Mode | null = null, via = ''
      const v = this.vis?.process(x)
      if (v && v.detected && v.modeName) { m = v.modeName as Mode; via = 'VIS' }
      if (!m) {
        const s = this.sync?.process(x)
        if (s && s.detected && s.modeName) { m = s.modeName as Mode; via = 'sync timing' }
      }
      if (m) { this.sync?.reset(); this.begin(m, via) }
      return
    }
    this.dec.processSamples(x)
    const st = this.dec.getStats()
    if (st.totalLines > 0 && st.currentLine >= st.totalLines) { this.finish(); return }
    if (st.currentLine > this.lastLine) { this.lastLine = st.currentLine; this.lastLineAt = this.t }
    if (this.fixed) return
    const expected = transmittedLines(this.mode!) * (SSTV_MODES[this.mode!] as { scanTime: number }).scanTime * TOLERANCE
    const stalled = this.t - this.lastLineAt >= STALL_MS
    if (this.t - this.startedAt >= expected && (!this.visConfirmed || stalled)) { this.finish(); return }
    if (!this.visConfirmed && stalled) this.finish()
  }
}
