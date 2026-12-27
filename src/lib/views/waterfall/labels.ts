// Labels on the waterfall (doc/plans/web-app-ui/PLAN.md, phase 3): FT decodes as their senders'
// callsigns, in the callsign colours, where the signal is: at its audio frequency, on the row of its
// window's start, so they roll down with the trace. Placed greedily, newest first: a label that
// would cover one already placed goes a line lower, up to four, else it is left out.

import { isCallWord } from '../../models/gridMemory';

/** A message's sender, for its label: "CQ [DX|POTA…] CALL …" → CALL, "TO FROM …" → FROM; null for a
 *  hashed call or none. */
export function senderOf(text: string): string | null {
  const w = String(text).trim().toUpperCase().split(/\s+/);
  let i = 1;
  if (w[0] === 'CQ' || w[0] === 'QRZ') { i = 1; while (i < w.length - 1 && !isCallWord(w[i])) i++; }
  const c = w[i];
  return c && !c.startsWith('<') && isCallWord(c) ? c : null;
}

/** How long an FT transmission lasts (s): its label goes where the trace ends. */
export const FT_TX_SECONDS: Record<string, number> = { ft8: 12.64, ft4: 4.48 };

export interface WfLabel {
  /** the signal's frequency, in the plot's axis units (audio Hz) */
  hz: number;
  /** when its trace started (ms, wall clock): the row it sits on */
  atMs: number;
  text: string;
  color: string;
}

export interface LabelPlot {
  /** CSS px */
  width: number;
  height: number;
  minHz: number;
  maxHz: number;
  /** px below the newest row of a time (ms) */
  yOf: (ms: number) => number;
}

/** y: the label's baseline; row: its time's row (where its tick goes) */
export interface PlacedLabel { x: number; y: number; w: number; row: number; label: WfLabel }

const FONT = '600 10px "JetBrains Mono", ui-monospace, monospace';
const CHAR_W = 6.2;   // JetBrains Mono at 10 px, for placing without a context (tests)
const H = 12;
const STACK = 4;

/** Where each label goes (left edge at its frequency, baseline just above its row), overlaps left out. */
export function placeLabels(labels: WfLabel[], p: LabelPlot, measure?: (s: string) => number): PlacedLabel[] {
  const span = p.maxHz - p.minHz;
  if (!(span > 0)) return [];
  const out: PlacedLabel[] = [];
  const sorted = [...labels].sort((a, b) => b.atMs - a.atMs);
  for (const l of sorted) {
    const x = ((l.hz - p.minHz) / span) * p.width;
    const y = p.yOf(l.atMs);
    if (x < -4 || x > p.width || y < H || y > p.height) continue;
    const w = (measure ? measure(l.text) : l.text.length * CHAR_W) + 8;
    const x0 = Math.min(x, p.width - w);
    // a label that would cover one already placed goes a line lower (up to STACK lines), else out
    for (let k = 0; k < STACK; k++) {
      const yk = y + k * H;
      if (yk > p.height) break;
      if (out.some((o) => x0 < o.x + o.w && o.x < x0 + w && yk - H < o.y && o.y - H < yk)) continue;
      out.push({ x: x0, y: yk, w, row: y, label: l });
      break;
    }
  }
  return out;
}

/** Paint the placed labels: a tick at the frequency, the call in its colour on a dark halo. */
export function paintLabels(ctx: CanvasRenderingContext2D, labels: WfLabel[], p: LabelPlot): void {
  ctx.font = FONT;
  const placed = placeLabels(labels, p, (s) => ctx.measureText(s).width);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const { x, y, row, label } of placed) {
    const fx = ((label.hz - p.minHz) / (p.maxHz - p.minHz)) * p.width;
    ctx.fillStyle = label.color;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(Math.round(fx) - 0.5, row - 9, 1.5, 9);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(10,13,20,.85)';
    ctx.strokeText(label.text, x + 4, y - 2);
    ctx.fillText(label.text, x + 4, y - 2);
  }
}

/** A 3D view's projection: x 0..1 across, age 0..1 (0 the newest row), height 0..1 → CSS px. */
export type Project3d = (x: number, age: number, h?: number) => [number, number] | null;

export interface TerrainPlot {
  minHz: number;
  maxHz: number;
  /** a time's age on the terrain, 0..1 (outside: not on it) */
  ageOf: (ms: number) => number;
  project: Project3d;
}

/** The labels over a 3D terrain: each lifted a little above its trace, newest first, overlaps left out. */
export function paintTerrainLabels(ctx: CanvasRenderingContext2D, labels: WfLabel[], p: TerrainPlot): void {
  const span = p.maxHz - p.minHz;
  if (!(span > 0)) return;
  ctx.font = FONT;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(10,13,20,.85)';
  const boxes: [number, number, number][] = [];
  for (const l of [...labels].sort((a, b) => b.atMs - a.atMs)) {
    const age = p.ageOf(l.atMs), x = (l.hz - p.minHz) / span;
    if (age < 0 || age > 1 || x < 0 || x > 1) continue;
    const at = p.project(x, age, 0.25);
    if (!at) continue;
    const w = ctx.measureText(l.text).width + 6;
    if (boxes.some(([bx, by, bw]) => at[0] < bx + bw && bx < at[0] + w && Math.abs(by - at[1]) < H)) continue;
    boxes.push([at[0], at[1], w]);
    ctx.fillStyle = l.color;
    ctx.strokeText(l.text, at[0] + 3, at[1]);
    ctx.fillText(l.text, at[0] + 3, at[1]);
  }
}
