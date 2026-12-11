// Port of src/components/RadioCATPanel.tsx (Next.js app).
import { createSignal, createEffect, on, onCleanup, For, Show, type JSX } from 'solid-js'
import {
  useRadioCAT,
  type CATMode,
  type CATConnectionConfig,
  type RigProfile,
  type RadioCATControls,
  type PABias,
  type FactoryDefaults,
  type BridgeStatus,
  type BridgeInfo,
  type TuneState,
  preselectSerialPort,
} from '../lib/cat/useRadioCAT'
import { retuneSuggestion, tuneSecondsLeft, TUNE_MAX_MS, type RetuneSuggestion } from '../lib/cat/cwTune'
import type { AudioBridge } from '../lib/cat/useAudioBridge'
import type { IQBridge } from '../lib/cat/useIQBridge'
import { fetchBridgeDescription, inputsFor, type BridgeInput } from '../lib/cat/bridgeCapabilities'
import { normalizeBridgeAddress, bridgeCatUrl } from '../lib/cat/bridgeUrl'
import { probeRadioOverSerial, probeRadioOverWebSocket } from '../lib/cat/radioProbe'
import { ProbeCard, type ProbeResult } from './ProbeCard'
import { assessTxReport, TX_MIC_RAIL, type TxReport } from '../lib/cat/txReport'
import { calibrate, followStep } from '../lib/cat/txLevelAuto'
import { txLevelFollow } from '../lib/cat/txLevelFollow'
import { bridgeTxLevel } from '../lib/audio/bridgeTxLevel'
import { bridgeTxControl, type TxOwner } from '../lib/cat/bridgeTxControl'
import { loadBaseFreq } from '../lib/ft/useFTTransmit'
import CalibrationWizard from './CalibrationWizard'
import NumberField from './NumberField'
import { loadObject, saveObject } from '../lib/storage'
export { useRadioCAT }

// Persisted across sessions (localStorage) so the transport choice, bridge
// address, and serial port settings survive a reload — everything else in
// CATConnectionConfig (timeoutMs/pollIntervalMs/debug) is left at its
// hardcoded default each time; only the "which radio, how do I reach it"
// half of the config is worth remembering.
const CAT_CONFIG_STORAGE_KEY = 'signal-decoder:cat-connection-config';

// ── Constants ─────────────────────────────────────────────────────────────────

// RTTY excluded — not a mode the uSDX BLACK_BRICK firmware actually supports,
// so it isn't offered as a selectable chip here even though the underlying
// Kenwood CAT protocol (and CATMode type) still recognizes it if some other
// radio reports it.
const MODES: CATMode[] = ['USB', 'LSB', 'AM', 'FM', 'CW']

const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200]

interface RadioPreset {
  label: string
  baudRate: number
  dataBits: number
  stopBits: number
  parity: 'none' | 'even' | 'odd'
  notes: string
  rigProfile: RigProfile
}

const RADIO_PRESETS: RadioPreset[] = [
  { label: 'uSDX BLACK_BRICK (PU7FTW)',          baudRate: 38400,  dataBits: 8, stopBits: 1, parity: 'none', notes: 'PU7FTW custom firmware — adds volume, attenuator, noise reduction, AGC, filter, TX drive, backlight, PA bias and S-meter controls, batched CAT polling', rigProfile: 'usdx-blackbrick' },
  { label: 'Kenwood TS-480 / TS-590 / TS-2000', baudRate: 9600,   dataBits: 8, stopBits: 1, parity: 'none', notes: 'Default 9600 8N1', rigProfile: 'generic' },
  { label: 'Kenwood TS-480 (high speed)',        baudRate: 57600,  dataBits: 8, stopBits: 1, parity: 'none', notes: 'Configure in menu 60', rigProfile: 'generic' },
  { label: 'Icom IC-7300 / IC-7610',             baudRate: 9600,   dataBits: 8, stopBits: 1, parity: 'none', notes: 'Set CI-V USB Baud Rate to 9600', rigProfile: 'generic' },
  { label: 'Icom IC-7300 (high speed)',          baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', notes: 'Set CI-V USB Baud Rate to Auto', rigProfile: 'generic' },
  { label: 'Yaesu FT-817 / FT-818',             baudRate: 4800,   dataBits: 8, stopBits: 2, parity: 'none', notes: 'Default 4800 8N2', rigProfile: 'generic' },
  { label: 'Yaesu FT-991A',                     baudRate: 38400,  dataBits: 8, stopBits: 1, parity: 'none', notes: 'Menu 031 = 38400', rigProfile: 'generic' },
  { label: 'Elecraft K3 / KX3',                 baudRate: 38400,  dataBits: 8, stopBits: 1, parity: 'none', notes: 'CONFIG > BAUD = 38400', rigProfile: 'generic' },
  { label: 'Custom / Other',                     baudRate: 9600,   dataBits: 8, stopBits: 1, parity: 'none', notes: 'Manually set baud rate below', rigProfile: 'generic' },
]

// ── Frequency helpers ─────────────────────────────────────────────────────────

type FreqUnit = 'MHz' | 'KHz'

function parseFreqInput(raw: string, unit: FreqUnit): number | null {
  const s = raw.replace(/[,_\s]/g, '')
  const n = parseFloat(s)
  if (isNaN(n) || n <= 0) return null
  if (unit === 'MHz') return Math.round(n * 1_000_000)
  return Math.round(n * 1_000) // KHz → Hz
}

function freqToDisplay(hz: number, unit: FreqUnit): string {
  if (unit === 'MHz') return (hz / 1_000_000).toFixed(6)
  return (hz / 1_000).toFixed(3)
}

// ── FrequencyInput ────────────────────────────────────────────────────────────
// Display mode: three color-coded groups  XX.XXX.XXX
// Edit mode:    plain input with MHz/kHz toggle + scroll wheel nudge

function FrequencyInput(props: { frequency: number | null; onCommit: (hz: number) => void }) {
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [unit, setUnit] = createSignal<FreqUnit>('KHz')
  let inputEl: HTMLInputElement | undefined

  const startEdit = () => {
    setDraft(props.frequency !== null ? freqToDisplay(props.frequency, unit()) : '')
    setEditing(true)
    setTimeout(() => { inputEl?.select() }, 0)
  }

  const commit = (raw = draft()) => {
    const hz = parseFreqInput(raw, unit())
    if (hz !== null) props.onCommit(hz)
    setEditing(false)
  }

  const onWheel: JSX.EventHandler<HTMLInputElement, WheelEvent> = (e) => {
    e.preventDefault()
    const step = unit() === 'MHz' ? 0.001 : 1 // 1 kHz steps
    const n = parseFloat(draft()) || 0
    const next = n + (e.deltaY < 0 ? step : -step)
    const nextStr = unit() === 'MHz' ? next.toFixed(6) : next.toFixed(3)
    setDraft(nextStr)
    const hz = parseFreqInput(nextStr, unit())
    if (hz && hz > 0) props.onCommit(hz)
  }

  const toggleUnit = () => {
    const next: FreqUnit = unit() === 'MHz' ? 'KHz' : 'MHz'
    setUnit(next)
    if (props.frequency !== null) setDraft(freqToDisplay(props.frequency, next))
  }

  // The unit toggle is always visible (both display and edit mode), at the
  // right side of the frequency — click to switch MHz/kHz for both the
  // display formatting and the next edit's input format.
  const unitToggle = (
    <button
      onMouseDown={(e) => { e.preventDefault(); toggleUnit() }}
      class="text-[10px] font-bold px-1.5 py-1 rounded bg-[#21262d] border border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e] transition-colors select-none shrink-0"
      title="Switch between MHz and kHz"
    >
      {unit()}
    </button>
  )

  return (
    <Show
      when={editing()}
      fallback={
        <div class="flex items-center gap-1.5">
          <button
            onClick={startEdit}
            title="Click to edit frequency"
            class="flex items-center gap-0 font-mono text-sm tabular-nums tracking-wider hover:opacity-80 transition-opacity"
          >
            {(() => {
              let mhzPart = '——', khzPart = '———', hzPart = '———'
              if (props.frequency !== null) {
                const s = props.frequency.toString().padStart(9, '0')
                mhzPart = s.slice(0, s.length - 6)
                khzPart = s.slice(-6, -3)
                hzPart = s.slice(-3)
              }
              return (
                <>
                  <span class="text-[#c9d1d9]">{mhzPart}</span>
                  <span class="text-[#484f58]">.</span>
                  <span class="text-[#79c0ff]">{khzPart}</span>
                  <span class="text-[#484f58]">.</span>
                  <span class="text-[#6e7681]">{hzPart}</span>
                </>
              )
            })()}
          </button>
          {unitToggle}
        </div>
      }
    >
      <div class="flex items-center gap-1">
        <input
          ref={inputEl}
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onBlur={() => commit()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); commit() }
            if (e.key === 'Escape') { setEditing(false) }
          }}
          onWheel={onWheel}
          placeholder={unit() === 'MHz' ? '14.225000' : '14225.000'}
          class="w-32 bg-[#0d1117] border border-[#388bfd] text-[#79c0ff] font-mono text-sm px-2 py-1 rounded focus:outline-none"
        />
        {unitToggle}
      </div>
    </Show>
  )
}

// ── ModeSelector ──────────────────────────────────────────────────────────────

function ModeSelector(props: { mode: CATMode | null; onChange: (m: CATMode) => void }) {
  return (
    <div class="flex items-center gap-0.5">
      <For each={MODES}>
        {(m) => (
          <button
            onClick={() => props.onChange(m)}
            class={`text-[10px] font-semibold px-1.5 py-1 rounded transition-colors
              ${props.mode === m ? 'bg-[#388bfd] text-white' : 'text-[#8b949e] hover:text-[#c9d1d9]'}`}
          >
            {m}
          </button>
        )}
      </For>
    </div>
  )
}

// ── PTTButton ─────────────────────────────────────────────────────────────────

// Blue instead of red/grey while the radio is in diagnostic mode (DG1): a TX
// runs the whole path but nothing reaches the HF line. The unconfirmed-RX
// alarm stays red regardless — it's about the CAT link, not RF.
const DIAG_TITLE = ' Radio is in diagnostic mode — no RF reaches the antenna.'

const TX_REPORT_COLORS = { ok: '#3fb950', warn: '#d29922', bad: '#f85149' } as const

// The radio's report on the last transmission (TA): a dot and a few words,
// details and what to change on hover. Live while keyed in diagnostic mode.
function TxReportChip(props: { report: TxReport & { at: number; live: boolean }; drive: number | null }) {
  const a = () => assessTxReport(props.report, props.drive)
  const time = () => new Date(props.report.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const title = () => {
    const r = props.report
    const need = 255 >> Math.max(0, Math.min(8, props.drive ?? 2))
    return [
      `${props.report.live ? 'Live (keyed, diagnostic mode)' : `Last TX, ${time()}`}: ${a().summary}`,
      `Mic input peak: ${r.micPeak} of ~${TX_MIC_RAIL} (${a().micPct}% of the rail)`,
      `Envelope peak: ${r.envPeak} (full power needs ${need} at drive ${props.drive ?? '?'})`,
      `At full power: ${r.clipPct}% of the time · carrier gated off: ${r.gatedPct}%`,
      a().advice ?? 'Level is right: full power with headroom on the mic input.',
    ].join('\n')
  }
  return (
    <span
      title={title()}
      class="flex shrink-0 cursor-pointer items-center gap-1.5 rounded border border-[#30363d] px-2 py-1 font-mono text-[10px] text-[#c9d1d9]"
    >
      <span class={`h-2 w-2 rounded-full ${props.report.live ? 'animate-pulse' : ''}`} style={{ background: TX_REPORT_COLORS[a().level] }} />
      <span class="text-[#8b949e]">{props.report.live ? 'TX live' : 'Last TX'}</span>
      <span style={{ color: TX_REPORT_COLORS[a().level] }}>{a().summary}</span>
      <span class="text-[#8b949e]">· mic {a().micPct}%</span>
    </span>
  )
}

// Who may transmit through the bridge (bridgeTxControl.ts): this app or the
// bridge's own FT8 station. Clicking hands it to the other, after a confirm.
function TxControlChip(props: { owner: TxOwner }) {
  const [error, setError] = createSignal<string | null>(null)
  const toggle = async () => {
    const next: TxOwner = props.owner === 'bridge' ? 'client' : 'bridge'
    const what = next === 'client'
      ? 'Take TX control for this app? The bridge\'s own FT8 station then cannot transmit.'
      : 'Give TX control to the bridge\'s FT8 station? This app then cannot transmit through the bridge.'
    if (!confirm(what)) return
    const why = await bridgeTxControl.set(next)
    setError(why)
    if (why) setTimeout(() => setError(null), 15_000)
  }
  return (
    <div class="flex flex-col items-start gap-0.5 shrink-0">
      <button
        onClick={toggle}
        class={`px-2 py-1 rounded text-[11px] font-semibold border transition-colors ${props.owner === 'bridge'
          ? 'border-[#d29922] text-[#d29922] hover:bg-[#d2992222]'
          : 'border-[#3fb950] text-[#3fb950] hover:bg-[#3fb95022]'}`}
        title={props.owner === 'bridge'
          ? "TX control is with the bridge's FT8 station: PTT, TUNE and FT8 TX from this app are refused. Click to take it."
          : 'TX control is with this app: the bridge\'s FT8 station cannot transmit. Click to give it to the bridge.'}
      >
        TX: {props.owner === 'bridge' ? 'bridge' : 'this app'}
      </button>
      <Show when={error()}><span class="max-w-[16rem] text-[10px] text-[#f85149]">{error()}</span></Show>
    </div>
  )
}

function PTTButton(props: { ptt: boolean; onToggle: () => void; confirmAlarm?: boolean; diag?: boolean }) {
  return (
    <div class="flex flex-col items-center gap-1 shrink-0">
      <button
        onClick={props.onToggle}
        title={
          props.confirmAlarm
            ? 'RADIO DID NOT CONFIRM RX — it may still be transmitting. Bridge is retrying automatically.'
            : (props.ptt ? 'Transmitting — click to go back to RX' : 'Push to Talk — click to transmit') + (props.diag ? DIAG_TITLE : '')
        }
        class={`flex items-center justify-center gap-1.5 text-xs font-bold w-16 py-1.5 rounded-md transition-colors border
          ${props.confirmAlarm
            ? 'bg-[#f85149] border-[#f85149] text-white animate-pulse ring-2 ring-[#f85149] ring-offset-2 ring-offset-[#0d1117]'
            : props.ptt
              ? (props.diag ? 'bg-[#388bfd] border-[#388bfd] text-white' : 'bg-[#f85149] border-[#f85149] text-white')
              : props.diag
                ? 'bg-[#21262d] border-[#388bfd] text-[#388bfd] hover:text-[#58a6ff] hover:border-[#58a6ff]'
                : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
          }`}
      >
        <Show
          when={props.ptt || props.confirmAlarm}
          fallback={
            <>
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0" viewBox="0 0 20 20" fill="currentColor">
                <path fill-rule="evenodd" d="M7 4a3 3 0 016 0v4a3 3 0 11-6 0V4zm4 10.93A7.001 7.001 0 0017 8a1 1 0 10-2 0A5 5 0 015 8a1 1 0 00-2 0 7.001 7.001 0 006 6.93V17H6a1 1 0 100 2h8a1 1 0 100-2h-3v-2.07z" clip-rule="evenodd" />
              </svg>
              PTT
            </>
          }
        >
          {/* Transmitting (or unconfirmed-RX alarm) — pulsing dot replaces mic icon, label stays PTT */}
          <span class="w-2 h-2 rounded-full bg-white animate-pulse shrink-0" />
          PTT
        </Show>
      </button>
      <Show when={props.confirmAlarm}>
        <span class="text-[9px] font-bold text-[#f85149] whitespace-nowrap animate-pulse">⚠ TX NOT CONFIRMED OFF</span>
      </Show>
    </div>
  )
}

// ── TuneButton ────────────────────────────────────────────────────────────────
// One-click CW Tune (uSDX BLACK_BRICK, TU command): useRadioCAT.startTune()
// keys an unmodulated carrier for the antenna tuner, stopTune() undoes it.
// The amber "retune?" hint comes from cwTune.ts — display only, never keys.

const TUNE_HELP =
  'Tune — keys an unmodulated CW carrier on the dial frequency for the antenna tuner, at the uSDX\'s own power ' +
  `(the external PA stays unkeyed). Stops on its own after ${TUNE_MAX_MS / 1000} s, or click again to stop; the radio\'s TX time-out also ends it. ` +
  'Re-tune after a band change or a large VFO move (more than ±MHz×3.5 kHz) — the tuner\'s SWR match depends on frequency.'

function TuneButton(props: {
  tune: TuneState
  disabled: boolean
  suggestion: RetuneSuggestion
  lastTuneHz: number | null
  /** When the running tune stops on its own (ms epoch), for the countdown. */
  tuneEndsAt: number | null
  diag?: boolean
  onToggle: () => void
}) {
  const busy = () => props.tune === 'starting' || props.tune === 'stopping'
  // Countdown tick — runs only while keyed.
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (props.tune !== 'keyed') return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 200)
    onCleanup(() => clearInterval(id))
  })
  const secondsLeft = () => props.tune === 'keyed' ? tuneSecondsLeft(props.tuneEndsAt, now()) : null
  const hint = () => props.tune === 'idle' && props.suggestion.suggest && props.suggestion.reason !== 'never'
  const title = () => {
    if (props.tune === 'keyed') return (props.diag ? 'Tuning in diagnostic mode — no RF on air.' : 'Tuning — carrier on air.') + ' Click to stop.'
    if (busy()) return props.tune === 'starting' ? 'Starting tune…' : 'Stopping tune…'
    if (props.disabled) return 'Tune is unavailable while transmitting.'
    const last = props.lastTuneHz !== null ? ` Last tuned at ${(props.lastTuneHz / 1e6).toFixed(3)} MHz.` : ' Not tuned yet this session.'
    const why =
      props.suggestion.reason === 'band' ? ' The VFO is on another band since the last tune — re-tune suggested.'
      : props.suggestion.reason === 'drift' && props.suggestion.windowHz !== null
        ? ` The VFO moved more than ±${(props.suggestion.windowHz / 1000).toFixed(1)} kHz from the last tune — re-tune suggested.`
      : ''
    return TUNE_HELP + last + why + (props.diag ? DIAG_TITLE : '')
  }
  return (
    <div class="flex flex-col items-center gap-1 shrink-0">
      <button
        onClick={props.onToggle}
        disabled={props.disabled || busy()}
        title={title()}
        class={`flex items-center justify-center gap-1.5 text-xs font-bold w-16 py-1.5 rounded-md transition-colors border disabled:opacity-50
          ${props.tune === 'keyed'
            ? (props.diag ? 'bg-[#388bfd] border-[#388bfd] text-white animate-pulse' : 'bg-[#f85149] border-[#f85149] text-white animate-pulse')
            : busy()
              ? 'bg-[#21262d] border-[#d29922] text-[#d29922]'
              : props.diag
                ? 'bg-[#21262d] border-[#388bfd] text-[#388bfd] hover:text-[#58a6ff] hover:border-[#58a6ff]'
              : hint()
                ? 'bg-[#21262d] border-[#d29922] text-[#d29922] hover:text-[#e3b341]'
                : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
          }`}
      >
        TUNE<Show when={secondsLeft() !== null}> {secondsLeft()}</Show>
      </button>
      <Show when={hint()}>
        <span class="text-[9px] font-bold text-[#d29922] whitespace-nowrap">↻ retune?</span>
      </Show>
    </div>
  )
}

// Corrects the one mistake that's easy to make typing/pasting into the
// CAT Bridge Address field: an http(s):// URL instead of ws(s)://. Both
// useRadioCAT.ts's `new WebSocket(url)` and useAudioBridge.ts's own scheme
// check (bridgeAudioWsUrl()) require a real ws:/wss: URL — the input field
// itself never validated this, so a wrong scheme saved silently and the
// symptom only showed up later as a confusing, unrelated-looking failure:
// CAT itself could still connect (some browsers tolerate the wrong scheme
// there), while bridge audio failed outright with "could not derive
// /audio URL", with no obvious link back to this field.
//
// The /cat path is filled in too: a bare host ("192.168.0.13",
// "usdx-bridge.local:80"), http(s)://host or ws://host all become
// ws(s)://host/cat. An explicit other path is left alone.

// Only ws://... or wss://... is ever valid here — anything else (a bare
// hostname with no scheme, a typo'd scheme, etc.) would silently break
// bridge audio exactly like the http(s) mistake above did, just without a
// matching auto-correct rule. Empty is allowed through without a warning:
// the field is optional (CAT can run over Web Serial instead), and an
// empty CAT_CONFIG_STORAGE_KEY on first load shouldn't greet the operator
// with an error before they've typed anything.
function isValidBridgeWsUrl(value: string): boolean {
  if (value === '') return true
  return value.startsWith('ws://') || value.startsWith('wss://')
}

// ── SettingsPanel ─────────────────────────────────────────────────────────────

function SettingsPanel(props: {
  config: CATConnectionConfig & { presetIdx: number }
  onConfigChange: (c: CATConnectionConfig & { presetIdx: number }) => void
  onConnect: () => void
}) {
  const preset = () => RADIO_PRESETS[props.config.presetIdx]
  // Probe: reach the setup without connecting the app. Over a bridge: its
  // capabilities, routing and features, plus the radio behind it through the
  // CAT socket. Over USB serial: the radio itself, on the port picked here
  // (left granted, so Connect reuses it).
  const [probe, setProbe] = createSignal<{ busy: boolean; result?: ProbeResult }>({ busy: false })
  async function runProbe() {
    setProbe({ busy: true })
    if (props.config.transport === 'websocket') {
      const catUrl = bridgeCatUrl(props.config.wsUrl)
      if (!catUrl) { setProbe({ busy: false }); return }
      const base = catUrl.replace(/^ws/, 'http').replace(/^(https?:\/\/[^/]+).*$/, '$1')
      const timeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 5000))])
      const [desc, info, radio] = await Promise.all([
        timeout(fetchBridgeDescription(base)),
        timeout(fetch(`${base}/info`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ features?: string[] } | null>),
        probeRadioOverWebSocket(catUrl),
      ])
      setProbe({
        busy: false,
        result: desc
          ? { target: normalizeBridgeAddress(props.config.wsUrl ?? ''), bridge: { ...desc, features: info?.features ?? [], catOk: radio !== null }, radio }
          : { target: normalizeBridgeAddress(props.config.wsUrl ?? ''), error: `No answer from ${base} — check the address and that the bridge is on this network.`, radio },
      })
      return
    }
    // USB serial
    const serial = (navigator as Navigator & { serial?: { requestPort(): Promise<SerialPort> } }).serial
    if (!serial) { setProbe({ busy: false, result: { target: 'USB serial', error: 'This browser has no Web Serial (use Chrome, Edge or Opera).' } }); return }
    let port: SerialPort
    try { port = await serial.requestPort() } catch { setProbe({ busy: false }); return }
    try {
      const radio = await probeRadioOverSerial(port, props.config)
      preselectSerialPort(port)
      setProbe({ busy: false, result: { target: `USB serial at ${props.config.baudRate} baud`, radio } })
    } catch (err) {
      setProbe({ busy: false, result: { target: 'USB serial', error: `Could not open the port: ${err instanceof Error ? err.message : String(err)}` } })
    }
  }

  const isWebSocket = () => props.config.transport === 'websocket'

  const applyPreset = (idx: number) => {
    const p = RADIO_PRESETS[idx]
    props.onConfigChange({ ...props.config, presetIdx: idx, baudRate: p.baudRate, dataBits: p.dataBits, stopBits: p.stopBits, parity: p.parity, rigProfile: p.rigProfile })
  }

  return (
    <div class="mt-2 bg-[#161b22] border border-[#30363d] rounded-lg p-4 flex flex-col gap-4">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="sm:col-span-2 flex flex-col gap-1.5">
          <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Connection</label>
          <div class="flex gap-1.5">
            <button
              type="button"
              onClick={() => props.onConfigChange({ ...props.config, transport: 'serial' })}
              class={`flex-1 text-xs font-semibold px-3 py-1.5 rounded-md border transition-colors
                ${!isWebSocket()
                  ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
                  : 'bg-[#0d1117] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                }`}
            >
              USB / Serial cable
            </button>
            <button
              type="button"
              onClick={() => props.onConfigChange({ ...props.config, transport: 'websocket' })}
              class={`flex-1 text-xs font-semibold px-3 py-1.5 rounded-md border transition-colors
                ${isWebSocket()
                  ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
                  : 'bg-[#0d1117] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                }`}
            >
              Wi-Fi CAT bridge
            </button>
          </div>
        </div>

        <div class="sm:col-span-2 flex flex-col gap-1.5">
          <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Radio Model</label>
          <select
            value={props.config.presetIdx}
            onChange={(e) => applyPreset(Number(e.currentTarget.value))}
            class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd]"
          >
            <For each={RADIO_PRESETS}>
              {(p, i) => <option value={i()}>{p.label}</option>}
            </For>
          </select>
          <Show when={preset().notes}>
            <p class="text-[10px] text-[#8b949e]">{preset().notes}</p>
          </Show>
        </div>

        <Show
          when={isWebSocket()}
          fallback={
            <>
              <div class="flex flex-col gap-1.5">
                <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Baud Rate</label>
                <select
                  value={props.config.baudRate}
                  onChange={(e) => props.onConfigChange({ ...props.config, baudRate: Number(e.currentTarget.value) })}
                  class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd]"
                >
                  <For each={BAUD_RATES}>{(b) => <option value={b}>{b}</option>}</For>
                </select>
              </div>

              <div class="flex flex-col gap-1.5">
                <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Data Bits</label>
                <select
                  value={props.config.dataBits}
                  onChange={(e) => props.onConfigChange({ ...props.config, dataBits: Number(e.currentTarget.value) })}
                  class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd]"
                >
                  <For each={[7, 8]}>{(n) => <option value={n}>{n}</option>}</For>
                </select>
              </div>

              <div class="flex flex-col gap-1.5">
                <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Stop Bits</label>
                <select
                  value={props.config.stopBits}
                  onChange={(e) => props.onConfigChange({ ...props.config, stopBits: Number(e.currentTarget.value) })}
                  class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd]"
                >
                  <For each={[1, 2]}>{(n) => <option value={n}>{n}</option>}</For>
                </select>
              </div>

              <div class="flex flex-col gap-1.5">
                <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Parity</label>
                <select
                  value={props.config.parity}
                  onChange={(e) => props.onConfigChange({ ...props.config, parity: e.currentTarget.value as 'none' | 'even' | 'odd' })}
                  class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd]"
                >
                  <For each={['none', 'even', 'odd'] as const}>
                    {(p) => <option value={p}>{p.charAt(0).toUpperCase() + p.slice(1)}</option>}
                  </For>
                </select>
              </div>
            </>
          }
        >
          <div class="sm:col-span-2 flex flex-col gap-1.5">
            <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">CAT Bridge Address</label>
            <input
              type="text"
              value={props.config.wsUrl ?? ''}
              onChange={(e) => props.onConfigChange({ ...props.config, wsUrl: normalizeBridgeAddress(e.currentTarget.value) })}
              placeholder="usdx-bridge.local or 192.168.0.13"
              class={`bg-[#0d1117] border text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none font-mono
                ${isValidBridgeWsUrl(props.config.wsUrl ?? '') ? 'border-[#30363d] focus:border-[#388bfd]' : 'border-[#f85149] focus:border-[#f85149]'}`}
            />
            <Show
              when={isValidBridgeWsUrl(props.config.wsUrl ?? '')}
              fallback={
                <p class="text-[10px] text-[#f85149]">
                  Must start with <code class="font-mono">ws://</code> or <code class="font-mono">wss://</code> —
                  a bridge address using <code class="font-mono">http(s)://</code> or missing a scheme will
                  connect CAT but silently fail to bridge audio.
                </p>
              }
            >
              <p class="text-[10px] text-[#8b949e]">
                The bridge's address: its mDNS name (e.g.{' '}
                <code class="text-[#79c0ff]">usdx-bridge.local</code>) or IP address;{' '}
                <code class="font-mono">ws://</code> is filled in.
              </p>
            </Show>
          </div>
        </Show>

        <div class="flex flex-col gap-1.5">
          <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Cmd Timeout (ms)</label>
          <NumberField
            min={50} max={5000}
            value={props.config.timeoutMs}
            onCommit={(n) => props.onConfigChange({ ...props.config, timeoutMs: n })}
            class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd] font-mono"
          />
        </div>

        <div class="flex flex-col gap-1.5">
          <label class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e]">Query Interval (ms)</label>
          <NumberField
            min={200} max={10000}
            value={props.config.pollIntervalMs}
            onCommit={(n) => props.onConfigChange({ ...props.config, pollIntervalMs: n })}
            class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd] font-mono"
          />
        </div>

        <div class="flex items-center gap-2">
          <input
            type="checkbox"
            id="cat-debug"
            checked={props.config.debug}
            onChange={(e) => props.onConfigChange({ ...props.config, debug: e.currentTarget.checked })}
            class="accent-[#388bfd]"
          />
          <label for="cat-debug" class="text-[10px] font-semibold uppercase tracking-widest text-[#8b949e] cursor-pointer select-none">
            Debug logging (browser console)
          </label>
        </div>
      </div>

      <Show
        when={isWebSocket()}
        fallback={
          <p class="text-[10px] text-[#484f58] border-t border-[#21262d] pt-3">
            <span class="text-[#8b949e] font-semibold">Linux / macOS:</span>{' '}
            ensure your user is in the <code class="text-[#79c0ff]">dialout</code> group:{' '}
            <code class="text-[#c9d1d9]">sudo usermod -a -G dialout $USER</code> then log out and back in.
            The browser will present a port picker (<code class="text-[#79c0ff]">/dev/ttyUSB*</code> or{' '}
            <code class="text-[#79c0ff]">/dev/ttyACM*</code>) when you click Connect.
          </p>
        }
      >
        <p class="text-[10px] text-[#484f58] border-t border-[#21262d] pt-3">
          Connects through the ESP32 CAT bridge over Wi-Fi instead of a USB cable — the radio's baud
          rate is fixed on the bridge itself (set via its own firmware config) and isn't controlled from here.
        </p>
      </Show>

      <div class="flex flex-col gap-2">
        <button
          type="button"
          onClick={() => void runProbe()}
          disabled={probe().busy || (props.config.transport === 'websocket' && !(props.config.wsUrl ?? '').trim())}
          class="self-start rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-xs font-semibold text-[#c9d1d9] hover:bg-[#30363d] disabled:opacity-40"
          title={props.config.transport === 'websocket'
            ? 'Test the bridge and the radio behind it, and read what they can do, without connecting'
            : 'Pick the USB port and ask the radio what it is and what it supports, without connecting'}
        >
          {probe().busy ? 'Probing…' : 'Probe'}
        </button>
        <Show when={probe().result}>{(res) => <ProbeCard result={res()} />}</Show>
      </div>

      <button
        onClick={props.onConnect}
        class="self-start flex items-center gap-2 bg-[#238636] hover:bg-[#2ea043] text-white text-xs font-semibold px-4 py-2 rounded-md transition-colors"
      >
        <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M12.586 4.586a2 2 0 112.828 2.828l-3 3a2 2 0 01-2.828 0 1 1 0 00-1.414 1.414 4 4 0 005.656 0l3-3a4 4 0 00-5.656-5.656l-1.5 1.5a1 1 0 101.414 1.414l1.5-1.5zm-5 5a2 2 0 012.828 0 1 1 0 101.414-1.414 4 4 0 00-5.656 0l-3 3a4 4 0 105.656 5.656l1.5-1.5a1 1 0 10-1.414-1.414l-1.5 1.5a2 2 0 11-2.828-2.828l3-3z" clip-rule="evenodd" />
        </svg>
        Connect Radio
      </button>
    </div>
  )
}

// ── NumberStepper ─────────────────────────────────────────────────────────────
// Labeled -/+ stepper for small bounded ranges (volume, attenuators, noise reduction).
// `valueLabels[n - min]`, when provided, is shown instead of the raw index —
// used for the analog attenuator, whose firmware steps map to fixed dB presets,
// not a linear scale.

function NumberStepper(props: {
  label: string
  value: number | null
  min: number
  max: number
  valueLabels?: string[]
  onChange: (n: number) => void
  // True while this control genuinely doesn't apply right now (e.g. an
  // I/Q-mode-only setting while the bridge is in Audio mode, or vice
  // versa) — actually disables both buttons rather than only dimming
  // them via a wrapping div's opacity class, so a setting that can't
  // take effect can't be fiddled with either. Distinct from
  // `value === null` (unfetched/unsupported), which already disables via
  // its own check below regardless of this prop.
  disabled?: boolean
}) {
  const v = () => props.value ?? props.min
  const step = (delta: number) => props.onChange(Math.max(props.min, Math.min(props.max, v() + delta)))
  const display = () => props.value === null ? '—' : (props.valueLabels?.[props.value - props.min] ?? String(props.value))
  return (
    <div class="flex items-center gap-1.5" title={props.label}>
      <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">{props.label}</span>
      <button
        onClick={() => step(-1)}
        disabled={props.disabled || props.value === null || v() <= props.min}
        class="w-5 h-5 flex items-center justify-center text-xs rounded bg-[#21262d] border border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e] disabled:opacity-30 disabled:hover:border-[#30363d]"
      >
        −
      </button>
      <span class="text-xs font-mono tabular-nums w-12 text-center text-[#c9d1d9]">{display()}</span>
      <button
        onClick={() => step(1)}
        disabled={props.disabled || props.value === null || v() >= props.max}
        class="w-5 h-5 flex items-center justify-center text-xs rounded bg-[#21262d] border border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e] disabled:opacity-30 disabled:hover:border-[#30363d]"
      >
        +
      </button>
    </div>
  )
}

// Analog attenuator firmware preset steps — from `att_label[]` in usdxBLACKBRICK.ino
// (param enum ATT, EEPROM 0x1A). Not linear — each index is a fixed dB pad.
const ANALOG_ATTENUATOR_DB_LABELS = ['0dB', '-13dB', '-20dB', '-33dB', '-40dB', '-53dB', '-60dB', '-73dB']

// Digital attenuator (A2, EEPROM 0x1B) is a raw bit-shift on the audio sample
// (`ac2 >>= att2` in usdxBLACKBRICK.ino) — each step halves the amplitude,
// i.e. exactly -6.02dB/step, linear across the full 0..16 range.
const DIGITAL_ATTENUATOR_DB_LABELS = [
  '0dB', '-6dB', '-12dB', '-18dB', '-24dB', '-30dB', '-36dB', '-42dB',
  '-48dB', '-54dB', '-60dB', '-66dB', '-72dB', '-78dB', '-84dB', '-90dB', '-96dB',
]

// Filter bandwidth labels — mirrors filt_label[] in firmware for F_MCU > 16MHz builds
// (this rig runs at 20MHz), param enum FILTER, EEPROM 0x13.
const FILTER_LABELS = ['Full', '3kHz', '2.4kHz', '1.8kHz', '500Hz', '200Hz', '100Hz', '50Hz']

// AGC firmware behavior note: since the 2026-07-06 firmware the radio has a single
// AGC algorithm (M0PUB fast-attack/slow-decay, ~60dB range) as a plain OFF/ON toggle —
// the old FAST_AGC Fast/Slow tri-state is gone and AG0 SET rejects values above 1.
// The AGC target level is a separate 1..14 setting (AL command, default 4): output
// peaks are held between level*256 and level*384, so higher = louder before clamping.
const AGC_ON = 1
const AGC_OFF = 0
const AGC_LEVEL_MIN = 1
const AGC_LEVEL_MAX = 14

// ── SMeterDisplay ─────────────────────────────────────────────────────────────
// Read-only dBm readout — no +/- controls, since there is no SM SET command.
// The radio's own CAT `SM;` reading is measured across uSDX's entire analog
// RX chain — it does NOT reflect whatever narrow slice of the wideband I/Q
// spectrum this app is actually tuned to, so it's misleading while in I/Q
// mode (see useIQBridge.ts's `iqSignalDbfs` field comment). Below, an
// operator can tell the two apart: this stays the radio's own reading, and
// a separate IQSignalMeterDisplay (rendered alongside, only in I/Q mode)
// shows the passband-specific one instead.

function SMeterDisplay(props: { dbm: number | null }) {
  return (
    <div class="flex items-center gap-1.5" title="S-Meter (signal strength) — radio's own reading, across its full RX passband, not specific to the tuned I/Q passband">
      <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">S-Meter</span>
      <span class="text-xs font-mono tabular-nums w-20 whitespace-nowrap text-center text-[#79c0ff] bg-[#0d1117] border border-[#30363d] rounded px-1.5 py-0.5">
        {props.dbm === null ? '—' : `${props.dbm} dBm`}
      </span>
    </div>
  )
}

// dBFS-to-S-unit convention: S9 pinned at -30dBFS (a strong, near-full-scale
// demodulated tone through a normally-configured RX chain), 6dB/S-unit
// below S9 and 10dB/10dB above — same shape as the firmware's own dBm-to-S
// mapping (see usdxBLACKBRICK.ino's smeter()), just re-anchored to this
// app's dBFS scale since there's no meaningful dBm reference for a
// software-normalized I/Q stream.
const IQ_S9_DBFS = -30
function dbfsToSUnitLabel(dbfs: number): string {
  if (dbfs >= IQ_S9_DBFS) return `S9+${Math.round(dbfs - IQ_S9_DBFS)}`
  const s = Math.max(0, Math.round(9 - (IQ_S9_DBFS - dbfs) / 6))
  return `S${s}`
}

// Signal strength measured from the ACTUAL tuned I/Q passband (pre-AGC,
// post band-limiting demodulation) — see useIQBridge.ts's `iqSignalDbfs`
// field comment for why this exists alongside (not replacing) the radio's
// own CAT S-meter.
function IQSignalMeterDisplay(props: { dbfs: number | null }) {
  return (
    <div class="flex items-center gap-1.5" title="Signal strength measured from the I/Q passband actually tuned here — unlike the radio's own S-Meter, this reflects only the selected signal, not the whole RX band">
      <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">I/Q Signal</span>
      <span class="text-xs font-mono tabular-nums w-32 whitespace-nowrap text-center text-[#79c0ff] bg-[#0d1117] border border-[#30363d] rounded px-1.5 py-0.5">
        {props.dbfs === null ? '—' : `${dbfsToSUnitLabel(props.dbfs)} ${Math.round(props.dbfs)}dB`}
      </span>
    </div>
  )
}

// ── BacklightToggle ───────────────────────────────────────────────────────────
// Icon-only LCD backlight switch (BL command). Lit = amber bulb, off = gray.

function BacklightToggle(props: { backlight: number | null; onToggle: (n: number) => void }) {
  const on = () => props.backlight === 1
  return (
    <button
      onClick={() => props.onToggle(on() ? 0 : 1)}
      disabled={props.backlight === null}
      title={props.backlight === null ? 'LCD backlight (state unknown)' : `LCD backlight ${on() ? 'on — click to switch off' : 'off — click to switch on'}`}
      class={`w-7 h-7 flex items-center justify-center rounded border transition-colors disabled:opacity-30
        ${on()
          ? 'bg-[#3a2d12] border-[#d29922] text-[#e3b341]'
          : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
        }`}
    >
      {/* light-bulb icon (heroicons v1 solid) */}
      <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
        <path d="M11 3a1 1 0 10-2 0v1a1 1 0 102 0V3zM15.657 5.757a1 1 0 00-1.414-1.414l-.707.707a1 1 0 001.414 1.414l.707-.707zM18 10a1 1 0 01-1 1h-1a1 1 0 110-2h1a1 1 0 011 1zM5.05 6.464A1 1 0 106.464 5.05l-.707-.707a1 1 0 00-1.414 1.414l.707.707zM5 10a1 1 0 01-1 1H3a1 1 0 110-2h1a1 1 0 011 1zM8 16v-1h4v1a2 2 0 11-4 0zM12 14c.015-.34.208-.646.477-.859a4 4 0 10-4.954 0c.27.213.462.519.476.859h4.002z" />
      </svg>
    </button>
  )
}

// ── RestartRadioButton ────────────────────────────────────────────────────────
// Soft-restarts the radio over CAT (SR; → watchdog reset, like a power cycle).
// Single click, no confirm — a restart is harmless (settings survive), the
// radio is just off the wire for a few seconds.

function RestartRadioButton(props: { onReset: () => void }) {
  return (
    <button
      onClick={props.onReset}
      title="Restart radio (soft power cycle) — drops off CAT for a few seconds"
      class="w-7 h-7 flex items-center justify-center rounded border transition-colors bg-[#da3633] border-[#da3633] text-white hover:bg-[#f85149] hover:border-[#f85149]"
    >
      {/* refresh/restart icon (heroicons v1 solid) */}
      <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 shrink-0" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z" clip-rule="evenodd" />
      </svg>
    </button>
  )
}

// ── FactoryResetButton ────────────────────────────────────────────────────────
// SR2; — wipes ALL stored settings (band memories, ref-freq calibration) and
// reboots. Destructive, so unlike the restart button this keeps a two-step
// confirm: first click arms ("Wipe everything?"), auto-disarms after 4s.

function FactoryResetButton(props: { onConfirm: () => void }) {
  const [armed, setArmed] = createSignal(false)

  createEffect(() => {
    if (!armed()) return
    const t = setTimeout(() => setArmed(false), 4000)
    onCleanup(() => clearTimeout(t))
  })

  return (
    <button
      onClick={() => { if (!armed()) { setArmed(true); return } setArmed(false); props.onConfirm() }}
      title={armed()
        ? 'Click again to confirm — wipes ALL stored settings and reboots'
        : 'Factory reset — restores the defaults shown here, wiping band memories and calibration'}
      class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap
        ${armed()
          ? 'bg-[#da3633] border-[#f85149] text-white'
          : 'bg-[#21262d] border-[#f85149] text-[#f85149] hover:bg-[#da3633] hover:text-white'
        }`}
    >
      {armed() ? 'Wipe everything?' : 'Factory Reset'}
    </button>
  )
}

// ── BlackBrickControls ────────────────────────────────────────────────────────
// uSDX BLACK_BRICK 4.01a custom extension controls: volume, attenuators, noise
// reduction, AGC, filter, TX drive, backlight. Wraps onto its own row below the
// main toolbar. S-Meter is shown separately in the main toolbar since it's a
// read-only reading, not a control. PA bias and TX timeout live in the
// advanced-settings panel (PABiasPanel) behind the wrench button.

function BlackBrickControls(props: {
  volume: number | null
  att1: number | null
  att2: number | null
  nr: number | null
  agc: number | null
  agcLevel: number | null
  filter: number | null
  drive: number | null
  backlight: number | null
  firmwareVersion: string | null
  paOpen: boolean
  // True while the bridge is in I/Q mode — decoders read the raw
  // pre-demodulation signal directly in that mode, so the radio's own
  // receiver-chain settings below (volume/filter/NR/AGC/attenuators) have
  // no effect on what gets decoded, even though every one of them still
  // genuinely changes the radio's hardware over CAT and stays in effect
  // if the operator switches back to Audio mode or listens on the radio
  // itself. Greyed out (not disabled) to make that distinction visible
  // without blocking a real, still-applied change.
  iqModeActive: boolean
  // ES8388 MIC preamp (PGA) gain, in dB — I/Q mode's counterpart to Volume
  // above (see micGainDb's own comment on the panel below for the full
  // reasoning). null while unfetched/unsupported — same "hidden until we
  // actually have a value" convention as firmwareVersion.
  micGainDb: number | null
  // I/Q mode's own AGC — useIQBridge.ts's AGC class, the counterpart to
  // the radio's own Auto Gain Control button+level above. Shown in its
  // OWN row below (see the basis-full div at the end of this component)
  // rather than interleaved with the radio's controls, alongside the
  // relocated MIC Preamp — both are I/Q-mode-specific settings that only
  // make sense grouped together, near the audio-mode settings that do
  // the analogous job. null iqAgcLevel means "unknown yet" (mirrors
  // micGainDb's own null convention); iqAgcEnabled false + a remembered
  // level otherwise.
  iqAgcEnabled: boolean
  iqAgcLevel: number
  onVolume: (n: number) => void
  onAtt1: (n: number) => void
  onAtt2: (n: number) => void
  onNR: (n: number) => void
  onAGC: (n: number) => void
  onAgcLevel: (n: number) => void
  onFilter: (n: number) => void
  onDrive: (n: number) => void
  onBacklight: (n: number) => void
  onMicGain: (db: number) => void
  onIqAgc: (enabled: boolean, level: number) => void
  onTogglePA: () => void
  onReset: () => void
}) {
  const agcOn = () => props.agc === AGC_ON
  // Dims (not disables) a control that has no effect on I/Q-mode
  // decoding — see iqModeActive's own comment.
  const noEffectInIQMode = () => (props.iqModeActive ? 'opacity-40' : '')
  const noEffectTitle = (label: string) =>
    props.iqModeActive ? `${label} — no effect on I/Q-mode decoding (still applies to the radio itself)` : undefined
  // Mirror of the above for the PGA control, which is I/Q mode's own gain
  // stage — greyed out in Audio mode instead, where the radio's own
  // Volume/AG chain is what actually matters. The two are mutually
  // exclusive by input mode, never both live at once, which is why PGA is
  // placed right next to Volume rather than off in some separate section.
  const noEffectInAudioMode = () => (props.iqModeActive ? '' : 'opacity-40')
  const noEffectInAudioTitle = (label: string) =>
    props.iqModeActive ? undefined : `${label} — no effect in Audio mode (still applies to the ADC itself, takes effect once I/Q mode is selected)`
  return (
    <div class="basis-full flex items-center gap-3 flex-wrap pt-2 mt-1 border-t border-[#21262d]">
      <div class={noEffectInIQMode()} title={noEffectTitle('Volume')}>
        <NumberStepper label="Volume" value={props.volume} min={-1} max={16} onChange={props.onVolume} disabled={props.iqModeActive} />
      </div>
      <div class={noEffectInIQMode()} title={noEffectTitle('Analog Attenuator')}>
        <NumberStepper label="Analog Attenuator" value={props.att1} min={0} max={7} valueLabels={ANALOG_ATTENUATOR_DB_LABELS} onChange={props.onAtt1} disabled={props.iqModeActive} />
      </div>
      <div class={noEffectInIQMode()} title={noEffectTitle('Digital Attenuator')}>
        <NumberStepper label="Digital Attenuator" value={props.att2} min={0} max={16} valueLabels={DIGITAL_ATTENUATOR_DB_LABELS} onChange={props.onAtt2} disabled={props.iqModeActive} />
      </div>
      <div class={noEffectInIQMode()} title={noEffectTitle('Noise Reduction')}>
        <NumberStepper label="Noise Reduction" value={props.nr} min={0} max={8} onChange={props.onNR} disabled={props.iqModeActive} />
      </div>
      <div class={noEffectInIQMode()} title={noEffectTitle('Filter Bandwidth')}>
        <NumberStepper label="Filter Bandwidth" value={props.filter} min={0} max={7} valueLabels={FILTER_LABELS} onChange={props.onFilter} disabled={props.iqModeActive} />
      </div>
      <NumberStepper label="TX Driver" value={props.drive} min={0} max={8} onChange={props.onDrive} />

      <div class={`flex items-center gap-1.5 ${noEffectInIQMode()}`} title={noEffectTitle('Auto Gain Control')}>
        <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">Auto Gain Control</span>
        <button
          onClick={() => props.onAGC(agcOn() ? AGC_OFF : AGC_ON)}
          disabled={props.agc === null || props.iqModeActive}
          class={`text-[10px] font-semibold px-2 py-1 rounded transition-colors border disabled:opacity-30
            ${agcOn()
              ? 'bg-[#238636] border-[#238636] text-white'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
            }`}
        >
          {props.agc === null ? '—' : agcOn() ? 'ON' : 'OFF'}
        </button>
      </div>

      {/* AGC target level (AL command) — only meaningful while AGC is on */}
      <Show when={agcOn()}>
        <div class={noEffectInIQMode()} title={noEffectTitle('AGC Level')}>
          <NumberStepper label="AGC Level" value={props.agcLevel} min={AGC_LEVEL_MIN} max={AGC_LEVEL_MAX} onChange={props.onAgcLevel} disabled={props.iqModeActive} />
        </div>
      </Show>

      <BacklightToggle backlight={props.backlight} onToggle={props.onBacklight} />

      <Show when={props.firmwareVersion}>
        <span class="text-[10px] text-[#8b949e] whitespace-nowrap" title="Firmware version reported by the radio (FV command)">
          FW {props.firmwareVersion}
        </span>
      </Show>

      <div class="ml-auto flex items-center gap-1.5">
        <RestartRadioButton onReset={props.onReset} />

        {/* Advanced settings — tucked away, opens the on-demand panel */}
        <button
          onClick={props.onTogglePA}
          title="Advanced settings"
          class={`w-7 h-7 flex items-center justify-center rounded border transition-colors
            ${props.paOpen
              ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
            }`}
        >
          {/* wrench icon (heroicons v1 solid, adjustments) */}
          <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
            <path d="M5 4a1 1 0 00-2 0v7.268a2 2 0 000 3.464V16a1 1 0 102 0v-1.268a2 2 0 000-3.464V4zM11 4a1 1 0 10-2 0v1.268a2 2 0 000 3.464V16a1 1 0 102 0V8.732a2 2 0 000-3.464V4zM16 3a1 1 0 011 1v7.268a2 2 0 010 3.464V16a1 1 0 11-2 0v-1.268a2 2 0 010-3.464V4a1 1 0 011-1z" />
          </svg>
        </button>
      </div>

      {/* Third row — I/Q-mode-specific settings, grouped here (near the
          audio-mode controls above that do the analogous job) rather than
          buried in the Bridge status sub-panel, so an operator switching
          between Audio and I/Q mode finds "how loud" (Volume/PGA) and
          "how leveled" (radio AGC/I/Q AGC) in the same place either way. */}
      <div class="basis-full flex items-center gap-3 flex-wrap pt-2 mt-1 border-t border-[#21262d]">
        <Show when={props.micGainDb !== null}>
          <div class={noEffectInAudioMode()} title={noEffectInAudioTitle('MIC Preamp (PGA)')}>
            <NumberStepper label="MIC Preamp (PGA)" value={Math.round((props.micGainDb ?? 0) / 3)} min={0} max={11}
              valueLabels={Array.from({ length: 12 }, (_, i) => `${i * 3}dB`)}
              onChange={(step) => props.onMicGain(step * 3)}
              disabled={!props.iqModeActive} />
          </div>
        </Show>
        <div class={noEffectInAudioMode()} title={noEffectInAudioTitle('AGC Level (I/Q)')}>
          {/* Unified enable+level control — 0 means "off" (calls onIqAgc
              with enabled=false) rather than a separate ON/OFF button
              like the radio's own AGC above: useIQBridge.ts's AGC class
              only has a real [1,14] level range (matching the firmware
              exactly, see AGC_LEVEL_MIN/MAX there), so 0 here is a
              UI-only sentinel, never passed through to setAGCLevel(). */}
          <NumberStepper
            label="AGC Level (I/Q)"
            value={props.iqAgcEnabled ? props.iqAgcLevel : 0}
            min={0}
            max={AGC_LEVEL_MAX}
            valueLabels={['OFF', ...Array.from({ length: AGC_LEVEL_MAX }, (_, i) => String(i + 1))]}
            onChange={(n) => props.onIqAgc(n > 0, n > 0 ? n : props.iqAgcLevel)}
            disabled={!props.iqModeActive}
          />
        </div>
      </div>
    </div>
  )
}

// ── PABiasPanel ───────────────────────────────────────────────────────────────
// On-demand advanced settings: PA bias endpoints editor (PM = idle bias,
// PX = full-drive PWM), the TX time-out guard, and the factory-reset control.
// Deliberately NOT part of the poll loop: PA bias and the factory-default
// values, and TX timeout, are read once when the panel opens (so the user
// sees the radio's current numbers before touching anything) and written
// only on commit — none of this is part of the poll loop, to save the radio
// cycles on options that only matter while this panel is visible. Plain
// bounded number inputs, no sliders.

function PABiasPanel(props: {
  getPABias: () => Promise<PABias | null>
  setPABias: (which: 'min' | 'max', n: number) => Promise<number | null>
  getFactoryDefaults: () => Promise<FactoryDefaults | null>
  onFactoryReset: () => void
  onOpenCalibration: () => void
  getTxTimeout: () => Promise<number | null>
  setTxTimeout: (n: number) => Promise<number | null>
}) {
  const [bias, setBias] = createSignal<PABias | null>(null)
  const [defaults, setDefaults] = createSignal<FactoryDefaults | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [minDraft, setMinDraft] = createSignal('')
  const [maxDraft, setMaxDraft] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [txTimeout, setTxTimeoutState] = createSignal<number | null>(null)
  const [ttBusy, setTtBusy] = createSignal(false)
  // Guards against overlapping load() runs: the effect below re-fires whenever
  // its callback deps get a new identity (they're recreated on parent
  // re-renders), which was queuing duplicate PM/PX/FD/TT queries — the CAT
  // queue's own dedup then resolved the second copy of each with a sentinel
  // ('__dedup__') instead of the real reply, and whichever run's state update
  // landed last could stomp a good reading with that garbage. Only the latest
  // call is allowed to commit its results.
  let loadSeq = 0

  const load = async () => {
    const seq = ++loadSeq
    setBias(null); setDefaults(null); setFailed(false); setTxTimeoutState(null)
    const [b, d, tt] = await Promise.all([props.getPABias(), props.getFactoryDefaults(), props.getTxTimeout()])
    if (seq !== loadSeq) return // a newer load() superseded this one
    if (b) {
      setBias(b)
      setMinDraft(String(b.min))
      setMaxDraft(String(b.max))
    } else {
      setFailed(true)
    }
    setDefaults(d)
    setTxTimeoutState(tt)
  }

  // query once on open (mount) — mirrors the original's useEffect(() => { load() }, [load])
  load()

  const commitTxTimeout = async (n: number) => {
    if (ttBusy()) return
    setTtBusy(true)
    const confirmed = await props.setTxTimeout(n)
    setTtBusy(false)
    // Trust the radio's echo (it returns the old value if the SET was rejected)
    setTxTimeoutState((prev) => confirmed ?? prev)
  }

  const commit = async (which: 'min' | 'max') => {
    const b = bias()
    if (!b || busy()) return
    const raw = which === 'min' ? minDraft() : maxDraft()
    const n = parseInt(raw, 10)
    // Clamp to what the firmware will accept: min ∈ [0, max-1], max ∈ [min+1, 255]
    const clamped = isNaN(n)
      ? (which === 'min' ? b.min : b.max)
      : which === 'min'
        ? Math.max(0, Math.min(b.max - 1, n))
        : Math.max(b.min + 1, Math.min(255, n))
    if (clamped === (which === 'min' ? b.min : b.max)) {
      // No effective change — just normalize the draft back
      ;(which === 'min' ? setMinDraft : setMaxDraft)(String(which === 'min' ? b.min : b.max))
      return
    }
    setBusy(true)
    const confirmed = await props.setPABias(which, clamped)
    setBusy(false)
    // Trust the radio's echo (it returns the old value if the SET was rejected)
    const effective = confirmed ?? (which === 'min' ? b.min : b.max)
    setBias((prev) => prev ? { ...prev, [which]: effective } : prev)
    ;(which === 'min' ? setMinDraft : setMaxDraft)(String(effective))
  }

  const inputCls = 'w-16 bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd] font-mono disabled:opacity-40'
  const keyHandler = (which: 'min' | 'max'): JSX.EventHandler<HTMLInputElement, KeyboardEvent> => (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(which) }
    if (e.key === 'Escape') { setMinDraft(String(bias()?.min ?? '')); setMaxDraft(String(bias()?.max ?? '')) }
  }

  // Human-readable one-liner of what a factory reset would restore, built from
  // the radio's own FD; reply (never hardcoded).
  const defaultsSummary = () => {
    const defs = defaults()
    return defs === null ? null : [
      `Volume ${defs.volume}`,
      `Mode ${defs.mode ?? '?'}`,
      `AGC ${defs.agc === 1 ? 'On' : 'Off'}`,
      `Filter ${FILTER_LABELS[defs.filter] ?? defs.filter}`,
      `ATT ${ANALOG_ATTENUATOR_DB_LABELS[defs.att1] ?? defs.att1}/${DIGITAL_ATTENUATOR_DB_LABELS[defs.att2] ?? defs.att2}`,
      `NR ${defs.nr}`,
      `Drive ${defs.drive}`,
      `Backlight ${defs.backlight === 1 ? 'On' : 'Off'}`,
      `PA bias ${defs.paMin}/${defs.paMax}`,
    ].join(' · ')
  }

  return (
    <div class="mt-2 bg-[#161b22] border border-[#30363d] rounded-lg p-4 flex flex-col gap-3">
      <span class="text-[10px] font-bold uppercase tracking-widest text-[#8b949e] select-none">
        Advanced Settings
      </span>

      <Show
        when={!failed()}
        fallback={
          <div class="flex items-center gap-3">
            <span class="text-xs text-[#f85149]">Could not read PA bias from the radio.</span>
            <button
              onClick={load}
              class="text-[10px] font-semibold px-2 py-1 rounded bg-[#21262d] border border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e] transition-colors"
            >
              Retry
            </button>
          </div>
        }
      >
        <Show
          when={bias()}
          fallback={<span class="text-xs text-[#8b949e]">Reading current values from the radio…</span>}
        >
          {(b) => (
            <div class="flex items-center gap-6 flex-wrap">
              <div class="flex items-center gap-2" title={`PA bias min — PWM at zero drive (idle bias). Valid: 0 to ${b().max - 1}.`}>
                <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">Bias Min</span>
                <input
                  type="number" min={0} max={b().max - 1} step={1}
                  value={minDraft()} disabled={busy()}
                  onInput={(e) => setMinDraft(e.currentTarget.value)}
                  onBlur={() => commit('min')}
                  onKeyDown={keyHandler('min')}
                  class={inputCls}
                />
              </div>
              <div class="flex items-center gap-2" title={`PA max — PWM at full drive. Valid: ${b().min + 1} to 255.`}>
                <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">PA Max</span>
                <input
                  type="number" min={b().min + 1} max={255} step={1}
                  value={maxDraft()} disabled={busy()}
                  onInput={(e) => setMaxDraft(e.currentTarget.value)}
                  onBlur={() => commit('max')}
                  onKeyDown={keyHandler('max')}
                  class={inputCls}
                />
              </div>
              <Show when={busy()}><span class="text-[10px] text-[#8b949e]">writing…</span></Show>
            </div>
          )}
        </Show>
      </Show>

      <p class="text-[10px] text-[#f0883e]">
        Sets the PA MOSFET bias PWM endpoints (0–255) and rebuilds the TX lookup table immediately.
        Too-high values can overheat the finals — change with care.
      </p>

      {/* ── TX time-out guard ── */}
      <div class="border-t border-[#21262d] pt-3 flex items-center gap-3 flex-wrap">
        <NumberStepper label="TX Timeout (s)" value={txTimeout()} min={0} max={255} onChange={commitTxTimeout} />
        <Show when={ttBusy()}><span class="text-[10px] text-[#8b949e]">writing…</span></Show>
        <p class="text-[10px] text-[#8b949e] flex-1 min-w-[16rem]">
          Firmware force-unkeys the PA if TX stays keyed past this many seconds. 0 disables the guard.
        </p>
      </div>

      {/* ── Frequency calibration ── */}
      <div class="border-t border-[#21262d] pt-3 flex items-center gap-3 flex-wrap">
        <button
          onClick={props.onOpenCalibration}
          class="text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]"
          title="Calibrate the reference oscillator against an off-air standard station (receive-only)"
        >
          Calibrate Frequency…
        </button>
        <p class="text-[10px] text-[#8b949e] flex-1 min-w-[16rem]">
          Guided, receive-only calibration of the dial frequency against WWV/CHU. No transmission — no dummy load needed.
        </p>
      </div>

      {/* ── Factory reset ── */}
      <div class="border-t border-[#21262d] pt-3 flex items-center gap-3 flex-wrap">
        <FactoryResetButton onConfirm={props.onFactoryReset} />
        <p class="text-[10px] text-[#8b949e] flex-1 min-w-[16rem]">
          Restores all settings to firmware defaults and reboots — band memories and frequency calibration are wiped too.
          <Show
            when={defaultsSummary()}
            fallback={<span class="text-[#f0883e]"> Could not read the default values from the radio.</span>}
          >
            {' '}Defaults (reported by the radio): <span class="text-[#c9d1d9]">{defaultsSummary()}</span>.
          </Show>
        </p>
      </div>
    </div>
  )
}

// ── BridgeResetButton ─────────────────────────────────────────────────────────
// Reboots the ESP32 bridge itself (not the radio). Two-step confirm like the
// factory-reset button — it's disruptive (the bridge drops off Wi-Fi for a
// few seconds) even though it's not destructive to any stored settings.

/** "12 s", "4 min", "2 h 5 min": how long ago the bridge last heard the radio. */
function fmtAgo(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

function inputLabel(inp: BridgeInput): string {
  const rate = inp.rateHz > 0 ? `${inp.rateHz / 1000} kHz` : ''
  return [inp.chip, [rate, inp.jack].filter(Boolean).join(', ')].filter(Boolean).join(' — ')
}

function BridgeResetButton(props: { onConfirm: () => void; busy: boolean }) {
  const [armed, setArmed] = createSignal(false)

  createEffect(() => {
    if (!armed()) return
    const t = setTimeout(() => setArmed(false), 4000)
    onCleanup(() => clearTimeout(t))
  })

  return (
    <button
      onClick={() => { if (!armed()) { setArmed(true); return } setArmed(false); props.onConfirm() }}
      disabled={props.busy}
      title={armed() ? 'Click again to confirm — reboots the bridge, briefly dropping Wi-Fi' : 'Restart the ESP32 CAT bridge'}
      class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50
        ${armed()
          ? 'bg-[#da3633] border-[#f85149] text-white'
          : 'bg-[#21262d] border-[#f0883e] text-[#f0883e] hover:bg-[#bd561d] hover:text-white'
        }`}
    >
      {props.busy ? 'Restarting…' : armed() ? 'Restart bridge?' : 'Restart Bridge'}
    </button>
  )
}

// ── BridgeWifiConfigForm ──────────────────────────────────────────────────────
// Change the bridge's own Wi-Fi network — persists to the bridge's NVS and
// reboots it onto the new network. Deliberately separate from the CAT
// connection settings above: this reconfigures the ESP32 hardware itself,
// not anything about how THIS browser talks to it.

function BridgeWifiConfigForm(props: {
  currentSsid: string
  onSubmit: (ssid: string, password: string) => void
  busy: boolean
}) {
  const [open, setOpen] = createSignal(false)
  const [ssid, setSsid] = createSignal('')
  const [password, setPassword] = createSignal('')

  const handleOpen = () => { setSsid(props.currentSsid); setPassword(''); setOpen(true) }
  const handleSubmit = (e: Event) => {
    e.preventDefault()
    if (!ssid().trim()) return
    props.onSubmit(ssid().trim(), password())
    setOpen(false)
  }

  return (
    <Show
      when={open()}
      fallback={
        <button
          onClick={handleOpen}
          disabled={props.busy}
          class="text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50 bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]"
        >
          Change Wi-Fi Network…
        </button>
      }
    >
      <form onSubmit={handleSubmit} class="flex flex-col gap-2 w-full">
        <div class="flex items-center gap-2 flex-wrap">
          <input
            type="text" placeholder="SSID" value={ssid()}
            onInput={(e) => setSsid(e.currentTarget.value)}
            class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd] flex-1 min-w-[8rem]"
          />
          <input
            type="password" placeholder="Password" value={password()}
            onInput={(e) => setPassword(e.currentTarget.value)}
            class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-xs rounded px-2 py-1.5 focus:outline-none focus:border-[#388bfd] flex-1 min-w-[8rem]"
          />
        </div>
        <div class="flex items-center gap-2">
          <button
            type="submit"
            disabled={props.busy || !ssid().trim()}
            class="text-[10px] font-semibold px-2.5 py-1.5 rounded bg-[#238636] hover:bg-[#2ea043] text-white disabled:opacity-50"
          >
            {props.busy ? 'Saving…' : 'Save & Restart'}
          </button>
          <button
            type="button" onClick={() => setOpen(false)} disabled={props.busy}
            class="text-[10px] text-[#8b949e] hover:text-[#c9d1d9] disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
        <p class="text-[10px] text-[#f0883e]">
          The bridge will restart onto the new network — this page won't be able to reach it until you know its new address.
        </p>
      </form>
    </Show>
  )
}

// ── BridgeAudioControl ────────────────────────────────────────────────────────
// Live audio bridge to the ESP32's onboard codec (see useAudioBridge.ts) —
// play/mic toggles only, no signal display (see SignalAnalysisPanel for
// that). Not real WebRTC (no ICE/DTLS-SRTP on bare ESP-IDF); a second
// WebSocket (/audio) carrying raw PCM, same infra as /cat.

// ── Input mode (audio / I/Q) ─────────────────────────────────────────────
// Selects whether the bridge's line-in jack is captured as demodulated
// mono audio (the original mode) or raw wideband I/Q — see useIQBridge.ts's
// header comment for the full firmware-side reasoning. Reboot-to-apply,
// same UX pattern as BridgeStatusPanel's own handleRestart(): poll GET
// /status after the POST until the bridge answers again, rather than
// leaving a stale mode/rate displayed as if the switch hadn't happened.
// Control only — no signal display here (see SignalAnalysisPanel, reached
// via a decoder's own "Start Decoding", for the actual spectrum/waterfall/
// bandwidth-marker view of whichever mode is selected).
function BridgeInputModeControl(props: {
  wsUrl: string
  iqBridge: IQBridge
  setBridgeInputMode: (wsUrl: string, mode: 'audio' | 'iq') => Promise<boolean>
  onSwitched: () => void
  /** Single-codec bridges: offer the Audio / I/Q input-mode switch. */
  modeSwitch: boolean
}) {
  const iq = props.iqBridge
  const [busy, setBusy] = createSignal(false)
  // Channels of whichever input currently feeds the audio stream.
  const audioInputChannels = () => {
    const id = iq.state().routing?.audio.input
    return iq.state().capabilities?.inputs.find((i) => i.id === id)?.channels ?? []
  }

  // Mirrors the firmware's own rejection (http_control.c's input_mode_handler):
  // switching to "audio" while the saved rate is 96000 (I/Q-only) is
  // refused server-side — surfaced here as a disabled button + tooltip
  // instead of letting the operator hit a silent-looking failure.
  const audioBlockedBy96k = () => iq.state().inputMode === 'iq' && iq.state().sampleRateHz === 96000

  const handleToggle = async (target: 'audio' | 'iq') => {
    if (busy() || iq.state().inputMode === target) return
    setBusy(true)
    const ok = await props.setBridgeInputMode(props.wsUrl, target)
    if (ok) {
      // Bridge is rebooting — same "poll until it answers again" reasoning
      // as BridgeStatusPanel's handleRestart(): an immediate re-query would
      // just fail while ESP-IDF boots + rejoins Wi-Fi.
      for (let attempt = 0; attempt < 15; attempt++) {
        await new Promise((r) => setTimeout(r, 2000))
        try {
          await iq.refreshInfo(props.wsUrl)
        } catch {
          continue
        }
        if (iq.state().inputMode === target) break
      }
      props.onSwitched()
    }
    setBusy(false)
  }

  return (
    <div class="flex flex-col gap-2">
      <Show when={props.modeSwitch}>
      <div class="flex items-center gap-2 flex-wrap">
        <span class="text-[10px] text-[#8b949e] whitespace-nowrap">Input mode</span>
        <button
          onClick={() => void handleToggle('audio')}
          disabled={busy() || iq.state().inputMode === 'audio'}
          class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50
            ${iq.state().inputMode === 'audio'
              ? 'bg-[#1f6feb] border-[#1f6feb] text-white'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
            }`}
        >
          Audio
        </button>
        <button
          onClick={() => void handleToggle('iq')}
          disabled={busy() || iq.state().inputMode === 'iq'}
          class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50
            ${iq.state().inputMode === 'iq'
              ? 'bg-[#1f6feb] border-[#1f6feb] text-white'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
            }`}
        >
          I/Q
        </button>
      </div>
      </Show>
      <Show when={props.modeSwitch && audioBlockedBy96k()}>
        <p class="text-[10px] text-[#f0883e]">
          Switching to Audio is blocked while the sample rate is 96kHz (I/Q-only) — lower it first in the bridge's
          own control page.
        </p>
      </Show>
      <Show when={iq.state().inputMode === 'iq'}>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={iq.state().playThroughSpeakers}
            onChange={(e) => iq.setPlayThroughSpeakers(e.currentTarget.checked)}
          />
          Play demodulated audio through browser speakers
        </label>
        <p class="text-[10px] text-[#8b949e]">
          Lets you hear the incoming radio audio (demodulated client-side from the raw I/Q stream) before it ever
          reaches a decoder — off by default so opening the I/Q view doesn't unexpectedly start playing audio.
        </p>
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-[10px] text-[#8b949e] whitespace-nowrap">I/Q correction</span>
          <For each={[
            { value: 'none' as const, label: 'None' },
            { value: 'swap' as const, label: 'Swap I/Q' },
            { value: 'negateI' as const, label: 'Negate I' },
            { value: 'negateQ' as const, label: 'Negate Q' },
          ]}>
            {(opt) => (
              <button
                onClick={() => iq.setIQCorrection(opt.value)}
                class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap
                  ${iq.state().iqCorrection === opt.value
                    ? 'bg-[#1f6feb] border-[#1f6feb] text-white'
                    : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                  }`}
              >
                {opt.label}
              </button>
            )}
          </For>
        </div>
        <p class="text-[10px] text-[#8b949e]">
          If the I/Q spectrum or decoded signal looks mirrored around the tuned frequency, try each of these — a
          swapped ADC left/right wiring needs "Swap I/Q", but a single inverted channel (mixer or
          single-ended-to-differential stage) needs "Negate I" or "Negate Q" instead; swapping wouldn't fix that
          case. All three undo the same mirroring symptom but only one matches the real cause — try them against a
          real signal to see which one actually clears it. "None" by default; persisted across reloads once changed.
        </p>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={iq.state().dcRemovalEnabled}
            onChange={(e) => iq.setDCRemoval(e.currentTarget.checked)}
          />
          Remove DC offset / LO leakage
        </label>
        <p class="text-[10px] text-[#8b949e]">
          If there's a spike exactly at 0Hz that stays put regardless of the correction above, this is a different
          issue (mixer self-mixing or ADC/analog DC offset, not a wiring swap) — this subtracts each channel's own
          running mean before anything else sees the signal.
        </p>
        <Show when={inputsFor(iq.state().capabilities, 'iq').length > 1 || inputsFor(iq.state().capabilities, 'audio').length > 1}>
          <div class="flex flex-wrap items-center gap-2 text-[10px] text-[#8b949e]">
            <Show when={inputsFor(iq.state().capabilities, 'iq').length > 1}>
              <span>I/Q from</span>
              <select
                class="bg-[#0d1117] border border-[#30363d] rounded px-1 py-0.5 text-[#c9d1d9]"
                value={iq.state().routing?.iq.input ?? ''}
                onChange={(e) => void iq.updateRouting({ iq: { input: e.currentTarget.value } })}
              >
                <For each={inputsFor(iq.state().capabilities, 'iq')}>
                  {(inp) => <option value={inp.id}>{inputLabel(inp)}</option>}
                </For>
              </select>
            </Show>
            <Show when={inputsFor(iq.state().capabilities, 'audio').length > 1 && iq.state().capabilities?.concurrentInputs}>
              <span>Audio from</span>
              <select
                class="bg-[#0d1117] border border-[#30363d] rounded px-1 py-0.5 text-[#c9d1d9]"
                value={iq.state().routing?.audio.input ?? ''}
                onChange={(e) => void iq.updateRouting({ audio: { input: e.currentTarget.value } })}
              >
                <For each={inputsFor(iq.state().capabilities, 'audio')}>
                  {(inp) => <option value={inp.id}>{inputLabel(inp)}</option>}
                </For>
              </select>
            </Show>
            <Show when={audioInputChannels().length > 1}>
              <span>channel</span>
              <select
                class="bg-[#0d1117] border border-[#30363d] rounded px-1 py-0.5 text-[#c9d1d9]"
                value={iq.state().routing?.audio.channel ?? 'left'}
                onChange={(e) => void iq.updateRouting({ audio: { channel: e.currentTarget.value } })}
              >
                <For each={audioInputChannels()}>{(ch) => <option value={ch.id}>{ch.label}</option>}</For>
              </select>
            </Show>
          </div>
          <p class="text-[10px] text-[#8b949e]">
            Which of this bridge's inputs feeds the I/Q waterfall and which the audio. The bridge saves the choice
            and its own control page shows the same thing. Running both inputs at once lets you compare them on
            the same signal (a Y-splitter into both jacks).
          </p>
        </Show>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={iq.state().imbalanceCorrectionEnabled}
            disabled={iq.state().bridgeDsp}
            onChange={(e) => iq.setImbalanceCorrection(e.currentTarget.checked)}
          />
          Correct I/Q gain &amp; phase imbalance
          <Show when={iq.state().bridgeDsp}>
            <span class="text-[#d29922]">(not available: this bridge shifts and narrows the I/Q itself)</span>
          </Show>
        </label>
        <p class="text-[10px] text-[#8b949e]">
          If a real signal shows a fainter PARTIAL mirror of itself on the opposite side (not a full, equal-strength
          mirror — that's what the correction above fixes), the two channels likely aren't exactly equal-amplitude
          and exactly 90° apart. This continuously estimates and corrects that from the live signal itself; works
          best combined with DC removal above.
        </p>
        <p class="text-[10px] text-[#8b949e]">
          Automatic gain control (levels the demodulated audio so a strong signal doesn't clip and a weak one isn't
          too quiet) moved to the main toolbar's third row, next to the radio's own AGC control it mirrors — see
          "AGC Level (I/Q)" there (0 = off).
        </p>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={iq.state().highpassEnabled}
            onChange={(e) => iq.setHighpassEnabled(e.currentTarget.checked)}
          />
          300Hz highpass on decoded audio
        </label>
        <p class="text-[10px] text-[#8b949e]">
          Same fixed 300Hz corner the radio's own firmware uses for voice/CW — but FT8/MFSK tones are often tuned
          close to the passband's low edge, so this can cut real signal, not just DC/hum. Off by default.
        </p>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={iq.state().noiseReducerEnabled}
            onChange={(e) => iq.setNoiseReducerEnabled(e.currentTarget.checked)}
          />
          Spectral noise reduction (experimental)
        </label>
        <p class="text-[10px] text-[#8b949e]">
          Estimates the noise floor per frequency bin (from that instant's own spectrum, not a running history) and
          suppresses it — unlike the radio's own "NR" (which just narrows the audio bandwidth), this targets noise
          directly. New, not a port of anything proven on real HF traffic yet — adds a small amount of latency
          (roughly 20ms) and, like any spectral noise reduction, can introduce faint artifacts on some signals. Off
          by default; try it and compare.
        </p>
      </Show>
      <Show when={iq.state().error}>
        <p class="text-[10px] text-[#f0883e]">{iq.state().error}</p>
      </Show>
      <p class="text-[10px] text-[#8b949e]">
        <strong>Audio</strong> is the original mode: demodulated SSB/audio, mono. <strong>I/Q</strong> is for a radio
        putting raw in-phase/quadrature on the same line-in jack instead — streamed over its own separate WebSocket
        ({'/iq-data'}). Switching saves and reboots the bridge.
      </p>
    </div>
  )
}

// Control only — no signal display here (see SignalAnalysisPanel for the
// actual spectrum/waterfall view once a decoder is running against this
// bridge audio).
function BridgeAudioControl(props: { wsUrl: string; audioBridge: AudioBridge }) {
  const audio = props.audioBridge
  const [busy, setBusy] = createSignal(false)

  const handlePlayToggle = async () => {
    setBusy(true)
    if (audio.state().connected) {
      audio.disconnect()
    } else {
      await audio.connect(props.wsUrl)
    }
    setBusy(false)
  }

  const handleMicToggle = async () => {
    setBusy(true)
    if (audio.state().micActive) {
      audio.stopMic('manual')
    } else {
      await audio.startMic(undefined, 'manual')
    }
    setBusy(false)
  }

  // FT8 TX's "ESP32 Bridge" output option claims this same mic-send session
  // (see MicOwner in useAudioBridge.ts) — disable this button while that's
  // holding it, rather than letting the two silently fight over ownership.
  const micHeldByOther = () => audio.state().micActive && audio.state().micOwner !== 'manual'

  return (
    <div class="flex flex-col gap-2">
      <div class="flex items-center gap-2 flex-wrap">
        <button
          onClick={() => void handlePlayToggle()}
          disabled={busy()}
          class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50
            ${audio.state().connected
              ? 'bg-[#21262d] border-[#f0883e] text-[#f0883e] hover:bg-[#bd561d] hover:text-white'
              : 'bg-[#238636] border-[#238636] text-white hover:bg-[#2ea043]'
            }`}
        >
          {audio.state().connected ? 'Stop Listening' : 'Listen to Radio'}
        </button>
        <button
          onClick={() => void handleMicToggle()}
          disabled={busy() || !audio.state().connected || micHeldByOther()}
          title={micHeldByOther() ? 'In use by FT8 TX — stop that first' : undefined}
          class={`text-[10px] font-semibold px-2.5 py-1.5 rounded border transition-colors whitespace-nowrap disabled:opacity-50
            ${audio.state().micActive
              ? 'bg-[#21262d] border-[#f0883e] text-[#f0883e] hover:bg-[#bd561d] hover:text-white'
              : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
            }`}
        >
          {audio.state().micActive ? 'Stop Mic' : 'Send Mic to Radio'}
        </button>
      </div>
      <Show when={audio.state().error}>
        <p class="text-[10px] text-[#f0883e]">{audio.state().error}</p>
      </Show>
      <p class="text-[10px] text-[#8b949e]">
        Streams raw audio over a second WebSocket ({'/audio'}), not the CAT connection — independent of the radio's own PTT state.
      </p>
    </div>
  )
}

// ── BridgeStatusPanel ─────────────────────────────────────────────────────────
// On-demand ESP32 CAT bridge status (Wi-Fi RSSI/SSID/IP, connected client
// count, radio-link, uptime) plus firmware version/capabilities and
// controls gated on them — queried once when this panel opens via GET
// /status + GET /info, not part of any poll loop (the bridge is a separate
// device from the radio; there's no reason to hit it on every CAT poll
// tick). Only relevant for the 'websocket' transport — rendered only when
// config().transport === 'websocket' by the parent.
//
// Capability gating: every control below only renders if getBridgeInfo()
// reported the matching feature string — an older bridge firmware that
// predates a given control simply won't show it, rather than showing a
// button that 404s. See the versioning note in
// firmware/esp32-cat-bridge/main/bridge_config.h.

function BridgeStatusPanel(props: {
  wsUrl: string
  /** CAT connection state: a (re)connect reloads the panel. */
  connected: boolean
  audioBridge: AudioBridge
  iqBridge: IQBridge
  getBridgeStatus: (wsUrl: string) => Promise<BridgeStatus | null>
  resetBridge: (wsUrl: string) => Promise<boolean>
  getBridgeInfo: (wsUrl: string) => Promise<BridgeInfo | null>
  setBridgeWifiConfig: (wsUrl: string, ssid: string, password: string) => Promise<boolean>
  setBridgeCatBaud: (wsUrl: string, baud: number) => Promise<{ baud: number; saved: boolean } | null>
  clearBridgePaEmergency: (wsUrl: string) => Promise<boolean | null>
  setBridgeInputMode: (wsUrl: string, mode: 'audio' | 'iq') => Promise<boolean>
}) {
  const [status, setStatus] = createSignal<BridgeStatus | null>(null)
  const [info, setInfo] = createSignal<BridgeInfo | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [loading, setLoading] = createSignal(true)
  const [resetBusy, setResetBusy] = createSignal(false)
  const [wifiConfigBusy, setWifiConfigBusy] = createSignal(false)
  const [catBaudBusy, setCatBaudBusy] = createSignal(false)
  const [catBaudDraft, setCatBaudDraft] = createSignal(38400)
  const [paClearBusy, setPaClearBusy] = createSignal(false)
  let loadSeq = 0

  const hasFeature = (name: string) => info()?.features.includes(name) ?? false

  const load = async () => {
    const seq = ++loadSeq
    setLoading(true); setFailed(false)
    const [s, i] = await Promise.all([props.getBridgeStatus(props.wsUrl), props.getBridgeInfo(props.wsUrl)])
    if (seq !== loadSeq) return
    setLoading(false)
    if (s) setStatus(s); else setFailed(true)
    setInfo(i)
    // cat_baud is reported, so that select reflects the bridge's real setting.
    if (s?.catBaud) setCatBaudDraft(s.catBaud)
    // input_mode/sample_rate_hz aren't part of BridgeStatus (see
    // useIQBridge.ts's header comment for why) — refreshInfo() does its
    // own narrow /status read, only when the firmware actually reports the
    // feature (older bridges 404 on /input-mode's absence gracefully
    // enough, but there's no reason to even try).
    if (i?.features.some((f) => f === 'input_mode_select' || f === 'iq_spectrum' || f === 'routing')) void props.iqBridge.refreshInfo(props.wsUrl)
    // Capabilities and routing, for whichever bridge this panel is pointed
    // at now (a different bridge may have replaced the last one).
    void props.iqBridge.refreshBridgeDescription(props.wsUrl)
  }

  // Reload whenever the panel is pointed at another bridge, or CAT
  // (re)connects: the bridge behind the address may have changed.
  createEffect(on([() => props.wsUrl, () => props.connected], () => { void load() }))

  const handleRefresh = () => { void load() }

  const handleRestart = async () => {
    setResetBusy(true)
    await props.resetBridge(props.wsUrl)
    // The bridge is rebooting — an immediate re-query would just fail (it
    // won't answer for a few seconds while ESP-IDF boots + rejoins Wi-Fi),
    // so poll every couple seconds until it actually answers again rather
    // than leaving the pre-restart status/settings (e.g. RX slot, ADC
    // input) visible indefinitely as if they were still current — a stale
    // display here previously read as "the setting didn't survive the
    // reboot" when actually the panel had just never asked again.
    const seq = ++loadSeq
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((r) => setTimeout(r, 2000))
      if (seq !== loadSeq) return // a newer load()/restart superseded this poll
      const [s, i] = await Promise.all([props.getBridgeStatus(props.wsUrl), props.getBridgeInfo(props.wsUrl)])
      if (seq !== loadSeq) return
      if (s) {
        setStatus(s)
        setInfo(i)
        setFailed(false)
        if (s.catBaud) setCatBaudDraft(s.catBaud)
        break
      }
    }
    setResetBusy(false)
  }

  const handleWifiConfigSubmit = async (ssid: string, password: string) => {
    setWifiConfigBusy(true)
    await props.setBridgeWifiConfig(props.wsUrl, ssid, password)
    // Same reasoning as restart: the bridge is about to drop off this
    // network entirely, so there's nothing more to query here.
    setWifiConfigBusy(false)
  }

  const handleCatBaudApply = async () => {
    setCatBaudBusy(true)
    const result = await props.setBridgeCatBaud(props.wsUrl, catBaudDraft())
    if (result) setCatBaudDraft(result.baud)
    setCatBaudBusy(false)
  }

  const handlePaEmergencyClear = async () => {
    if (!window.confirm(
      'Clear the PA emergency cutoff? Only do this if you have confirmed by eye/ear that the amplifier is actually safe to re-enable.'
    )) return
    setPaClearBusy(true)
    const tripped = await props.clearBridgePaEmergency(props.wsUrl)
    if (tripped === false) await load() // re-fetch so the panel reflects the cleared state immediately
    setPaClearBusy(false)
  }

  const rssiQuality = (rssi: number): string =>
    rssi >= -55 ? 'Excellent' : rssi >= -67 ? 'Good' : rssi >= -78 ? 'Weak' : 'Very weak'

  return (
    <div class="mt-2 bg-[#161b22] border border-[#30363d] rounded-lg p-4 flex flex-col gap-3">
      <div class="flex items-center justify-between">
        <span class="text-[10px] font-bold uppercase tracking-widest text-[#8b949e]">
          ESP32 CAT Bridge
          <Show when={info()}>{(i) => <span class="text-[#484f58] font-normal normal-case ml-1.5">v{i().firmwareVersion}</span>}</Show>
        </span>
        <button
          onClick={handleRefresh}
          disabled={loading()}
          class="text-[10px] text-[#8b949e] hover:text-[#c9d1d9] disabled:opacity-50"
        >
          {loading() ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      <Show when={status()?.paEmergencyTripped}>
        <div class="bg-[#3d1214] border border-[#f85149] rounded-md p-3 flex flex-col gap-2">
          <p class="text-[11px] font-bold text-[#f85149]">
            PA EMERGENCY CUTOFF TRIPPED — amplifier forced off, will not re-enable until cleared.
          </p>
          <p class="text-[10px] text-[#f0883e]">
            Confirm by eye/ear that the amplifier is actually safe before clearing — this does not re-check anything itself.
          </p>
          <button
            onClick={() => void handlePaEmergencyClear()}
            disabled={paClearBusy()}
            class="self-start text-[10px] font-semibold px-2.5 py-1.5 rounded bg-[#da3633] hover:bg-[#f85149] text-white disabled:opacity-50"
          >
            {paClearBusy() ? 'Clearing…' : 'Clear emergency cutoff'}
          </button>
        </div>
      </Show>

      <Show
        when={status()}
        fallback={
          <p class="text-[10px] text-[#f0883e]">
            {loading() ? 'Querying bridge…' : failed() ? 'Could not reach the bridge at ' + props.wsUrl + '.' : ''}
          </p>
        }
      >
        {(s) => (
          <div class="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
            <span class="text-[#8b949e]">Wi-Fi</span>
            <span class="text-[#c9d1d9]">{s().ssid} ({s().wifiState})</span>
            <span class="text-[#8b949e]">Signal</span>
            <span class="text-[#c9d1d9]">{s().rssi} dBm — {rssiQuality(s().rssi)}</span>
            <span class="text-[#8b949e]">IP address</span>
            <span class="text-[#c9d1d9] font-mono">{s().ip || '—'}</span>
            <span class="text-[#8b949e]">Radio link</span>
            <span class={s().radioLinked ? 'text-[#3fb950]' : 'text-[#f0883e]'}>
              {s().radioLinked ? 'linked' : 'silent'}
              {s().radioLastRxSeconds >= 0 && <span class="text-[#8b949e]"> · heard {fmtAgo(s().radioLastRxSeconds)} ago</span>}
            </span>
            <span class="text-[#8b949e]">Connected clients</span>
            <span class="text-[#c9d1d9]">{s().wsClients} / {s().wsMaxClients}</span>
            <span class="text-[#8b949e]">CAT baud</span>
            <span class="text-[#c9d1d9]">{s().catBaud || '—'}</span>
            <Show when={hasFeature('pa_watchdog')}>
              <span class="text-[#8b949e]">PA sense</span>
              <span class={s().paSense ? 'text-[#3fb950]' : 'text-[#8b949e]'}>
                {s().paSense ? 'energized' : 'off'}
              </span>
            </Show>
            <span class="text-[#8b949e]">Uptime</span>
            <span class="text-[#c9d1d9]">{Math.floor(s().uptimeSeconds / 60)}m {s().uptimeSeconds % 60}s</span>
          </div>
        )}
      </Show>

      <Show when={hasFeature('cat_baud')}>
        <div class="border-t border-[#21262d] pt-3 flex flex-col gap-1.5">
          <div class="flex items-center gap-2">
            <span class="text-[10px] font-semibold text-[#8b949e] whitespace-nowrap">CAT baud</span>
            <select
              value={catBaudDraft()}
              disabled={catBaudBusy()}
              onChange={(e) => setCatBaudDraft(Number(e.currentTarget.value))}
              class="bg-[#0d1117] border border-[#30363d] text-[#c9d1d9] text-[11px] rounded px-2 py-1 disabled:opacity-50"
            >
              <option value={9600}>9600</option>
              <option value={19200}>19200</option>
              <option value={38400}>38400</option>
              <option value={57600}>57600</option>
            </select>
            <button
              onClick={() => void handleCatBaudApply()}
              disabled={catBaudBusy()}
              class="text-[10px] font-semibold px-2.5 py-1.5 rounded bg-[#21262d] border border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e] disabled:opacity-50"
            >
              {catBaudBusy() ? 'Applying…' : 'Apply'}
            </button>
          </div>
          <p class="text-[10px] text-[#8b949e]">
            There's no CAT command that reports or changes the radio's own baud — if you change it in the radio's menu, set it here too, or the CAT link will desync.
          </p>
        </div>
      </Show>

      <Show when={hasFeature('wifi_config')}>
        <div class="border-t border-[#21262d] pt-3">
          <BridgeWifiConfigForm
            currentSsid={status()?.ssid ?? ''}
            onSubmit={(ssid, password) => void handleWifiConfigSubmit(ssid, password)}
            busy={wifiConfigBusy()}
          />
        </div>
      </Show>

      <Show when={hasFeature('reset')}>
        <div class="border-t border-[#21262d] pt-3 flex items-center gap-3 flex-wrap">
          <BridgeResetButton onConfirm={() => void handleRestart()} busy={resetBusy()} />
          <p class="text-[10px] text-[#8b949e] flex-1 min-w-[16rem]">
            Reboots the ESP32 bridge itself — not the radio. CAT will briefly drop while it restarts and reconnects to Wi-Fi.
          </p>
        </div>
      </Show>

      {/* The I/Q settings: any bridge that can carry I/Q. The Audio / I/Q
          mode switch only on single-codec bridges (input_mode_select). */}
      <Show when={hasFeature('input_mode_select') || hasFeature('iq_spectrum') || hasFeature('routing')}>
        <div class="border-t border-[#21262d] pt-3">
          <BridgeInputModeControl
            wsUrl={props.wsUrl}
            iqBridge={props.iqBridge}
            setBridgeInputMode={props.setBridgeInputMode}
            onSwitched={() => void load()}
            modeSwitch={hasFeature('input_mode_select')}
          />
        </div>
      </Show>

      <Show when={hasFeature('audio')}>
        <div class="border-t border-[#21262d] pt-3">
          <BridgeAudioControl wsUrl={props.wsUrl} audioBridge={props.audioBridge} />
        </div>
      </Show>

      {/* Deliberately UNCONDITIONAL, not tucked inside the failed()
          fallback above — this used to only render when GET /status
          failed, which meant a real bridge (that DOES serve /status)
          gave no way to see or clear this override once turned on. That
          silently locked the whole app onto inputMode:"iq" forever,
          disagreeing with whatever the bridge's OWN control page actually
          showed — a real, confusing bug, not a hypothetical one. Always
          showing it here, clearly labeled as a diagnostic override, means
          it can never get stuck invisible again. */}
      <div class="border-t border-[#21262d] pt-3 flex flex-col gap-2">
        <span class="text-[10px] font-bold uppercase tracking-widest text-[#8b949e]">Diagnostic override</span>
        <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
          <input
            type="checkbox"
            checked={props.iqBridge.state().forceIQMode}
            onChange={(e) => props.iqBridge.setForceIQMode(e.currentTarget.checked)}
          />
          Force I/Q mode regardless of what GET /status reports (only for a bridge with no /status at all, e.g. a minimal single-purpose test firmware — leave off otherwise)
        </label>
        <Show when={props.iqBridge.state().forceIQMode}>
          <label class="flex items-center gap-2 text-[10px] text-[#8b949e]">
            Sample rate (Hz)
            <input
              type="number"
              class="w-20 bg-[#0d1117] border border-[#30363d] rounded px-1.5 py-0.5 text-[#c9d1d9]"
              value={props.iqBridge.state().forceSampleRateHz ?? 48000}
              onChange={(e) => {
                const hz = Number(e.currentTarget.value)
                if (Number.isFinite(hz) && hz > 0) props.iqBridge.setForceSampleRateHz(hz)
              }}
            />
          </label>
        </Show>
      </div>
    </div>
  )
}

// ── Main panel ────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: CATConnectionConfig & { presetIdx: number } = {
  presetIdx: 0,
  baudRate: 38400, dataBits: 8, stopBits: 1, parity: 'none',
  timeoutMs: 200, pollIntervalMs: 500, debug: false,
  rigProfile: RADIO_PRESETS[0].rigProfile,
  transport: 'serial', wsUrl: 'ws://usdx-bridge.local',
}

// Restores presetIdx/transport/wsUrl from localStorage, but re-derives
// baudRate/dataBits/stopBits/parity/rigProfile from RADIO_PRESETS[presetIdx]
// rather than trusting a stored copy of them — if RADIO_PRESETS ever changes
// (reordered, added to), a stale stored value for those fields could
// silently disagree with what the preset itself says. presetIdx is range-
// checked since a shrunk preset list could otherwise index out of bounds.
function loadInitialConfig(): CATConnectionConfig & { presetIdx: number } {
  const stored = loadObject(CAT_CONFIG_STORAGE_KEY, DEFAULT_CONFIG)
  if (stored.wsUrl) stored.wsUrl = normalizeBridgeAddress(stored.wsUrl)  // shown and saved without /cat
  const presetIdx = stored.presetIdx >= 0 && stored.presetIdx < RADIO_PRESETS.length
    ? stored.presetIdx : DEFAULT_CONFIG.presetIdx
  const preset = RADIO_PRESETS[presetIdx]
  return {
    ...stored,
    presetIdx,
    baudRate: preset.baudRate, dataBits: preset.dataBits,
    stopBits: preset.stopBits, parity: preset.parity,
    rigProfile: preset.rigProfile,
  }
}

export default function RadioCATPanel(props: {
  cat: RadioCATControls
  audioBridge: AudioBridge
  iqBridge: IQBridge
  collapsed?: boolean
  // Reports the current CAT transport/wsUrl upward whenever either changes
  // — App.tsx needs this to know whether "Start Decoding" can auto-connect
  // the audio bridge (transport === 'websocket' + a wsUrl to open /audio
  // against), without duplicating this panel's own connection-config state.
  onWsUrlChange?: (wsUrl: string | undefined) => void
  // Reports whether ANY of this panel's own sub-panels (Settings, Bridge
  // status, PA bias, calibration) is open — App.tsx's scroll-driven
  // auto-collapse (see its own comment) was cutting an explicitly-opened
  // sub-panel out from under the operator mid-scroll: expanding Bridge
  // status (tall — I/Q spectrum waterfall + several rows of controls) and
  // then scrolling down to read the rest of it crossed the same
  // scroll-position threshold that collapses this whole panel down to its
  // main bar, which hides showBridgeStatus's content entirely (see
  // !props.collapsed gating below) and made the page jump straight to
  // whatever renders after this panel. Suppressing auto-collapse while
  // any sub-panel is open fixes that without touching the collapse
  // feature's original purpose (decoder content below stays reachable
  // once nothing here is expanded).
  onSubpanelOpenChange?: (open: boolean) => void
  /** True when decoding uses I/Q rather than the radio's audio (App's RX source). Falls back to the bridge's mode. */
  decodingFromIQ?: boolean
}): JSX.Element {
  const cat = props.cat
  const state = () => cat.state()

  const [showSettings, setShowSettings] = createSignal(false)
  const [showPABias, setShowPABias] = createSignal(false)
  const [showCalibration, setShowCalibration] = createSignal(false)
  const [showBridgeStatus, setShowBridgeStatus] = createSignal(false)
  createEffect(() => {
    props.onSubpanelOpenChange?.(showSettings() || showPABias() || showCalibration() || showBridgeStatus())
  })
  const [config, setConfig] = createSignal(loadInitialConfig())

  // ES8388 MIC preamp (PGA) gain — shown in BlackBrickControls right next
  // to Volume, see that component's own comment for why. Only meaningful
  // over the WebSocket (bridge) transport — a plain serial CAT link has no
  // HTTP control surface to read/set this from at all. null until fetched
  // (or if the fetch fails/isn't applicable), which BlackBrickControls
  // treats as "hide the control" rather than showing a misleading value.
  const [micGainDb, setMicGainDb] = createSignal<number | null>(null)
  createEffect(() => {
    if (state().connected && config().transport === 'websocket' && config().wsUrl) {
      void cat.getBridgeMicGain(bridgeCatUrl(config().wsUrl)).then(setMicGainDb)
    } else {
      setMicGainDb(null)
    }
  })

  // Persist on every change — matches the load side: everything is saved,
  // but only presetIdx/transport/wsUrl (plus the re-derivable serial fields)
  // are meaningfully restored on the next load via loadInitialConfig().
  createEffect(() => { saveObject(CAT_CONFIG_STORAGE_KEY, config()) })

  createEffect(() => {
    const c = config()
    props.onWsUrlChange?.(c.transport === 'websocket' && c.wsUrl ? bridgeCatUrl(c.wsUrl) : undefined)
  })

  // The field holds the bridge's address; CAT itself is at its /cat path.
  const handleConnect    = () => { setShowSettings(false); cat.connect({ ...config(), wsUrl: bridgeCatUrl(config().wsUrl) }).catch(() => {}) }
  const handleFreqCommit = (hz: number) => { cat.setFrequency(hz).catch(() => {}) }
  const handleModeChange = (m: CATMode) => { if (state().tune === 'idle') cat.setMode(m).catch(() => {}) }  // locked while a TUNE owns the mode
  const handlePTTToggle  = () => { cat.setPTT(!state().ptt).catch(() => {}) }  // unkeying during a TUNE ends it (setPTT → stopTune)
  // Automatic TX level (lib/cat/txLevelAuto.ts), on the bridge's DAC level,
  // never the radio's drive. TUNE runs it after the carrier: a dry run in
  // diagnostic mode with the bridge's test tone (nothing on air), when the
  // radio is on the bridge and has diagnostic mode; the Last TX box shows its
  // report. Only a failure is said here.
  const [autoLevelError, setAutoLevelError] = createSignal<string | null>(null)
  const [autoLevelBusy, setAutoLevelBusy] = createSignal(false)
  const autoLevelPossible = () => state().connected && state().diagMode !== null && bridgeTxLevel.active()
  const autoLevel = async () => {
    if (autoLevelBusy() || !autoLevelPossible()) return
    setAutoLevelBusy(true)
    const out = await calibrate({
      ready: () => {
        const s = state()
        if (!s.connected) return 'the radio is not connected'
        if (s.ptt || s.tune !== 'idle') return 'the radio is transmitting'
        if (s.mode !== 'USB' && s.mode !== 'LSB') return 'the radio is not in USB or LSB'
        return null
      },
      setDiag: (on) => cat.setDiagMode(on),
      diagIsOn: () => state().diagMode === true,
      setPTT: (on) => cat.setPTT(on),
      tone: (hz) => bridgeTxLevel.tone(hz),
      report: () => { const r = state().txReport; return r ? { r, at: r.at } : null },
      level: () => bridgeTxLevel.db(),
      setLevel: (db) => bridgeTxLevel.set(db),
      drive: () => state().drive,
      sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
      now: () => Date.now(),
    }, loadBaseFreq())
    setAutoLevelBusy(false)
    setAutoLevelError(out.ok ? null : `TX level not set: ${out.error}`)
    if (!out.ok) setTimeout(() => setAutoLevelError(null), 20_000)
  }
  // Follow: one small step from each real TX's key-up report.
  let followSeenAt = 0
  createEffect(() => {
    const r = state().txReport
    if (!r || r.live || r.at === followSeenAt) return
    followSeenAt = r.at
    if (!txLevelFollow() || autoLevelBusy() || state().diagMode === true || !bridgeTxLevel.active()) return
    const step = followStep(bridgeTxLevel.db(), r, state().drive)
    if (step) bridgeTxLevel.set(bridgeTxLevel.db() + step)
  })

  const handleTuneToggle = () => {
    if (state().tune !== 'idle') { cat.stopTune().catch(() => {}); return }
    void (async () => {
      await cat.startTune().catch(() => {})
      if (state().tune === 'idle') return // it did not start
      // then, once the carrier is over and the mode is back, the TX level
      for (let waited = 0; state().tune !== 'idle' && waited < 30_000; waited += 200) await new Promise((r) => setTimeout(r, 200))
      if (state().tune === 'idle') await autoLevel()
    })()
  }
  const handleVolume     = (n: number) => { cat.setVolume(n).catch(() => {}) }
  const handleAtt1       = (n: number) => { cat.setAtt1(n).catch(() => {}) }
  const handleAtt2       = (n: number) => { cat.setAtt2(n).catch(() => {}) }
  const handleNR         = (n: number) => { cat.setNR(n).catch(() => {}) }
  const handleAGC        = (n: number) => { cat.setAGC(n).catch(() => {}) }
  const handleAgcLevel   = (n: number) => { cat.setAgcLevel(n).catch(() => {}) }
  const handleFilter     = (n: number) => { cat.setFilter(n).catch(() => {}) }
  const handleDrive      = (n: number) => { cat.setDrive(n).catch(() => {}) }
  const handleBacklight  = (n: number) => { cat.setBacklight(n).catch(() => {}) }
  const handleMicGain    = (db: number) => {
    const wsUrl = config().wsUrl ? bridgeCatUrl(config().wsUrl) : undefined
    if (!wsUrl) return
    void cat.setBridgeMicGain(wsUrl, db).then((r) => { if (r) setMicGainDb(r.db) })
  }
  const handleTogglePA   = () => { setShowPABias((s) => !s) }
  const handleReset      = () => { setShowPABias(false); cat.resetRadio().catch(() => {}) }
  const handleFactoryReset = () => { setShowPABias(false); cat.factoryResetRadio().catch(() => {}) }
  const handleOpenCalibration = () => { setShowPABias(false); setShowCalibration(true) }
  const handleCloseCalibration = () => { setShowCalibration(false) }
  const handleToggleBridgeStatus = () => { setShowBridgeStatus((s) => !s) }

  return (
    <div>
      {/* ── Main bar ── */}
      <div class="bg-[#0d1117] border border-[#30363d] rounded-lg px-4 py-2.5 flex items-center gap-3 flex-wrap">

        <span class="text-[10px] font-bold uppercase tracking-widest text-[#8b949e] shrink-0 select-none">
          Radio CAT
        </span>

        <Show
          when={state().connected}
          fallback={
            <>
              <button
                onClick={() => setShowSettings((s) => !s)}
                title="Configure port settings"
                class={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-md transition-colors border shrink-0
                  ${showSettings()
                    ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
                    : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                  }`}
              >
                <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
                  <path fill-rule="evenodd" d="M11.49 3.17c-.38-1.56-2.6-1.56-2.98 0a1.532 1.532 0 01-2.286.948c-1.372-.836-2.942.734-2.106 2.106.54.886.061 2.042-.947 2.287-1.561.379-1.561 2.6 0 2.978a1.532 1.532 0 01.947 2.287c-.836 1.372.734 2.942 2.106 2.106a1.532 1.532 0 012.287.947c.379 1.561 2.6 1.561 2.978 0a1.533 1.533 0 012.287-.947c1.372.836 2.942-.734 2.106-2.106a1.533 1.533 0 01.947-2.287c1.561-.379 1.561-2.6 0-2.978a1.532 1.532 0 01-.947-2.287c.836-1.372-.734-2.942-2.106-2.106a1.532 1.532 0 01-2.287-.947zM10 13a3 3 0 100-6 3 3 0 000 6z" clip-rule="evenodd" />
                </svg>
                {RADIO_PRESETS[config().presetIdx].label.split('/')[0].trim()}
              </button>
              <Show when={config().transport === 'websocket'}>
                <button
                  onClick={handleToggleBridgeStatus}
                  title="ESP32 CAT bridge status (Wi-Fi signal, restart) — independent of the CAT connection"
                  class={`w-7 h-7 flex items-center justify-center rounded border transition-colors shrink-0
                    ${showBridgeStatus()
                      ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
                      : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                    }`}
                >
                  <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
                    <path d="M10 2a5.5 5.5 0 00-5.5 5.5c0 1.7.77 3.22 1.98 4.23L10 18l3.52-6.27A5.48 5.48 0 0015.5 7.5 5.5 5.5 0 0010 2zm0 7.5a2 2 0 110-4 2 2 0 010 4z" />
                  </svg>
                </button>
              </Show>
              <Show when={state().reconnecting}>
                <span
                  class="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-md text-[#d29922] shrink-0"
                  title="The CAT connection dropped (Wi-Fi hiccup or bridge reboot) — retrying automatically"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5 animate-spin" viewBox="0 0 20 20" fill="currentColor">
                    <path fill-rule="evenodd" d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z" clip-rule="evenodd" />
                  </svg>
                  Reconnecting…
                </span>
              </Show>
              <button
                onClick={handleConnect}
                class="flex items-center gap-1.5 bg-[#238636] hover:bg-[#2ea043] text-white text-xs font-semibold px-3 py-1.5 rounded-md transition-colors shrink-0"
              >
                <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
                  <path fill-rule="evenodd" d="M12.586 4.586a2 2 0 112.828 2.828l-3 3a2 2 0 01-2.828 0 1 1 0 00-1.414 1.414 4 4 0 005.656 0l3-3a4 4 0 00-5.656-5.656l-1.5 1.5a1 1 0 101.414 1.414l1.5-1.5zm-5 5a2 2 0 012.828 0 1 1 0 101.414-1.414 4 4 0 00-5.656 0l-3 3a4 4 0 105.656 5.656l1.5-1.5a1 1 0 10-1.414-1.414l-1.5 1.5a2 2 0 11-2.828-2.828l3-3z" clip-rule="evenodd" />
                </svg>
                Connect Radio
              </button>
            </>
          }
        >
          <button
            onClick={cat.disconnect}
            class="flex items-center gap-1.5 bg-[#da3633] hover:bg-[#f85149] text-white text-xs font-semibold px-3 py-1.5 rounded-md transition-colors shrink-0"
          >
            <span class="w-2 h-2 rounded-full bg-white animate-pulse inline-block" />
            Disconnect
          </button>
          <Show when={config().transport === 'websocket'}>
            <button
              onClick={handleToggleBridgeStatus}
              title="ESP32 CAT bridge status (Wi-Fi signal, restart) — independent of the CAT connection"
              class={`w-7 h-7 flex items-center justify-center rounded border transition-colors shrink-0
                ${showBridgeStatus()
                  ? 'bg-[#21262d] border-[#388bfd] text-[#79c0ff]'
                  : 'bg-[#21262d] border-[#30363d] text-[#8b949e] hover:text-[#c9d1d9] hover:border-[#8b949e]'
                }`}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
                <path d="M10 2a5.5 5.5 0 00-5.5 5.5c0 1.7.77 3.22 1.98 4.23L10 18l3.52-6.27A5.48 5.48 0 0015.5 7.5 5.5 5.5 0 0010 2zm0 7.5a2 2 0 110-4 2 2 0 010 4z" />
              </svg>
            </button>
          </Show>
        </Show>

        <Show when={state().connected}>
          <Show when={config().rigProfile === 'usdx-blackbrick' && state().firmwareVersion !== null}>
            <div class="w-px h-6 bg-[#30363d] shrink-0" />
            {/* S-Meter — read-only, shown right after Connect/Disconnect. In
                I/Q mode the radio's own reading covers its whole RX chain,
                not the tuned passband, so a second passband-specific meter
                is shown alongside it rather than replacing it (see
                SMeterDisplay/IQSignalMeterDisplay's own comments). */}
            <SMeterDisplay dbm={state().sMeter} />
            <Show when={props.iqBridge.state().inputMode === 'iq'}>
              <IQSignalMeterDisplay dbfs={props.iqBridge.state().iqSignalDbfs} />
            </Show>
          </Show>

          <div class="w-px h-6 bg-[#30363d] shrink-0" />

          {/* Frequency */}
          <FrequencyInput frequency={state().frequency} onCommit={handleFreqCommit} />

          <div class="w-px h-6 bg-[#30363d] shrink-0" />

          {/* Mode */}
          <ModeSelector mode={state().mode} onChange={handleModeChange} />

          <div class="w-px h-6 bg-[#30363d] shrink-0" />

          {/* PTT */}
          <PTTButton ptt={state().ptt} onToggle={handlePTTToggle} confirmAlarm={state().pttConfirmAlarm} diag={state().diagMode === true} />

          {/* TX control: the bridge's FT8 station or this app, never both */}
          <Show when={config().transport === 'websocket' && bridgeTxControl.owner()}>
            {(o) => <TxControlChip owner={o()} />}
          </Show>

          {/* CW Tune (uSDX BLACK_BRICK TU command) — hidden when the radio's
              capability report (CL;) exists and doesn't list TU */}
          <Show when={config().rigProfile === 'usdx-blackbrick' && state().firmwareVersion !== null
            && (state().catQueries === null || state().catQueries!.includes('TU'))}>
            <TuneButton
              tune={state().tune}
              disabled={autoLevelBusy() || (state().tune === 'idle' && (state().ptt || state().pttConfirmAlarm))}
              suggestion={retuneSuggestion(state().frequency ?? 0, state().lastTuneHz)}
              lastTuneHz={state().lastTuneHz}
              tuneEndsAt={state().tuneEndsAt}
              diag={state().diagMode === true}
              onToggle={handleTuneToggle}
            />
            <Show when={autoLevelError()}>
              <span class="max-w-[22rem] text-[10px] text-[#f85149]">{autoLevelError()}</span>
            </Show>
          </Show>

          {/* The radio's report on the last transmission (TX_DIAG builds push TA) */}
          <Show when={state().txReport}>
            {(r) => <TxReportChip report={r()} drive={state().drive} />}
          </Show>

          {/* uSDX BLACK_BRICK 4.01a extensions */}
          <Show when={config().rigProfile === 'usdx-blackbrick' && state().firmwareVersion !== null && !props.collapsed}>
            <BlackBrickControls
              volume={state().volume} att1={state().att1} att2={state().att2} nr={state().nr}
              agc={state().agc} agcLevel={state().agcLevel} filter={state().filter} drive={state().drive} backlight={state().backlight} firmwareVersion={state().firmwareVersion}
              paOpen={showPABias()}
              iqModeActive={props.decodingFromIQ ?? props.iqBridge.state().inputMode === 'iq'}
              micGainDb={micGainDb()}
              iqAgcEnabled={props.iqBridge.state().agcEnabled}
              iqAgcLevel={props.iqBridge.state().agcLevel}
              onVolume={handleVolume} onAtt1={handleAtt1} onAtt2={handleAtt2}
              onNR={handleNR}
              onAGC={handleAGC} onAgcLevel={handleAgcLevel} onFilter={handleFilter} onDrive={handleDrive}
              onBacklight={handleBacklight} onMicGain={handleMicGain}
              onIqAgc={(enabled, level) => { props.iqBridge.setAGCEnabled(enabled); props.iqBridge.setAGCLevel(level) }}
              onTogglePA={handleTogglePA}
              onReset={handleReset}
            />
          </Show>
        </Show>

        <Show when={state().error}>
          <div class="w-px h-6 bg-[#30363d] shrink-0" />
          <span class="text-[#f85149] text-xs font-mono truncate max-w-xs">{state().error}</span>
          {/* Manual dismiss — a confirm failure otherwise sits here until the
              next successful poll/command clears it, and a connection-loss
              message until the link is actually back. */}
          <button onClick={() => cat.dismissError()}
            class="shrink-0 text-[#484f58] hover:text-[#c9d1d9] text-xs px-1"
            title="Dismiss">✕</button>
        </Show>

        <Show when={!state().isSupported && !state().connected && config().transport !== 'websocket'}>
          <span class="text-[10px] text-[#f0883e] ml-auto hidden sm:block shrink-0">
            Web Serial not supported — use Chrome/Edge, or switch to the Wi-Fi CAT bridge
          </span>
        </Show>
      </div>

      <Show when={!props.collapsed && showSettings() && !state().connected}>
        <SettingsPanel config={config()} onConfigChange={setConfig} onConnect={handleConnect} />
      </Show>

      <Show when={!props.collapsed && showBridgeStatus() && config().transport === 'websocket' && config().wsUrl}>
        <BridgeStatusPanel
          wsUrl={bridgeCatUrl(config().wsUrl)}
          connected={state().connected}
          audioBridge={props.audioBridge}
          iqBridge={props.iqBridge}
          getBridgeStatus={cat.getBridgeStatus} resetBridge={cat.resetBridge}
          getBridgeInfo={cat.getBridgeInfo}
          setBridgeWifiConfig={cat.setBridgeWifiConfig} setBridgeCatBaud={cat.setBridgeCatBaud}
          clearBridgePaEmergency={cat.clearBridgePaEmergency}
          setBridgeInputMode={cat.setBridgeInputMode}
        />
      </Show>

      <Show when={!props.collapsed && showPABias() && state().connected && config().rigProfile === 'usdx-blackbrick'}>
        <PABiasPanel
          getPABias={cat.getPABias} setPABias={cat.setPABias}
          getFactoryDefaults={cat.getFactoryDefaults} onFactoryReset={handleFactoryReset}
          onOpenCalibration={handleOpenCalibration}
          getTxTimeout={cat.getTxTimeout} setTxTimeout={cat.setTxTimeout}
        />
      </Show>

      <Show when={!props.collapsed && showCalibration() && state().connected && config().rigProfile === 'usdx-blackbrick'}>
        <CalibrationWizard cat={cat} onClose={handleCloseCalibration} />
      </Show>
    </div>
  )
}
