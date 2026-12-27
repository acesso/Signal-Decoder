// The QSO lines on a flat map (doc/plans/web-app-ui/PLAN.md, phase 2): the globe's lines on a
// canvas over the map (Leaflet's Mercator, or a plain lat/lon outline), glowing, a light per
// message from its sender, a new QSO's line drawn from the caller, and the Maidenhead grid.
// The map is the host's: it gives the projection and redraws this when it moves.
import { qsoFade, type Qso, type QsoBook } from '../../models/qsos';
import { gcPoints, type GlobePlace, type LatLon } from '../globe/geom';
import { GRID, GRID_FONT, locator, nameLevel } from '../globe/maidenhead';

export interface FlatProjection {
  /** the longitude at the view's centre */
  c: number;
  /** [x, y] in the box (CSS px) for [lat, lon] */
  at(lat: number, lon: number): [number, number];
  bounds: { w: number; e: number; s: number; n: number };
}

export interface FlatHost {
  book: QsoBook;
  placeOf(call: string): GlobePlace | null;
  selected(): string | null;
  qsoColor(q: Qso): string;
  callColor(call: string): string;
  /** the map shows this call itself already (its own marker) */
  marked(call: string): boolean;
  projection(W: number, H: number): FlatProjection | null;
  labels(): boolean;
  grid(): boolean;
}

interface Path { k: string; pts: LatLon[]; A: GlobePlace; B: GlobePlace }

const along = (s: [number, number][], f: number): [number, number] => {
  const x = Math.max(0, Math.min(1, f)) * (s.length - 1), i = Math.min(s.length - 2, Math.floor(x)), u = x - i;
  return [s[i][0] + (s[i + 1][0] - s[i][0]) * u, s[i][1] + (s[i + 1][1] - s[i][1]) * u];
};

export class QsoOverlay {
  private g: CanvasRenderingContext2D;
  private queued = false;
  private active = true;
  private paths = new WeakMap<Qso, Path>();
  private ro: ResizeObserver;

  constructor(private cv: HTMLCanvasElement, private host: FlatHost) {
    this.g = cv.getContext('2d')!;
    this.ro = new ResizeObserver(() => this.dirty());
    this.ro.observe(cv.parentElement ?? cv);
  }
  setActive(on: boolean) { this.active = on; if (on) this.dirty(); else this.g.clearRect(0, 0, this.cv.width, this.cv.height); }
  destroy() { this.active = false; this.ro.disconnect(); }

  dirty = () => {
    if (!this.queued && this.active && !document.hidden) {
      this.queued = true;
      requestAnimationFrame((t) => { this.queued = false; if (this.draw(t)) this.dirty(); });
    }
  };

  /** The great circle a → b as [lat, lon], longitudes unwrapped. */
  path(q: Qso): Path | null {
    const A = this.host.placeOf(q.a), B = this.host.placeOf(q.b);
    if (!A || !B) return null;
    const k = A.p.join() + ' ' + B.p.join(), old = this.paths.get(q);
    if (old && old.k === k) return old;
    const p = { k, pts: gcPoints(A.p, B.p, 48), A, B };
    this.paths.set(q, p);
    return p;
  }

  private glowDot(x: number, y: number, r: number, col: string, a: number) {
    const g = this.g, gr = g.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, a)})`); gr.addColorStop(0.25, col); gr.addColorStop(1, 'rgba(0, 0, 0, 0)');
    g.globalAlpha = Math.min(1, a); g.fillStyle = gr; g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.fill(); g.globalAlpha = 1;
  }

  /** the Maidenhead grid (lines of a longitude stay upright, of a latitude level, in Mercator and
   *  lat/lon alike), the levels and names as on the globe */
  private grid2d(pj: FlatProjection, W: number, H: number) {
    const g = this.g, bd = pj.bounds, X = (lon: number) => pj.at(0, lon)[0], Y = (lat: number) => pj.at(lat, pj.c)[1];
    const wpx = (dx: number) => X(dx) - X(0), hpx = (dy: number, lat: number) => Math.abs(Y(Math.max(-89, lat - dy / 2)) - Y(Math.min(89, lat + dy / 2)));
    const clat = (bd.s + bd.n) / 2;
    for (const L of GRID) {
      const k0 = Math.ceil((bd.w + 180) / L.dx), k1 = Math.floor((bd.e + 180) / L.dx), j0 = Math.ceil((Math.max(-90, bd.s) + 90) / L.dy), j1 = Math.floor((Math.min(90, bd.n) + 90) / L.dy);
      if (wpx(L.dx) < L.min || k1 - k0 > 900 || j1 - j0 > 900) break;
      g.strokeStyle = `rgba(251, 191, 36, ${L.a})`; g.lineWidth = L.lw;
      g.beginPath();
      for (let k = k0; k <= k1; k++) { const x = Math.round(X(k * L.dx - 180)) + 0.5; g.moveTo(x, 0); g.lineTo(x, H); }
      for (let j = j0; j <= j1; j++) { const y = Math.round(Y(j * L.dy - 90)) + 0.5; g.moveTo(0, y); g.lineTo(W, y); }
      g.stroke();
    }
    const fit = nameLevel((L) => [wpx(L.dx), hpx(L.dy, clat)]);
    if (!fit) return;
    const i0 = Math.floor((bd.w + 180) / fit.dx), i1 = Math.floor((bd.e + 180) / fit.dx), j0 = Math.floor((Math.max(-85, bd.s) + 90) / fit.dy), j1 = Math.floor((Math.min(85, bd.n) + 90) / fit.dy);
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 2500) return;
    g.font = GRID_FONT(fit.fs); g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    g.lineWidth = 3; g.strokeStyle = 'rgba(7, 9, 15, 0.75)'; g.fillStyle = 'rgba(253, 224, 140, 0.9)';
    for (let j = j0; j <= j1; j++) {
      const lat = (j + 0.5) * fit.dy - 90, y = Y(lat);
      if (y < -10 || y > H + 10 || fit.fs + 4 > hpx(fit.dy, lat) * 0.9) continue;
      for (let i = i0; i <= i1; i++) {
        const lon = (i + 0.5) * fit.dx - 180, x = X(lon), name = locator(lat, ((lon + 540) % 360) - 180, fit.n);
        g.strokeText(name, x, y); g.fillText(name, x, y);
      }
    }
    g.textAlign = 'start'; g.textBaseline = 'alphabetic';
  }

  private draw(t: number): boolean {
    if (!this.active) return false;
    const cv = this.cv, g = this.g, host = this.host;
    const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return false;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const pj = host.projection(W, H);
    if (!pj) return false;
    const now = performance.now(), sec = Date.now() / 1000, sel = host.selected(), named = new Map<string, [number, number, boolean]>();
    let anim = false;
    if (host.grid()) this.grid2d(pj, W, H);
    g.lineCap = 'round'; g.lineJoin = 'round';
    for (const q of host.book.shown(sel)) {
      const gq = this.path(q);
      if (!gq) continue;
      const fade = qsoFade(q, sec, !!sel && (q.a === sel || q.b === sel));
      if (fade <= 0) continue;
      const sh = Math.round((pj.c - gq.pts[gq.pts.length >> 1][1]) / 360) * 360;   // the copy nearest the view's centre
      const ab = gq.pts.map(([la, lo]) => pj.at(la, lo + sh));
      const col = host.qsoColor(q), live = !q.done && sec - q.last < 120;
      const ga = q.born ? now - q.born : 1e9;
      let head = 1, land = 0;
      if (ga < 2300) { const u = Math.min(1, ga / 1600); head = 1 - Math.pow(1 - u, 3); land = ga < 1600 ? 0 : 1 - (ga - 1600) / 700; anim = true; } else q.born = 0;
      const fw = q.bornDir !== undefined && q.bornDir < 0 && ga < 2300 ? ab.slice().reverse() : ab;
      let s = fw;
      if (head < 1) { const n = Math.max(2, Math.ceil(head * (fw.length - 1)) + 1); s = fw.slice(0, n - 1).concat([along(fw, head)]); }
      g.globalCompositeOperation = 'lighter';
      g.strokeStyle = col;
      for (const [w, a] of [[9, 0.07], [4.5, 0.16], [q.done ? 1.4 : 2, q.done ? 0.5 : 0.85]]) {
        g.globalAlpha = a * fade; g.lineWidth = w; g.beginPath();
        s.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.stroke();
      }
      g.globalAlpha = 1;
      if (head < 1) { const [x, y] = s[s.length - 1]; this.glowDot(x, y, 10, col, 1); }
      if (land > 0) { const [x, y] = fw[fw.length - 1]; this.glowDot(x, y, 8 + 14 * (1 - land), col, land); }
      q.pulses = q.pulses.filter((p) => now - p.t0 < 2600);
      for (const p of q.pulses.slice(-6)) {                    // a message: a light running from its sender
        const u = (now - p.t0) / 2000;
        if (u < 0 || u > 1.15) continue;
        const f = p.dir > 0 ? Math.min(1, u) : 1 - Math.min(1, u), a = 1.3 * (1 - Math.max(0, u - 1) / 0.15);
        for (let k = 4; k >= 0; k--) { const [x, y] = along(ab, f - p.dir * k * 0.012); this.glowDot(x, y, 4 + (k ? 2 : 6), col, a * (1 - k / 5)); }
        anim = true;
      }
      if (q.pulses.length) anim = true;
      if (live) { const [x, y] = along(ab, (t / 4000) % 1); this.glowDot(x, y, 6, col, 0.45); anim = true; }
      g.globalCompositeOperation = 'source-over';
      for (const [call, pl, i] of [[q.a, gq.A, 0], [q.b, gq.B, gq.pts.length - 1]] as const) {   // the ends the map does not show already
        if (host.marked(call) || pl.me) continue;
        const [x, y] = pj.at(gq.pts[i][0], gq.pts[i][1] + sh);
        if (!named.has(call)) named.set(call, [x, y, pl.exact]);
      }
    }
    g.font = '600 11px "JetBrains Mono", ui-monospace, monospace';
    for (const [call, [x, y, exact]] of named) {
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      const c = host.callColor(call);
      g.beginPath(); g.arc(x, y, 4.5, 0, 2 * Math.PI);
      g.lineWidth = 2; g.strokeStyle = c; if (exact) { g.fillStyle = c; g.fill(); } g.stroke();
      if (host.labels()) {
        g.lineWidth = 3; g.strokeStyle = 'rgba(7, 9, 15, 0.85)'; g.strokeText(call, x + 8, y + 4);
        g.fillStyle = c; g.fillText(call, x + 8, y + 4);
      }
    }
    return anim;
  }
}
