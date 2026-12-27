// A mode's row of movable panels, as on the bridge's pages: each panel's header has a grip (⠿,
// drag to move it), a full-row toggle (⇔) and a collapse toggle (▾); the gaps between panels
// side by side resize them. The layout is kept per mode in this browser (src/lib/ui/panels.ts).
// Panel bodies stay mounted while collapsed or moved, so decoders and canvases keep running.
import { createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { loadLayout, moveBefore, resolveLayout, saveLayout, shiftWeight, toggle, type PanelLayout } from '$decoder-lib/ui/panels'

export interface PanelDef {
  id: string
  /** a string, or a function for a title with live parts */
  title: string | (() => JSX.Element)
  /** the header's other controls (counts, buttons), after the title */
  head?: () => JSX.Element
  body: () => JSX.Element
  /** the starting width share, side by side (the page's own) */
  weight?: number
  wide?: boolean
  /** extra classes for the body (e.g. its own flex layout) */
  bodyClass?: string
  /** extra classes for the panel (e.g. a minimum height) */
  class?: string
  /** the bridge LCD's view of this panel (lib/lcd/elementSource.ts), on the panel's box */
  lcdView?: string
}

const store = (() => {
  try {
    return window.localStorage
  } catch {
    return null
  }
})()

const relayout = () => requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))

/** `panels` is read once: build it once in the component, not inline in the JSX. */
export default function PanelRow(props: {
  layoutKey: string
  panels: PanelDef[]
  class?: string
  /** every open panel's height classes (a bounded height whose content scrolls), kept when a
   *  full-row panel puts the others on a line of their own */
  panelClass?: string
}): JSX.Element {
  const panels = props.panels
  const defs = new Map(panels.map((p) => [p.id, p]))
  const key = () => `layout:${props.layoutKey}`
  const [layout, setLayoutRaw] = createSignal<PanelLayout>(resolveLayout(panels, loadLayout(store, key())))
  const setLayout = (f: (l: PanelLayout) => PanelLayout) => {
    const l = f(layout())
    setLayoutRaw(l)
    saveLayout(store, key(), l)
  }
  const isWide = (id: string) => layout().wide.includes(id)
  const isCollapsed = (id: string) => layout().collapsed.includes(id)
  let rowEl: HTMLDivElement | undefined
  const [moving, setMoving] = createSignal<string | null>(null)

  // width resizing between two panels side by side
  function startResize(e: PointerEvent, a: string, b: string) {
    e.preventDefault()
    const x0 = e.clientX, w0 = layout().weights
    const width = rowEl?.offsetWidth || 1
    const sum = layout().order.filter((id) => !isWide(id) && !isCollapsed(id)).reduce((s, id) => s + w0[id], 0)
    const move = (ev: PointerEvent) => setLayout((l) => ({ ...l, weights: shiftWeight(w0, a, b, ((ev.clientX - x0) / width) * sum) }))
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      relayout()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // moving: the panel goes live to where the pointer is
  function startMove(e: PointerEvent, id: string) {
    e.preventDefault()
    setMoving(id)
    document.body.classList.add('ui-pdragging')
    const move = (ev: PointerEvent) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY)
      const t = el?.closest<HTMLElement>('[data-panel]')
      if (!t || !rowEl?.contains(t) || t.dataset.panel === id) return
      const r = t.getBoundingClientRect()
      const across = getComputedStyle(rowEl).flexDirection === 'row' && !isWide(t.dataset.panel!)
      const before = across ? ev.clientX < r.left + r.width / 2 : ev.clientY < r.top + r.height / 2
      const o = layout().order
      const ti = o.indexOf(t.dataset.panel!)
      const next = before ? t.dataset.panel! : (o[ti + 1] ?? null)
      if (next === id) return
      const n = moveBefore(o, id, next)
      if (n.join() !== o.join()) setLayout((l) => ({ ...l, order: n }))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      document.body.classList.remove('ui-pdragging')
      setMoving(null)
      relayout()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  onCleanup(() => document.body.classList.remove('ui-pdragging'))
  // Reset layout (resetPanelLayout): the mode's own layout back, live
  const onReset = (e: Event) => {
    if ((e as CustomEvent<string>).detail !== props.layoutKey) return
    setLayoutRaw(resolveLayout(panels, null))
    relayout()
  }
  window.addEventListener('panels-reset', onReset)
  onCleanup(() => window.removeEventListener('panels-reset', onReset))

  // the panel side by side before this one, if both take part in the width sharing
  const leftNeighbour = (id: string) => {
    const o = layout().order, i = o.indexOf(id)
    const p = i > 0 ? o[i - 1] : null
    return p && !isWide(p) && !isWide(id) && !isCollapsed(p) && !isCollapsed(id) ? p : null
  }

  return (
    <div ref={rowEl} class={`flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-stretch lg:gap-x-0 ${props.class ?? ''}`}>
      <For each={layout().order}>
        {(id) => {
          const d = defs.get(id)!
          const body = d.body()
          const head = d.head?.()
          const title = typeof d.title === 'function' ? d.title() : d.title
          return (
            <>
              <Show when={leftNeighbour(id)}>
                {(a) => (
                  <div class="group hidden w-3 shrink-0 cursor-col-resize touch-none items-center justify-center self-stretch lg:flex" onPointerDown={(e) => startResize(e, a(), id)} title="Drag to resize">
                    <div class="h-full w-px bg-ui-line transition-colors group-hover:bg-ui-acc/60" />
                  </div>
                )}
              </Show>
              <Show when={!leftNeighbour(id) && !isWide(id) && layout().order.indexOf(id) > 0 && !isWide(layout().order[layout().order.indexOf(id) - 1])}>
                <div class="hidden w-3 shrink-0 lg:block" />
              </Show>
              <section
                data-panel={id}
                data-lcd-view={d.lcdView}
                class={`flex min-w-0 flex-col rounded-lg border border-ui-line bg-ui-card p-3 transition-opacity sm:p-4 ${moving() === id ? 'opacity-55 outline-2 outline-dashed outline-ui-acc outline-offset-2' : ''} ${isCollapsed(id) ? 'lg:self-start pb-2 sm:pb-2' : `${d.class ?? ''} ${props.panelClass ?? ''}`}`}
                style={
                  isWide(id)
                    ? { 'flex-basis': '100%', 'flex-grow': 1 }
                    : isCollapsed(id)
                      ? { flex: '0 0 auto' }
                      : { 'flex-grow': layout().weights[id], 'flex-shrink': 1, 'flex-basis': '0%' }
                }
              >
                <header class={`flex min-h-6 items-center gap-2 ${isCollapsed(id) ? '' : 'mb-2'}`}>
                  <span class="cursor-grab touch-none select-none px-0.5 text-[13px] tracking-[-2px] text-ui-t3 hover:text-ui-t1" title="Drag to move this panel" onPointerDown={(e) => startMove(e, id)}>
                    ⠿
                  </span>
                  <h2 class="ui-h2 shrink-0 whitespace-nowrap">{title}</h2>
                  <div class={`flex min-w-0 flex-1 items-center justify-end gap-2 ${isCollapsed(id) ? 'hidden' : ''}`}>{head}</div>
                  <span class={`flex shrink-0 gap-0.5 ${isCollapsed(id) ? 'ml-auto' : ''}`}>
                    <button
                      type="button"
                      class={`hidden h-5 min-w-5 rounded border border-transparent px-1 text-[11px] leading-none hover:border-ui-line2 hover:text-ui-t1 lg:inline-block ${isWide(id) ? 'text-ui-t1' : 'text-ui-t3'}`}
                      title={isWide(id) ? 'Side by side' : 'Full row'}
                      onClick={() => {
                        setLayout((l) => ({ ...l, wide: toggle(l.wide, id) }))
                        relayout()
                      }}
                    >
                      ⇔
                    </button>
                    <button
                      type="button"
                      class="h-5 min-w-5 rounded border border-transparent px-1 text-[11px] leading-none text-ui-t3 hover:border-ui-line2 hover:text-ui-t1"
                      title={isCollapsed(id) ? 'Expand' : 'Collapse'}
                      aria-expanded={!isCollapsed(id)}
                      onClick={() => {
                        setLayout((l) => ({ ...l, collapsed: toggle(l.collapsed, id) }))
                        relayout()
                      }}
                    >
                      {isCollapsed(id) ? '▸' : '▾'}
                    </button>
                  </span>
                </header>
                <div class={`min-h-0 flex-1 ${d.bodyClass ?? 'flex flex-col'} ${isCollapsed(id) ? 'hidden' : ''}`}>{body}</div>
              </section>
            </>
          )
        }}
      </For>
    </div>
  )
}

/** Puts the mode's own layout back (its panel order, widths, full rows and collapsed panels). */
export function resetPanelLayout(layoutKey: string) {
  try {
    store?.removeItem(`layout:${layoutKey}`)
  } catch {
    /* private */
  }
  window.dispatchEvent(new CustomEvent('panels-reset', { detail: layoutKey }))
}
