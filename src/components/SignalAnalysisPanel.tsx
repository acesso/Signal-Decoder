// Port of src/components/AudioAnalysisPanel.tsx (Next.js app), renamed
// SignalAnalysisPanel and widened to accept I/Q data (see SpectrumSource
// below) — same panel now serves both a decoder's demodulated-audio
// spectrum (the original, real-FFT-only behavior) and, in I/Q mode, the
// bridge's own full wideband I/Q spectrum with a draggable bandwidth
// marker that retunes what SSBDemodulator extracts into audio (see
// useIQBridge.ts's setPassband()). Retires IQSpectrumPanel.tsx, whose
// job (an I/Q-aware GLSpectrogram view) this component now covers with a
// real marker/bandwidth system instead of that panel's plain zoom slider.
import { createEffect, createMemo, createSignal, For, Index, onCleanup, onMount, Show, type JSX } from 'solid-js'
import { rulerTicks, paintTimeRuler, RowClock } from '$decoder-lib/views/waterfall/timeRuler'
import { paintLabels, paintTerrainLabels, type WfLabel } from '$decoder-lib/views/waterfall/labels'
import GLSpectrogram, { TEX_H, TERRAIN_Z, type GLSpectrogramHandle, type SpectroBand } from './GLSpectrogram'
import GLSpectrum, { type GLSpectrumHandle } from './GLSpectrum'
import { createFpsBadge } from './FpsBadge'
import { axisRefForTap } from '$decoder-lib/ft/iqFreq'
import { loadNumber, saveNumber, loadString, saveString } from '$decoder-lib/storage'
import { buildColormapLUT, COLORMAPS, COLORMAP_LABEL, type ColormapName } from '$decoder-lib/colormaps'
import NumberField from './NumberField'

// Abstracts "where the byte-magnitude spectrum data comes from" so this
// panel doesn't need to know whether it's reading a real-valued
// AnalyserNode (decoders' demodulated audio, span always 0..Nyquist) or
// useIQBridge.ts's IQSpectrumComputer (raw wideband I/Q, span
// -Nyquist..+Nyquist — a complex signal's negative and positive frequency
// halves are genuinely different content, unlike a real FFT's mirrored
// negative half). getBytes() returns null when there's nothing to read yet
// (e.g. not connected) — same "draw nothing" behavior the old analyser==null
// case already had.
export interface SpectrumSource {
  getBytes(): Uint8Array | null
  minHz: number
  maxHz: number
  /** dB value a byte of 0 represents — needed to label the vertical axis correctly, since the mic/decoder path (AnalyserNode's spec default) and the I/Q path (IQSpectrumComputer's own fixed window) don't share the same range. */
  minDb: number
  /** dB value a byte of 255 represents. */
  maxDb: number
}

// Adapts a Web Audio AnalyserNode to SpectrumSource — every existing
// decoder caller (CW/SSTV/MFSK/RTTY/FT8's own demodulated-audio view)
// keeps passing `analyser` unchanged; this class is constructed internally
// by SignalAnalysisPanel itself, not by callers.
class AnalyserSpectrumSource implements SpectrumSource {
  private buf: Uint8Array<ArrayBuffer> | null = null
  constructor(private analyser: AnalyserNode) {}
  get minHz() {
    return 0
  }
  get maxHz() {
    return this.analyser.context.sampleRate / 2
  }
  get minDb() {
    return this.analyser.minDecibels
  }
  get maxDb() {
    return this.analyser.maxDecibels
  }
  getBytes(): Uint8Array | null {
    const bc = this.analyser.frequencyBinCount
    if (!this.buf || this.buf.length !== bc) this.buf = new Uint8Array(bc) as Uint8Array<ArrayBuffer>
    this.analyser.getByteFrequencyData(this.buf)
    return this.buf
  }
}

// Adapts useIQBridge.ts's IQSpectrumComputer to SpectrumSource — always
// reports the FULL -Nyquist..+Nyquist span (IQSpectrumComputer.magBytes
// itself covers exactly that, uncropped); zooming into a narrower slice is
// left entirely to this panel's own existing displayMinHz/displayMaxHz
// "View" controls, the same mechanism the real-FFT case already uses to
// crop into a wider Nyquist span. getBytes() returns null when `active` is
// false (mirrors the old analyser==null "draw nothing" behavior) — passed
// as a plain value rather than read from a signal since the panel calls
// this every animation frame already, not reactively.
// -90/-10 dB — must match useIQBridge.ts's own IQ_MIN_DB/IQ_MAX_DB (the
// window IQSpectrumComputer normalizes magnitude into before writing
// magBytes). Duplicated rather than imported to keep this adapter's plain
// duck-typed constructor (matching the rest of this class) instead of a
// real import from useIQBridge.ts, a much heavier module.
const IQ_MIN_DB = -90
const IQ_MAX_DB = -10

export class IQSpectrumSourceAdapter implements SpectrumSource {
  constructor(
    private computer: { magBytes: Uint8Array },
    private sampleRateHz: () => number,
    private active: () => boolean,
  ) {}
  get minHz() {
    return -this.sampleRateHz() / 2
  }
  get maxHz() {
    return this.sampleRateHz() / 2
  }
  get minDb() {
    return IQ_MIN_DB
  }
  get maxDb() {
    return IQ_MAX_DB
  }
  getBytes(): Uint8Array | null {
    return this.active() ? this.computer.magBytes : null
  }
}

const fmtKhz = (hz: number) => `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)}k`

export interface ZoomPreset {
  lo: number
  hi: number
  label: string
}

/** Places each fixed zoom width within a source's span — see zoomPresets'
 *  own comment in the component for the full reasoning. Centred on 0 for a
 *  bipolar (raw I/Q) source, anchored at the low edge otherwise. Pure and
 *  exported so the placement is testable without a live spectrum source. */
export function computeZoomPresets(srcLo: number, srcHi: number): ZoomPreset[] {
  const fullWidth = srcHi - srcLo
  if (fullWidth <= 0) return []
  const bipolar = srcLo < 0

  const place = (width: number): { lo: number; hi: number } =>
    bipolar
      ? { lo: Math.max(srcLo, -width / 2), hi: Math.min(srcHi, width / 2) }
      : { lo: srcLo, hi: Math.min(srcHi, srcLo + width) }

  const fixed = [1000, 2000, 3000, 6000]
    .filter(width => width < fullWidth)
    .map(width => ({ ...place(width), label: fmtKhz(width) }))

  // The dynamic "full span" chip, unless a fixed preset already covers
  // exactly that width (e.g. a 3000Hz-wide source would otherwise show a
  // redundant "3k" twice).
  const dynamic = fixed.some(f => f.hi - f.lo === fullWidth)
    ? []
    : [{ lo: srcLo, hi: srcHi, label: `${fmtKhz(fullWidth)} (full)` }]

  return [...fixed, ...dynamic]
}

// Both views render on the GPU (GLSpectrogram); the old CPU 2D-canvas
// pipeline survives only as an automatic fallback when WebGL init fails.
// A previously-stored 'legacy' value fails validation in loadString and
// falls back to 'waterfall' — its GPU replacement.
type SpectrogramView = 'waterfall' | 'terrain'
const SPECTROGRAM_VIEWS = ['waterfall', 'terrain'] as const

const LS_SG_VIEW = 'sg_view_mode'
const LS_SG_GAMMA = 'sg_gamma'
const LS_SG_3D_SPEED = 'sg_3d_speed'
const LS_SG_2D_SPEED = 'sg_2d_speed'
const LS_SG_3D_SMOOTH = 'sg_3d_smooth'
const LS_SG_BAND_ALPHA = 'sg_band_alpha'
// Axis grid line contrast — one control for ALL horizontal lines (dB on
// the spectrum graph, elapsed-time on the waterfall) and one for ALL
// vertical/frequency lines (both plots), rather than a separate knob per
// plot — the operator asked for exactly two, not four, so one dB/time
// slider and one frequency slider read the same regardless of which plot
// is drawing them.
const LS_GRID_H_ALPHA = 'axis_grid_h_alpha'
const LS_GRID_V_ALPHA = 'axis_grid_v_alpha'

// The ruler used to be painted into a reserved bottom band of this canvas —
// it's now a separate HTML strip below the canvas (see FreqRuler), so the
// full canvas height is plot area.
const CANVAS_H = 200
const PLOT_H = CANVAS_H

function hexToRgb(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return [isNaN(r) ? 100 : r, isNaN(g) ? 100 : g, isNaN(b) ? 100 : b]
}

function niceTicks(span: number): { maj: number; min: number } {
  const targets = [25, 50, 100, 200, 250, 500, 1000, 1500, 2000, 2500, 5000]
  const majStep = targets.find((s) => span / s <= 12) ?? Math.ceil(span / 12 / 1000) * 1000
  return { maj: majStep, min: majStep / 5 }
}

// Tick steps for the ABSOLUTE-frequency ruler, in Hz. Strictly decimal
// (1/2/5 x 10^n) so labels land on round values the way a dial reads —
// 7.070, 7.071, 7.072 — rather than on round AUDIO offsets. The latter is
// what produced "7.071" three times in a row: ticks were chosen at 250Hz
// spacing in audio Hz and then labelled to kHz precision, so four
// consecutive ticks rounded to the same label.
//
// WHOLE-kHz steps are strongly preferred, searching from 1kHz upward, so a
// label needs only 3 decimals and reads like the radio's own display. Only
// a span too narrow for any kHz step to give at least two majors falls back
// to sub-kHz steps (and the extra decimal that then needs).
//
// Minor ticks HALVE the major, putting exactly ONE mark between labels, at
// the midpoint. Subdividing by 5 (the conventional choice) leaves four
// marks between 7.663 and 7.664, each worth 200Hz — which turns reading a
// frequency off the ruler into counting ticks and multiplying. One mark
// needs no counting at all: it is simply the half.
function niceAbsTicks(span: number): { maj: number; min: number } {
  const decades = [1, 2, 5]
  const search = (fromExp: number, toExp: number): { maj: number; min: number } | null => {
    for (let exp = fromExp; exp <= toExp; exp++) {
      for (const d of decades) {
        const step = d * Math.pow(10, exp)
        if (span / step <= 8) return { maj: step, min: step / 2 }
      }
    }
    return null
  }
  const khz = search(3, 7) ?? { maj: 1e7, min: 5e6 }
  // Fewer than two majors means the kHz grid is too coarse to read against
  // — a 500Hz-wide view would show one lonely label or none at all.
  if (span / khz.maj >= 2) return khz
  return search(1, 2) ?? khz
}

export type FreqTickKind =
  /** Labelled. */
  | 'maj'
  /** The midpoint between two labels — one per interval, no counting. */
  | 'mid'
  /** Quarter marks, for judging a position within the half at a glance.
   *  Deliberately faint: they are texture, not something to count. */
  | 'sub'

export interface FreqTick {
  x: number // 0..1 fraction across the span
  isMaj: boolean
  kind: FreqTickKind
  label: string | null
}

// Pure tick geometry, shared by the canvas grid-line pass and the HTML ruler
// rendered outside the plot box (see FreqRuler below).
export function computeTicks(minF: number, maxF: number, vfoHz = 0): FreqTick[] {
  const span = maxF - minF
  if (span <= 0) return []
  const out: FreqTick[] = []

  // With a VFO, the ruler reads ABSOLUTE frequency, so ticks must land on
  // round absolute values — anchored to the VFO-offset grid, not to round
  // audio offsets. Otherwise a 250Hz audio step labelled to kHz precision
  // repeats the same label four times over (see niceAbsTicks).
  if (vfoHz > 0) {
    const { maj, min } = niceAbsTicks(span)
    // Label precision follows the step, so two adjacent majors can never
    // render as the same string: whole-kHz steps read as 7.070, and the
    // narrow-span fallback below 1kHz takes the decimals it needs.
    const decimals = maj >= 1000 ? 3 : maj >= 100 ? 4 : 5
    const absMin = vfoHz + minF
    const absMax = vfoHz + maxF
    // Walk the SUB step (quarter of a major) so all three tiers fall out of
    // one pass: labelled majors, the single midpoint between them, and the
    // faint quarters between those.
    const sub = min / 2
    const firstSub = Math.ceil(absMin / sub) * sub
    for (let abs = firstSub; abs <= absMax + sub * 0.5; abs += sub) {
      const x = (abs - absMin) / span
      if (x < 0 || x > 1) continue
      // Integer-Hz comparison: `abs` accumulates float error across the
      // loop, and a bare modulo would drop the odd major tick.
      const hz = Math.round(abs)
      const kind: FreqTickKind = hz % maj === 0 ? 'maj' : hz % min === 0 ? 'mid' : 'sub'
      out.push({
        x,
        isMaj: kind === 'maj',
        kind,
        label: kind === 'maj' ? (abs / 1_000_000).toFixed(decimals) : null,
      })
    }
    return out
  }

  const { maj, min } = niceTicks(span)
  const firstMin = Math.ceil(minF / min) * min
  for (let f = firstMin; f <= maxF + min * 0.5; f += min) {
    const x = (f - minF) / span
    if (x < 0 || x > 1) continue
    const isMaj = Math.round(f / maj) * maj === Math.round(f)
    out.push({
      x,
      isMaj,
      // The audio-offset ruler keeps its existing two-tier shape — this
      // path already subdivides by 5 and was never the one being read as
      // absolute frequency.
      kind: isMaj ? 'maj' : 'sub',
      label: isMaj ? (f >= 1000 ? `${(f / 1000).toFixed(f % 1000 === 0 ? 0 : 1)}k` : `${f}`) : null,
    })
  }
  return out
}

// Vertical grid lines at major frequency ticks, drawn INTO the plot canvas
// itself — lets the operator read off a peak's frequency at a glance
// anywhere in the plot, not just against the ruler at the edge. alpha is
// the shared "vertical/frequency" contrast control (see LS_GRID_V_ALPHA) —
// the SAME value on the spectrum graph and the waterfall, per the
// operator's own request for one control per axis kind, not per plot.
function drawGridLines(ctx: CanvasRenderingContext2D, w: number, pH: number, minF: number, maxF: number, alpha: number) {
  if (alpha <= 0) return
  for (const t of computeTicks(minF, maxF)) {
    if (!t.isMaj) continue
    const x = t.x * w
    ctx.strokeStyle = `rgba(163,173,191,${alpha})`
    ctx.lineWidth = 0.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, pH)
    ctx.stroke()
  }
}

// Horizontal grid lines at arbitrary fractional y-positions (0=top, 1=
// bottom) — shared by the spectrum graph's dB ticks (computeDbTicks) and
// the waterfall's elapsed-time ticks (computeTimeTicks): both are "a
// handful of major horizontal positions across the plot height," just
// with different tick math, so one drawing function serves both rather
// than duplicating the same three canvas calls twice. alpha is the shared
// "horizontal" contrast control (see LS_GRID_H_ALPHA).
function drawHorizontalGridLines(ctx: CanvasRenderingContext2D, w: number, h: number, fracs: number[], alpha: number) {
  if (alpha <= 0) return
  for (const frac of fracs) {
    const y = frac * h
    ctx.strokeStyle = `rgba(163,173,191,${alpha})`
    ctx.lineWidth = 0.5
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(w, y)
    ctx.stroke()
  }
}

// HTML frequency ruler, rendered as a sibling strip BELOW the spectrum/
// waterfall canvas instead of painted into it — keeps the full canvas height
// available for signal data and gives crisper, denser tick labels than the
// old canvas-drawn axis band.
function FreqRuler(props: { minHz: number; maxHz: number; vfoHz?: number }): JSX.Element {
  const ticks = createMemo(() => computeTicks(props.minHz, props.maxHz, props.vfoHz ?? 0))
  return (
    <div class="relative h-4 min-w-0 flex-1 select-none">
      {ticks().map((t) => (
        <div
          class="absolute top-0 flex flex-col items-center"
          style={{ left: `${t.x * 100}%`, transform: 'translateX(-50%)' }}
        >
          {/* Three tiers, descending in weight: the labelled major, the
              single midpoint between labels (drawn to be READ — it means
              "the half", and there is only ever one to find), and the
              quarter marks — visible enough to read a position against,
              but kept SHORTER than the midpoint so the tiers stay
              distinguishable by height rather than only by colour. */}
          <div
            class={`w-px ${
              t.kind === 'maj'
                ? 'h-2 bg-ui-t3'
                : t.kind === 'mid'
                  ? 'h-1.5 bg-ui-t3'
                  : 'h-1 bg-ui-t3'
            }`}
          />
          {t.label && <span class="font-mono text-[9px] text-ui-t2 leading-tight">{t.label}</span>}
        </div>
      ))}
    </div>
  )
}

interface DbTick {
  y: number // 0..1 fraction down from the top (0 = maxDb, 1 = minDb — matches drawSpectrum's y = PLOT_H - frac*PLOT_H convention)
  label: string
}

// dB ticks at nice round intervals — unlike frequency's niceTicks (which
// picks a step so roughly <=12 major ticks fit an arbitrary span), the dB
// span here is always one of two small fixed windows (AnalyserNode's
// -100..-30 default, or the I/Q path's -90..-10 — see minDb/maxDb's own
// comments), so a plain fixed 10dB step reads cleanly without needing the
// same "nice span" search.
function computeDbTicks(minDb: number, maxDb: number): DbTick[] {
  const span = maxDb - minDb
  if (span <= 0) return []
  const step = 10
  const out: DbTick[] = []
  const first = Math.ceil(minDb / step) * step
  for (let db = first; db <= maxDb + 0.01; db += step) {
    out.push({ y: 1 - (db - minDb) / span, label: `${db}` })
  }
  return out
}

// HTML axis ruler for the plot's non-frequency axis — dB along the
// spectrum graph's left edge, or elapsed time along the waterfall's right
// edge. A real flex/block sibling OUTSIDE the plot canvas (not an overlay
// on top of it) so it never competes with the live signal/heatmap for
// legibility — the actual peak-reading grid lines that used to live only
// in this ruler now render INTO the canvas itself (see drawHorizontalGridLines/
// drawGridLines), so the ruler's only remaining job is the tick labels.
function AxisRuler(props: { ticks: DbTick[]; side: 'left' | 'right' }): JSX.Element {
  return (
    <div class={`relative w-[66px] shrink-0 select-none ${props.side === 'left' ? 'order-first' : ''}`}>
      {props.ticks.map((t) => (
        <div
          class={`absolute flex items-center gap-1 ${props.side === 'left' ? 'right-0 flex-row-reverse' : 'left-0'}`}
          style={{ top: `${t.y * 100}%`, transform: 'translateY(-50%)' }}
        >
          <span class="font-mono text-[8px] text-ui-t2">{t.label}</span>
        </div>
      ))}
    </div>
  )
}

// TX marker color — red: clearly visible over the waterfall's dark-blue
// quiet floor (a blue marker blended right into it).
const TX_MARKER_COLOR = '#ef4444'

function drawTxMarker(ctx: CanvasRenderingContext2D, w: number, h: number, txHz: number, minHz: number, maxHz: number) {
  const span = maxHz - minHz
  if (txHz < minHz || txHz > maxHz) return
  const x = ((txHz - minHz) / span) * w
  ctx.save()
  ctx.strokeStyle = TX_MARKER_COLOR
  ctx.lineWidth = 1.5
  ctx.shadowColor = TX_MARKER_COLOR
  ctx.shadowBlur = 6
  ctx.beginPath()
  ctx.moveTo(x, 0)
  ctx.lineTo(x, h)
  ctx.stroke()
  ctx.shadowBlur = 0
  ctx.font = '9px monospace'
  ctx.textAlign = x > w * 0.85 ? 'right' : 'left'
  ctx.fillStyle = TX_MARKER_COLOR
  ctx.fillText(`TX ${txHz}Hz`, x + (x > w * 0.85 ? -4 : 4), 10)
  ctx.restore()
}

function drawSqGrid(
  ctx: CanvasRenderingContext2D,
  cW: number,
  pH: number,
  fd: Uint8Array,
  sql: number,
  gCols: number,
  gRows: number,
  channels: AudioMarker[],
  minHz: number,
  maxHz: number,
  halfBw: number,
) {
  const span = maxHz - minHz
  const cH = pH / gRows
  const cWc = cW / gCols
  const sqlF = sql / 100
  const colCh: (AudioMarker | null)[] = Array(gCols).fill(null)
  for (let c = 0; c < gCols; c++) {
    const cf = minHz + ((c + 0.5) / gCols) * span
    for (const ch of channels) {
      const bw = halfBw
      if (cf >= ch.freq - bw && cf <= ch.freq + bw) {
        colCh[c] = ch
        break
      }
    }
  }
  for (let c = 0; c < gCols; c++) {
    const f0 = Math.floor((c / gCols) * fd.length)
    const f1 = Math.min(Math.ceil(((c + 1) / gCols) * fd.length), fd.length)
    let pk = 0
    for (let f = f0; f < f1; f++) if (fd[f] > pk) pk = fd[f]
    const aF = pk / 255
    const col = colCh[c]
    const [lr, lg, lb] = col ? hexToRgb(col.color) : [227, 179, 65]
    for (let r = 0; r < gRows; r++) {
      const x = c * cWc,
        y = r * cH,
        rb = 1 - (r + 1) / gRows
      if (aF > rb) {
        if (rb >= sqlF || sql === 0) {
          ctx.fillStyle = `rgba(${lr},${lg},${lb},${Math.min(0.92, 0.35 + (aF - rb) * gRows * 0.55)})`
        } else {
          ctx.fillStyle = `rgba(${lr},${lg},${lb},0.12)`
        }
        ctx.fillRect(x + 0.5, y + 0.5, cWc - 1, cH - 1)
      }
    }
  }
  ctx.strokeStyle = 'rgba(69,78,96,.55)'
  ctx.lineWidth = 0.5
  ctx.setLineDash([])
  ctx.beginPath()
  for (let c = 0; c <= gCols; c++) {
    ctx.moveTo(c * cWc, 0)
    ctx.lineTo(c * cWc, pH)
  }
  for (let r = 0; r <= gRows; r++) {
    ctx.moveTo(0, r * cH)
    ctx.lineTo(cW, r * cH)
  }
  ctx.stroke()
  if (sql > 0) {
    const sY = pH * (1 - sqlF)
    ctx.lineWidth = 1.5
    ctx.setLineDash([4, 2])
    ctx.strokeStyle = '#eab308'
    ctx.beginPath()
    ctx.moveTo(0, sY)
    ctx.lineTo(cW, sY)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.fillStyle = '#eab308'
    ctx.beginPath()
    ctx.moveTo(0, sY - 5)
    ctx.lineTo(9, sY)
    ctx.lineTo(0, sY + 5)
    ctx.closePath()
    ctx.fill()
    ctx.beginPath()
    ctx.moveTo(cW, sY - 5)
    ctx.lineTo(cW - 9, sY)
    ctx.lineTo(cW, sY + 5)
    ctx.closePath()
    ctx.fill()
    ctx.font = '9px monospace'
    ctx.textAlign = 'left'
    ctx.fillStyle = '#eab308'
    ctx.fillText(`SQL ${sql}%`, 12, sY > 12 ? sY - 3 : sY + 12)
  }
}

function drawChannelMarker(
  ctx: CanvasRenderingContext2D,
  cW: number,
  pH: number,
  freq: number,
  color: string,
  label: string,
  halfBw: number,
  minHz: number,
  maxHz: number,
  bandAlign: 'centered' | 'above' = 'centered',
) {
  const [r, g, b] = hexToRgb(color)
  const span = maxHz - minHz
  const tX = ((freq - minHz) / span) * cW
  // 'above': the band starts AT freq and runs upward (freq..freq+bw), which
  // is how the I/Q passband actually works — see AudioMarker.bandAlign.
  // halfBw is still half the width, so the full width is halfBw*2.
  const bandLo = bandAlign === 'above' ? freq : freq - halfBw
  const bandHi = bandAlign === 'above' ? freq + halfBw * 2 : freq + halfBw
  const lo = Math.max(0, ((bandLo - minHz) / span) * cW)
  const hi = Math.min(cW, ((bandHi - minHz) / span) * cW)
  ctx.fillStyle = `rgba(${r},${g},${b},.07)`
  ctx.fillRect(lo, 0, hi - lo, pH)
  ctx.lineWidth = 1
  ctx.setLineDash([2, 4])
  ctx.strokeStyle = `rgba(${r},${g},${b},.30)`
  ctx.beginPath()
  ctx.moveTo(lo, 0)
  ctx.lineTo(lo, pH)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(hi, 0)
  ctx.lineTo(hi, pH)
  ctx.stroke()
  ctx.setLineDash([])
  // Solid line with a soft glow — same visual as the GL waterfall's DOM
  // marker lines, so the marker reads identically across both boxes.
  ctx.save()
  ctx.lineWidth = 1.5
  ctx.strokeStyle = color
  ctx.shadowColor = color
  ctx.shadowBlur = 6
  ctx.beginPath()
  ctx.moveTo(tX, 0)
  ctx.lineTo(tX, pH)
  ctx.stroke()
  ctx.restore()
  ctx.font = '10px monospace'
  ctx.textAlign = 'center'
  ctx.fillStyle = color
  ctx.fillText(label, tX, 14)
}

export interface AudioMarker {
  freq: number
  color: string
  label: string
  bandwidthHz?: number
  /** Where the shaded band sits relative to `freq`.
   *
   *  'centered' (default) — freq +- bandwidthHz/2. Correct for tone and
   *  channel markers, whose freq really is the middle of the signal.
   *
   *  'above' — freq .. freq + bandwidthHz. Correct for the I/Q passband
   *  marker: the demodulator's mixer shifts centerHz to baseband 0Hz and
   *  the wanted sideband then occupies audio 0..bandwidth (see
   *  SSBDemodulator.setPassband), so centerHz is the BOTTOM of the
   *  demodulated window, not its middle. Drawing it centred shaded 1500Hz
   *  of spectrum below the marker that is never demodulated — and a real
   *  report followed exactly from that: a strong signal sitting in that
   *  phantom half never decoded, because it was never actually inside the
   *  passband. */
  bandAlign?: 'centered' | 'above'
}

interface GLBand {
  freq: number
  color: string
  /** the band's width (default 80 Hz: MFSK's tones) */
  widthHz?: number
}

// Config for the I/Q-mode passband marker — a SEPARATE concept from
// markers/onMarkerDrag (used for tone markers within already-demodulated
// audio): this one drives useIQBridge.ts's SSBDemodulator.setPassband(),
// retuning what the bridge's raw I/Q gets turned into decodable audio, not
// just relabeling a spot in an already-fixed audio stream. Rendered via
// the SAME drawChannelMarker/MarkerGrips drag machinery as a regular
// AudioMarker (kept as a single-element internal marker list), since the
// visual — a shaded, draggable band — is identical either way.
export interface IQPassband {
  centerHz: number
  bandwidthHz: number
}

interface Props {
  /** Real-valued FFT source (decoders' demodulated audio). When iqSource is
   *  ALSO given (I/Q mode), this is the pipeline's FINAL output — after
   *  every correction/AGC/highpass/noise-reduction stage useIQBridge.ts
   *  applies — and a "Signal source" toggle lets the operator pick between
   *  the two instead of only ever seeing the raw wideband view. When
   *  iqSource is absent (Audio mode), this is the only source and no
   *  toggle is shown. */
  analyser: AnalyserNode | null
  /** Raw wideband I/Q source (useIQBridge.ts), i.e. the pipeline's INPUT —
   *  before DC removal/imbalance correction/swap-negate even runs, let
   *  alone demodulation. See analyser's own comment for how the two
   *  combine. Span is always -sampleRateHz()/2..+sampleRateHz()/2. */
  iqSource?: {
    computer: { magBytes: Uint8Array; setActive?: (active: boolean) => void }
    sampleRateHz: () => number
    active: () => boolean
    /** Pre-AGC signal strength (dBFS) — useIQBridge.ts's IQBridgeState.iqSignalDbfs.
     *  Drives the icon-only meter next to the panel title; null until the
     *  first I/Q frame is demodulated. */
    signalDbfs?: () => number | null
  }
  isRecording: boolean
  markers?: AudioMarker[]
  /** shiftKey reflects the modifier during the drag — lets a mode offer an
   *  alternate drag behavior (e.g. MFSK: move one tone instead of the group). */
  // committed: false while the marker is actively being dragged (position-
  // only, live visual feedback) — true for the drag's own final mouseup
  // value and for every non-drag caller (typed field, step buttons). A
  // caller that triggers real work (encoding audio, uploading to a bridge)
  // from this callback MUST gate on committed, not fire on every call — see
  // the real-hardware regression this parameter exists to prevent: an
  // un-gated network upload on every live drag tick saturated the bridge's
  // WiFi link badly enough to crash/reboot it (2026-08-28).
  onMarkerDrag?: (index: number, newFreq: number, shiftKey?: boolean, committed?: boolean) => void
  /** I/Q mode only — see IQPassband. Present together, or not at all. */
  passband?: IQPassband
  onPassbandChange?: (passband: IQPassband) => void
  squelch?: number
  onSquelchChange?: (v: number) => void
  showGrid?: boolean
  gridSize?: number
  defaultMaxHz?: number
  glBands?: GLBand[]
  vfoFrequency?: number
  txMarkerHz?: number
  /** Label for the marker readout above the canvas — defaults to "Center". */
  markerFieldLabel?: string
  class?: string
  style?: JSX.CSSProperties
  /** inside a PanelRow panel: no card of its own and no title (the panel's header has it) */
  bare?: boolean
  storageKeyPrefix?: string
  /** Labels on the waterfall (FT: the decodes' senders in their callsign colours), on the rows of
   *  their times, in the audio axis (left out on the raw I/Q tap). */
  waterfallLabels?: WfLabel[]
  /** This mode's own default row speeds (ms a row, 2D and 3D), kept apart from the other modes'
   *  (FT: slow, so a whole transmission and its label fit). Without it the shared speeds apply. */
  rowSpeedMs?: { d2: number; d3: number }
}

type IQTapPoint = 'raw' | 'processed'
const IQ_TAP_POINTS: IQTapPoint[] = ['raw', 'processed']

// Icon-only signal-strength meter (bars, no numeric/text readout by
// design — the existing IQSignalMeterDisplay in RadioCATPanel.tsx already
// covers the numeric "S9+12 -18dB" case). Floor/ceiling are coarse, not the
// precise S-unit scale RadioCATPanel's own dbfsToSUnitLabel uses (-30dBFS =
// S9, ~6dB/S-unit) — this is meant for an at-a-glance glance, not a report.
const SIGNAL_METER_FLOOR_DBFS = -80
const SIGNAL_METER_CEIL_DBFS = -20
function SignalStrengthMeter(props: { dbfs: number | null }): JSX.Element {
  const fraction = createMemo(() => {
    if (props.dbfs === null) return null
    const span = SIGNAL_METER_CEIL_DBFS - SIGNAL_METER_FLOOR_DBFS
    return Math.max(0, Math.min(1, (props.dbfs - SIGNAL_METER_FLOOR_DBFS) / span))
  })
  const BAR_COUNT = 4
  return (
    <div class="flex items-end gap-[1.5px] h-3.5" title={props.dbfs === null ? 'Signal strength: no signal yet' : `Signal strength: ${Math.round(props.dbfs)} dBFS`}>
      <For each={Array.from({ length: BAR_COUNT }, (_, i) => i)}>
        {(i) => {
          const lit = () => fraction() !== null && fraction()! >= (i + 1) / BAR_COUNT
          return (
            <div
              class={`w-[3px] rounded-sm transition-colors ${lit() ? 'bg-ui-good2' : 'bg-ui-hover'}`}
              style={{ height: `${((i + 1) / BAR_COUNT) * 100}%` }}
            />
          )
        }}
      </For>
    </div>
  )
}

// Plain parseFloat, no min/max clamp — the frequency NumberFields in this
// panel used to clamp on every keystroke (NumberField's own defaultParse),
// which fought the operator mid-typing (e.g. clearing a field to type a
// bigger number got immediately snapped back to the old max). Whatever gets
// committed here still flows through the same drag/passband-change logic a
// real out-of-range value would hit via mouse drag, so nothing downstream
// relies on this field enforcing bounds itself.
function rawFreqParse(raw: string): number | null {
  const n = parseFloat(raw)
  return Number.isFinite(n) ? n : null
}

export default function SignalAnalysisPanel(props: Props): JSX.Element {
  // Only meaningful when BOTH iqSource and analyser are given (I/Q mode) —
  // see analyser's own comment on what each tap point actually shows.
  // Persisted per-mode like colormap below, since an operator's
  // preference plausibly differs between e.g. FT8 (probably wants to see
  // the raw band to find signals) and a mode where they're mainly
  // diagnosing THIS pipeline's own effect.
  const lsIqTap = props.storageKeyPrefix ? `${props.storageKeyPrefix}_sg_iq_tap` : 'sg_iq_tap'
  const [iqTap, setIqTap] = createSignal<IQTapPoint>(loadString(lsIqTap, 'raw', IQ_TAP_POINTS))
  createEffect(() => saveString(lsIqTap, iqTap()))
  const hasBothTaps = createMemo(() => !!props.iqSource && !!props.analyser)

  const source = createMemo<SpectrumSource | null>(() => {
    if (props.iqSource && (iqTap() === 'raw' || !props.analyser)) {
      return new IQSpectrumSourceAdapter(props.iqSource.computer, props.iqSource.sampleRateHz, props.iqSource.active)
    }
    return props.analyser ? new AnalyserSpectrumSource(props.analyser) : null
  })
  // Tells useIQBridge.ts's IQSpectrumComputer whether this panel is actually
  // displaying the raw I/Q tap right now, so it can skip its own per-frame
  // FFT/magnitude work (a real, fixed cost — see setActive's own comment)
  // whenever nothing on screen reads magBytes. Reference-counted on the
  // computer's side, so this only needs to report ITS OWN true/false — not
  // worry about other mounted panels. Runs whenever `source()` changes
  // identity (tap switch, iqSource appearing/disappearing) and once more
  // on cleanup to release this panel's own count.
  createEffect(() => {
    const isRaw = source() instanceof IQSpectrumSourceAdapter
    // Only a TRUE run takes a reference, and only a run that took one
    // releases it. Previously this called setActive(isRaw) unconditionally
    // and then always released on cleanup, so a non-raw run decremented
    // twice for an increment it never made. The computer's own
    // Math.max(0, ...) clamp hid that with a single panel mounted, but with
    // two panels the spare decrements could pin the count at 0 and switch
    // the raw FFT off for a panel that was still displaying it.
    if (!isRaw) return
    props.iqSource?.computer.setActive?.(true)
    onCleanup(() => props.iqSource?.computer.setActive?.(false))
  })
  // I/Q mode's passband marker is presented through the exact same
  // drawChannelMarker/MarkerGrips path as a regular AudioMarker — appended
  // to (never replacing) props.markers so a decoder could in principle show
  // both, though in practice a component only ever passes one or the other.
  // Only meaningful on the RAW I/Q tap — centerHz is an offset within the
  // wideband I/Q spectrum, which has no equivalent position on the
  // "processed" tap (that view is already the post-demodulation baseband
  // audio the passband setting PRODUCED, not something the passband
  // marker itself could still be dragged within).
  // onRawTap: are we actually looking at the raw I/Q spectrum right now?
  // false whenever there's no I/Q tap choice at all (ordinary audio-mode
  // decoders, hasBothTaps()===false) OR the operator picked "processed".
  const onRawTap = createMemo(() => hasBothTaps() && iqTap() === 'raw')

  // The frequency the horizontal axis is measured FROM. The raw I/Q tap's
  // bins are centred on the dial; the processed tap's are baseband audio
  // measured from the passband. See axisRefForTap's own comment for the
  // bug this fixes.
  const axisVfoHz = createMemo(() => axisRefForTap(props.vfoFrequency, onRawTap(), props.passband?.centerHz))
  const effectiveMarkers = createMemo<AudioMarker[]>(() => {
    // props.markers (tone/channel markers) describe positions in
    // DEMODULATED AUDIO — meaningless on the raw wideband I/Q spectrum, so
    // suppressed there exactly like the passband marker below (which is
    // the opposite case: meaningful only on raw I/Q, since centerHz is an
    // offset within that wideband spectrum with no equivalent on
    // already-demodulated "processed" audio). Confirmed via a real report
    // that these were unintentionally never shown at all once a decoder
    // started passing iqSource — passing them back in is the fix; this
    // onRawTap() guard is what keeps them from also cluttering the raw view
    // once they ARE passed in.
    const base = onRawTap() ? [] : (props.markers ?? [])
    if (!props.passband || !onRawTap()) return base
    // bandAlign 'above': centerHz is the BOTTOM of the demodulated window
    // (the mixer shifts it to audio 0), not its middle — see
    // AudioMarker.bandAlign for the bug that drawing it centred caused.
    return [...base, { freq: props.passband.centerHz, color: '#60a5fa', label: 'Passband', bandwidthHz: props.passband.bandwidthHz, bandAlign: 'above' as const }]
  })
  // The passband marker is the ONLY thing effectiveMarkers ever includes on
  // the raw tap (base is forced empty there — see effectiveMarkers' own
  // comment), so it's always at index 0 when this is true.
  const isPassbandMarkerIndex = (i: number) => props.passband != null && onRawTap() && i === 0
  // committed distinguishes a LIVE drag-in-progress update (marker position
  // only, no downstream network/encode work should happen yet) from a final
  // value — the drag's own mouseup, or any one-shot caller (typed Hz field,
  // step buttons, applyCenterShift) that was never a drag at all. Defaults
  // true so every existing non-drag call site (which never passed this
  // before it existed) keeps its original "commit immediately" behavior —
  // only the live mousemove handler below explicitly passes false.
  const handleMarkerDrag = (index: number, newFreq: number, shiftKey?: boolean, committed = true) => {
    if (isPassbandMarkerIndex(index)) {
      props.onPassbandChange?.({ centerHz: newFreq, bandwidthHz: props.passband!.bandwidthHz })
      return
    }
    props.onMarkerDrag?.(index, newFreq, shiftKey, committed)
  }
  const hasMarkerDrag = createMemo(() => !!props.onMarkerDrag || !!props.onPassbandChange)

  // I/Q's span can be negative (source.minHz < 0) — the real-FFT case
  // always starts at 0, so defaulting to that keeps every existing caller's
  // behavior byte-for-byte unchanged.
  const sourceMinHz = () => source()?.minHz ?? 0
  const sourceMaxHz = () => source()?.maxHz ?? (props.defaultMaxHz ?? 3000)

  // Quick-set zoom presets — a few fixed widths plus one dynamic chip for
  // the full currently-available span (e.g. the whole I/Q sample rate).
  //
  // Each preset names a WIDTH and is placed according to the source's own
  // shape, because the two spectrum kinds have genuinely different origins:
  //
  //   - Decoded audio (AnalyserSpectrumSource, minHz = 0) runs 0..Nyquist,
  //     so a 3k preset means [0, 3000] — a baseband view where 0 is the
  //     bottom of the band.
  //   - Raw I/Q (IQSpectrumSourceAdapter, minHz = -sampleRate/2) is
  //     centred on the dial: 0 IS the carrier, with real signal either
  //     side of it. A 24k preset there means [-12000, +12000], not
  //     [0, 24000] — the latter throws away the entire lower half of the
  //     spectrum, which is exactly as much signal as the upper half.
  //
  // Keying off sourceMinHz() < 0 rather than the tap setting means this
  // follows the actual source: the adapter is the only thing that reports a
  // negative minHz, and it is precisely the bipolar case.
  //
  // Every preset is clamped to the source's real span, so a fixed width can
  // never ask for a range wider than the source — which is what made these
  // silently get bounced straight back to [sourceMinHz(), sourceMaxHz()] by
  // the reachability-clamp effect the instant they were clicked (a 6k chip
  // on a source topping out at 2400Hz, say). The manual Hz fields remain
  // for any custom value; these are only ever a convenience on top.
  //
  // Depends on the SPAN BOUNDS ALONE, via their own memo. That matters: in
  // I/Q mode these resolve through iqBridge.state(), whose object is
  // replaced many times a second by the signal meter (updateSignalMeter),
  // so a memo reading them directly would recompute at frame rate even
  // though the sample rate never changes. That rebuilt every chip button
  // continuously — and a button replaced under the pointer loses :hover and
  // never receives the click, which is exactly the "blinks but won't
  // select" the operator hit on the raw I/Q tap.
  // Compare by VALUE — the object is rebuilt on every state churn, so the
  // default identity equality would defeat the whole point of this memo.
  const presetSpanLoHz = createMemo(() => sourceMinHz())
  const presetSpanHiHz = createMemo(() => sourceMaxHz())

  const zoomPresets = createMemo(() => computeZoomPresets(presetSpanLoHz(), presetSpanHiHz()))

  const defaultMaxHz = () => props.defaultMaxHz ?? 3000
  const lsMinHz = props.storageKeyPrefix ? `${props.storageKeyPrefix}_sg_display_min_hz` : null
  const lsMaxHz = props.storageKeyPrefix ? `${props.storageKeyPrefix}_sg_display_max_hz` : null

  const [displayMinHz, setDisplayMinHz] = createSignal(lsMinHz ? loadNumber(lsMinHz, sourceMinHz()) : sourceMinHz())
  const [displayMaxHz, setDisplayMaxHz] = createSignal(lsMaxHz ? loadNumber(lsMaxHz, defaultMaxHz()) : defaultMaxHz())
  // Re-clamps the View range only when it's genuinely UNREACHABLE on the
  // current source — i.e. the whole [displayMinHz,displayMaxHz] window now
  // sits entirely outside [sourceMinHz,sourceMaxHz] (would show nothing at
  // all), which only happens from a real sample-rate change (e.g.
  // GET /status resolving after mount). Deliberately does NOT clamp on
  // every tap switch: the raw-I/Q source's span is -Nyquist..+Nyquist while
  // the processed/decoded-audio source is 0-floored (see
  // AnalyserSpectrumSource.minHz), so a naive "snap into [lo,hi]" on every
  // switch fought the operator's own chosen zoom — e.g. picking "Decoded
  // audio" while viewing -2000..2000Hz on raw I/Q used to force the view
  // back to 0..something, discarding the operator's zoom for no reason
  // other than the new source's span technically starting at 0. Confirmed
  // report: "when I select decoded audio as source, the view goes to 0, it
  // should be kept the same for all signal source." A merely PARTIALLY
  // out-of-range window (e.g. min dips slightly below the new source's 0)
  // is left alone — drawSpectrum's own bin-clamping (Math.max(0, bin0))
  // already renders a partial/empty edge gracefully instead of garbage.
  createEffect(() => {
    const lo = sourceMinHz()
    const hi = sourceMaxHz()
    if (displayMaxHz() <= lo || displayMinHz() >= hi) {
      setDisplayMinHz(lo)
      setDisplayMaxHz(hi === lo ? lo + 100 : hi)
    }
  })
  // Enforces min < max — the View min/max fields used to be native
  // <input type=number> with min/max attributes tying each field to the
  // OTHER field's current value, giving that ordering guarantee live as the
  // operator typed. Switching those to NumberField (so typing a new value
  // isn't fought by a clamp on every keystroke — see rawFreqParse's own
  // comment) dropped that live cross-field constraint; this effect is the
  // replacement, applied once after a value actually commits rather than
  // per keystroke — independent of the source-reachability effect above,
  // which must NOT run on every tap switch (see its own comment).
  createEffect(() => {
    if (displayMinHz() >= displayMaxHz()) setDisplayMinHz(Math.max(sourceMinHz(), displayMaxHz() - 100))
  })
  const [sgView, setSgView] = createSignal<SpectrogramView>(loadString(LS_SG_VIEW, 'waterfall', SPECTROGRAM_VIEWS))
  // WebGL init/shader failure → swap the spectrogram to the CPU 2D pipeline.
  const [glFailed, setGlFailed] = createSignal(false)
  // Same contract for the spectrum TRACE (GLSpectrum) as glFailed above is
  // for the spectrogram: WebGL init/shader failure, or a browser that has
  // run out of live contexts, swaps that one plot back to the CPU stroke
  // inside drawSpectrum(). Tracked separately from glFailed because the two
  // are independent contexts — either can fail without the other.
  const [glSpecFailed, setGlSpecFailed] = createSignal(false)
  // Palette — persisted PER MODE (unlike view/gamma/speed, which are global):
  // each decoder gets its own preference via storageKeyPrefix.
  const lsCmap = props.storageKeyPrefix ? `${props.storageKeyPrefix}_sg_colormap` : 'sg_colormap'
  const [colormap, setColormap] = createSignal<ColormapName>(loadString(lsCmap, 'turbo', COLORMAPS))
  createEffect(() => saveString(lsCmap, colormap()))
  // Same 256-entry table the GL shaders sample — used by the CPU fallback.
  const cmapLUT = createMemo(() => buildColormapLUT(colormap()))
  const [sgGamma, setSgGamma] = createSignal(loadNumber(LS_SG_GAMMA, 2.0))
  const own = props.rowSpeedMs && props.storageKeyPrefix ? `${props.storageKeyPrefix}_` : ''
  const ls3dSpeed = own + LS_SG_3D_SPEED, ls2dSpeed = own + LS_SG_2D_SPEED
  const [sg3dSpeed, setSg3dSpeed] = createSignal(loadNumber(ls3dSpeed, own ? props.rowSpeedMs!.d3 : 80))
  const [sg2dSpeed, setSg2dSpeed] = createSignal(loadNumber(ls2dSpeed, own ? props.rowSpeedMs!.d2 : 16))
  const [sg3dSmooth, setSg3dSmooth] = createSignal(loadNumber(LS_SG_3D_SMOOTH, 0.35))
  const [bandAlpha, setBandAlpha] = createSignal(loadNumber(LS_SG_BAND_ALPHA, 0.3))
  const [gridHAlpha, setGridHAlpha] = createSignal(loadNumber(LS_GRID_H_ALPHA, 0.35))
  const [gridVAlpha, setGridVAlpha] = createSignal(loadNumber(LS_GRID_V_ALPHA, 0.35))

  createEffect(() => saveNumber(LS_SG_GAMMA, sgGamma()))
  createEffect(() => saveNumber(ls3dSpeed, sg3dSpeed()))
  createEffect(() => saveNumber(ls2dSpeed, sg2dSpeed()))
  createEffect(() => saveNumber(LS_SG_3D_SMOOTH, sg3dSmooth()))
  createEffect(() => saveNumber(LS_SG_BAND_ALPHA, bandAlpha()))
  createEffect(() => saveNumber(LS_GRID_H_ALPHA, gridHAlpha()))
  createEffect(() => saveNumber(LS_GRID_V_ALPHA, gridVAlpha()))
  createEffect(() => {
    if (typeof window !== 'undefined') localStorage.setItem(LS_SG_VIEW, sgView())
  })
  createEffect(() => {
    if (lsMinHz) saveNumber(lsMinHz, displayMinHz())
  })
  createEffect(() => {
    if (lsMaxHz) saveNumber(lsMaxHz, displayMaxHz())
  })

  let specEl: HTMLCanvasElement | undefined
  let specWrapEl: HTMLDivElement | undefined
  let sgCanvEl: HTMLCanvasElement | undefined
  let sgOverlayEl: HTMLCanvasElement | undefined
  // Plain 2D canvas layered on top of GLSpectrogram specifically for axis
  // grid lines — GLSpectrogram has no 2D overlay of its own (its squelch
  // grid is drawn via a WebGL shader, not 2D canvas calls) and adding one
  // there would mean touching its shader code for a feature that's simple
  // 2D line-drawing; a sibling canvas is the minimal change.
  let glGridEl: HTMLCanvasElement | undefined
  const glSg: { current: GLSpectrogramHandle | null } = { current: null }
  const glSpec: { current: GLSpectrumHandle | null } = { current: null }
  // Render-rate readouts — ticked from the draw loop below, displayed only
  // in debug mode (see createFpsBadge). One per plot, since the two are
  // gated at different rates and either can stall independently.
  const { counter: specFps, Badge: SpecFpsBadge } = createFpsBadge("Spectrum")
  const { counter: sgFps, Badge: SgFpsBadge } = createFpsBadge("Spectrogram")
  let rafId: number | null = null
  let sgContainerEl: HTMLDivElement | undefined
  const [sgH, setSgH] = createSignal(300)

  let squelchDragging = false
  let markerDrag: { index: number; el: HTMLElement } | null = null

  // Row cadence follows the active view's Speed control (2D and 3D each keep
  // their own preference, as before).
  const glRowInterval = () => (sgView() === 'terrain' ? sg3dSpeed() : sg2dSpeed())
  createEffect(() => {
    glSg.current?.setRowInterval(glRowInterval())
  })
  createEffect(() => {
    const sm = sg3dSmooth()
    glSg.current?.setSmooth(sm)
  })

  function handleSpectrumMouseDown(e: MouseEvent) {
    const canvas = specEl
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const yRatio = (e.clientY - rect.top) / rect.height
    const canvasY = yRatio * CANVAS_H

    const sql = props.squelch ?? 0
    if (props.onSquelchChange && sql > 0) {
      const sqY = PLOT_H * (1 - sql / 100)
      if (Math.abs(canvasY - sqY) <= 8) {
        e.preventDefault()
        e.stopPropagation()
        squelchDragging = true
        return
      }
    }

    if (!hasMarkerDrag()) return
    const ms = effectiveMarkers()
    if (!ms.length) return
    const xRatio = (e.clientX - rect.left) / rect.width
    const clickHz = displayMinHz() + xRatio * (displayMaxHz() - displayMinHz())
    let best = 0,
      bestDist = Infinity
    for (let i = 0; i < ms.length; i++) {
      const d = Math.abs(ms[i].freq - clickHz)
      if (d < bestDist) {
        bestDist = d
        best = i
      }
    }
    e.preventDefault()
    e.stopPropagation()
    markerDrag = { index: best, el: canvas }
  }

  // When a mode has both draggable markers (ew cursor) and squelch (ns
  // cursor), the static class picks the marker cursor everywhere — hovering
  // the horizontal squelch line must show up/down arrows instead. Uses the
  // same 8px hit zone as the mousedown handler; clearing the inline style
  // falls back to the class-based cursor.
  function handleSpectrumHover(e: MouseEvent) {
    const canvas = specEl
    if (!canvas) return
    const sql = props.squelch ?? 0
    let nearSql = false
    if (props.onSquelchChange && sql > 0) {
      const rect = canvas.getBoundingClientRect()
      const canvasY = ((e.clientY - rect.top) / rect.height) * CANVAS_H
      const sqY = PLOT_H * (1 - sql / 100)
      nearSql = Math.abs(canvasY - sqY) <= 8
    }
    canvas.style.cursor = nearSql ? 'ns-resize' : ''
  }

  // Grip mousedown — used by the DOM grip handles over the spectrum and the
  // waterfall. `el` is the box whose horizontal extent maps to the displayed
  // frequency span (the drag's pixel→Hz reference).
  function startGripDrag(index: number, el: HTMLElement | undefined, e: MouseEvent) {
    if (!el || !hasMarkerDrag()) return
    e.preventDefault()
    e.stopPropagation()
    markerDrag = { index, el }
  }

  onMount(() => {
    // Last live (uncommitted) drag update — replayed once, committed=true,
    // on mouseup. See onMarkerDrag's own comment for why: a caller wired to
    // do real work (encode+upload to the bridge) from every tick of this
    // callback previously fired on EVERY mousemove during a drag, which
    // saturated the bridge's WiFi link badly enough to crash/reboot it on
    // real hardware. Position-only feedback during the drag is still fully
    // live (this only gates when the "real work" callback should act).
    let lastDrag: { index: number; freq: number; shiftKey?: boolean } | null = null
    const onMove = (e: MouseEvent) => {
      if (squelchDragging && props.onSquelchChange) {
        e.preventDefault()
        const canvas = specEl
        if (!canvas) return
        const rect = canvas.getBoundingClientRect()
        const yRatio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
        const plotFraction = yRatio * (CANVAS_H / PLOT_H)
        const newSql = Math.round(Math.max(0, Math.min(100, (1 - plotFraction) * 100)))
        props.onSquelchChange(newSql)
        return
      }
      const drag = markerDrag
      if (!drag || !hasMarkerDrag()) return
      e.preventDefault()
      const rect = drag.el.getBoundingClientRect()
      const xRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      const newHz = Math.round(displayMinHz() + xRatio * (displayMaxHz() - displayMinHz()))
      lastDrag = { index: drag.index, freq: newHz, shiftKey: e.shiftKey }
      handleMarkerDrag(drag.index, newHz, e.shiftKey, false)
    }
    const onUp = () => {
      if (markerDrag && lastDrag) {
        handleMarkerDrag(lastDrag.index, lastDrag.freq, lastDrag.shiftKey, true)
      }
      markerDrag = null
      lastDrag = null
      squelchDragging = false
    }
    window.addEventListener('mousemove', onMove, { passive: false })
    window.addEventListener('mouseup', onUp)
    onCleanup(() => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    })
  })

  onMount(() => {
    const el = sgContainerEl
    if (!el) return
    const ro = new ResizeObserver((e) => {
      const h = Math.round(e[0].contentRect.height)
      if (h > 60 && Math.abs(h - sgH()) > 4) setSgH(h)
    })
    ro.observe(el)
    onCleanup(() => ro.disconnect())
  })

  const centerFreq = createMemo(() => {
    const markers = effectiveMarkers()
    return markers.length
      ? Math.round(markers.reduce((s, m) => s + m.freq, 0) / markers.length)
      : Math.round((displayMinHz() + displayMaxHz()) / 2)
  })

  // Draws the spectrum plot and returns the visible bin slice (which the
  // caller also feeds to the waterfall). The TRACE itself goes to the GPU
  // whenever GLSpectrum is up (see glSpecFailed) — this 2D context then
  // only paints the overlays, which are a fixed handful of draw calls
  // regardless of bin count. When WebGL is unavailable the same function
  // strokes the trace here instead, so the fallback is one branch rather
  // than a separate code path.
  // Reused scratch for the zero-padded view slice (see drawSpectrum) —
  // per-instance, not module-level, so two mounted panels never share it.
  let visPad: Uint8Array | null = null
  function drawSpectrum(canvas: HTMLCanvasElement): Uint8Array | null {
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const minHz = displayMinHz(),
      maxHz = displayMaxHz()
    const gpuTrace = !glSpecFailed()
    // The GPU clears its own canvas; this 2D layer sits ON TOP of it, so it
    // must stay transparent there or it would hide the trace underneath.
    ctx.clearRect(0, 0, canvas.width, CANVAS_H)
    if (!gpuTrace) {
      ctx.fillStyle = '#07090f'
      ctx.fillRect(0, 0, canvas.width, CANVAS_H)
    }
    const src = source()
    if (!src) return null
    drawGridLines(ctx, canvas.width, PLOT_H, minHz, maxHz, gridVAlpha())
    drawHorizontalGridLines(ctx, canvas.width, PLOT_H, computeDbTicks(src.minDb, src.maxDb).map((t) => t.y), gridHAlpha())
    const d = src.getBytes()
    if (!d) return null

    // Maps the displayed [minHz, maxHz] window onto d's own [src.minHz,
    // src.maxHz] span into bin indices — generalizes the old
    // hardcoded-[0, Nyquist] real-FFT assumption to any linear span,
    // including I/Q's negative-to-positive range.
    const bc = d.length
    const srcSpan = src.maxHz - src.minHz
    const bin0 = Math.floor(((minHz - src.minHz) / srcSpan) * bc)
    const bin1 = Math.ceil(((maxHz - src.minHz) / srcSpan) * bc)
    // The requested view can extend BEYOND what this source actually covers
    // — e.g. a view still set to I/Q's -12000..+6000 while the "Decoded
    // audio" tap only spans 0..24000. Clamping the slice to what exists and
    // handing that over unchanged was wrong: every renderer downstream
    // stretches whatever array it gets across the FULL plot width, so 6kHz
    // of real data got drawn as though it spanned the whole 18kHz view —
    // the plot squeezed to the left and faded out to the right, taking weak
    // signals near the right edge with it. Instead, pad the out-of-range
    // part with zeroes so the returned array always represents exactly
    // [minHz, maxHz]: bins that genuinely have no data read as floor, and
    // everything that does have data stays at its correct x position.
    let vis: Uint8Array
    if (bin0 >= 0 && bin1 <= bc) {
      vis = d.subarray(bin0, bin1) // fully inside the source — no copy needed
    } else {
      const n = Math.max(1, bin1 - bin0)
      if (!visPad || visPad.length !== n) visPad = new Uint8Array(n)
      else visPad.fill(0)
      const from = Math.max(0, bin0)
      const to = Math.min(bc, bin1)
      if (to > from) visPad.set(d.subarray(from, to), from - bin0)
      vis = visPad
    }

    const ms = effectiveMarkers()
    const showGrid = props.showGrid ?? false
    // Trace opacity is the same in both paths — dimmed while the squelch
    // grid is overlaid so the grid stays readable through it.
    const traceAlpha = showGrid ? 0.3 : 1
    if (gpuTrace) {
      glSpec.current?.setAlpha(traceAlpha)
      glSpec.current?.pushFrame(vis)
    } else {
      ctx.globalAlpha = traceAlpha
      ctx.strokeStyle = '#16a34a'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      const bw = canvas.width / Math.max(1, vis.length)
      for (let i = 0; i < vis.length; i++) {
        const x = i * bw,
          y = PLOT_H - (vis[i] / 255) * PLOT_H
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)
      }
      ctx.stroke()
      ctx.globalAlpha = 1
    }

    const squelch = props.squelch ?? 0
    if (showGrid) {
      const gs = props.gridSize ?? 48
      const halfBw = ms.length > 0 && ms[0].bandwidthHz != null ? ms[0].bandwidthHz / 2 : 40
      drawSqGrid(ctx, canvas.width, PLOT_H, vis, squelch, gs * 2, gs, ms, minHz, maxHz, halfBw)
    } else if (squelch > 0) {
      const sy = PLOT_H * (1 - squelch / 100)
      ctx.lineWidth = 1
      ctx.setLineDash([4, 3])
      ctx.strokeStyle = '#eab308'
      ctx.beginPath()
      ctx.moveTo(0, sy)
      ctx.lineTo(canvas.width, sy)
      ctx.stroke()
      ctx.setLineDash([])
      ctx.fillStyle = '#eab308'
      ctx.font = '9px monospace'
      ctx.textAlign = 'left'
      ctx.fillText(`SQL ${squelch}%`, 12, sy > 12 ? sy - 3 : sy + 12)
    }

    for (const m of ms) {
      const halfBw = m.bandwidthHz != null ? m.bandwidthHz / 2 : 40
      drawChannelMarker(ctx, canvas.width, PLOT_H, m.freq, m.color, m.label, halfBw, minHz, maxHz, m.bandAlign)
    }
    const txMarkerHz = props.txMarkerHz ?? 0
    if (txMarkerHz > 0) {
      drawTxMarker(ctx, canvas.width, PLOT_H, txMarkerHz, minHz, maxHz)
    }
    return vis
  }

  function drawSpectrogram(canvas: HTMLCanvasElement, fd: Uint8Array) {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const row = ctx.createImageData(canvas.width, 1)
    const lut = cmapLUT()
    for (let px = 0; px < canvas.width; px++) {
      const bf = (px / canvas.width) * (fd.length - 1),
        b0 = Math.floor(bf),
        b1 = Math.min(b0 + 1, fd.length - 1)
      const v = fd[b0] * (1 - (bf - b0)) + fd[b1] * (bf - b0)
      const g = sgGamma()
      const a = g === 1 ? v : Math.pow(v / 255, g) * 255
      const li = Math.max(0, Math.min(255, Math.round(a))) * 4
      const i = px * 4
      row.data[i] = lut[li]
      row.data[i + 1] = lut[li + 1]
      row.data[i + 2] = lut[li + 2]
      row.data[i + 3] = 255
    }
    ctx.putImageData(ctx.getImageData(0, 0, canvas.width, canvas.height - 1), 0, 1)
    ctx.putImageData(row, 0, 0)
  }

  function drawSgOverlay(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const w = canvas.width,
      h = canvas.height
    ctx.clearRect(0, 0, w, h)
    const minHz = displayMinHz(),
      maxHz = displayMaxHz()
    drawGridLines(ctx, w, h, minHz, maxHz, gridVAlpha())
    // the time lines roll with the rows: the ruler's 10 and 30 s marks (one canvas px a row here)
    drawHorizontalGridLines(ctx, w, h, timeLineFracs(cpuClock, h, h), gridHAlpha())
    const txMarkerHz = props.txMarkerHz ?? 0
    if (txMarkerHz > 0) {
      drawTxMarker(ctx, w, h, txMarkerHz, minHz, maxHz)
    }
    drawWfLabels(canvas, cpuClock, h)
  }

  // Grid overlay for the GL waterfall — a plain 2D canvas layered on top
  // (see glGridEl's own comment). Terrain excluded: no flat axis in a
  // rotating 3D projection, same reasoning as the grips/time-ruler above.
  function drawGlGrid(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    // the overlay at the screen's own pixels (the labels' text stays sharp)
    const dpr = window.devicePixelRatio || 1
    const pw = Math.round((canvas.clientWidth || 640) * dpr), ph = Math.round(sgH() * dpr)
    if (canvas.width !== pw) canvas.width = pw
    if (canvas.height !== ph) canvas.height = ph
    const w = canvas.width,
      h = canvas.height
    ctx.clearRect(0, 0, w, h)
    if (sgView() === 'terrain') { drawTerrainOverlay(ctx, dpr); return }
    if (sgView() !== 'waterfall') return
    drawGridLines(ctx, w, h, displayMinHz(), displayMaxHz(), gridVAlpha())
    // the time lines roll with the rows: the ruler's 10 and 30 s marks (TEX_H rows stretched to h)
    drawHorizontalGridLines(ctx, w, h, timeLineFracs(glClock, TEX_H, h), gridHAlpha())
    drawWfLabels(canvas, glClock, TEX_H)
  }

  // 3D: the rolling UTC along the terrain's left side (one ruler "px" a row) and the labels on their
  // traces, from GLSpectrogram's projection
  function drawTerrainOverlay(ctx: CanvasRenderingContext2D, dpr: number) {
    const sg = glSg.current
    if (!sg || !glClock.head) return
    const depth = TERRAIN_Z - 1, rowsPerSec = 1 / glClock.secPerRow
    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.font = '9px "JetBrains Mono", ui-monospace, monospace'
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'right'
    for (const k of rulerTicks(glClock.head, rowsPerSec, depth)) {
      if (k.every < 5) continue
      const a = sg.project(0, k.y / depth), b = sg.project(-k.long / 400, k.y / depth)
      if (!a || !b) continue
      ctx.strokeStyle = k.color
      ctx.lineWidth = k.every >= 30 ? 1.5 : 1
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke()
      if (k.label) {
        ctx.fillStyle = k.every >= 30 ? '#bfdbfe' : k.every >= 10 ? '#e6e9f0' : 'rgba(163,173,191,.9)'
        ctx.fillText(k.label, b[0] - 3, b[1])
      }
    }
    const list = props.waterfallLabels
    if (list && list.length && !onRawTap()) {
      paintTerrainLabels(ctx, list, {
        minHz: displayMinHz(), maxHz: displayMaxHz(),
        ageOf: (ms) => (glClock.head - ms) / 1000 * rowsPerSec / depth,
        project: (x, age, hh) => sg.project(x, age, hh),
      })
    }
    ctx.restore()
  }

  // ── the rolling UTC ruler (lib/views/waterfall/timeRuler.ts): beside the plot, as on the bridge ──
  const glClock = new RowClock(50)
  const cpuClock = new RowClock(50)
  createEffect(() => glClock.setNominal(glRowInterval()))
  createEffect(() => cpuClock.setNominal(sg2dSpeed()))
  /** the 10 and 30 s marks as fractions of the plot's height */
  function timeLineFracs(clock: RowClock, rows: number, h: number): number[] {
    return rulerTicks(clock.head, clock.pxPerSec(rows, h), h).filter((k) => k.every >= 10).map((k) => k.y / h)
  }
  let timeRulerEl: HTMLCanvasElement | undefined
  function drawTimeRulerNow() {
    const el = timeRulerEl
    if (!el) return
    const h = sgH(), clock = glFailed() ? cpuClock : glClock, rows = glFailed() ? h : TEX_H
    paintTimeRuler(el, rulerTicks(clock.head, clock.pxPerSec(rows, h), h), { width: el.clientWidth || 66, height: h, plotSide: 'left' })
  }
  /** the labels (FT decodes) over a 2D waterfall canvas whose internal width may be stretched: drawn
   *  in CSS px on a context scaled to it */
  function drawWfLabels(canvas: HTMLCanvasElement, clock: RowClock, rows: number) {
    const list = props.waterfallLabels
    if (!list || !list.length || onRawTap() || !clock.head) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const cw = canvas.clientWidth || canvas.width, ch = sgH()
    ctx.save()
    ctx.setTransform(canvas.width / cw, 0, 0, canvas.height / ch, 0, 0)
    paintLabels(ctx, list, { width: cw, height: ch, minHz: displayMinHz(), maxHz: displayMaxHz(), yOf: (ms) => clock.yOf(ms, rows, ch) })
    ctx.restore()
  }

  onMount(() => {
    let glLastTs = 0
    let sg2dLastTs = 0
    let spLastTs = 0
    const tick = (now: number) => {
      const sp = specEl,
        sg = sgCanvEl,
        ov = sgOverlayEl,
        gg = glGridEl
      if (sp && now - spLastTs >= 33) {
        spLastTs = now
        specFps.tick()
        const fd = drawSpectrum(sp)
        if (fd) {
          if (glFailed()) {
            // CPU fallback pipeline — only runs when WebGL is unavailable.
            if (sg && now - sg2dLastTs >= sg2dSpeed()) {
              sg2dLastTs = now
              drawSpectrogram(sg, fd)
              cpuClock.push()
              sgFps.tick()
            }
          } else if (now - glLastTs >= glRowInterval()) {
            glLastTs = now
            glSg.current?.pushRow(fd)
            glClock.push()
            sgFps.tick()
          }
        }
      }
      if (ov && glFailed()) drawSgOverlay(ov)
      if (gg && !glFailed()) drawGlGrid(gg)
      if (sgView() === 'waterfall' || glFailed()) drawTimeRulerNow()
      glSpec.current?.render()
      glSg.current?.render()
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    onCleanup(() => {
      if (rafId) cancelAnimationFrame(rafId)
    })
  })

  const glBandsComputed = createMemo<SpectroBand[]>(() =>
    // Same reasoning as effectiveMarkers' own onRawTap() guard: glBands (MFSK's
    // per-channel highlight bands) describes demodulated-audio channel
    // positions, meaningless on the raw wideband I/Q spectrum.
    props.glBands && !onRawTap()
      ? props.glBands.map((ch) => {
          const halfBw = (ch.widthHz ?? 80) / 2
          return { fromHz: ch.freq - halfBw, toHz: ch.freq + halfBw, color: ch.color }
        })
      : effectiveMarkers().map((m) => {
          const halfBw = m.bandwidthHz != null ? m.bandwidthHz / 2 : 40
          return { fromHz: m.freq - halfBw, toHz: m.freq + halfBw, color: m.color }
        }),
  )

  const glMarkers = createMemo<SpectroBand[]>(() =>
    effectiveMarkers().map((m) => ({ fromHz: m.freq, toHz: m.freq, color: m.color })),
  )

  function applyCenterShift(newCenter: number) {
    if (!hasMarkerDrag()) return
    const delta = newCenter - centerFreq()
    if (delta === 0) return
    const markers = effectiveMarkers()
    markers.forEach((_, i) => {
      handleMarkerDrag(i, markers[i].freq + delta)
    })
  }

  // Triangular grab handles for the draggable markers — DOM elements rather
  // than canvas pixels, so they overflow a little above the box edge and give
  // a wide, obvious mouse target. Rendered over both the spectrum and the 2D
  // waterfall; `host` is the box whose width maps to the displayed frequency
  // span during the drag.
  const MarkerGrips = (p: { host: () => HTMLElement | undefined }) => (
    <>
      {hasMarkerDrag() &&
        effectiveMarkers().map((m, i) => {
          const span = displayMaxHz() - displayMinHz()
          const frac = span > 0 ? (m.freq - displayMinHz()) / span : -1
          if (frac < 0 || frac > 1) return null
          return (
            <div
              class="absolute z-10 cursor-ew-resize select-none"
              style={{ left: `${frac * 100}%`, top: '-7px', transform: 'translateX(-50%)' }}
              title={`Drag to move ${m.label}`}
              onMouseDown={(e) => startGripDrag(i, p.host(), e)}
            >
              <svg width="18" height="15" viewBox="0 0 18 15">
                <path d="M1 1 L17 1 L9 14 Z" fill={m.color} stroke="rgba(10,13,20,0.7)" stroke-width="1.5" />
              </svg>
            </div>
          )
        })}
    </>
  )

  return (
    <div
      class={`flex flex-col${props.bare ? '' : ' rounded-lg border border-ui-line2 bg-ui-card p-3 sm:p-4'}${props.class ? ` ${props.class}` : ''}`}
      style={props.style}
    >
      {/* Single left-aligned group rather than a justify-between row: the
          meter used to be pinned to the far right edge, which left a wide
          empty gap between the Signal-source selector and it on a panel
          that is otherwise tight for width. Sitting immediately after the
          selector it reads as part of the same header and gives that space
          back to the plots. */}
      <div class={`shrink-0 flex items-center gap-3 ${props.bare && !hasBothTaps() && !props.iqSource?.signalDbfs ? 'hidden' : 'mb-2'}`}>
        <Show when={!props.bare}>
          <h2 class="text-lg font-semibold sm:text-xl">Signal Analysis</h2>
        </Show>
        {/* Moved here from the Spectrogram controls row (bottom of the
            panel) — right after the title is a much more discoverable
            spot for "which pipeline stage am I even looking at" than
            buried among Colors/Range/Contrast/Speed. Only shown when
            there's genuinely a choice — see hasBothTaps's own comment. */}
        {hasBothTaps() && (
          <label class="flex items-center gap-1.5 text-xs text-ui-t2" title="Where in the I/Q processing pipeline this view taps the signal">
            Signal source
            <select
              value={iqTap()}
              onChange={(e) => setIqTap(e.currentTarget.value as IQTapPoint)}
              class="cursor-pointer rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 text-ui-t1 focus:border-ui-acc focus:outline-none"
            >
              <option value="raw">Raw I/Q (before demodulation)</option>
              <option value="processed">Decoded audio (after AGC/filters/NR)</option>
            </select>
          </label>
        )}
        {/* Icon-only (bars, no number/text — RadioCATPanel.tsx's
            IQSignalMeterDisplay already covers that) — I/Q mode only. */}
        {props.iqSource?.signalDbfs && <SignalStrengthMeter dbfs={props.iqSource.signalDbfs()} />}
      </div>

      <div class="shrink-0">
        {effectiveMarkers().length > 0 && (
          <div class="mb-1.5 flex items-center gap-2 text-xs text-ui-t2">
            <span class="shrink-0">{props.markerFieldLabel ?? 'Center'}</span>
            {axisVfoHz() !== undefined ? (
              // Absolute dial+audio frequency, editable, in kHz down to Hz
              // precision (21075.5 = 21,075,500 Hz) — commits back as an
              // audio-offset shift of the markers.
              <NumberField
                value={Math.round(axisVfoHz()! + centerFreq()) / 1000}
                // No min/max/step here — a strict live clamp made it hard to
                // type a new value at all (each keystroke got clamped before
                // the next digit landed). onCommit still gets whatever was
                // actually typed; out-of-range results are the marker
                // drag/drop logic's own business, not this field's.
                parse={rawFreqParse}
                onCommit={(khz) => applyCenterShift(Math.round(khz * 1000) - axisVfoHz()!)}
                readOnly={!hasMarkerDrag()}
                class={`w-28 rounded border border-ui-line2 bg-ui-page px-2 py-0.5 font-mono text-xs text-ui-t1 focus:border-ui-acc focus:outline-none ${!hasMarkerDrag() ? 'cursor-default opacity-60' : ''}`}
              />
            ) : (
              <NumberField
                value={centerFreq()}
                parse={rawFreqParse}
                onCommit={applyCenterShift}
                readOnly={!hasMarkerDrag()}
                class={`w-20 rounded border border-ui-line2 bg-ui-page px-2 py-0.5 font-mono text-ui-t1 focus:border-ui-acc focus:outline-none ${!hasMarkerDrag() ? 'cursor-default opacity-60' : ''}`}
              />
            )}
            <span class="shrink-0 text-ui-t3">{props.vfoFrequency ? 'kHz' : 'Hz'}</span>
            {/* Bandwidth — separate from the generic marker-drag machinery
                above (that only ever moves a marker's CENTER frequency,
                for any AudioMarker including plain tone markers other
                decoders use — bandwidth only makes sense for the
                passband specifically). Real gap this fills: there was
                previously NO way to widen/narrow the demodulated audio
                band at all — the center field and marker drag both only
                ever changed centerHz, confirmed directly against a real
                report of "changed the passband value, audio bandwidth
                didn't change" (true: that value only ever WAS centerHz). */}
            {props.passband && props.onPassbandChange && onRawTap() && (
              <>
                <span class="shrink-0 ml-2">Width</span>
                <NumberField
                  value={props.passband.bandwidthHz}
                  // No min/max/step — see the Center field's own comment
                  // above for why a live clamp/spinner made this hard to
                  // type into.
                  parse={rawFreqParse}
                  onCommit={(hz) => props.onPassbandChange!({ centerHz: props.passband!.centerHz, bandwidthHz: Math.round(hz) })}
                  class="w-16 rounded border border-ui-line2 bg-ui-page px-2 py-0.5 font-mono text-ui-t1 focus:border-ui-acc focus:outline-none"
                />
                <span class="shrink-0 text-ui-t3">Hz</span>
              </>
            )}
            <span class="ml-auto text-[10px] text-ui-t3">
              {effectiveMarkers().length} marker{effectiveMarkers().length !== 1 ? 's' : ''}
            </span>
          </div>
        )}

        <div class="flex items-stretch gap-1">
          <div ref={specWrapEl} class="relative min-w-0 flex-1">
            {/* GPU trace underneath, 2D overlay (grid/markers/squelch) on
                top. The 2D canvas keeps its ORIGINAL intrinsic-size layout
                (width/height attributes + w-full) so the box's responsive
                height is unchanged from the pre-GPU version; the GL canvas
                is absolutely positioned to match it rather than the other
                way round, so adding the GPU layer can't alter panel layout.
                The overlay clears transparent while the GPU layer is live
                (see drawSpectrum's gpuTrace branch) and paints its own
                opaque background only in the CPU fallback. */}
            <Show when={!glSpecFailed()}>
              <div class="pointer-events-none absolute inset-0 overflow-hidden rounded">
                <GLSpectrum handle={glSpec} height={CANVAS_H} colormap={colormap()} class="h-full w-full" onFailed={() => setGlSpecFailed(true)} />
              </div>
            </Show>
            <canvas
              ref={specEl}
              width={640}
              height={CANVAS_H}
              class={`relative block w-full touch-manipulation rounded border border-ui-line2 ${
                glSpecFailed() ? 'bg-ui-canvas' : ''
              } ${hasMarkerDrag() ? 'cursor-ew-resize' : props.onSquelchChange ? 'cursor-ns-resize' : 'cursor-crosshair'}`}
              onMouseDown={hasMarkerDrag() || props.onSquelchChange ? handleSpectrumMouseDown : undefined}
              onMouseMove={props.onSquelchChange ? handleSpectrumHover : undefined}
            />
            <SpecFpsBadge />
            <MarkerGrips host={() => specWrapEl} />
            {props.onSquelchChange && (
              <div
                class="absolute z-10 cursor-ns-resize select-none"
                style={{
                  right: '-8px',
                  top: `${(1 - (props.squelch ?? 0) / 100) * 100}%`,
                  transform: 'translateY(-50%)',
                }}
                title="Drag to set squelch"
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  squelchDragging = true
                }}
              >
                <svg width="15" height="18" viewBox="0 0 15 18">
                  <path d="M14 1 L14 17 L1 9 Z" fill="#eab308" stroke="rgba(10,13,20,0.7)" stroke-width="1.5" />
                </svg>
              </div>
            )}
          </div>
          {/* Right side, matching the waterfall's time ruler below — keeps
              both plot boxes flush-aligned on the left edge instead of the
              spectrum box being offset right by a left-side ruler while the
              waterfall box starts at true 0. */}
          {source() ? <AxisRuler side="right" ticks={computeDbTicks(source()!.minDb, source()!.maxDb)} /> : <div class="w-[66px] shrink-0" />}
        </div>
        <div class="flex items-center gap-1">
          <FreqRuler minHz={displayMinHz()} maxHz={displayMaxHz()} vfoHz={axisVfoHz()} />
          <div class="w-[66px] shrink-0" />
        </div>

        <div class="mt-1 flex items-center gap-1.5 text-[10px] text-ui-t2">
          <span class="shrink-0">View</span>
          {/* NumberField, not a raw <input type=number> — that native
              version clamped on every keystroke (same "can't type a new
              value" complaint as the Center/Width fields above) AND was a
              CONTROLLED input bound straight to the signal, which is exactly
              the Firefox mid-edit-focus-loss bug NumberField's own header
              comment documents. parse={rawFreqParse} skips the clamp;
              final min/max enforcement still happens via the existing
              sourceMinHz/sourceMaxHz clamp effect below. */}
          <NumberField
            value={displayMinHz()}
            parse={rawFreqParse}
            onCommit={setDisplayMinHz}
            class="w-16 rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 font-mono text-ui-t1 focus:border-ui-acc focus:outline-none"
          />
          <span class="shrink-0 text-ui-t3">–</span>
          <NumberField
            value={displayMaxHz()}
            parse={rawFreqParse}
            onCommit={setDisplayMaxHz}
            class="w-16 rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 font-mono text-ui-t1 focus:border-ui-acc focus:outline-none"
          />
          <span class="shrink-0 text-ui-t3">Hz</span>
          {/* <Key>-style keying by value: <For> compares items by identity,
              and these are freshly built objects, so it would recreate every
              button whenever the array recomputed. <Index> keys by position
              instead, which is stable here — the preset list only changes
              when the source's span does. See zoomPresets' own comment for
              why that distinction is load-bearing on the raw I/Q tap. */}
          <Index each={zoomPresets()}>
            {(preset) => (
              <button
                onClick={() => {
                  setDisplayMinHz(preset().lo)
                  setDisplayMaxHz(preset().hi)
                }}
                class={`shrink-0 rounded border px-2 py-1 text-[9px] transition-colors ${
                  displayMinHz() === preset().lo && displayMaxHz() === preset().hi
                    ? 'border-ui-acc/50 bg-ui-acc/15 text-ui-acc-t'
                    : 'border-ui-line2 text-ui-t3 hover:border-ui-t3/40 hover:text-ui-t2'
                }`}
              >
                {preset().label}
              </button>
            )}
          </Index>
        </div>

        {(props.onSquelchChange || !props.isRecording) && (
          <div class="mt-0.5 flex items-center justify-between">
            {props.onSquelchChange ? (
              <div class="flex items-center gap-2 text-xs text-ui-t2">
                <span class="shrink-0">Squelch</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={props.squelch ?? 0}
                  onInput={(e) => props.onSquelchChange!(parseInt(e.currentTarget.value))}
                  class="w-24 accent-ui-warn"
                />
                <span class="w-8 shrink-0 text-right font-mono text-ui-warn">{props.squelch ?? 0}%</span>
              </div>
            ) : (
              <p class="text-[10px] text-ui-t3">Start decoding to see spectrum</p>
            )}
          </div>
        )}
      </div>

      <div class="mt-3 flex min-h-0 flex-1 flex-col gap-2">
        <h3 class="shrink-0 text-xs font-medium text-ui-t2">Spectrogram</h3>
        <div class="flex min-h-0 flex-1 items-stretch gap-1">
          <div ref={sgContainerEl} class="relative min-h-[100px] min-w-0 flex-1">
            {glFailed() ? (
              /* CPU 2D-canvas pipeline — only when WebGL is unavailable */
              <div class="relative">
                <canvas
                  ref={sgCanvEl}
                  width={640}
                  height={sgH()}
                  style={{ height: `${sgH()}px` }}
                  class="block w-full rounded border border-ui-line2 bg-ui-page"
                />
                <canvas
                  ref={sgOverlayEl}
                  width={640}
                  height={sgH()}
                  style={{ height: `${sgH()}px` }}
                  class="pointer-events-none absolute inset-0 w-full"
                />
              </div>
            ) : (
              <>
                <GLSpectrogram
                  handle={glSg}
                  view={sgView()}
                  gamma={sgGamma()}
                  height={sgH()}
                  maxHz={displayMaxHz()}
                  minHz={displayMinHz()}
                  bands={glBandsComputed()}
                  bandAlpha={bandAlpha()}
                  markers={glMarkers()}
                  sqlLevel={props.onSquelchChange != null ? (props.squelch ?? 0) / 100 : undefined}
                  sqlAlpha={0.6}
                  sqlGridSize={props.showGrid ? props.gridSize : undefined}
                  vfoFrequency={props.vfoFrequency}
                  txMarkerHz={props.txMarkerHz}
                  colormap={colormap()}
                  onFailed={() => setGlFailed(true)}
                />
                <canvas
                  ref={glGridEl}
                  width={640}
                  height={sgH()}
                  style={{ height: `${sgH()}px` }}
                  class="pointer-events-none absolute inset-0 w-full"
                />
              </>
            )}
            {/* Grips over the waterfall — terrain excluded: its markers sit in a
                rotating 3D projection, so a flat grip row would misalign. */}
            <SgFpsBadge />
            {(sgView() === 'waterfall' || glFailed()) && <MarkerGrips host={() => sgContainerEl} />}
          </div>
          {/* The rolling UTC ruler — a real sibling OUTSIDE the plot (not an overlay on
              the heatmap, which competed with the live data for legibility). Its rows: the
              GL path stretches its fixed TEX_H ring over the height, the CPU fallback moves
              one pixel a row (drawTimeRulerNow). */}
          {(sgView() === 'waterfall' || glFailed()) && (
            <canvas
              ref={timeRulerEl}
              class="w-[66px] shrink-0 select-none"
              style={{ height: `${sgH()}px` }}
              title="UTC of the rows: marks every second, longer at 5, 10 and 30 s"
            />
          )}
        </div>
        {(sgView() === 'waterfall' || glFailed()) && (
          <div class="flex items-center gap-1">
            <FreqRuler minHz={displayMinHz()} maxHz={displayMaxHz()} vfoHz={axisVfoHz()} />
            <div class="w-[66px] shrink-0" />
          </div>
        )}
        <div class="flex flex-wrap items-center gap-3 text-xs text-ui-t2">
          <label class="flex items-center gap-1.5">
            View
            <select
              value={sgView()}
              onChange={(e) => setSgView(e.currentTarget.value as SpectrogramView)}
              class="cursor-pointer rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 text-ui-t1 focus:border-ui-acc focus:outline-none"
            >
              <option value="terrain">3D Terrain</option>
              <option value="waterfall">2D Waterfall</option>
            </select>
          </label>
          <label class="flex items-center gap-1.5">
            Colors
            <select
              value={colormap()}
              onChange={(e) => setColormap(e.currentTarget.value as ColormapName)}
              class="cursor-pointer rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 text-ui-t1 focus:border-ui-acc focus:outline-none"
            >
              {COLORMAPS.map((name) => (
                <option value={name}>{COLORMAP_LABEL[name]}</option>
              ))}
            </select>
          </label>
          {!glFailed() && (
            <label class="flex items-center gap-1.5">
              Range
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={bandAlpha()}
                onInput={(e) => setBandAlpha(parseFloat(e.currentTarget.value))}
                class="w-14 accent-ui-acc"
              />
            </label>
          )}
          <label class="flex items-center gap-1.5">
            Contrast
            <input
              type="range"
              min={0.2}
              max={2.0}
              step={0.1}
              value={sgGamma()}
              onInput={(e) => setSgGamma(parseFloat(e.currentTarget.value))}
              class="w-14 accent-ui-acc"
            />
          </label>
          <label class="flex items-center gap-1.5" title="Horizontal grid line contrast (dB lines on the spectrum graph, time lines on the waterfall) — shared across both plots.">
            Grid ↔
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={gridHAlpha()}
              onInput={(e) => setGridHAlpha(parseFloat(e.currentTarget.value))}
              class="w-14 accent-ui-acc"
            />
          </label>
          <label class="flex items-center gap-1.5" title="Vertical/frequency grid line contrast — shared across both plots.">
            Grid ↕
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={gridVAlpha()}
              onInput={(e) => setGridVAlpha(parseFloat(e.currentTarget.value))}
              class="w-14 accent-ui-acc"
            />
          </label>
          {sgView() === 'waterfall' || glFailed() ? (
            <label class="flex items-center gap-1.5">
              Speed
              <select
                value={sg2dSpeed()}
                onChange={(e) => setSg2dSpeed(parseInt(e.currentTarget.value))}
                class="cursor-pointer rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 text-ui-t1 focus:border-ui-acc focus:outline-none"
              >
                <option value={16}>Fast</option>
                <option value={50}>Normal</option>
                <option value={150}>Slow</option>
                <option value={500}>Very Slow</option>
              </select>
            </label>
          ) : (
            <>
              <label class="flex items-center gap-1.5">
                Speed
                <select
                  value={sg3dSpeed()}
                  onChange={(e) => setSg3dSpeed(parseInt(e.currentTarget.value))}
                  class="cursor-pointer rounded border border-ui-line2 bg-ui-page px-1.5 py-0.5 text-ui-t1 focus:border-ui-acc focus:outline-none"
                >
                  <option value={80}>Normal</option>
                  <option value={200}>Slow</option>
                  <option value={500}>Very Slow</option>
                  <option value={1200}>Paused</option>
                </select>
              </label>
              <label class="flex items-center gap-1.5">
                Smooth
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={sg3dSmooth()}
                  onInput={(e) => setSg3dSmooth(parseFloat(e.currentTarget.value))}
                  class="w-14 accent-ui-acc"
                />
              </label>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
