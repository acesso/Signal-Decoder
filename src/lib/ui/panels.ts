// The movable panels' layout (doc/plans/web-app-ui/PLAN.md; the bridge's spiffs_data/panels.js):
// a row of panels in an order, each with a width weight, some full-row ("wide") and some
// collapsed to their header. Framework-free; kept per mode in the browser.
export interface PanelLayout {
  order: string[];
  weights: Record<string, number>;
  wide: string[];
  collapsed: string[];
}
export interface PanelDefaults { id: string; weight?: number; wide?: boolean }
export interface KeyValue { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

export const MIN_WEIGHT = 0.15;

/** The layout from the page's own panels and what was saved: saved order first, new panels at
 *  their own place, gone ones dropped; weights, wide and collapsed only for panels that exist. */
export function resolveLayout(defs: PanelDefaults[], saved?: Partial<PanelLayout> | null): PanelLayout {
  const ids = defs.map((d) => d.id), has = new Set(ids);
  const order = (Array.isArray(saved?.order) ? saved!.order : []).filter((id, i, a) => has.has(id) && a.indexOf(id) === i);
  ids.forEach((id, i) => {
    if (order.includes(id)) return;
    // after the panel that comes before it on the page, if that one is placed
    const prev = ids.slice(0, i).reverse().find((p) => order.includes(p));
    order.splice(prev ? order.indexOf(prev) + 1 : 0, 0, id);
  });
  const weights: Record<string, number> = {};
  for (const d of defs) {
    const w = saved?.weights?.[d.id];
    weights[d.id] = typeof w === 'number' && Number.isFinite(w) && w >= MIN_WEIGHT ? w : d.weight ?? 1;
  }
  const keep = (a: unknown) => (Array.isArray(a) ? a.filter((id) => has.has(id)) : null);
  return {
    order,
    weights,
    wide: keep(saved?.wide) ?? defs.filter((d) => d.wide).map((d) => d.id),
    collapsed: keep(saved?.collapsed) ?? [],
  };
}

/** Moves a panel before another (null: to the end). */
export function moveBefore(order: string[], id: string, before: string | null): string[] {
  if (id === before) return order;
  const o = order.filter((x) => x !== id);
  const i = before === null ? -1 : o.indexOf(before);
  o.splice(i < 0 ? o.length : i, 0, id);
  return o;
}

/** Shifts width from b to a (dw may be negative), neither below MIN_WEIGHT. */
export function shiftWeight(weights: Record<string, number>, a: string, b: string, dw: number): Record<string, number> {
  const total = weights[a] + weights[b];
  const wa = Math.min(total - MIN_WEIGHT, Math.max(MIN_WEIGHT, weights[a] + dw));
  return { ...weights, [a]: wa, [b]: total - wa };
}

export const toggle = (list: string[], id: string, on?: boolean) =>
  (on ?? !list.includes(id)) ? [...new Set([...list, id])] : list.filter((x) => x !== id);

export function loadLayout(store: KeyValue | null, key: string): Partial<PanelLayout> | null {
  try { return JSON.parse(store?.getItem(key) || 'null'); } catch { return null; }
}
export function saveLayout(store: KeyValue | null, key: string, l: PanelLayout) {
  try { store?.setItem(key, JSON.stringify(l)); } catch { /* full or private */ }
}
