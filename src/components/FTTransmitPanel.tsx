// Port of src/components/FTTransmitPanel.tsx (Next.js app).
import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js'
import { offerAnswer, setAnswerReady } from '$decoder-lib/ft/answerChannel'
import { txSink } from '../lib/audio/txSink'
import {
  createFTTransmit, loadMyCall, saveMyCall, loadMyGrid, saveMyGrid,
  loadAutoReply, saveAutoReply, loadBaseFreq, saveBaseFreq,
  loadAudioSinkKind, saveAudioSinkKind,
  type SentEntry,
} from '../lib/ft/useFTTransmit'
import {
  buildFTMessage, nextTxMsgType, parseFTMsg, isValidCallsign, needsHashedExchange, qsyAudioOffsetHz,
  classifyCallsign, baseCallsign, sameText, type Contact, type ContactMsg, type MsgType,
  MSG_TYPE_COLOR, MSG_TYPE_LABEL, gridToLatLon, haversineKm,
} from '$decoder-lib/ft/parser'
import { currentQso, exchangeWith, latestMessage, messagesToMe, sentTo } from '$decoder-lib/ft/conversation'
import { qsoLogRecords } from '$decoder-lib/ft/qsoLog'
import { registerLcdView } from '$decoder-lib/lcd/elementSource'
import { drawFtContact } from '$decoder-lib/lcd/views/ftContact'
import { drawFtSession, drawQsoOverlay, QsoAnnouncer, sessionQsos } from '$decoder-lib/lcd/views/ftSession'
import { useLcdFeed } from './lcd/LcdFeed'
import HeardChip from './HeardChip'
import { decodeSummary } from '$decoder-lib/ft/decodeSummary'
import { setTxLevelFollow, txLevelFollow } from '$decoder-lib/cat/txLevelFollow'
import { createHeard } from '$decoder-lib/ft/pskreporter/useHeard'
import { callsignCountry } from '$decoder-lib/ft/prefixes'
import { FT_WINDOW_SECONDS, DEFAULT_DECODER_PARAMS, type FTMode } from '$decoder-lib/ft/decoder'
import { fmtAbsHz } from '$decoder-lib/formatFreq'
import NumberField from './NumberField'
import type { AudioBridge } from '$decoder-lib/cat/useAudioBridge'
import type { AudioSinkKind } from '$decoder-lib/audio/audioSource'
import { parseModeLabel } from '$decoder-lib/audio/bridgeSlots'
import type { IQBridge } from '$decoder-lib/cat/useIQBridge'
import { bridgeTxLevel } from '$decoder-lib/audio/bridgeTxLevel'

// rAF-driven countdown: seconds until next window boundary, updated at ~4 Hz.
// Uses epoch time (not Date.getSeconds()) so it matches useFTTransmit's own
// boundary math (Date.now() % windowMs) exactly, with no minute-of-hour
// wraparound involved.
function useWindowCountdown(windowSec: () => number): () => number {
  const [secs, setSecs] = createSignal(0)
  let raf = 0
  let last = -1
  const tick = () => {
    const totalMs = windowSec() * 1000
    const elapsed = Date.now() % totalMs
    const remaining = (totalMs - elapsed) / 1000
    // At the exact zero-crossing instant, elapsed % totalMs collapses to 0,
    // which reads as "totalMs remaining" (a full window) instead of "we just
    // hit the boundary" — without this, the ring/ETA can flash the FULL
    // window value for one rAF tick right as a queued message actually fires,
    // making it look like TX happened a whole window early.
    const rounded = remaining >= windowSec() ? 0 : Math.ceil(remaining * 100) / 100 // 0.01s resolution
    if (rounded !== last) { last = rounded; setSecs(rounded) }
    raf = requestAnimationFrame(tick)
  }
  onMount(() => {
    raf = requestAnimationFrame(tick)
    onCleanup(() => cancelAnimationFrame(raf))
  })
  return secs
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function uid() { return Math.random().toString(36).slice(2, 9) }

const GRID_RE = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/i
const CALL_RE = /^[A-Z0-9]{1,3}[0-9][A-Z]{1,4}(\/[A-Z0-9]+)?$/i

function validCall(s: string) { return CALL_RE.test(s.trim().toUpperCase()) }
function validGrid(s: string) { return s === '' || GRID_RE.test(s.trim().toUpperCase()) }

// Floor-only parse for the Audio Hz field — no live upper clamp and no
// step: NumberField's default min/max clamp (applied per keystroke) fought
// the operator mid-typing, same complaint already fixed for
// SignalAnalysisPanel's Width field via its own rawFreqParse. 0 is still
// enforced as a hard floor since a negative base frequency has no meaning
// for the encoder (see @e04/ft8ts's generateFT8Waveform, which only checks
// finiteness — nothing downstream else would catch it).
function nonNegativeFreqParse(raw: string): number | null {
  const n = parseFloat(raw)
  if (!Number.isFinite(n)) return null
  return Math.max(0, n)
}

// Convert lat/lon to 4-char Maidenhead grid square
function latLonToGrid(lat: number, lon: number): string {
  const adjLon = lon + 180
  const adjLat = lat + 90
  const fieldLon = Math.floor(adjLon / 20)
  const fieldLat = Math.floor(adjLat / 10)
  const squareLon = Math.floor((adjLon % 20) / 2)
  const squareLat = Math.floor(adjLat % 10)
  return String.fromCharCode(65 + fieldLon) +
         String.fromCharCode(65 + fieldLat) +
         squareLon.toString() +
         squareLat.toString()
}

const STATUS_COLOR: Record<string, string> = {
  idle:     '#6f7a8e',
  waiting:  '#eab308',
  encoding: '#60a5fa',
  playing:  '#16a34a',
}
const STATUS_LABEL: Record<string, string> = {
  idle:     'IDLE',
  waiting:  'WAIT',
  encoding: 'ENC',
  playing:  'TX',
}

// ── TX window progress ring (rAF-driven) ──────────────────────────────────────

function TxRing(props: { status: string; windowSec: number; playing: boolean }) {
  let svgEl: SVGSVGElement | undefined
  let raf = 0
  let prev = ''
  const r = 28, cx = 36, cy = 36
  const circ = 2 * Math.PI * r

  // Mirrored into plain locals by an effect running under this component's
  // owner, so the rAF loop below never reads props directly. The call site
  // passes computed expressions, which solid's JSX transform compiles to
  // lazy getters that build their memo on first access — and inside
  // requestAnimationFrame there is no Owner, so each access leaked an
  // undisposable computation ("computations created outside a
  // `createRoot` or `render`..."), once per frame while mounted.
  let status = props.status
  let windowSec = props.windowSec
  createEffect(() => {
    status = props.status
    windowSec = props.windowSec
  })

  onMount(() => {
    const tick = () => {
      const svg = svgEl
      if (!svg) { raf = requestAnimationFrame(tick); return }

      const totalMs  = windowSec * 1000
      // Epoch-based (not Date.getSeconds()) to match useFTTransmit's own
      // boundary math exactly. At the precise zero-crossing instant this
      // collapses to elapsed=0 — treat that as "just completed a full cycle"
      // (progress=1, nextMs=0), not "no time has elapsed" (which flashed an
      // empty ring / a full-window countdown for one rAF tick right as a
      // queued message actually fired).
      const rawElapsed = Date.now() % totalMs
      const wrapped  = rawElapsed === 0
      const elapsed  = wrapped ? totalMs : rawElapsed
      const progress = elapsed / totalMs
      const nextMs   = wrapped ? 0 : totalMs - elapsed
      const secVal   = (nextMs / 1000).toFixed(1)

      if (secVal === prev) { raf = requestAnimationFrame(tick); return }
      prev = secVal

      const color  = STATUS_COLOR[status] ?? '#6f7a8e'
      const filled = circ * progress

      svg.querySelector<SVGCircleElement>('.tx-arc')?.setAttribute('stroke', color)
      svg.querySelector<SVGCircleElement>('.tx-arc')?.setAttribute('stroke-dasharray', `${filled} ${circ - filled}`)
      const sec = svg.querySelector<SVGTextElement>('.tx-sec')
      if (sec) sec.textContent = status === 'idle' ? '--' : secVal
      const lbl = svg.querySelector<SVGTextElement>('.tx-lbl')
      if (lbl) { lbl.setAttribute('fill', color); lbl.textContent = STATUS_LABEL[status] ?? status.toUpperCase() }

      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    onCleanup(() => cancelAnimationFrame(raf))
  })

  const initColor = () => STATUS_COLOR[props.status] ?? '#6f7a8e'

  return (
    <svg ref={svgEl} width={72} height={72} viewBox="0 0 72 72" class="shrink-0">
      {/* Pulsing outer ring when actively transmitting */}
      <Show when={props.playing}>
        <circle cx={cx} cy={cy} r={r + 6} fill="none" stroke="#16a34a" stroke-width={2}
          opacity={0.4} class="animate-ping" style={{ 'animation-duration': '1s' }} />
      </Show>
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="#171d2b" stroke-width={5} />
      <circle class="tx-arc" cx={cx} cy={cy} r={r} fill="none"
        stroke={initColor()} stroke-width={5}
        stroke-dasharray={`0 ${circ}`} stroke-dashoffset={circ * 0.25} />
      <text class="tx-lbl" x={cx} y={cy - 4} text-anchor="middle" font-size="7.5"
        fill={initColor()} font-family="monospace" font-weight="bold">
        {STATUS_LABEL[props.status] ?? props.status.toUpperCase()}
      </text>
      <text x={cx} y={cy + 7} text-anchor="middle" font-size="11" fill="#e6e9f0"
        font-family="monospace" font-weight="bold">
        <tspan class="tx-sec">{props.status === 'idle' ? '--' : '0.0'}</tspan>
      </text>
      <text x={cx} y={cy + 16} text-anchor="middle" font-size="7" fill="#6f7a8e" font-family="monospace">
        {props.status !== 'idle' ? `/${props.windowSec}s` : ''}
      </text>
    </svg>
  )
}

// ── Output device selector ────────────────────────────────────────────────────

function OutputSelector(props: { value: string; onChange: (id: string) => void; supported: boolean }) {
  const [devices, setDevices] = createSignal<MediaDeviceInfo[]>([])

  createEffect(() => {
    if (!props.supported) return
    navigator.mediaDevices.enumerateDevices()
      .then(all => setDevices(all.filter(d => d.kind === 'audiooutput')))
      .catch(() => null)
  })

  return (
    // No fallback text when unsupported (Firefox, older Chrome) — that text
    // used to break the row's alignment wherever this renders; rendering
    // nothing keeps the layout intact, and "System default" output is
    // already the behavior when there's no device selection at all.
    <Show when={props.supported}>
      <select value={props.value} onChange={e => props.onChange(e.target.value)}
        class="bg-ui-page border border-ui-line2 rounded px-2 py-1 text-xs text-ui-t1 font-mono focus:outline-none focus:border-ui-acc2">
        <option value="">System default</option>
        <For each={devices()}>
          {d => (
            <option value={d.deviceId}>
              {d.label || `Output ${d.deviceId.slice(0, 8)}`}
            </option>
          )}
        </For>
      </select>
    </Show>
  )
}

// ── Suggestion builder ────────────────────────────────────────────────────────

// One entry in the QSO exchange thread shown under each suggestion
interface QSOStep {
  raw: string;       // message text
  mine: boolean;     // true = sent by us
  snr?: number;
  time: Date;
}

interface Suggestion {
  type: MsgType;
  message: string;
  label: string;
  callsign?: string;
  color?: string;
  isCQ?: boolean; // contact's last heard message was a CQ
  /** They CQ'd with a numeric QSY request we can honor — the TX Audio Hz to
   *  switch to when this suggestion is queued (never a rig retune). */
  qsyHz?: number;
  countryCode?: string;
  // true when the contact has directly addressed our callsign — warrants highlight
  repliedToMe: boolean;
  // recent exchange thread for this contact (newest last, up to ~4 entries)
  thread: QSOStep[];
  // for sorting
  maxSnr: number;
  latLon?: [number, number];
  // for filter chips: last-heard time and last message's frequency (absolute
  // Hz when a VFO was connected at decode time, bare audio offset otherwise)
  lastSeenMs: number;
  lastFreqHz?: number;
}

// Priority: stations actively in QSO with us rank above stations we merely heard.
function contactPriority(c: Contact, myCall: string): number {
  const myCallUp = myCall.toUpperCase()
  const repliedToUs = c.msgs.some(m => m.role === 'tx' && m.parsed.callee?.toUpperCase() === myCallUp)
  return repliedToUs ? 1 : 0
}

// When this station was last actually HEARD (its own transmissions only).
// c.lastSeen also updates when the station is merely ADDRESSED by someone
// else, which keeps long-gone stations looking "fresh" for as long as others
// keep calling them.
function lastHeardMs(c: Contact): number {
  for (let i = c.msgs.length - 1; i >= 0; i--) {
    if (c.msgs[i].role === 'tx') return c.msgs[i].windowStart.getTime()
  }
  return 0
}

/** How many lines a card's thread keeps when I have exchanged with the station (it scrolls). */
const THREAD_MAX = 40
/** Their latest messages to others shown in such a thread, for context. */
const THREAD_CONTEXT = 3
/** My TX as recorded twice (Sent Log and contact store) within this are one line. */
const THREAD_SAME_TX_MS = 2_000

function buildSuggestions(myCall: string, myGrid: string, contacts: Map<string, Contact>, vfoHz = 0, foxHound = false, sent: readonly SentEntry[] = []): Suggestion[] {
  const sugs: Suggestion[] = []

  sugs.push({
    type: 'cq',
    message: buildFTMessage('cq', myCall, '', undefined, myGrid),
    label: 'CQ',
    repliedToMe: false,
    thread: [],
    maxSnr: -99,
    lastSeenMs: 0,
  })

  const candidates = [...contacts.values()]
    .filter(c => isValidCallsign(c.callsign) && c.callsign.toUpperCase() !== myCall.toUpperCase())
    .sort((a, b) => {
      const pd = contactPriority(b, myCall) - contactPriority(a, myCall)
      if (pd !== 0) return pd
      return lastHeardMs(b) - lastHeardMs(a)
    })

  const myCallUp = myCall.toUpperCase()

  for (const c of candidates) {
    const theirMsgs  = c.msgs.filter(m => m.role === 'tx')
    // Never actually heard this station (it only ever appeared as someone
    // else's addressee) — we can't answer what we can't hear, and its
    // SNR/recency/frequency would all be another station's.
    if (theirMsgs.length === 0) continue
    const replieToUs = theirMsgs.filter(m => m.parsed.callee?.toUpperCase() === myCallUp)
    const ourMsgs    = c.msgs.filter(m => m.role === 'rx' && m.parsed.caller?.toUpperCase() === myCallUp)

    // Latest of their transmissions by timestamp — gate replays can append
    // released messages out of push order.
    const lastHeard = theirMsgs.reduce((latest, m) => m.windowStart > latest.windowStart ? m : latest, theirMsgs[0])

    const repliedToMe   = replieToUs.length > 0
    const lastOurMsg    = ourMsgs[ourMsgs.length - 1]
    // Abandoned exchange: after our last transmission to them, the most
    // recent thing we actually heard from them was addressed to someone
    // ELSE, not us — they've moved on (e.g. working another station).
    // Treating our last stale exchange as still "in progress" would have
    // the state machine forever propose "continue" (re-send RR73/report/etc)
    // for a QSO the other side already walked away from, so this resets to
    // a fresh "answer" instead of trusting a reply that's no longer current.
    const abandoned = !!lastOurMsg && lastHeard.windowStart > lastOurMsg.windowStart
      && lastHeard.parsed.callee?.toUpperCase() !== myCallUp
    // Only a message actually ADDRESSED TO US can advance the state machine —
    // e.g. a Fox reporting a different Hound (KQ4YOL) must never be read as
    // Fox reporting us just because it's their most recent transmission
    // overall. Falling back to theirMsgs here (instead of leaving lastRx
    // null) previously caused a stale "R+Report"/"RR73" suggestion to
    // resurface after re-calling a Fox who'd moved on to another station.
    const lastTheirMsg  = abandoned ? undefined : replieToUs[replieToUs.length - 1]
    const lastRx        = lastTheirMsg?.parsed.type ?? null
    const lastSent      = abandoned ? null : (lastOurMsg?.parsed.type ?? null)

    let nextTxType: ReturnType<typeof nextTxMsgType>
    if (!lastSent) {
      nextTxType = 'answer'
    } else {
      nextTxType = nextTxMsgType(lastSent, lastRx, foxHound)
      if (nextTxType === 'cq') continue
    }

    // Use best SNR across all their messages to us (not just the latest);
    // fall back to their last heard transmission (even if abandoned/to
    // someone else) rather than 0 — it's still the best signal data we have.
    const bestSnr  = replieToUs.length
      ? replieToUs.reduce((best, m) => m.snr > best ? m.snr : best, -99)
      : lastHeard.snr
    const reportDb = Math.round(bestSnr)
    // Hounds use the Fox's base call (KH7Z, not KH1/KH7Z), which also keeps the grid in the call.
    const message  = buildFTMessage(nextTxType, myCall, foxHound ? baseCallsign(c.callsign) : c.callsign, reportDb, myGrid)

    // Build exchange thread: interleave their direct messages and our replies,
    // sorted by time, keep the last 4 entries. When abandoned, append their
    // most recent transmission too (even though it's not addressed to us) —
    // otherwise the thread only ever shows OUR side of a stale exchange with
    // no visible sign they've since answered someone else.
    //
    // Once I have exchanged with the station either way, the thread is its
    // history with me (scrolling in the card, up to THREAD_MAX lines): my
    // side from the Sent Log too, every repeat of a message included, so my
    // calls do not rotate out of the contact's message ring while they keep
    // transmitting to others; plus their last few messages to others.
    type Line = { t: Date; raw: string; mine: boolean; snr?: number }
    const theirLine = (m: ContactMsg): Line => ({ t: m.windowStart, raw: m.raw, mine: false, snr: m.snr })
    const mine: Line[] = ourMsgs.map(m => ({ t: m.windowStart, raw: m.raw, mine: true }))
    for (const e of sentTo(c.callsign.toUpperCase(), sent)) {
      if (e.error) continue
      for (const w of e.windows?.length ? e.windows : [e.windowStart.getTime()]) {
        if (!mine.some(l => sameText(l.raw) === sameText(e.message) && Math.abs(l.t.getTime() - w) < THREAD_SAME_TX_MS)) mine.push({ t: new Date(w), raw: e.message, mine: true })
      }
    }
    const interacted = repliedToMe || mine.length > 0
    const threadMsgs: Line[] = (interacted
      ? [
          ...replieToUs.map(theirLine),
          ...theirMsgs.filter(m => m.parsed.callee?.toUpperCase() !== myCallUp).slice(-THREAD_CONTEXT).map(theirLine),
          ...mine,
        ]
      : theirMsgs.slice(-2).map(theirLine)
    ).sort((a, b) => a.t.getTime() - b.t.getTime())
      // One line per transmission, whatever recorded it (the Sent Log, the
      // contact store, my own receiver decoding my TX back).
      .filter((l, i, all) => !all.slice(0, i).some(p => p.mine === l.mine && sameText(p.raw) === sameText(l.raw) && l.t.getTime() - p.t.getTime() < THREAD_SAME_TX_MS))
      .slice(interacted ? -THREAD_MAX : -4)

    const thread: QSOStep[] = threadMsgs.map(m => ({ raw: m.raw, mine: m.mine, snr: m.snr, time: m.t }))

    const labelMap: Record<string, string> = foxHound
      ? { answer: 'Call Fox', report: 'Report', r_report: 'R+Report', rr73: 'RR73', tx73: '73' }
      : { answer: 'Answer',   report: 'Report', r_report: 'R+Report', rr73: 'RR73', tx73: '73' }

    const pfx = callsignCountry(c.callsign)
    const lastTxParsed = lastHeard.parsed
    // Honor a numeric QSY request when answering their CQ: move OUR TX audio
    // to where they said they're listening (pure Audio Hz — the VFO already
    // covers the whole passband, so the rig is never touched).
    const qsyHz = nextTxType === 'answer' && lastTxParsed?.type === 'cq'
      ? qsyAudioOffsetHz(lastTxParsed.cqTag, vfoHz) ?? undefined
      : undefined
    sugs.push({
      type: nextTxType as MsgType,
      message,
      label: labelMap[nextTxType] ?? 'Reply',
      callsign: c.callsign,
      color: c.color,
      countryCode: pfx?.countryCode,
      isCQ: lastTxParsed?.type === 'cq',
      qsyHz,
      repliedToMe,
      thread,
      // Their own transmissions only — an rx-role message's SNR/time/freq
      // belongs to whoever SENT it, not to this station.
      maxSnr: theirMsgs.reduce((best, m) => m.snr > best ? m.snr : best, -99),
      latLon: c.latLon,
      lastSeenMs: lastHeard.windowStart.getTime(),
      lastFreqHz: lastHeard.freq,
    })
  }

  return sugs
}

// Render a suggestion message with the user's callsign highlighted
function SugMsgText(props: { message: string; myCall: string; contactColor?: string }) {
  const upper = () => props.myCall.toUpperCase()
  return (
    <For each={props.message.trim().split(/\s+/)}>
      {(w, i) => {
        const sep = i() > 0 ? ' ' : ''
        if (upper() && w.toUpperCase() === upper()) {
          return (
            <span>
              {sep}
              <span class="font-bold px-0.5 rounded" style={{ color: '#f0e68c', background: 'rgba(240,230,140,0.13)' }}>{w}</span>
            </span>
          )
        }
        if (props.contactColor && w.toUpperCase() === w && w.length > 2 && /^[A-Z0-9/]+$/.test(w) && w !== 'CQ' && w !== 'RR73' && w !== 'RRR') {
          return <span><span class="font-bold" style={{ color: props.contactColor }}>{sep}{w}</span></span>
        }
        return <span>{sep}{w}</span>
      }}
    </For>
  )
}

// ── Main component ────────────────────────────────────────────────────────────

export interface TxStatus {
  status: string;       // 'idle' | 'waiting' | 'encoding' | 'playing'
  isRunning: boolean;
  queueLen: number;
  pendingReplies: number; // contacts that have messaged us but we haven't replied yet
  autoReply: boolean;
  autoCQ: boolean;
  autoCQIntervalMin: number;
  autoPTT: boolean;
  allowConsecutiveTx: boolean;
  windowSec: number;
  txAudioHz: number;    // current TX audio frequency in Hz (baseFreq)
  /** Pre-retune dial while Fake Split has the VFO moved, else null — the
   *  decoder stamps windows against this so a decode caught mid-transmission
   *  is not labelled against the transient dial. */
  txRetuneOriginalVfoHz: number | null;
}

interface FTTransmitPanelProps {
  mode: FTMode;
  contacts: Map<string, Contact>;
  vfoFrequency?: number;
  /** VFO plus the I/Q passband offset — the reference DECODED contact
   *  frequencies are stored against (see App.tsx's effectiveVfoHz). Used
   *  only for comparing against those; the real TX frequency and Fake
   *  Split still use vfoFrequency, since transmit goes out through the
   *  radio, not through the I/Q receive passband. */
  effectiveVfoHz?: number;
  audioBridge?: AudioBridge;
  /** For the "Suspend I/Q spectrum during TX" toggle — only shown while the
   *  bridge is actually in I/Q input mode (relocated here from
   *  RadioCATPanel.tsx's BridgeInputModeControl). */
  iqBridge?: IQBridge;
  /** CAT bridge WebSocket URL — rewritten to the bridge's plain HTTP control
   *  endpoints (not opened as a second WebSocket) so selecting "ESP32
   *  Bridge" as the TX output can upload the encoded message and trigger
   *  remote playback — see useFTTransmit.ts's uploadIfBridgeSink()/
   *  playBridgeSlotAndWait(). */
  bridgeWsUrl?: string;
  onMyCallChange?: (call: string) => void;
  onMyGridChange?: (grid: string) => void;
  onSetPTT?: (tx: boolean) => Promise<void>;
  /** CAT VFO frequency setter, for Fake Split's pre/post-TX retune — see
   *  useFTTransmit.ts's getOnSetFrequency and
   *  doc/FAKE_SPLIT_AND_WINDOW_PARITY_DESIGN.md. Undefined when CAT isn't
   *  connected, same gating as onSetPTT. */
  onSetFrequency?: (hz: number) => Promise<void>;
  /** Which CAT transport is active — 'serial' can't confirm a frequency
   *  change landed before Fake Split proceeds (see useRadioCAT.ts's
   *  setFrequency), so the chip warns rather than silently trusting it. */
  catTransportKind?: 'serial' | 'websocket';
  /** Brackets each keyed TX window — see useFTTransmit.ts's
   *  getOnTxWindowStart/End comment. App.tsx wires these to suspend/resume
   *  the bridge's /iq-data spectrum connection (real-hardware WiFi/I2S DMA
   *  contention — see loadSuspendIQDuringTx()). */
  onTxWindowStart?: () => void;
  onTxWindowEnd?: () => void;
  /** Fired with each completed transmission so it can be recorded in the
   *  contact store / QSO log — see useFTTransmit.ts's getOnSentMessage. */
  onSentMessage?: (msg: string, windowStart: Date, vfoHz: number, audioHz: number) => void;
  onStatusChange?: (s: TxStatus) => void;
  onReset?: (clearSentFn: () => void) => void;
  onBaseFreqHandle?: (setFn: (v: number, committed?: boolean) => void) => void;
}

export default function FTTransmitPanel(props: FTTransmitPanelProps): JSX.Element {
  const [myCall, setMyCallState]     = createSignal(loadMyCall())
  const [myGrid, setMyGridState]     = createSignal(loadMyGrid())
  const [baseFreq, setBaseFreqState] = createSignal(loadBaseFreq())
  // Tracks whether the LATEST baseFreq update is a final, committed value —
  // false while the TX marker is actively being dragged (see
  // SignalAnalysisPanel's onMarkerDrag comment). The syncParams() effect
  // below gates its real work (encode + upload to the bridge) on this
  // being true, so a live drag only ever moves the marker/updates the
  // displayed number — never fires a network request until the drag ends.
  // REAL HARDWARE INCIDENT this fixes (2026-08-28): every live drag tick
  // used to eventually trigger a full re-encode-and-upload (via a settle-
  // timer that fires on ANY pause mid-drag, not just at release), which
  // saturated the ESP32 bridge's WiFi link badly enough to crash/reboot it.
  const [baseFreqCommitted, setBaseFreqCommitted] = createSignal(true)
  const setBaseFreq = (v: number, committed = true) => {
    const clamped = Math.max(200, Math.min(3000, Math.round(v)))
    // batch() is load-bearing here, not a style preference: baseFreq and
    // baseFreqCommitted are two SEPARATE signals the syncParams effect
    // below reads together. Without batching, each setter below runs its
    // OWN synchronous effect re-run — the first (setBaseFreqState) would
    // re-run the effect with baseFreqCommitted() still holding its value
    // from BEFORE this call, before the second setter has a chance to
    // update it. Real hardware incident this fixes (2026-08-28): exactly
    // this unbatched-write race let the effect observe a stale
    // committed=true on live drag ticks, re-arming the 300ms encode/
    // upload timer mid-drag instead of only at the drag's real end —
    // reproduced against the physical ESP32 bridge (repeated /tx-audio
    // uploads roughly every 1.5s while the marker was being held and
    // dragged, well before release), which saturated its WiFi link badly
    // enough to crash/reboot it.
    batch(() => {
      setBaseFreqState(clamped)
      setBaseFreqCommitted(committed)
    })
    if (committed) saveBaseFreq(clamped) // no need to persist every live drag tick — only the final value
  }
  const [editMsg, setEditMsg]        = createSignal('')
  const [editLabel, setEditLabel]    = createSignal('')
  const [callErr, setCallErr]        = createSignal(false)
  const [gridErr, setGridErr]        = createSignal(false)
  const [isRunning, setIsRunning]    = createSignal(false)
  const [geoStatus, setGeoStatus]    = createSignal<'idle' | 'loading' | 'done' | 'denied'>('idle')

  const vfoFrequency = () => props.vfoFrequency ?? 0

  // Where TX audio actually plays: the local speaker, or out through the
  // ESP32 bridge's mic-send path (so the radio itself transmits it, no
  // local sound card/PA cabling needed). Only offered when a bridge
  // instance was actually passed in (App.tsx wires this up once
  // useRadioCAT/useAudioBridge are both lifted) — see audioSource.ts.
  // Shared with RTTY and SSTV (txSink.ts): one TX output for every mode.
  const hadStoredSinkKind = loadAudioSinkKind() !== null
  const audioSinkKind = txSink.kind
  const setAudioSinkKind = (v: AudioSinkKind) => saveAudioSinkKind(v)
  // Auto-picks 'bridge' the moment the bridge's audio connects, same
  // principle as App.tsx's handleStart() auto-connecting bridge audio for
  // decode — if CAT is set up to use the bridge, TX should go out through
  // the radio by default too, not silently play out the browser's own
  // speakers while the operator assumes it went out over the air. Only
  // fires on the transition into "connected" (not on every render/re-check
  // of playbackActive), so an operator who deliberately switches back to
  // "Local speaker" mid-session doesn't get overridden the next time some
  // other unrelated state change re-runs this effect. Skipped entirely once
  // a preference has ever been explicitly saved (including a prior
  // auto-pick) — reload-persistence means this auto-pick should only ever
  // happen once, the very first time a bridge is seen, not re-fire every
  // session and override a deliberate "Local speaker" choice.
  let sawBridgeConnected = false
  let autoPickedOnce = hadStoredSinkKind
  createEffect(() => {
    const connected = props.audioBridge?.state().playbackActive ?? false
    if (connected && !sawBridgeConnected && !autoPickedOnce) {
      setAudioSinkKind('bridge')
      autoPickedOnce = true
    }
    sawBridgeConnected = connected
  })
  const micHeldByManual = () => {
    const s = props.audioBridge?.state()
    return !!s && s.micActive && s.micOwner === 'manual'
  }

  const tx = createFTTransmit(
    () => props.mode,
    baseFreq,
    vfoFrequency,
    () => props.onSetPTT,
    () => props.onSetFrequency,
    audioSinkKind,
    () => props.bridgeWsUrl,
    () => props.onTxWindowStart,
    () => props.onTxWindowEnd,
    () => props.onSentMessage,
    // I/Q passband offset — the difference between the dial and what the
    // operator's Audio Hz is actually measured from. 0 for audio sources.
    () => (props.effectiveVfoHz ?? 0) > 0 && (props.vfoFrequency ?? 0) > 0
      ? (props.effectiveVfoHz as number) - (props.vfoFrequency as number)
      : 0,
  )

  // Who heard my transmissions, from PSK Reporter (doc/plans/tx-heard/PLAN.md).
  const heard = createHeard({ myCall, myGrid, sent: () => tx.state().sent, contacts: () => props.contacts })
  const hhmm = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit' })
  const heardStatus = () => {
    if (!heard.enabled()) return null
    const st = heard.status()
    if (st.failing && st.nextAt) return { text: 'PSK Reporter unreachable', title: `Retrying at ${hhmm(st.nextAt)}` }
    if (st.nextAt) return { text: st.okAt ? `heard checked ${hhmm(st.okAt)}` : 'heard check soon', title: `Next PSK Reporter check ${hhmm(st.nextAt)}` }
    return null
  }

  // Keep the auto-CQ cache in sync with mode/baseFreq changes. Debounced:
  // baseFreq (the "Audio Hz" field) commits on every single step-button
  // click and every keystroke while typing (see NumberField's onInput/step),
  // and syncParams() spawns a real encodeAsync() DSP encode — without this
  // debounce, holding/repeatedly clicking the step buttons queued a fresh
  // encode per click, almost all of them thrown away the instant the next
  // one superseded them (see rebuildAutoCQCache's staleness guard), causing
  // visible lag. Mode changes are rare/discrete (a dropdown pick), so only
  // baseFreq's rapid-fire case needs debouncing — but both go through the
  // same timer for one code path.
  //
  // baseFreqCommitted() gates this ENTIRELY while false — a live TX marker
  // drag must never start this timer at all, only the drag's own final
  // (committed) value at mouseup should. REAL HARDWARE INCIDENT this fixes
  // (2026-08-28): the previous version armed this timer on every drag tick
  // too, and since it's a settle-timer (fires 300ms after the LAST change,
  // not after a fixed delay from drag-start), any brief pause mid-drag —
  // not just release — was enough to let it fire, triggering a full
  // re-encode-and-upload burst mid-drag. That flooded the ESP32 bridge's
  // fragile WiFi link badly enough to crash/reboot it. Gating on
  // baseFreqCommitted() means NOTHING fires until the drag genuinely ends.
  let syncParamsTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    void props.mode
    void baseFreq()
    // Fake Split's sweet spot diverges from Audio Hz by design (see
    // useFTTransmit.ts's syncParams/fakeSplitChanged) — a toggle or
    // sweet-spot change alone (Audio Hz unchanged) still needs every
    // already-encoded entry re-encoded at the new effective tone.
    void tx.state().fakeSplit
    void tx.state().fakeSplitSweetSpotHz
    const committed = baseFreqCommitted()
    if (syncParamsTimer) clearTimeout(syncParamsTimer)
    if (!committed) return
    syncParamsTimer = setTimeout(() => tx.syncParams(), 300)
  })
  onCleanup(() => { if (syncParamsTimer) clearTimeout(syncParamsTimer) })

  // Register clearSent with parent so the global Reset button can clear TX history
  createEffect(() => {
    props.onReset?.(tx.clearSent)
  })

  // Expose setBaseFreq to the parent so the Audio Analysis panel's TX marker
  // (rendered as a sibling under FTDecoder, not a child of this panel) can
  // drag-adjust it directly.
  createEffect(() => {
    props.onBaseFreqHandle?.(setBaseFreq)
  })

  // dB <-> linear helpers (slider operates in dB, GainNode needs linear)
  const gainToDb = (g: number) => g <= 0 ? -60 : 20 * Math.log10(g)
  const dbToGain = (db: number) => db <= -60 ? 0 : Math.pow(10, db / 20)
  const txDb = createMemo(() => Math.round(gainToDb(tx.state().txGain)))
  // While the TX output is the bridge, the slider is the bridge's DAC level (bridgeTxLevel.ts).
  const levelDb = () => (bridgeTxLevel.active() ? bridgeTxLevel.db() : txDb())
  const setLevelDb = (db: number) => (bridgeTxLevel.active() ? bridgeTxLevel.set(db) : tx.setTxGain(dbToGain(db)))

  // Push persisted callsign/grid to parent on first render
  onMount(() => {
    if (myCall()) props.onMyCallChange?.(myCall())
    if (myGrid()) props.onMyGridChange?.(myGrid())
  })

  // Ask the device what it's actually holding in its TX slots, so a
  // freshly loaded page shows real staged content instead of four empty
  // rows — state.bridgeSlots is otherwise only ever written by THIS
  // session's own uploads. Keyed on the bridge URL rather than done once
  // on mount, since that URL usually isn't known yet at mount time (the
  // CAT panel resolves it after connecting).
  createEffect(() => {
    if (props.bridgeWsUrl) void tx.syncBridgeSlotsFromDevice()
  })

  // ── Geolocation on mount (if no saved grid) ──────────────────────────────
  onMount(() => {
    if (loadMyGrid() || typeof navigator === 'undefined' || !navigator.geolocation) return
    setGeoStatus('loading')
    navigator.geolocation.getCurrentPosition(
      pos => {
        const grid = latLonToGrid(pos.coords.latitude, pos.coords.longitude)
        setMyGridState(grid)
        saveMyGrid(grid)
        props.onMyGridChange?.(grid)
        setGeoStatus('done')
      },
      () => setGeoStatus('denied'),
      { timeout: 8000 },
    )
  })

  const setMyCall = (v: string) => {
    setMyCallState(v); saveMyCall(v); setCallErr(v !== '' && !validCall(v))
    props.onMyCallChange?.(v)
  }

  const setMyGrid = (v: string) => {
    setMyGridState(v); saveMyGrid(v); setGridErr(!validGrid(v))
    props.onMyGridChange?.(v)
  }

  createEffect(() => {
    const call = myCall()
    const grid = myGrid()
    // untrack() is load-bearing here, not a style preference — REAL
    // HARDWARE INCIDENT this fixes (2026-08-28): tx.setAutoCQMessage()
    // calls rebuildAutoCQCache() internally, which reads getBaseFrequency()
    // (a signal read) to encode+upload the auto-CQ cache at the CURRENT
    // base frequency. Without untrack(), that nested signal read gets
    // attributed to THIS effect by Solid's automatic dependency tracking —
    // any function an effect calls that reads a signal makes the effect
    // depend on that signal too, even though baseFreq never appears in
    // this effect's own source. That silently subscribed this effect to
    // baseFreq, so every live TX-marker-drag tick (baseFreq changing
    // dozens of times a second) re-ran this effect and re-fired a full
    // real encode+upload each time — completely bypassing the committed
    // gate on the OTHER effect (which correctly only reacts to committed
    // drag values), because this effect was never meant to react to
    // baseFreq changes AT ALL. Confirmed on real hardware: 9+ separate
    // uploads fired during one drag even after that gate was in place,
    // each one knocking the live /audio WebSocket connection offline.
    // untrack() ensures this effect's dependency list is exactly
    // {myCall, myGrid} as intended — a base-frequency change alone can no
    // longer trigger it.
    untrack(() => {
      if (call) tx.setAutoCQMessage(buildFTMessage('cq', call.toUpperCase(), '', undefined, grid.toUpperCase()))
    })
  })

  const canOperate = createMemo(() => validCall(myCall()) && validGrid(myGrid()) && props.mode !== 'FT2')

  const handleStart = async () => { if (!canOperate()) return; setIsRunning(true); await tx.start() }
  const handleStop  = () => { setIsRunning(false); tx.stop() }

  // ── Auto-reply ───────────────────────────────────────────────────────────────
  const [autoReply, setAutoReplyState] = createSignal(loadAutoReply())
  // Track the last-processed message fingerprint per callsign:
  // callsign -> "lastTheirMsgCount|lastOurMsgCount" so we re-fire when new messages arrive
  const autoReplied = new Map<string, string>()
  // Per-conversation TX audio pins (callsign → Hz), honoring QSY requests.
  // The global Audio Hz is never moved — only the messages belonging to the
  // pinned conversation encode at the requested frequency.
  const convAudioHz = new Map<string, number>()

  const setAutoReply = (v: boolean) => {
    setAutoReplyState(v)
    saveAutoReply(v)
    if (!v) autoReplied.clear()
  }

  // Reset seen-map when TX engine stops so replies fire again next session
  createEffect(() => {
    if (!isRunning()) autoReplied.clear()
  })

  // Report status to parent (for collapsed summary display)
  createEffect(() => {
    if (!props.onStatusChange) return
    const myCallUp = myCall().toUpperCase()
    let pendingReplies = 0
    for (const c of props.contacts.values()) {
      const addressedUs = c.msgs.some(m => m.role === 'tx' && m.parsed.callee?.toUpperCase() === myCallUp)
      if (addressedUs) pendingReplies++
    }
    props.onStatusChange({
      status: tx.state().status, isRunning: isRunning(), queueLen: tx.state().queue.length, pendingReplies, autoReply: autoReply(),
      autoCQ: tx.state().autoCQ, autoCQIntervalMin: tx.state().autoCQIntervalMin,
      autoPTT: tx.state().autoPTT, allowConsecutiveTx: tx.state().allowConsecutiveTx,
      windowSec: FT_WINDOW_SECONDS[props.mode] ?? 15, txAudioHz: baseFreq(),
      txRetuneOriginalVfoHz: tx.state().txRetuneOriginalVfoHz,
    })
  })

  createEffect(() => {
    // Fox auto-call answers its Fox even with Auto-Reply off, as WSJT-X's
    // Hound mode sends its R+report on its own.
    const foxOnly = !autoReply() && foxAutoActive()
    if ((!autoReply() && !foxOnly) || !isRunning() || !canOperate()) return
    const myCallUp = myCall().toUpperCase()
    const myGridUp = myGrid().toUpperCase()

    for (const contact of props.contacts.values()) {
      const callsign = contact.callsign.toUpperCase()
      if (callsign === myCallUp) continue
      if (foxOnly && callsign !== foxTarget()) continue

      // Their latest message to us, and what we last sent them (lib/ft/conversation.ts,
      // shared with the LCD's QSO view).
      const theirMsgsToUs = messagesToMe(contact, myCallUp)
      const lastTheirMsg = latestMessage(theirMsgsToUs)
      if (!lastTheirMsg) continue
      const lastTheirType = lastTheirMsg.parsed.type
      const lastSentMsg = sentTo(callsign, tx.state().sent)[0] ?? null

      // Fingerprint: re-fire whenever either side has a NEW latest message.
      // Never counts — the contact's 60-message ring rotates, so counts can
      // stay constant (one old dropped, one new added) across a new arrival.
      const fingerprint = `${lastTheirMsg.windowStart.getTime()}|${lastTheirType}|${lastSentMsg?.windowStart.getTime() ?? 0}`
      if (autoReplied.get(callsign) === fingerprint) continue

      // Turn-taking: only transmit when THEY spoke last. If our own message
      // is the newer one we're waiting on their reply — acting again here
      // would answer our own transmission and double-send every exchange.
      if (lastSentMsg && lastSentMsg.windowStart.getTime() >= lastTheirMsg.windowStart.getTime()) {
        autoReplied.set(callsign, fingerprint)
        continue
      }

      const lastSentType = lastSentMsg ? parseFTMsg(lastSentMsg.message).type : null

      // For the very first reply to a station, treat as if we just sent CQ
      const effectiveLastSent: MsgType = lastSentType ?? 'cq'
      const nextType = nextTxMsgType(effectiveLastSent, lastTheirType, foxHound())

      // 'cq' means complete or unrecognised — nothing to send
      if (nextType === 'cq') { autoReplied.set(callsign, fingerprint); continue }

      // Use best SNR from all their messages to us
      const bestSnr = theirMsgsToUs.reduce((best, m) => m.snr > best ? m.snr : best, -99)
      const message = buildFTMessage(nextType, myCallUp, callsign, Math.round(bestSnr), myGridUp)

      // Already queued → pending, nothing to add. NOTE: a matching entry in
      // the SENT log deliberately does NOT block — the peer repeating their
      // message means our earlier transmission was lost, and the correct
      // move is to re-send the exact same message (retry).
      if (tx.state().queue.some(e => e.message === message)) { autoReplied.set(callsign, fingerprint); continue }

      const labelMap: Record<string, string> = {
        answer: 'Answer', report: 'Report', r_report: 'R+Report', rr73: 'RR73', tx73: '73',
      }

      // The conversation moved on — drop any queued auto-reply to this
      // station that this message supersedes (e.g. a queued report when
      // they've already rogered), so the stale step never transmits.
      for (const e of tx.state().queue) {
        if (e.label.startsWith('Auto → ') && parseFTMsg(e.message).callee?.toUpperCase() === callsign) {
          tx.dequeue(e.id)
        }
      }

      autoReplied.set(callsign, fingerprint)
      // F/H: the R+report goes out at the frequency the Fox called me on.
      if (foxHound() && nextType === 'r_report' && callsign === foxTarget()) {
        const vfo = props.effectiveVfoHz ?? props.vfoFrequency ?? 0
        const audio = vfo > 0 && lastTheirMsg.freq > vfo ? lastTheirMsg.freq - vfo : lastTheirMsg.freq
        if (audio > 100 && audio < 5000) convAudioHz.set(callsign, Math.round(audio))
      }
      // Keep honoring a conversation's pinned QSY frequency across the exchange
      tx.enqueueFirst({
        id: uid(), message, label: `Auto → ${contact.callsign} (${labelMap[nextType] ?? nextType})`,
        audioHz: convAudioHz.get(callsign),
      })
    }
  })

  // ── The bridge's LCD ─────────────────────────────────────────────────────────
  // Two views made for the LCD (lib/lcd/elementSource.ts): "ft-session" on
  // this panel (lib/lcd/views/ftSession.ts: what the station does now, this
  // session's completed QSOs) and "ft-contact:<CALL>" on each contact card
  // (FTContactsPanel; lib/lcd/views/ftContact.ts: my QSO with that station and
  // its last messages), drawn here because the TX log lives here. Each QSO
  // that completes is announced with a "QSO n!" overlay over whatever the LCD
  // shows, whenever a bridge with an LCD is connected. The session is this
  // page's: it starts when the page opens.
  const QSO_OVERLAY_MS = 12_000
  const sessionStartMs = Date.now()
  const session = createMemo(() => sessionQsos(qsoLogRecords(), sessionStartMs))
  const lcdFeed = useLcdFeed()
  const announcer = new QsoAnnouncer()
  createEffect(() => {
    const all = session()
    const fresh = announcer.update(all)
    const feed = untrack(lcdFeed)
    if (fresh && feed) feed.overlay((g, tick) => drawQsoOverlay(g, tick, fresh, all.length), QSO_OVERLAY_MS)
  })
  onCleanup(registerLcdView('ft-session', {
    title: () => `${props.mode} SESSION`,
    draw: (g, tick) => {
      const st = tx.state()
      const nowMs = Date.now()
      drawFtSession(g, tick, {
        nowMs,
        windowSec: FT_WINDOW_SECONDS[props.mode] ?? 15,
        armed: isRunning(),
        txStatus: st.status,
        activity: currentQso(myCall(), props.contacts, st.sent, nowMs),
        sessionStartMs,
        session: session(),
        decodes: decodeSummary(),
      })
    },
  }))
  onCleanup(registerLcdView('ft-contact', {
    title: (call) => call,
    draw: (g, tick, call) => {
      const up = call.toUpperCase()
      const contact = props.contacts.get(call) ?? [...props.contacts.values()].find((c) => c.callsign.toUpperCase() === up)
      drawFtContact(g, tick, {
        nowMs: Date.now(),
        call: up,
        contact,
        exchange: exchangeWith(up, myCall().toUpperCase(), contact, tx.state().sent),
      })
    },
  }))

  // ── Suggestion sort / filter state ──────────────────────────────────────────
  type SugSort = 'default' | 'snr-hi' | 'snr-lo' | 'near' | 'far'
  const [sugSort,          setSugSort]          = createSignal<SugSort>('default')
  const [sugCountryFilter, setSugCountryFilter] = createSignal('')
  const [sugMyOnly,        setSugMyOnly]        = createSignal(false)
  const [sugCQOnly,        setSugCQOnly]        = createSignal(false)
  const [sugVfoOnly,       setSugVfoOnly]       = createSignal(false)
  const [sugLatestOnly,    setSugLatestOnly]    = createSignal(false)
  const [sugSpecialOnly,   setSugSpecialOnly]   = createSignal(false)
  // Fox/Hound (DXpedition) mode: compresses the call-in sequence — once Fox
  // reports us we jump straight to RR73 instead of the normal r_report step,
  // since Fox logs a Hound after one report and never round-trips an ack.
  const [foxHound,         setFoxHound]         = createSignal(false)
  // Fox auto-call (Hound side of DXpedition mode): the Fox is the station
  // whose "Call Fox" card was last clicked; while armed (FOX_ARM_MS, like
  // WSJT-X's "re-enable Tx at least once every two minutes"), the call is
  // re-queued every cycle until the Fox answers, and auto-reply carries the
  // QSO on (R+report at the Fox's frequency, done at its RR73).
  const FOX_ARM_MS = 2 * 60_000
  /** Fox ignores Hounds calling below this (FT8 DXpedition Mode User Guide). */
  const FOX_MIN_CALL_HZ = 1000
  const [foxAuto,   setFoxAuto]   = createSignal(false)
  const [foxTarget, setFoxTarget] = createSignal<string | null>(null)
  const [foxArmedUntil, setFoxArmedUntil] = createSignal(0)
  const [foxNow, setFoxNow] = createSignal(Date.now())
  const foxAutoActive = () => foxHound() && foxAuto() && !!foxTarget() && foxNow() < foxArmedUntil()
  const armFox = () => setFoxArmedUntil(Date.now() + FOX_ARM_MS)
  {
    const t = setInterval(() => setFoxNow(Date.now()), 1000)
    onCleanup(() => clearInterval(t))
  }
  createEffect(() => {
    if (!foxAutoActive() || !isRunning() || !canOperate()) return
    const fox = foxTarget()!
    const me = myCall().toUpperCase()
    const contact = props.contacts.get(fox)
      ?? [...props.contacts.values()].find((c) => baseCallsign(c.callsign.toUpperCase()) === fox)
    // The Fox answered since this arming (a report, or its RR73): auto-reply has it from here.
    const armedAt = foxArmedUntil() - FOX_ARM_MS
    const answered = props.contacts.get(fox)
    if (answered && messagesToMe(answered, me).some((m) => m.windowStart.getTime() >= armedAt - 60_000)) return
    // Hounds transmit in the other half of the minute from the Fox.
    const last = contact ? latestMessage(contact.msgs.filter((m) => m.role === 'tx')) : null
    if (last && props.mode === 'FT8') {
      const foxParity = Math.floor(last.windowStart.getTime() / 15_000) % 2
      const mine = foxParity === 0 ? 'odd' : 'even'
      if (tx.state().txWindowParity !== mine) tx.setTxWindowParity(mine)
    }
    const message = buildFTMessage('answer', me, fox, undefined, myGrid().toUpperCase())
    if (tx.state().queue.some((e) => e.message === message) || tx.state().status === 'playing') return
    if (!convAudioHz.has(fox) && baseFreq() < FOX_MIN_CALL_HZ) convAudioHz.set(fox, FOX_MIN_CALL_HZ + 200)
    tx.enqueue({ id: uid(), message, label: `Fox call → ${fox}`, audioHz: convAudioHz.get(fox) })
  })

  const SUG_LATEST_WINDOW_MS = 5 * 60_000

  const DISPLAY_LIMIT = 8

  const myCallUp = createMemo(() => myCall().toUpperCase())
  const myGridUp = createMemo(() => myGrid().toUpperCase())

  // A card's thread scrolls; the cards are rebuilt on every decode window, so
  // where each one was scrolled to is kept by callsign: at the newest lines
  // unless the operator scrolled up to read.
  const threadScroll = new Map<string, number>() // distance from the bottom, px
  const keepThreadScroll = (el: HTMLDivElement, call: string) => {
    queueMicrotask(() => { el.scrollTop = el.scrollHeight - el.clientHeight - (threadScroll.get(call) ?? 0) })
    el.addEventListener('scroll', () => threadScroll.set(call, el.scrollHeight - el.clientHeight - el.scrollTop), { passive: true })
  }

  // The Sent Log alone: tx.state() also changes with every TX status step,
  // and the suggestions need rebuilding only when what I sent changes.
  const sentLog = createMemo(() => tx.state().sent)
  const allSuggestions = createMemo(
    () => buildSuggestions(myCallUp(), myGridUp(), props.contacts, props.effectiveVfoHz ?? props.vfoFrequency ?? 0, foxHound(), sentLog()),
  )

  const myLatLon = createMemo(
    () => myGridUp() ? (gridToLatLon(myGridUp()) ?? null) : null,
  )

  // Build country list from non-CQ suggestions — only recomputes when suggestions change
  const sugCountryOptions = createMemo(() => Array.from(
    allSuggestions().filter(s => s.callsign && s.countryCode).reduce((acc, s) => {
      const pfx = callsignCountry(s.callsign!)
      if (pfx?.countryCode && pfx.country && pfx.flag) {
        const existing = acc.get(pfx.countryCode)
        acc.set(pfx.countryCode, existing
          ? { ...existing, count: existing.count + 1 }
          : { code: pfx.countryCode, country: pfx.country, flag: pfx.flag, count: 1 })
      }
      return acc
    }, new Map<string, { code: string; country: string; flag: string; count: number }>())
  .values()).sort((a, b) => b.count - a.count || a.country.localeCompare(b.country)))

  const distKm = (s: Suggestion): number =>
    (myLatLon() && s.latLon) ? haversineKm(myLatLon()!, s.latLon) : Infinity

  // Separate CQ (always first, never reordered/filtered) from contact suggestions
  const cqSug = createMemo(() => allSuggestions()[0])
  const contactSugs = createMemo(() => allSuggestions().slice(1))
  const suggestions = createMemo(() => {
    const vfo = props.effectiveVfoHz ?? props.vfoFrequency ?? 0
    const latestCutoff = Date.now() - SUG_LATEST_WINDOW_MS
    // A station that has directly answered our callsign is mid-QSO with us —
    // the discovery chips (CQ only, special, country, VFO, latest) exist to
    // narrow down who to call next, not to hide someone we already owe a
    // reply to. Only sugMyOnly is exempted from this: it's the inverse ask
    // ("show me just my own contacts"), so repliedToMe already satisfies it.
    const filteredSugs = contactSugs().filter(s => {
      if (sugMyOnly() && s.thread.length === 0) return false
      if (s.repliedToMe) return true
      if (sugCountryFilter() && s.countryCode !== sugCountryFilter()) return false
      if (sugCQOnly() && !s.isCQ) return false
      // Same rule as the map's VFO-only pin filter: keep stations whose
      // last-heard absolute frequency falls in the passband around the live
      // VFO; audio-offset-only entries (no VFO at decode time) are excluded.
      if (sugVfoOnly() && vfo > 0) {
        if (!s.lastFreqHz || s.lastFreqHz <= 1_000_000) return false
        if (s.lastFreqHz < vfo + DEFAULT_DECODER_PARAMS.minHz ||
            s.lastFreqHz > vfo + DEFAULT_DECODER_PARAMS.maxHz) return false
      }
      if (sugLatestOnly() && s.lastSeenMs < latestCutoff) return false
      if (sugSpecialOnly() && !(s.callsign && classifyCallsign(s.callsign).kind !== 'standard')) return false
      return true
    })
    const sortedSugs = [...filteredSugs].sort((a, b) => {
      if (sugSort() === 'snr-hi') return b.maxSnr - a.maxSnr
      if (sugSort() === 'snr-lo') return a.maxSnr - b.maxSnr
      if (sugSort() === 'near')   return distKm(a) - distKm(b)
      if (sugSort() === 'far')    return distKm(b) - distKm(a)
      return 0 // default: keep buildSuggestions order (priority + recency)
    })
    // Pin replied-to contacts ahead of the display cap regardless of sort —
    // a station we're mid-QSO with must never scroll off because 70 other
    // stations happened to be heard more recently or sort earlier by SNR/distance.
    const replied    = sortedSugs.filter(s => s.repliedToMe)
    const notReplied = sortedSugs.filter(s => !s.repliedToMe)
    const shown = [...replied, ...notReplied].slice(0, DISPLAY_LIMIT - 1)
    return [cqSug(), ...shown]
  })

  const addSuggestion = (sug: Suggestion) => {
    if (!canOperate()) return
    if (foxHound() && sug.type === 'answer' && sug.callsign) {
      const fox = baseCallsign(sug.callsign.toUpperCase())
      if (foxTarget() !== fox) convAudioHz.delete(fox)
      setFoxTarget(fox)
      armFox()
    }
    if (tx.state().queue.some(e => e.message === sug.message)) return
    const cs = sug.callsign?.toUpperCase()
    if (sug.qsyHz !== undefined && cs) convAudioHz.set(cs, sug.qsyHz)
    const pinned = sug.qsyHz ?? (cs ? convAudioHz.get(cs) : undefined)
    tx.enqueue({ id: uid(), message: sug.message, label: sug.label, audioHz: pinned })
  }

  // the decode table's ↩ on a CQ (lib/ft/answerChannel.ts): this station's next step if it has one
  // (an answer to its CQ, or further on when a QSO with it runs), else a fresh answer
  onCleanup(offerAnswer((call) => {
    const sug = contactSugs().find(s => s.callsign?.toUpperCase() === call)
    if (sug) { addSuggestion(sug); return }
    const message = buildFTMessage('answer', myCall().toUpperCase(), call, undefined, myGrid().toUpperCase())
    addSuggestion({ type: 'answer', message, label: 'Answer', callsign: call, repliedToMe: false, thread: [], maxSnr: -99, lastSeenMs: Date.now() } as Suggestion)
  }))
  createEffect(() => setAnswerReady(canOperate()))

  const [customErr, setCustomErr] = createSignal('')

  const addCustom = () => {
    const msg = editMsg().trim().toUpperCase()
    if (!msg) return
    // The encoder silently truncates anything it can't pack as a structured
    // message to 13-char free text — refuse the known traps here instead of
    // transmitting a mangled message.
    const words = msg.split(/\s+/)
    if (words[0] !== 'CQ') {
      for (const w of words.slice(0, 2)) {
        if (!w.startsWith('<') && isValidCallsign(w) && needsHashedExchange(w)) {
          setCustomErr(`${w} doesn't fit a standard field — hash it: <${w}> (grids can't be sent alongside it)`)
          return
        }
      }
    }
    if (msg.length > 13 && !parseFTMsg(msg).clean) {
      setCustomErr('Not a standard FT8 form — free text is limited to 13 chars')
      return
    }
    setCustomErr('')
    if (tx.state().queue.some(e => e.message === msg)) return
    tx.enqueue({ id: uid(), message: msg, label: editLabel().trim() || msg })
    setEditMsg(''); setEditLabel('')
  }

  const windowSec   = createMemo(() => FT_WINDOW_SECONDS[props.mode] ?? 15)

  // Slot labels carry an owning-mode tag now that the bridge's slot pool is
  // shared with RTTY (and SSTV later) — see bridgeSlots.ts.
  const ftMode = () => (props.mode === 'FT4' ? 'FT4' : 'FT8')
  const slotMode = (label: string) => parseModeLabel(label).mode
  const slotDescription = (label: string) => parseModeLabel(label).description
  const isPlaying   = createMemo(() => tx.state().status === 'playing')
  const secToWindow = useWindowCountdown(windowSec)

  return (
    <div data-lcd-view="ft-session" class="space-y-3">

      {/* ── Top row: identity + ring + Output ── */}
      <div class="flex flex-wrap gap-3 items-end">

        {/* TX window ring */}
        <div class={`transition-opacity ${!isRunning() ? 'opacity-30' : ''}`}>
          <TxRing status={tx.state().status} windowSec={windowSec()} playing={isPlaying()} />
        </div>

        {/* Callsign */}
        <div class="flex flex-col gap-1">
          <label class="text-ui-t2 text-[10px] font-semibold tracking-wide">My Callsign</label>
          <input value={myCall()} onInput={e => setMyCall(e.currentTarget.value.toUpperCase())}
            placeholder="PU7FWT" maxLength={12}
            class={`bg-ui-page border rounded px-2 py-1.5 text-sm font-mono text-ui-t1 w-28 focus:outline-none focus:border-ui-acc2 ${callErr() ? 'border-ui-bad' : 'border-ui-line2'}`} />
          <Show when={callErr()}><span class="text-ui-bad text-[10px]">Invalid callsign</span></Show>
        </div>

        {/* Grid */}
        <div class="flex flex-col gap-1">
          <label class="text-ui-t2 text-[10px] font-semibold tracking-wide">
            My Grid
            <Show when={geoStatus() === 'loading'}><span class="ml-1 text-ui-t3">locating…</span></Show>
            <Show when={geoStatus() === 'done'}><span class="ml-1 text-ui-good2">✓ GPS</span></Show>
          </label>
          <input value={myGrid()} onInput={e => setMyGrid(e.currentTarget.value.toUpperCase())}
            placeholder="GG54" maxLength={6}
            class={`bg-ui-page border rounded px-2 py-1.5 text-sm font-mono text-ui-t1 w-20 focus:outline-none focus:border-ui-acc2 ${gridErr() ? 'border-ui-bad' : 'border-ui-line2'}`} />
          <Show when={gridErr()}><span class="text-ui-bad text-[10px]">Invalid grid</span></Show>
        </div>

        {/* Audio offset */}
        <div class="flex flex-col gap-1">
          <label class="text-ui-t2 text-[10px] font-semibold tracking-wide">Audio Hz</label>
          <NumberField value={baseFreq()}
            parse={nonNegativeFreqParse}
            onCommit={setBaseFreq}
            class="bg-ui-page border border-ui-line2 rounded px-2 py-1.5 text-sm font-mono text-ui-t1 w-24 focus:outline-none focus:border-ui-acc2" />
        </div>

        {/* TX gain */}
        <div class="flex flex-col gap-1">
          <label class="text-ui-t2 text-[10px] font-semibold tracking-wide">
            TX Level
            <span class="ml-1.5 font-mono text-ui-t1">{levelDb() === 0 ? '0 dB' : `${levelDb()} dB`}{bridgeTxLevel.active() ? ' · bridge DAC' : ''}</span>
          </label>
          <div class="flex items-center gap-2">
            <input type="range"
              min={-60} max={0} step={1}
              value={levelDb()}
              onInput={e => setLevelDb(Number(e.currentTarget.value))}
              class="w-28 accent-ui-acc2 cursor-pointer"
            />
          </div>
        </div>

        {/* Output device — sink select + OutputSelector + the I/Q-suspend
            checkbox all combined onto one row (were three stacked rows,
            taking noticeably more vertical space than the panel's other
            same-height blocks). The conditional warning paragraph is the
            one thing still allowed to wrap onto its own line below, since
            it's real text that needs room, not a compact control. */}
        <div class="flex flex-col gap-1">
          <label class="text-ui-t2 text-[10px] font-semibold tracking-wide">Output</label>
          <div class="flex items-center gap-2 flex-wrap">
            <Show when={props.audioBridge}>
              {/* The Bridge panel's own "Send Mic to Radio" and this TX sink both
                  claim the SAME underlying bridge mic-send session (one bridge
                  connection, one useAudioBridge instance) — whichever one stops
                  first would otherwise silently kill the other's audio path.
                  Block picking "ESP32 Bridge" here while the MANUAL session
                  (not our own TX sink) already holds it, rather than letting
                  them fight over it. */}
              <select
                value={audioSinkKind()}
                onChange={(e) => setAudioSinkKind(e.currentTarget.value as AudioSinkKind)}
                disabled={audioSinkKind() === 'speaker' && micHeldByManual()}
                class="bg-ui-page border border-ui-line2 rounded px-2 py-1 text-xs text-ui-t1 font-mono focus:outline-none focus:border-ui-acc2 disabled:opacity-50"
              >
                <option value="speaker">Local sound card (live)</option>
                <option value="bridge">Bridge (slotted)</option>
              </select>
            </Show>
            <div class={audioSinkKind() === 'bridge' ? 'opacity-40 pointer-events-none' : ''}>
              <OutputSelector value={tx.state().outputDeviceId} onChange={tx.setOutputDevice} supported={tx.state().sinkIdSupported} />
            </div>
            <Show when={bridgeTxLevel.active()}>
              <label class="flex items-center gap-1.5 text-[10px] text-ui-t2 whitespace-nowrap"
                title="Follow: after each transmission, at most one small TX level step from the radio's report (+2 dB when the carrier was gated off or below full power, −3 dB when the mic input passed 80%, −1 dB when the envelope was more than 12 dB above full power), between −40 and −6 dB, never during a transmission. TUNE also sets the level, in a dry run after the carrier.">
                <input type="checkbox" checked={txLevelFollow()} onChange={(e) => setTxLevelFollow(e.currentTarget.checked)} />
                Follow TX level
              </label>
            </Show>
          </div>
          <Show when={audioSinkKind() === 'speaker' && micHeldByManual()}>
            <p class="text-[9px] text-ui-hot max-w-[24rem]">
              "Send Mic to Radio" is active in the Bridge panel &mdash; stop it there first to free up the bridge's mic-send session for TX.
            </p>
          </Show>
        </div>

        {/* Start/Stop plus the ordinary numeric controls — the parts of "TX
            Engine" that are not on/off toggle chips (those are the 3-column
            grid below). flex-1 so this block takes up the slack instead of
            leaving a dead band between it and the chips. */}
        <div class="flex flex-1 items-end gap-2 flex-wrap">
          <Show when={!isRunning()} fallback={
            <button onClick={handleStop}
              class="px-3 py-1.5 rounded text-xs font-semibold bg-ui-bad2 text-white hover:bg-ui-bad transition-colors">
              Stop TX
            </button>
          }>
            <button onClick={handleStart} disabled={!canOperate()}
              class="px-3 py-1.5 rounded text-xs font-semibold bg-ui-acc text-ui-page hover:bg-ui-acc-t disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
              Start TX
            </button>
          </Show>
          {/* Pre-key (warm-up) delay — only meaningful with Auto-PTT */}
          <div class={`flex items-center gap-1 ${!tx.state().autoPTT ? 'opacity-40' : ''}`}
            title="Key PTT this many ms before the transmission starts, to let an external PA/relay warm up">
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Pre-key</span>
            <NumberField value={tx.state().preKeyMs}
              onCommit={tx.setPreKeyMs}
              disabled={!tx.state().autoPTT}
              min={0} max={2000} step={10}
              class="bg-ui-page border border-ui-line2 rounded px-1.5 py-1 text-xs font-mono text-ui-t1 w-14 focus:outline-none focus:border-ui-acc2 disabled:cursor-not-allowed" />
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">ms</span>
          </div>
          {/* Post-key (cool-down/hang) delay — only meaningful with Auto-PTT */}
          <div class={`flex items-center gap-1 ${!tx.state().autoPTT ? 'opacity-40' : ''}`}
            title="Hold PTT this many ms after the transmission ends before unkeying, to let an external PA/relay settle">
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Post-key</span>
            <NumberField value={tx.state().postKeyMs}
              onCommit={tx.setPostKeyMs}
              disabled={!tx.state().autoPTT}
              min={0} max={2000} step={10}
              class="bg-ui-page border border-ui-line2 rounded px-1.5 py-1 text-xs font-mono text-ui-t1 w-14 focus:outline-none focus:border-ui-acc2 disabled:cursor-not-allowed" />
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">ms</span>
          </div>
          {/* Auto-CQ interval — minimum minutes between unattended CQ
              transmissions. Was unlabeled and sat right after Start TX,
              far from its own Auto-CQ toggle (now in the chip grid to the
              right) — labeled and moved to the end of this row instead. */}
          <div class={`flex items-center gap-1 ${!tx.state().autoCQ ? 'opacity-40' : ''}`}
            title="Minimum time between automatic CQ transmissions">
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Auto-CQ every</span>
            {/* commitOnBlur for the same reason as Sweet Spot below:
                setAutoCQIntervalMin clamps to a minimum of 1, so typing the
                first digit of "10" committed 1 and snapped the field back.
                min/max stay for the spin buttons, which clamp deliberately. */}
            <NumberField value={tx.state().autoCQIntervalMin}
              onCommit={tx.setAutoCQIntervalMin}
              disabled={!tx.state().autoCQ}
              commitOnBlur
              min={1} max={60} step={1}
              class="bg-ui-page border border-ui-line2 rounded px-1.5 py-1 text-xs font-mono text-ui-t1 w-12 focus:outline-none focus:border-ui-acc2 disabled:cursor-not-allowed" />
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">min</span>
          </div>
          {/* Fake Split sweet-spot tone — the fixed frequency TX audio is
              always encoded at while Fake Split is on (see useFTTransmit.ts's
              fakeSplitSweetSpotHz and doc/FAKE_SPLIT_AND_WINDOW_PARITY_DESIGN.md).
              Only meaningful with Fake Split actually on — greyed out
              otherwise, same pattern as Pre-key/Post-key gating on Auto-PTT
              above. Bounds (300-2800 Hz) match setFakeSplitSweetSpotHz's own
              clamp, which mirrors the passband floor/ceiling most SSB TX
              audio chains enforce. */}
          <div class={`flex items-center gap-1 ${!tx.state().fakeSplit ? 'opacity-40' : ''}`}
            title="Fixed audio tone Fake Split always encodes at — the VFO shifts to compensate so your chosen TX frequency still goes out over the air">
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Sweet Spot</span>
            {/* commitOnBlur: setFakeSplitSweetSpotHz CLAMPS (via
                saveFakeSplitSweetSpotHz), so committing per keystroke made
                the field impossible to type in — the first digit of "1000"
                committed 1, the setter clamped to 300, and state pushed 300
                back into the input. Bounds are still enforced by that same
                setter; only the moment of commit moved. */}
            <NumberField value={tx.state().fakeSplitSweetSpotHz}
              onCommit={tx.setFakeSplitSweetSpotHz}
              disabled={!tx.state().fakeSplit}
              commitOnBlur
              class="bg-ui-page border border-ui-line2 rounded px-1.5 py-1 text-xs font-mono text-ui-t1 w-16 focus:outline-none focus:border-ui-acc2 disabled:cursor-not-allowed" />
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Hz</span>
          </div>
        </div>

        {/* Toggle chips. Three columns rather than two, and NOT pushed to
            the far right with ml-auto: at typical widths that left a wide
            empty band between the numeric controls and the chips, with the
            chips stacked tall against the panel edge. Sitting in the normal
            flex flow they pack against the controls and the row gets
            shorter instead of wider. */}
        <div class="grid grid-cols-3 gap-1.5">
          {/* Auto-CQ */}
          <div onClick={() => tx.setAutoCQ(!tx.state().autoCQ)}
            title="Automatically send CQ when the queue is empty"
            class="flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors"
            style={{
              'border-color': tx.state().autoCQ ? 'rgba(22,163,74,0.5)' : 'rgba(69,78,96,1)',
              background:  tx.state().autoCQ ? 'rgba(22,163,74,0.08)' : 'transparent',
            }}>
            <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${tx.state().autoCQ ? 'bg-ui-acc2' : 'bg-ui-hover'}`}>
              <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${tx.state().autoCQ ? 'translate-x-3' : 'translate-x-0.5'}`} />
            </div>
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Auto-CQ</span>
          </div>
          {/* Auto-PTT */}
          <div onClick={() => tx.setAutoPTT(!tx.state().autoPTT)}
            title={props.onSetPTT ? 'Automatically key radio PTT via CAT while transmitting' : 'Auto-PTT requires CAT connection'}
            class={`flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors ${!props.onSetPTT ? 'opacity-40' : ''}`}
            style={{
              'border-color': tx.state().autoPTT ? 'rgba(234,179,8,0.5)' : 'rgba(69,78,96,1)',
              background:  tx.state().autoPTT ? 'rgba(234,179,8,0.08)' : 'transparent',
            }}>
            <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${tx.state().autoPTT ? 'bg-ui-warn' : 'bg-ui-hover'}`}>
              <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${tx.state().autoPTT ? 'translate-x-3' : 'translate-x-0.5'}`} />
            </div>
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Auto-PTT</span>
          </div>
          {/* Consecutive TX */}
          <div onClick={() => tx.setAllowConsecutiveTx(!tx.state().allowConsecutiveTx)}
            title={tx.state().allowConsecutiveTx
              ? 'Consecutive TX on — transmits every window (turn off for single RX/TX radios)'
              : 'Consecutive TX off — one listen window between transmissions'}
            class="flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors"
            style={{
              'border-color': tx.state().allowConsecutiveTx ? 'rgba(239,68,68,0.5)' : 'rgba(69,78,96,1)',
              background:  tx.state().allowConsecutiveTx ? 'rgba(239,68,68,0.08)' : 'transparent',
            }}>
            <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${tx.state().allowConsecutiveTx ? 'bg-ui-bad' : 'bg-ui-hover'}`}>
              <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${tx.state().allowConsecutiveTx ? 'translate-x-3' : 'translate-x-0.5'}`} />
            </div>
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Consecutive TX</span>
          </div>
          {/* Auto-Reply */}
          <div onClick={() => setAutoReply(!autoReply())}
            title={autoReply()
              ? 'Auto-Reply on — automatically enqueues a reply when someone responds to your CQ'
              : 'Auto-Reply off — manually pick replies from suggestions'}
            class="flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors"
            style={{
              'border-color': autoReply() ? 'rgba(96,165,250,0.5)' : 'rgba(69,78,96,1)',
              background:  autoReply() ? 'rgba(96,165,250,0.08)' : 'transparent',
            }}>
            <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${autoReply() ? 'bg-ui-acc' : 'bg-ui-hover'}`}>
              <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${autoReply() ? 'translate-x-3' : 'translate-x-0.5'}`} />
            </div>
            <span class="text-[10px] text-ui-t2 whitespace-nowrap">Auto-Reply</span>
          </div>
          {/* Fake Split — see useFTTransmit.ts's fakeSplit state and
              doc/FAKE_SPLIT_AND_WINDOW_PARITY_DESIGN.md. Requires a live,
              frequency-reporting CAT connection (onSetFrequency AND a known
              VFO) — without either, there's nothing to retune. Warns rather
              than blocks when Auto-PTT is off (VFO would shift ahead of a
              manual/VOX key-up) or CAT is on serial transport (no
              confirmation the retune actually landed) — both real risks the
              operator should see, not silent failure modes. */}
          {(() => {
            const fakeSplitUsable = () => !!props.onSetFrequency && vfoFrequency() > 0
            const fakeSplitTitle = () => {
              if (!fakeSplitUsable()) return 'Fake Split requires a live CAT connection with a known VFO frequency'
              const warnings: string[] = []
              if (!tx.state().autoPTT) warnings.push('Auto-PTT is off — the VFO will retune before you key manually')
              if (props.catTransportKind === 'serial') warnings.push('serial CAT cannot confirm the retune landed — verify on the radio')
              const base = tx.state().fakeSplit
                ? `Fake Split on — TX audio always at ${tx.state().fakeSplitSweetSpotHz} Hz, VFO shifts so your chosen frequency still goes out over the air`
                : `Fake Split off — click to always transmit audio at a fixed ${tx.state().fakeSplitSweetSpotHz} Hz tone, shifting the VFO to preserve your chosen TX frequency`
              return warnings.length ? `${base} (${warnings.join('; ')})` : base
            }
            return (
              <div onClick={() => fakeSplitUsable() && tx.setFakeSplit(!tx.state().fakeSplit)}
                title={fakeSplitTitle()}
                class={`flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors ${!fakeSplitUsable() ? 'opacity-40' : ''}`}
                style={{
                  'border-color': tx.state().fakeSplit ? 'rgba(167,139,250,0.5)' : 'rgba(69,78,96,1)',
                  background:  tx.state().fakeSplit ? 'rgba(167,139,250,0.08)' : 'transparent',
                }}>
                <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${tx.state().fakeSplit ? 'bg-ui-vio2' : 'bg-ui-hover'}`}>
                  <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${tx.state().fakeSplit ? 'translate-x-3' : 'translate-x-0.5'}`} />
                </div>
                <span class="text-[10px] text-ui-t2 whitespace-nowrap">Fake Split</span>
              </div>
            )
          })()}
          {/* TX window parity — FT8 only (7.5s FT4 windows don't split into a
              clean 2-way parity — see the design doc). Always restricts to
              one parity or the other; allowConsecutiveTx above already
              covers "don't restrict windows," so there's no separate off
              state here. Seconds go in the tooltip, not the compact label. */}
          <Show when={props.mode === 'FT8'}>
            <div onClick={() => tx.setTxWindowParity(tx.state().txWindowParity === 'even' ? 'odd' : 'even')}
              title={tx.state().txWindowParity === 'even'
                ? 'Transmit only in windows starting at :00 and :30 — click to switch to Odd'
                : 'Transmit only in windows starting at :15 and :45 — click to switch to Even'}
              class="flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded border transition-colors"
              style={{
                'border-color': tx.state().txWindowParity === 'odd' ? 'rgba(34,197,94,0.5)' : 'rgba(69,78,96,1)',
                background:  tx.state().txWindowParity === 'odd' ? 'rgba(34,197,94,0.08)' : 'transparent',
              }}>
              <div class={`w-6 h-3 rounded-full transition-colors relative shrink-0 ${tx.state().txWindowParity === 'odd' ? 'bg-ui-good' : 'bg-ui-hover'}`}>
                <div class={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-transform ${tx.state().txWindowParity === 'odd' ? 'translate-x-3' : 'translate-x-0.5'}`} />
              </div>
              <span class="text-[10px] text-ui-t2 whitespace-nowrap">{tx.state().txWindowParity === 'even' ? 'Even' : 'Odd'}</span>
            </div>
          </Show>
        </div>
      </div>

      {/* Fake Split stale-restore warning — see useFTTransmit.ts's
          fakeSplitStaleRestoreHz/loadPendingFakeSplitRestoreHz comments.
          Means the app shut down (reload/crash) mid-TX before a Fake Split
          VFO shift was confirmed restored, so the radio may still be
          sitting on a shifted frequency with no other record of it
          anywhere. Kept to one compact line (not a full-width block banner
          like the error box below) — noticeable via the amber color and
          persisting until acted on, but not competing for space with the
          rest of the panel. */}
      <Show when={tx.state().fakeSplitStaleRestoreHz !== null}>
        <div class="flex items-center gap-1.5 text-[10px] text-ui-warn">
          <span>⚠ Fake Split VFO may not have been restored (interrupted mid-TX) — radio may still be shifted to {tx.state().fakeSplitStaleRestoreHz} Hz.</span>
          <Show when={props.onSetFrequency}>
            <button onClick={() => void tx.revertStaleFakeSplitVfo()}
              class="text-ui-warn underline hover:text-ui-warn shrink-0">
              Revert now
            </button>
          </Show>
          <button onClick={() => tx.dismissStaleFakeSplitVfo()}
            class="shrink-0 text-ui-t3 hover:text-ui-t1 px-1"
            title="Dismiss">✕</button>
        </div>
      </Show>

      {/* ── Active TX banner ── */}
      <Show when={isPlaying()}>
        <div class="flex items-center gap-3 bg-ui-good2/10 border border-ui-good2/40 rounded px-3 py-2">
          {/* Animated bar visualiser */}
          <div class="flex items-end gap-px h-5 shrink-0">
            <For each={Array.from({ length: 7 })}>
              {(_, i) => (
                <div class="w-1 bg-ui-good2 rounded-sm"
                  style={{
                    animation: `txBar 0.6s ease-in-out infinite alternate`,
                    'animation-delay': `${i() * 0.08}s`,
                    'min-height': '3px',
                  }}
                />
              )}
            </For>
          </div>
          <span class="text-ui-good2 text-xs font-mono font-bold">
            TRANSMITTING — {tx.state().queue[0]?.message ?? tx.state().sent[0]?.message ?? ''}
          </span>
          <style>{`
            @keyframes txBar {
              from { height: 3px; }
              to   { height: 20px; }
            }
          `}</style>
        </div>
      </Show>

      <Show when={props.mode === 'FT2'}>
        <div class="bg-ui-warn/10 border border-ui-warn/30 rounded p-2 text-ui-warn text-xs">
          FT2 encoding is not yet supported. Switch to FT8 or FT4 to transmit.
        </div>
      </Show>

      <Show when={tx.state().error}>
        <div class="bg-ui-bad2/10 border border-ui-bad/30 rounded p-2 text-ui-bad text-xs">
          {tx.state().error}
        </div>
      </Show>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">

        {/* ── Left: suggestions + composer ── */}
        <div class="space-y-3">
          <div class="flex items-center gap-2 flex-wrap">
            <div class="text-ui-t2 text-[10px] font-semibold uppercase tracking-wide">Suggested Messages</div>
            {/* Sort buttons */}
            <Show when={contactSugs().length > 1}>
              <div class="flex items-center gap-1 flex-wrap">
                <For each={([
                  { key: 'snr-hi', label: 'Strongest', title: 'Strongest signal first (highest SNR)' },
                  { key: 'snr-lo', label: 'Weakest',   title: 'Weakest signal first (lowest SNR)' },
                  { key: 'near',   label: 'Nearest',   title: myLatLon() ? 'Geographically closest first' : 'Nearest (set your grid first)' },
                  { key: 'far',    label: 'Farthest',  title: myLatLon() ? 'Geographically farthest first' : 'Farthest (set your grid first)' },
                ] as Array<{ key: SugSort; label: string; title: string }>)}>
                  {({ key, label, title }) => (
                    <button
                      onClick={() => setSugSort(s => s === key ? 'default' : key)}
                      title={title}
                      disabled={(key === 'near' || key === 'far') && !myLatLon()}
                      class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                        sugSort() === key
                          ? 'border-ui-acc/50 bg-ui-acc/15 text-ui-acc-t'
                          : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                      }`}
                    >
                      {label}
                    </button>
                  )}
                </For>
                {/* My conversations filter */}
                <Show when={contactSugs().some(s => s.thread.length > 0)}>
                  <button
                    onClick={() => setSugMyOnly(v => !v)}
                    title="Show only contacts that have exchanged with you"
                    class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                      sugMyOnly()
                        ? 'border-ui-acc-t/50 text-ui-acc-t bg-ui-acc-t/10'
                        : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                    }`}
                  >
                    My QSOs
                  </button>
                </Show>
                {/* CQ-only filter */}
                <Show when={contactSugs().some(s => s.isCQ)}>
                  <button
                    onClick={() => setSugCQOnly(v => !v)}
                    title="Show only stations that are calling CQ"
                    class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                      sugCQOnly()
                        ? 'border-ui-acc/50 bg-ui-acc/15 text-ui-acc-t'
                        : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                    }`}
                  >
                    CQ only
                  </button>
                </Show>
                {/* VFO passband filter — same rule as the map's VFO-only pins */}
                <Show when={(props.vfoFrequency ?? 0) > 0}>
                  <button
                    onClick={() => setSugVfoOnly(v => !v)}
                    title="Show only stations whose last-heard frequency falls inside the current VFO passband"
                    class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                      sugVfoOnly()
                        ? 'border-ui-acc-t/50 text-ui-acc-t bg-ui-acc-t/10'
                        : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                    }`}
                  >
                    VFO only
                  </button>
                </Show>
                {/* Recent-activity filter */}
                <button
                  onClick={() => setSugLatestOnly(v => !v)}
                  title="Show only stations heard in the last 5 minutes"
                  class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                    sugLatestOnly()
                      ? 'border-ui-vio/50 text-ui-vio bg-ui-vio/10'
                      : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                  }`}
                >
                  Latest
                </button>
                {/* Special/compound callsign filter */}
                <Show when={contactSugs().some(s => s.callsign && classifyCallsign(s.callsign).kind !== 'standard')}>
                  <button
                    onClick={() => setSugSpecialOnly(v => !v)}
                    title="Show only compound/special-event callsigns (nonstandard encoding)"
                    class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                      sugSpecialOnly()
                        ? 'border-ui-hot/50 text-ui-hot bg-ui-hot/10'
                        : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                    }`}
                  >
                    ✨ special
                  </button>
                </Show>
                {/* Fox/Hound (DXpedition) mode — compresses the reply sequence */}
                <button
                  onClick={() => setFoxHound(v => !v)}
                  title={foxHound()
                    ? 'Fox/Hound mode on — call-in jumps straight to RR73 once Fox reports you (Fox never round-trips an R+report ack)'
                    : 'Fox/Hound mode off — normal QSO sequence (report → R+report → RR73)'}
                  class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                    foxHound()
                      ? 'border-ui-good/50 text-ui-good bg-ui-good/10'
                      : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                  }`}
                >
                  🦊 F/H
                </button>
                <Show when={foxHound()}>
                  <button
                    onClick={() => { const on = !foxAuto(); setFoxAuto(on); if (on) armFox() }}
                    title={!foxTarget()
                      ? 'Fox auto-call: click the Fox\'s "Call Fox" card first to pick it, then switch this on'
                      : foxAutoActive()
                        ? `Calling ${foxTarget()} every cycle for ${Math.ceil((foxArmedUntil() - foxNow()) / 1000)} s more (click its card again to extend); once it reports you, the R+report goes out at its frequency and the QSO ends at its RR73. Click to stop.`
                        : `Fox auto-call: keep calling ${foxTarget()} for 2 minutes and answer it on its own, even with Auto-Reply off`}
                    class={`text-[9px] font-mono px-1.5 py-0.5 rounded border transition-colors ${
                      foxAutoActive()
                        ? 'border-ui-good/50 text-ui-good bg-ui-good/10 animate-pulse'
                        : foxAuto()
                          ? 'border-ui-warn2/50 text-ui-warn2'
                          : 'border-ui-line2 text-ui-t3 hover:text-ui-t2'
                    }`}
                  >
                    🦊 auto{foxAutoActive() ? ` ${Math.ceil((foxArmedUntil() - foxNow()) / 1000)}s` : ''}{foxTarget() ? ` ${foxTarget()}` : ''}
                  </button>
                </Show>
                {/* Country select */}
                <Show when={sugCountryOptions().length > 1}>
                  <select
                    value={sugCountryFilter()}
                    onChange={e => setSugCountryFilter(e.currentTarget.value)}
                    title="Filter suggestions by country"
                    class={`text-[9px] font-mono px-1 py-0.5 rounded border bg-ui-page transition-colors cursor-pointer ${
                      sugCountryFilter()
                        ? 'border-ui-warn/50 text-ui-warn'
                        : 'border-ui-line2 text-ui-t3'
                    }`}
                  >
                    <option value="">🌍 All</option>
                    <For each={sugCountryOptions()}>
                      {({ code, country, flag, count }) => (
                        <option value={code}>{flag} {country} ({count})</option>
                      )}
                    </For>
                  </select>
                </Show>
                <Show when={sugSort() !== 'default' || sugCountryFilter() || sugMyOnly() || sugCQOnly() || sugVfoOnly() || sugLatestOnly() || sugSpecialOnly()}>
                  <button
                    onClick={() => {
                      setSugSort('default'); setSugCountryFilter(''); setSugMyOnly(false); setSugCQOnly(false)
                      setSugVfoOnly(false); setSugLatestOnly(false); setSugSpecialOnly(false)
                    }}
                    class="text-[9px] font-mono px-1 py-0.5 rounded border border-ui-line2 text-ui-t3 hover:text-ui-t2"
                    title="Reset sort and filters"
                  >
                    ✕
                  </button>
                </Show>
              </div>
            </Show>
          </div>

          <div class="space-y-2">
            <For each={suggestions()}>
              {(sug) => {
                // Hashed (compound/special-call) conversations get a dashed
                // amber border — these exchange with <bracket> messages and
                // carry no grid, so they read differently on air.
                const isHashed = !!sug.callsign && needsHashedExchange(sug.callsign)
                const borderColor = sug.repliedToMe ? (sug.color ?? '#f0e68c') : isHashed ? 'rgba(251,146,60,0.55)' : '#454e60'
                const hoverBorder = sug.repliedToMe ? (sug.color ?? '#f0e68c') : isHashed ? '#fb923c' : '#3b82f6'
                let wrapEl: HTMLDivElement | undefined
                return (
                  <div ref={wrapEl}
                    class="rounded overflow-hidden"
                    style={{ border: `1px ${isHashed ? 'dashed' : 'solid'} ${borderColor}` }}>
                    {/* Thread — only shown when there's exchange history */}
                    <Show when={sug.thread.length > 0}>
                      <div class="bg-ui-page px-3 pt-2 pb-1 space-y-0.5 border-b max-h-[100px] overflow-y-auto" style={{ 'border-color': borderColor }}
                        ref={(el) => keepThreadScroll(el, sug.callsign ?? '')}>
                        <For each={sug.thread}>
                          {(step) => (
                            <div class={`flex gap-2 items-baseline text-[11px] font-mono ${step.mine ? 'justify-end' : 'justify-start'}`}>
                              <span class="text-ui-t3 text-[10px] shrink-0 tabular-nums">
                                {step.time.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                              </span>
                              <Show when={!step.mine}>
                                <span class="text-[10px] shrink-0" style={{ color: sug.color }}>
                                  {sug.callsign}
                                </span>
                              </Show>
                              <span class={`px-1.5 py-0.5 rounded text-[11px] ${step.mine ? 'bg-ui-good3/20 text-ui-good-t' : 'bg-ui-acc2/10 text-ui-acc-t'}`}>
                                {step.raw}
                              </span>
                              <Show when={step.mine}><span class="text-[10px] text-ui-t2 shrink-0">me</span></Show>
                              <Show when={!step.mine && step.snr !== undefined}>
                                <span class="text-[10px] shrink-0" style={{ color: step.snr! >= -5 ? '#16a34a' : step.snr! >= -15 ? '#eab308' : '#a3adbf' }}>
                                  {step.snr! > 0 ? '+' : ''}{step.snr!.toFixed(1)}dB
                                </span>
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                    {/* Action button */}
                    <button
                      onClick={() => addSuggestion(sug)}
                      disabled={!canOperate() || !isRunning()}
                      title={!isRunning() ? 'Start TX engine first' : undefined}
                      class="w-full text-left bg-ui-page hover:bg-ui-card disabled:opacity-40 disabled:cursor-not-allowed px-3 py-2 transition-colors group"
                      onMouseEnter={() => { if (wrapEl) wrapEl.style.borderColor = hoverBorder }}
                      onMouseLeave={() => { if (wrapEl) wrapEl.style.borderColor = borderColor }}
                    >
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-1.5 shrink-0">
                          <Show when={sug.repliedToMe}>
                            <span class="text-[10px]" title="They replied to you" style={{ color: sug.color }}>▶</span>
                          </Show>
                          <span class="text-ui-t2 text-[10px] font-semibold uppercase">{sug.label}</span>
                          <Show when={sug.qsyHz !== undefined}>
                            <span
                              class="text-[9px] font-mono px-1 py-px rounded border border-ui-warn/40 bg-ui-warn/10 text-ui-warn"
                              title={`They asked to be answered at ${sug.qsyHz} Hz — this conversation's messages transmit there; your Audio Hz setting stays put (rig untouched)`}
                            >
                              QSY {sug.qsyHz}Hz
                            </span>
                          </Show>
                          <Show when={(() => {
                            const cs = sug.callsign?.toUpperCase()
                            return sug.qsyHz === undefined && cs !== undefined && convAudioHz.has(cs)
                          })()}>
                            <span
                              class="text-[9px] font-mono px-1 py-px rounded border border-ui-warn/30 bg-ui-warn/5 text-ui-warn/80"
                              title="This conversation is pinned to the frequency they QSY'd to"
                            >
                              @{convAudioHz.get(sug.callsign!.toUpperCase())}Hz
                            </span>
                          </Show>
                          <Show when={sug.callsign}>
                            <span class="flex items-center gap-1 text-[10px] font-mono font-bold" style={{ color: sug.color }}>
                              {(() => {
                                const info = callsignCountry(sug.callsign!)
                                return info?.flag ? (
                                  <span class="text-sm leading-none" title={info.country}>{info.flag}</span>
                                ) : null
                              })()}
                              {sug.callsign}
                            </span>
                          </Show>
                        </div>
                        <span class="font-mono text-xs text-ui-t1 group-hover:text-white truncate">
                          <SugMsgText message={sug.message} myCall={myCall()} contactColor={sug.color} />
                        </span>
                      </div>
                    </button>
                  </div>
                )
              }}
            </For>
          </div>

          {/* Custom message */}
          <div class="border-t border-ui-line pt-3 space-y-2">
            <div class="text-ui-t2 text-[10px] font-semibold uppercase tracking-wide">Custom Message</div>
            <div class="flex gap-2">
              <input value={editMsg()} onInput={e => { setEditMsg(e.currentTarget.value.toUpperCase()); setCustomErr('') }}
                onKeyDown={e => e.key === 'Enter' && addCustom()}
                placeholder="CQ PU7FWT GG54" maxLength={40}
                class="flex-1 bg-ui-page border border-ui-line2 rounded px-2 py-1.5 text-xs font-mono text-ui-t1 focus:outline-none focus:border-ui-acc2" />
              <input value={editLabel()} onInput={e => setEditLabel(e.currentTarget.value)}
                placeholder="Label (opt)"
                class="w-28 bg-ui-page border border-ui-line2 rounded px-2 py-1.5 text-xs text-ui-t1 focus:outline-none focus:border-ui-acc2" />
              <button onClick={addCustom}
                disabled={!editMsg().trim() || !canOperate() || !isRunning()}
                class="px-3 py-1.5 text-xs font-semibold bg-ui-raise border border-ui-line2 hover:border-ui-acc2 text-ui-t1 rounded disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                Queue
              </button>
            </div>
            <Show when={customErr()}>
              <p class="text-ui-bad text-[10px]">{customErr()}</p>
            </Show>
            <p class="text-ui-t3 text-[10px]">
              Standard FT8/FT4 forms, any length · free text ≤ 13 chars · compound calls use {'<'}brackets{'>'}: {'<'}YS3/PY8WW{'>'} PU7FTW
            </p>
          </div>
        </div>

        {/* ── Right: queue + sent log ── */}
        <div class="space-y-3">
          {/* Bridge TX slot pool — only meaningful once the bridge is
              actually the TX output. Shows what's actually staged in each
              of the ESP32's 4 PSRAM slots so an operator can see (and
              clear) what would play if that slot were triggered. Populated
              both from this session's own uploads and, on mount, from the
              device itself (syncBridgeSlotsFromDevice()) — the firmware
              stores each slot's message/label/Hz alongside the audio, so a
              freshly loaded page can describe slots it never staged. */}
          <Show when={audioSinkKind() === 'bridge'}>
            <div class="rounded border border-ui-line bg-ui-page p-2">
              <div class="text-ui-t2 text-[10px] font-semibold uppercase tracking-wide mb-1.5">
                Bridge TX Slots
              </div>
              <div class="space-y-1">
                <For each={tx.state().bridgeSlots}>
                  {(slot) => (
                    <div class={`flex items-center gap-2 rounded px-1.5 py-1 border ${
                      slot.uploaded ? 'border-ui-line2' : 'border-ui-line opacity-50'
                    }`}>
                      <span class="text-[9px] font-mono text-ui-t3 w-3 shrink-0">{slot.slot}</span>
                      <div class="flex-1 min-w-0">
                        <div class="font-mono text-[10px] text-ui-t1 truncate">
                          {slot.uploaded ? slot.message : '— empty —'}
                        </div>
                        <Show when={slot.uploaded}>
                          <div class="text-ui-t3 text-[9px] truncate">
                            {[
                              slot.audioHz > 0 ? `${slot.audioHz} Hz` : null,
                              // Labels carry an owning-mode tag now that the
                              // pool is shared. Show the mode only when it
                              // ISN'T ours — "FT8 · CQ (auto)" in an FT panel
                              // is just noise, but a RTTY-staged slot needs
                              // to say so.
                              slotMode(slot.label) && slotMode(slot.label) !== ftMode() ? slotMode(slot.label) : null,
                              slotDescription(slot.label),
                            ].filter(Boolean).join(' · ')}
                          </div>
                        </Show>
                      </div>
                      <Show when={slot.uploaded}>
                        {/* Requeue a slot staged in an earlier session — the
                            message/Hz come back from the device itself, so this
                            works even for a slot this browser never staged.
                            NOT for another mode's slot, though: requeueing
                            re-encodes the stored text as an FT message, which
                            is meaningless for RTTY/SSTV audio. Clearing is
                            still allowed — the pool is shared, and an operator
                            must be able to free a slot from wherever they are. */}
                        <button onClick={() => tx.enqueueBridgeSlot(slot.slot)}
                          disabled={!!slotMode(slot.label) && slotMode(slot.label) !== ftMode()}
                          class="shrink-0 text-ui-t3 hover:text-ui-acc p-0.5 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:text-ui-t3"
                          title={slotMode(slot.label) && slotMode(slot.label) !== ftMode()
                            ? `Staged by ${slotMode(slot.label)} — requeue it from that mode's panel`
                            : 'Requeue — send this staged message on the next window'}>
                          <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8" />
                            <path d="M21 3v5h-5" />
                            <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16" />
                            <path d="M3 21v-5h5" />
                          </svg>
                        </button>
                        <button onClick={() => void tx.clearBridgeSlot(slot.slot)}
                          class="text-ui-t3 hover:text-ui-bad text-xs px-1 shrink-0" title="Remove from bridge">✕</button>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <div class="text-ui-t2 text-[10px] font-semibold uppercase tracking-wide flex items-center justify-between">
            <span>TX Queue</span>
            <span class="text-ui-t3">{tx.state().queue.length} pending</span>
          </div>

          {/* Auto-CQ virtual entry — always shown at top when active, separate from queue state */}
          <Show when={tx.state().autoCQ}>
            <div class="flex items-center gap-2 rounded px-2 py-1.5 border border-ui-good3/40 bg-ui-good3/5">
              <span class="text-[10px] font-mono w-5 shrink-0 flex items-center justify-center">
                <Show when={isPlaying() && tx.state().queue.length === 0} fallback={<span class="text-ui-good3">∞</span>}>
                  <span class="text-ui-good2">📡</span>
                </Show>
              </span>
              <div class="flex-1 min-w-0">
                <div class="font-mono text-xs text-ui-t1 truncate">{buildFTMessage('cq', myCall().toUpperCase(), '', undefined, myGrid().toUpperCase())}</div>
                <div class="text-ui-t3 text-[10px]">Auto-CQ · every {tx.state().autoCQIntervalMin} min</div>
              </div>
              <button onClick={() => tx.setAutoCQ(false)}
                class="text-ui-t3 hover:text-ui-bad text-xs px-1 shrink-0" title="Disable Auto-CQ">✕</button>
            </div>
          </Show>

          <Show when={tx.state().queue.length > 0} fallback={
            <Show when={!tx.state().autoCQ}>
              <div class="text-ui-t3 text-xs font-mono py-3 text-center border border-dashed border-ui-line rounded">
                No messages queued
              </div>
            </Show>
          }>
            <div class="space-y-1">
              <For each={tx.state().queue}>
                {(entry, idx) => {
                  // nextTxAtMs is the loop's own confirmed next-TX boundary for
                  // the head-of-queue entry — it's null whenever the upcoming
                  // window's skip/send decision has already been made as "skip"
                  // (forced listen window, or the queue was empty when that
                  // decision was made). Falling back to secToWindow() in that
                  // case would count down to a boundary nothing will actually
                  // send on, hit zero, and then restart a full window later —
                  // this instead keeps counting through to the REAL next
                  // opportunity once the loop reports one.
                  const baseEtaSec = createMemo(() => {
                    const tick = secToWindow() // tracked dependency: re-evaluate Date.now() every countdown tick
                    const at = tx.state().nextTxAtMs
                    return at !== null ? Math.max(0, (at - Date.now()) / 1000) : tick + windowSec()
                  })
                  const etaSec = createMemo(() => idx() === 0
                    ? (isPlaying() ? 0 : baseEtaSec())
                    : baseEtaSec() + idx() * windowSec())
                  const etaLabel = createMemo(() => isPlaying() && idx() === 0 ? 'TX' : `${etaSec().toFixed(2)}s`)
                  const isPending = () => entry.encodeStatus === 'pending'
                  const isError   = () => entry.encodeStatus === 'error'
                  return (
                    <div
                      class={`flex items-center gap-2 rounded px-2 py-1.5 border ${
                        idx() === 0 && isPlaying()
                          ? 'border-ui-good2/60 bg-ui-good2/5'
                          : idx() === 0
                            ? 'border-ui-acc2/50 bg-ui-acc2/5'
                            : 'border-ui-line bg-ui-page'
                      }`}>
                      {/* Status icon */}
                      <span class="text-[10px] font-mono w-5 shrink-0 flex items-center justify-center">
                        {idx() === 0 && isPlaying() ? (
                          <span class="text-ui-good2">📡</span>
                        ) : isPending() ? (
                          <svg class="animate-spin w-3 h-3 text-ui-warn" viewBox="0 0 24 24" fill="none">
                            <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3" stroke-dasharray="31.4 31.4" stroke-linecap="round" />
                          </svg>
                        ) : isError() ? (
                          <span class="text-ui-bad">!</span>
                        ) : idx() === 0 ? (
                          <span class="text-ui-acc2">▶</span>
                        ) : (
                          <span class="text-ui-t3">{idx() + 1}</span>
                        )}
                      </span>
                      <div class="flex-1 min-w-0">
                        <div class="font-mono text-xs text-ui-t1 truncate">{entry.message}</div>
                        <div class="text-ui-t3 text-[10px] truncate">
                          {isError() ? <span class="text-ui-bad">{entry.encodeError}</span> : entry.label}
                          <Show when={entry.audioHz !== undefined}>
                            <span class="ml-1 text-ui-warn" title="Pinned TX frequency for this conversation (QSY) — global Audio Hz unaffected">
                              @{entry.audioHz}Hz
                            </span>
                          </Show>
                        </div>
                      </div>
                      <div class="flex items-center gap-1.5 shrink-0">
                        <span class={`text-[10px] font-mono tabular-nums font-semibold ${
                          isPlaying() && idx() === 0 ? 'text-ui-good2' : 'text-white'
                        }`}>{etaLabel()}</span>
                        <Show when={idx() > 0}>
                          <button onClick={() => tx.moveUp(entry.id)}
                            class="text-ui-t3 hover:text-ui-t1 text-xs px-1" title="Move up">↑</button>
                        </Show>
                        <button onClick={() => tx.dequeue(entry.id)}
                          class="text-ui-t3 hover:text-ui-bad text-xs px-1" title="Remove">✕</button>
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>

          {/* Sent log — newest first, no enclosing box */}
          <Show when={tx.state().sent.length > 0}>
            <div class="mt-2 pt-2 border-t border-ui-line">
              <div class="text-ui-t2 text-[10px] font-semibold uppercase tracking-wide mb-1 flex items-center justify-between">
                <span>Sent Log</span>
                <span class="flex items-center gap-2 normal-case">
                  <Show when={heardStatus()}>
                    {(st) => <span class="font-normal text-ui-t3" title={st().title}>{st().text}</span>}
                  </Show>
                  <span class="text-ui-t3">{tx.state().sent.length}</span>
                </span>
              </div>
              <div class="space-y-px">
                <For each={tx.state().sent}>
                  {(entry) => {
                    const absFreq = entry.vfoHz > 0 ? entry.vfoHz + entry.audioHz : 0
                    const parsed  = parseFTMsg(entry.message)
                    const typeColor = MSG_TYPE_COLOR[parsed.type]
                    const typeLabel = MSG_TYPE_LABEL[parsed.type]
                    return (
                      <div class="flex items-center gap-1.5 text-[11px] font-mono py-0.5">
                        <span class="shrink-0 text-[10px] text-ui-t3 tabular-nums w-[56px]">
                          {entry.windowStart.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </span>
                        <span
                          class="shrink-0 px-1 py-px rounded text-[8px] font-bold w-[36px] text-center"
                          style={{ background: `${typeColor}1a`, color: typeColor }}
                        >
                          {typeLabel}
                        </span>
                        <span class={`truncate flex-1 ${entry.error ? 'text-ui-bad' : 'text-ui-t1'}`}>
                          {entry.message}
                        </span>
                        <Show when={heard.summary(entry)} fallback={
                          <Show when={heard.recent(entry)} fallback={
                            <Show when={heard.pendingUntil(entry)}>
                              {(at) => <span class="shrink-0 text-[10px] text-ui-t3" title={`PSK Reporter not checked for this TX yet: next check ${hhmm(at())}`}>⏳</span>}
                            </Show>
                          }>
                            {(sum) => <HeardChip summary={sum()} callee={parsed.callee} recent />}
                          </Show>
                        }>
                          {(sum) => <HeardChip summary={sum()} callee={parsed.callee} />}
                        </Show>
                        <span class="shrink-0 text-[10px] text-ui-t3">
                          {absFreq > 0 ? fmtAbsHz(absFreq) : `${entry.audioHz} Hz`}
                        </span>
                        <Show when={entry.error}>
                          <span class="shrink-0 text-[10px] text-ui-bad" title={entry.error}>⚠</span>
                        </Show>
                        <button
                          onClick={() => tx.enqueue({ id: uid(), message: entry.message, label: entry.label })}
                          class="shrink-0 text-ui-t3 hover:text-ui-acc p-0.5"
                          title="Requeue — resend this message"
                        >
                          <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8" />
                            <path d="M21 3v5h-5" />
                            <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16" />
                            <path d="M3 21v-5h5" />
                          </svg>
                        </button>
                      </div>
                    )
                  }}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  )
}
