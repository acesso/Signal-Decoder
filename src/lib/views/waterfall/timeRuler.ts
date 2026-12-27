// The waterfall's rolling UTC ruler (doc/plans/web-app-ui/PLAN.md, phase 3; the bridge's /band has
// the same in ui/bandv.js). Rows carry the time they arrived; row y is y / (px a second) older than
// the newest. The marks sit on whole UTC seconds, so they roll down with the rows: every second when
// there is room, highlighted at 5, 10 and 30 s (longer and brighter each), labelled as often as
// labels fit. The ruler sits outside the plot, beside it; the same marks give the plot's own faint
// time lines and the 3D view's labels along the terrain's side.

/** [every s, tick length on the label side, on the far side, colour] */
export const RULER_MARKS: ReadonlyArray<readonly [number, number, number, string]> = [
  [30, 16, 14, 'rgba(96,165,250,.95)'],
  [10, 11, 10, 'rgba(224,242,254,.8)'],
  [5, 7, 7, 'rgba(163,173,191,.7)'],
  [1, 3, 3, 'rgba(163,173,191,.35)'],
];
/** Label spacings to pick from: the first at least MIN_LABEL_PX apart. */
const LABEL_EVERY = [5, 10, 30, 60, 120, 300, 600];
const MIN_TICK_PX = 4;
const MIN_LABEL_PX = 26;

export interface RulerTick {
  /** UTC seconds */
  t: number;
  /** px below the newest row */
  y: number;
  /** the mark's period (30, 10, 5 or 1 s) */
  every: number;
  long: number;
  short: number;
  color: string;
  /** "hh:mm:ss" (or "hh:mm" when labels are a minute or more apart), on the labelled marks */
  label?: string;
}

/** UTC "hh:mm:ss" of a time in ms. */
export function utcHms(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/**
 * The ruler's marks: the newest row arrived at headMs, rows fall pxPerSec a second, the plot is
 * heightPx tall. Marks closer than 4 px are left out (the finer kinds first).
 */
export function rulerTicks(headMs: number, pxPerSec: number, heightPx: number): RulerTick[] {
  if (!(headMs > 0) || !(pxPerSec > 0) || !(heightPx > 0)) return [];
  const top = headMs / 1000;
  const first = RULER_MARKS.findIndex(([e]) => e * pxPerSec < MIN_TICK_PX);
  const marks = first < 0 ? RULER_MARKS : RULER_MARKS.slice(0, Math.max(1, first));
  const fine = marks[marks.length - 1][0];
  const lab = LABEL_EVERY.find((e) => e * pxPerSec >= MIN_LABEL_PX) ?? 3600;
  const out: RulerTick[] = [];
  for (let t = Math.floor(top / fine) * fine; ; t -= fine) {
    const y = (top - t) * pxPerSec;
    if (y > heightPx) break;
    const m = marks.find(([e]) => t % e === 0);
    if (!m) continue;
    const [every, long, short, color] = m;
    const tick: RulerTick = { t, y, every, long, short, color };
    if (t % lab === 0) tick.label = lab >= 60 ? utcHms(t * 1000).slice(0, 5) : utcHms(t * 1000);
    out.push(tick);
  }
  return out;
}

export interface RulerPaint {
  /** CSS px */
  width: number;
  height: number;
  /** which edge touches the plot: the ticks start there, the labels sit beyond them */
  plotSide: 'left' | 'right';
  dpr?: number;
  /** the labels' size (CSS px, default 9) */
  fontPx?: number;
  /** ticks only (the far gutter): the short lengths, no labels */
  short?: boolean;
}

/** Paint the ruler into a canvas beside the plot (sized here to width × height CSS px). */
export function paintTimeRuler(canvas: HTMLCanvasElement, ticks: RulerTick[], o: RulerPaint): void {
  const S = o.dpr ?? (typeof devicePixelRatio === 'number' ? devicePixelRatio : 1);
  const W = Math.round(o.width * S), H = Math.round(o.height * S);
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(S, 0, 0, S, 0, 0);
  ctx.clearRect(0, 0, o.width, o.height);
  const left = o.plotSide === 'left';
  ctx.textBaseline = 'middle';
  ctx.textAlign = left ? 'left' : 'right';
  const fp = o.fontPx ?? 9;
  for (const k of ticks) {
    const y = Math.round(k.y) + 0.5, len = o.short ? k.short : k.long;
    ctx.strokeStyle = k.color;
    ctx.lineWidth = k.every >= 30 ? 1.5 : 1;
    ctx.beginPath();
    if (left) { ctx.moveTo(0, y); ctx.lineTo(len, y); } else { ctx.moveTo(o.width - len, y); ctx.lineTo(o.width, y); }
    ctx.stroke();
    if (!o.short && k.label && y > 6 && y < o.height - 5) {
      ctx.fillStyle = k.every >= 30 ? '#bfdbfe' : k.every >= 10 ? '#e6e9f0' : 'rgba(163,173,191,.9)';
      ctx.font = `${k.every >= 30 ? '600 ' : ''}${fp}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.fillText(k.label, left ? len + 3 : o.width - len - 3, y);
    }
  }
}

/** Rows' real pace: an average of the gaps between pushes (the push loop runs on frames, so a row
 *  comes a little later than its nominal interval). */
export class RowClock {
  /** when the newest row arrived (ms, wall clock) */
  head = 0;
  private sec = 0;
  constructor(private nominalMs = 50) {}
  /** a row arrived now */
  push(now = Date.now()): void {
    const gap = this.head ? (now - this.head) / 1000 : 0;
    if (gap > 0 && gap < 5) this.sec = this.sec ? this.sec * 0.9 + gap * 0.1 : gap;
    this.head = now;
  }
  /** the nominal interval changed (the Speed control): start the average again */
  setNominal(ms: number): void { this.nominalMs = ms; this.sec = 0; }
  /** seconds a row */
  get secPerRow(): number { return this.sec || this.nominalMs / 1000; }
  /** px a second for rows stretched rows → heightPx */
  pxPerSec(rows: number, heightPx: number): number { return heightPx / rows / this.secPerRow; }
  /** px below the newest row of a time (ms) */
  yOf(ms: number, rows: number, heightPx: number): number { return (this.head - ms) / 1000 * this.pxPerSec(rows, heightPx); }
}
