// The FT map panel's views (doc/plans/web-app-ui/PLAN.md, phase 2), as on the bridge's /ft8:
// [ Globe | Map ]. The globe (lib/views/globe) and the Leaflet map with the QSO lines over it
// (lib/views/flatmap) both draw the QSO book (lib/models/qsos.ts), fed from the contacts'
// messages; the QSO list beside them picks which lines show (Ours, All live, None, or a row).
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import type L from 'leaflet'
import type { Contact, ContactMsg } from '$decoder-lib/ft/parser'
import { gridToLatLon } from '$decoder-lib/ft/parser'
import { callsignCountry } from '$decoder-lib/ft/prefixes'
import type { FTMode } from '$decoder-lib/ft/decoder'
import { QsoBook, STEP_LABEL, type Qso } from '$decoder-lib/models/qsos'
import { callGrids, contactColor } from '$decoder-lib/models/callGrids'
import { placeOf as atlasPlace } from '$decoder-lib/colors/callColor'
import { modeHue } from '$decoder-lib/colors/tracks'
import { GlobeView, localStore, type GlobeLayers, type GlobePlace } from '$decoder-lib/views/globe/GlobeView'
import type { QsoOverlay } from '$decoder-lib/views/flatmap/QsoOverlay'
import { landFrom, type Land } from '$decoder-lib/views/globe/land'
import { SOURCES, type GlobeSource } from '$decoder-lib/views/globe/styles'
import type { LatLon } from '$decoder-lib/views/globe/geom'
import FTLeafletMap, { type FTLeafletMapProps } from './FTLeafletMap'

type View = 'globe' | 'map'
const LS_VIEW = 'ft_map_kind'
const store = localStore('ft_')
const ME_COLOR = '#fde68a'
/** The offline land: the coastlines (their own chunk) as rings, once. */
let landP: Promise<Land> | null = null
const loadLand = () => landP ?? (landP = import('$decoder-lib/lcd/views/coastlines').then((m) => landFrom(m.COASTLINES)))
/** The stations shown as dots: heard within this long, the newest first, at most this many. */
const DOTS_S = 2 * 3600, DOTS_MAX = 600

const LAYER_LABELS: { k: keyof GlobeLayers; label: string; title?: string; web?: boolean }[] = [
  { k: 'lines', label: 'QSO lines' },
  { k: 'rings', label: 'Rings', title: '1 000 · 5 000 · 10 000 km round the selected station (or this one)' },
  { k: 'night', label: 'Day/night' },
  { k: 'labels', label: 'Labels' },
  { k: 'names', label: 'Names', web: true, title: 'Places, borders (online maps)' },
  { k: 'roads', label: 'Roads', web: true, title: 'Roads (online maps)' },
  { k: 'grid', label: 'Grid', title: 'The Maidenhead locator grid: fields, squares and subsquares as you zoom in' },
]

const ago = (s: number) => (s < 60 ? 'now' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h`)

interface Props {
  contacts: Map<string, Contact>
  mode: FTMode
  myCall?: string
  myGrid?: string
  selected: string | null
  onSelect: (call: string) => void
  height: number
  /** the flat map's own settings (tiles, terminator, pin colours) */
  leaflet: Omit<FTLeafletMapProps, 'contacts' | 'qsoOverlay' | 'onOverlay' | 'onSelect' | 'selected' | 'myCall'>
  /** the flat map's own controls, shown in Map view */
  mapControls?: JSX.Element
}

export default function FTQsoMap(props: Props): JSX.Element {
  const me = () => (props.myCall ?? '').trim().toUpperCase()
  const [view, setView] = createSignal<View>(localStorage.getItem(LS_VIEW) === 'map' ? 'map' : 'globe')
  const [glOk, setGlOk] = createSignal(true)
  const [src, setSrc] = createSignal<GlobeSource>(store.get<GlobeSource>('g_src', 'web'))
  const [layers, setLayers] = createSignal<GlobeLayers | null>(null)
  const [tick, setTick] = createSignal(0)
  const [tip, setTip] = createSignal<{ x: number; y: number; call: string; exact: boolean } | null>(null)
  let globeBox: HTMLDivElement | undefined
  let frameBox: HTMLDivElement | undefined
  let globe: GlobeView | undefined
  let overlay: QsoOverlay | undefined
  let lmap: L.Map | undefined

  // ── the QSO book, fed from the contacts' messages ──
  let changeQ = false
  const changed = () => {
    if (changeQ) return
    changeQ = true
    requestAnimationFrame(() => { changeQ = false; setTick((t) => t + 1); globe?.dirty(); overlay?.dirty() })
  }
  const book = new QsoBook({ myCall: me, onChange: changed }, store.get('g_ours', true))
  const fed = new WeakSet<ContactMsg>()
  createEffect(() => {
    const cs = props.contacts, mode = props.mode
    for (const c of cs.values()) for (const m of c.msgs) {
      if (m.role !== 'tx' || fed.has(m)) continue
      fed.add(m)
      book.add(m.raw, m.windowStart.getTime() / 1000, mode, null, false)
    }
    globe?.placesChanged()
    overlay?.dirty()
  })
  const pruneT = setInterval(() => { book.refreshMine(); book.prune(props.selected); setTick((t) => t + 1) }, 15000)
  createEffect(on(me, () => book.refreshMine(), { defer: true }))
  onCleanup(() => clearInterval(pruneT))

  // ── places and colours ──
  const home = (): LatLon | null => {
    const g = props.myGrid && gridToLatLon(props.myGrid)
    return g || props.contacts.get(me())?.latLon || null
  }
  const placeCache = new Map<string, { grid: string; p: GlobePlace | null }>()
  const placeOf = (call: string): GlobePlace | null => {
    if (call === me()) { const h = home(); if (h) return { p: h, exact: true, me: true } }
    const c = props.contacts.get(call), grid = c?.grid || callGrids.get(call) || ''
    const hit = placeCache.get(call)
    if (hit && hit.grid === grid && !(c?.latLon && !hit.p?.exact)) return hit.p
    let p: GlobePlace | null = null
    if (c?.latLon) p = { p: c.latLon, exact: true }
    else { const a = atlasPlace(call, grid); if (a) p = { p: [a.lat, a.lon], exact: a.how === 'grid' } }
    placeCache.set(call, { grid, p })
    return p
  }
  const colorOf = (call: string) => props.contacts.get(call)?.color || contactColor(call)
  const qsoColor = (q: Qso) => (q.mine ? '#60a5fa' : modeHue(q.mode))
  const stations = createMemo(() => {
    const now = Date.now(), out: { call: string; color: string; t: number }[] = []
    for (const c of props.contacts.values()) if (now - c.lastSeen.getTime() < DOTS_S * 1000) out.push({ call: c.callsign, color: c.color, t: c.lastSeen.getTime() })
    return out.sort((a, b) => b.t - a.t).slice(0, DOTS_MAX)
  })

  // ── the globe ──
  onMount(() => {
    if (!globeBox) return
    const g = new GlobeView(globeBox, {
      book,
      placeOf,
      stations: () => stations(),
      home,
      myCall: me,
      selected: () => props.selected,
      select: (call) => props.onSelect(call),
      qsoColor,
      label: (call, isMe) => {
        const el = document.createElement('span')
        el.textContent = call
        el.style.color = isMe ? ME_COLOR : colorOf(call)
        if (isMe) el.classList.add('me')
        return el
      },
      tip: (call, e, exact) => {
        if (!call || !frameBox) { setTip(null); return }
        const r = frameBox.getBoundingClientRect()
        setTip({ x: e.clientX - r.left, y: e.clientY - r.top, call, exact })
      },
      land: loadLand,
      store,
    })
    globe = g
    setLayers({ ...g.layers })
    setSrc(g.src)
    if (!g.ok) { setGlOk(false); setView('map') }
    onCleanup(() => { g.destroy(); globe = undefined })
  })
  createEffect(() => {
    const v = view()
    localStorage.setItem(LS_VIEW, v)
    globe?.setActive(v === 'globe')
    overlay?.setActive(v === 'map')
    if (v === 'map') requestAnimationFrame(() => lmap?.invalidateSize())
  })
  // a station selected (a card opened, a dot or a call clicked): the globe eases round to it
  createEffect(on(() => props.selected, (call) => {
    if (call) globe?.toStation(call)
    globe?.dirty(); overlay?.dirty(); setTick((t) => t + 1)
  }, { defer: true }))
  // a contact's colour comes from its place: the labels again when the contacts change
  createEffect(on(() => props.contacts, () => globe?.relabel(), { defer: true }))

  const setLayer = (k: keyof GlobeLayers, v: boolean) => {
    globe?.setLayer(k, v)
    setLayers((l) => (l ? { ...l, [k]: v } : l))
    overlay?.dirty()
  }

  // ── the QSO list ──
  const rows = createMemo(() => { tick(); return book.list(props.selected) })
  const shownKeys = createMemo(() => { tick(); return new Set(book.shown(props.selected).map((q) => q.key)) })
  const choose = (w: 'ours' | 'live' | 'none') => { book.choose(w); store.set('g_ours', book.sel.auto) }
  const clickRow = (q: Qso) => {
    const on = book.toggle(q.key, props.selected)
    if (!on) return
    if (view() === 'globe') globe?.toQso(q)
    else {
      const p = overlay?.path(q)
      if (p && lmap) lmap.fitBounds([p.pts[0], p.pts[p.pts.length - 1]], { padding: [40, 40], maxZoom: 7 })
    }
  }
  const placed = (q: Qso) => !!placeOf(q.a) && !!placeOf(q.b)
  const CallBtn = (p: { call: string }) => (
    <button class="font-bold hover:underline" style={{ color: colorOf(p.call) }}
      onClick={(e) => { e.stopPropagation(); props.onSelect(p.call) }} title={`${p.call}: its card`}>{p.call}</button>
  )

  const seg = (on: boolean) => on ? 'on' : ''
  return (
    <div class="flex flex-col gap-1">
      <div class="text-[10px] font-mono flex items-center gap-1.5 flex-wrap">
        <span class="ui-seg" title="The globe, or the flat map">
          <button class={seg(view() === 'globe')} disabled={!glOk()} title={glOk() ? 'The QSO globe' : 'The globe needs WebGL2'} onClick={() => setView('globe')}>Globe</button>
          <button class={seg(view() === 'map')} onClick={() => setView('map')}>Map</button>
        </span>
        <Show when={view() === 'globe' && layers()}>
          <span class="ui-seg" title="Satellite, Terrain and Streets: loaded by this browser from the internet (NASA GIBS, Esri, OpenStreetMap); Outline: offline">
            <For each={SOURCES}>{(s) => (
              <button class={seg(src() === s.v)} onClick={() => { setSrc(s.v); globe?.setSource(s.v) }}>{s.label}</button>
            )}</For>
          </span>
          <For each={LAYER_LABELS.filter((l) => !l.web || src() === 'web' || src() === 'terrain')}>{(l) => (
            <label class="flex items-center gap-1 text-ui-t2 cursor-pointer select-none" title={l.title}>
              <input type="checkbox" class="accent-ui-acc-t" checked={layers()![l.k]} onChange={(e) => setLayer(l.k, e.currentTarget.checked)} />
              {l.label}
            </label>
          )}</For>
        </Show>
        <Show when={view() === 'map'}>
          <label class="flex items-center gap-1 text-ui-t2 cursor-pointer select-none" title="The Maidenhead locator grid: fields, squares and subsquares as you zoom in">
            <input type="checkbox" class="accent-ui-acc-t" checked={!!layers()?.grid} onChange={(e) => setLayer('grid', e.currentTarget.checked)} />
            Grid
          </label>
          {props.mapControls}
        </Show>
      </div>
      <div class="flex gap-1.5 flex-wrap">
        <div ref={frameBox} class="relative flex-1 min-w-[240px] rounded overflow-hidden border border-ui-line bg-ui-canvas" style={{ height: `${props.height}px` }}
          onPointerLeave={() => setTip(null)}>
          <div ref={globeBox} class="absolute inset-0" style={{ display: view() === 'globe' ? 'block' : 'none' }} />
          <div class="absolute inset-0" style={{ display: view() === 'map' ? 'block' : 'none' }}>
            <FTLeafletMap
              showTerminator={props.leaflet.showTerminator}
              tileStyle={props.leaflet.tileStyle}
              newWindowMs={props.leaflet.newWindowMs}
              colorMode={props.leaflet.colorMode}
              vfoFilterHz={props.leaflet.vfoFilterHz}
              contacts={props.contacts}
              onSelect={props.onSelect}
              selected={props.selected}
              myCall={props.myCall}
              qsoOverlay={{
                book,
                placeOf,
                selected: () => props.selected,
                qsoColor,
                callColor: colorOf,
                labels: () => layers()?.labels ?? true,
                grid: () => !!layers()?.grid,
              }}
              onOverlay={(o, m) => { overlay = o; lmap = m; o.setActive(view() === 'map') }}
            />
          </div>
          <Show when={view() === 'globe' && tip()}>{(t) => {
            const c = () => props.contacts.get(t().call)
            const co = () => callsignCountry(t().call)
            return (
              <div class="absolute z-10 pointer-events-none rounded border border-ui-line2 bg-ui-raise/95 px-2 py-1 text-[11px] font-mono text-ui-t2 shadow-lg"
                style={{ left: `${Math.min(t().x + 14, (frameBox?.clientWidth ?? 400) - 180)}px`, top: `${t().y + 14}px` }}>
                <div class="font-bold" style={{ color: colorOf(t().call) }}>{t().call}</div>
                <div>{[c()?.grid, co() && `${co()!.flag} ${co()!.country}`].filter(Boolean).join(' · ')}</div>
                <Show when={!t().exact}><div class="italic text-ui-t3">placed by its call area or country</div></Show>
              </div>
            )
          }}</Show>
        </div>
        <div class="w-60 grow-0 shrink-0 flex flex-col rounded border border-ui-line bg-ui-card min-w-0" style={{ height: `${props.height}px` }}>
          <div class="flex items-center gap-1 px-1.5 py-1 border-b border-ui-line text-[10px] font-mono">
            <b class="text-ui-t1">QSOs</b>
            <span class="text-ui-t3">{(tick(), book.qsos.size) ? `· ${book.qsos.size}` : ''}</span>
            <span class="flex-1" />
            <span class="ui-seg">
              <button class={seg((tick(), book.sel.auto && !book.sel.live))} title="Only ours" onClick={() => choose('ours')}>Ours</button>
              <button class={seg((tick(), book.sel.live))} title="Every live QSO" onClick={() => choose('live')}>All live</button>
              <button title="No lines" onClick={() => choose('none')}>None</button>
            </span>
          </div>
          <div class="flex-1 overflow-y-auto text-[10px] font-mono">
            <For each={rows()} fallback={
              <div class="p-2 text-ui-t3 leading-snug">No QSOs heard yet: every exchange the page decodes (ours and other stations') shows here.</div>
            }>{(q) => {
              const on = () => shownKeys().has(q.key)
              return (
                <div role="button" tabindex="0"
                  class={`flex items-center gap-1 px-1.5 py-0.5 cursor-pointer border-l-2 hover:bg-ui-hover ${on() ? 'bg-ui-raise' : ''} ${placed(q) ? '' : 'opacity-50'}`}
                  style={{ 'border-left-color': on() ? qsoColor(q) : 'transparent' }}
                  title={placed(q) ? 'Click: its line' : 'No position for one of the calls yet'}
                  onClick={() => clickRow(q)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clickRow(q) } }}>
                  <span class="truncate flex-1 min-w-0"><CallBtn call={q.a} /> <span class="text-ui-t4">⇄</span> <CallBtn call={q.b} /></span>
                  <span class={q.done ? 'text-ui-good-t' : 'text-ui-t2'}>{(tick(), STEP_LABEL[q.step])}</span>
                  <span class="text-ui-t3 w-9 text-right">{(tick(), ago(Date.now() / 1000 - q.last))}</span>
                </div>
              )
            }}</For>
          </div>
        </div>
      </div>
    </div>
  )
}
