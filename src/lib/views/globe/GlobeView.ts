// The QSO globe (doc/plans/web-app-ui/PLAN.md, phase 2), drawn with WebGL2 into a box the host
// gives it. The centre of it is the QSO lines: every QSO heard (ours and other stations'), from
// the QSO book (models/qsos.ts), as a straight line from station to station (the great circle),
// lifted by its length, glowing in its colour, with a light running from the sender to the
// station it calls for each message, and a new QSO's line drawing itself from the caller.
// The map under it is offline (the coastlines) or online, loaded by this browser from the
// internet and painted on the ground (styles.ts): Satellite, Terrain or Streets, with names,
// borders and roads sharper as you zoom in, and city lights by night. The Maidenhead grid can be
// painted over it. Only the stations' callsigns float.
// Framework-free: the host (a Solid component, or a bridge page) supplies the stations, the
// places, the colours and the labels, and keeps the controls.
import { qsoFade, type Qso, type QsoBook } from '../../models/qsos';
import { RAD, angle, cross, dot, hexRgb, ll, mercY, norm, scale, slerp, sunLL, xyz, type GlobePlace, type LatLon, type Vec3 } from './geom';
export type { GlobePlace } from './geom';
import { GRID, GRID_FONT, locator, nameLevel } from './maidenhead';
import { paintLand, type Land } from './land';
import { BG, DOT, FLAT, GLOBE, LINE } from './shaders';
import { NIGHT, STYLES, tileCols, tileDeg, tileRows, type GlobeSource, type GlobeStyle, type TileSet, type TileUrl } from './styles';

export interface GlobeStation { call: string; color: string; alpha?: number }
export interface GlobeLayers { lines: boolean; rings: boolean; night: boolean; labels: boolean; names: boolean; roads: boolean; grid: boolean }
export const DEFAULT_LAYERS: GlobeLayers = { lines: true, rings: true, night: true, labels: true, names: true, roads: true, grid: false };

export interface GlobeStore { get<T>(k: string, d: T): T; set(k: string, v: unknown): void }
export const localStore = (prefix = ''): GlobeStore => ({
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(prefix + k); return v === null ? d : JSON.parse(v) as T; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(prefix + k, JSON.stringify(v)); } catch { /* full or private */ } },
});

export interface GlobeHost {
  book: QsoBook;
  /** a station's place: its grid (exact), else a guess (its call area or country) */
  placeOf(call: string): GlobePlace | null;
  /** the stations to show as dots (the QSOs' ends are added) */
  stations(): GlobeStation[];
  home(): LatLon | null;
  myCall(): string;
  selected(): string | null;
  /** a dot clicked */
  select(call: string): void;
  qsoColor(q: Qso): string;
  /** a floating callsign label (coloured by the host) */
  label(call: string, me: boolean): HTMLElement;
  /** the pointer over a dot (call) or off them (null) */
  tip?(call: string | null, e: PointerEvent, exact: boolean): void;
  land(): Promise<Land>;
  store: GlobeStore;
  /** before anything is stored: the map style and the layers */
  defaults?: { src?: GlobeSource; layers?: Partial<GlobeLayers> };
}

interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }
interface Vao { v: WebGLVertexArrayObject; b: WebGLBuffer }
interface Base { tex: WebGLTexture; ok: number; err: number; n: number; ready: boolean }
interface Slot { cur: { key: string; b: number[] } | null; want: string; gen: number }
interface Patch { z: number; x0: number; x1: number; y0: number; y1: number; n: number; px: number; b: number[] }
interface Cam { lat: number; lon: number; d: number }
interface Item { call: string; p: Vec3; pl: GlobePlace }
interface Geo { k: string; A: GlobePlace; B: GlobePlace; data: Float32Array; n: number; mid: LatLon; ang: number }

const FOV = 0.62;
const img = (url: string) => new Promise<HTMLImageElement>((res, rej) => {
  const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error(url)); i.src = url;
});
const css = (el: HTMLElement, s: Partial<CSSStyleDeclaration>) => Object.assign(el.style, s);

export class GlobeView {
  readonly ok: boolean;
  layers: GlobeLayers;
  src: GlobeSource;
  private cv: HTMLCanvasElement;
  private labBox: HTMLDivElement;
  private attEl: HTMLDivElement;
  private gl: WebGL2RenderingContext | null = null;
  private P: Record<string, Prog> = {};
  private bgv!: Vao; private sph!: Vao; private sphN = 0; private lv!: Vao; private dv!: Vao; private fv!: Vao;
  private tex!: WebGLTexture; private blank!: WebGLTexture; private gtex!: WebGLTexture; private dtex: WebGLTexture | null = null; private otex: WebGLTexture | null = null;
  private offCanvas: HTMLCanvasElement | null = null;
  private web = { started: false, base: {} as Partial<Record<GlobeSource, Base>>, nightB: null as Base | null, det: { cur: null, want: '', gen: 0 } as Slot, ovl: { cur: null, want: '', gen: 0 } as Slot };
  private grid: { b: number[] } | null = null;
  private cam: Cam; private goal: Cam;
  private vel: [number, number] = [0, 0];
  private M: { mvp: Float32Array; eye: Vec3; f: number; rpx: number; pxu: number } | null = null;
  private drag: { x: number; y: number; moved: boolean; t: number } | null = null;
  private queued = false; private lastT = 0; private items: Item[] = [];
  private active = false; private homed = false;
  private pool = new Map<string, HTMLElement>();
  private geo = new WeakMap<Qso, Geo>();
  private places = new Map<string, GlobePlace | null>();
  private detT: ReturnType<typeof setTimeout> | undefined;
  private timers: ReturnType<typeof setInterval>[] = [];
  private ro: ResizeObserver;
  private dead = false;

  constructor(private box: HTMLElement, private host: GlobeHost) {
    const st = host.store;
    this.layers = { ...DEFAULT_LAYERS, ...host.defaults?.layers, ...st.get<Partial<GlobeLayers>>('g_layers', {}) };
    const s = st.get<GlobeSource>('g_src', host.defaults?.src ?? 'web');
    this.src = s in STYLES || s === 'off' ? s : 'web';
    this.cam = { lat: 0, lon: 0, d: 3.2, ...st.get<Partial<Cam>>('g_cam', {}) };
    this.goal = { ...this.cam };
    this.cv = document.createElement('canvas');
    css(this.cv, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', touchAction: 'none', cursor: 'grab' });
    this.labBox = document.createElement('div');
    this.labBox.className = 'g-lab';
    css(this.labBox, { position: 'absolute', inset: '0', overflow: 'hidden', pointerEvents: 'none' });
    this.attEl = document.createElement('div');
    this.attEl.className = 'g-att';
    box.append(this.cv, this.labBox, this.attEl);
    try { this.gl = this.cv.getContext('webgl2', { antialias: true, alpha: false }); } catch { this.gl = null; }
    try { if (this.gl) this.initGl(); } catch (e) { console.warn('globe:', e); this.gl = null; }
    this.ok = !!this.gl;
    this.listen();
    this.ro = new ResizeObserver(() => { this.dirty(); this.detailSoon(); });
    this.ro.observe(box);
    this.timers.push(setInterval(() => this.dirty(), 15000));   // ages, fades, the sun
    void host.land().then((land) => { if (!this.dead && this.gl) { this.offCanvas = paintLand(land); this.upload(this.tex, this.offCanvas, true); this.applySrc(); } });
  }

  // ── the host's controls ──
  /** Shown (drawing) or hidden (another view in its place). */
  setActive(on: boolean) {
    this.active = on;
    if (on) { this.applySrc(); this.dirty(); }
    this.att();
  }
  setSource(s: GlobeSource) { this.src = s; this.host.store.set('g_src', s); this.applySrc(); }
  setLayer<K extends keyof GlobeLayers>(k: K, v: boolean) {
    this.layers[k] = v;
    this.host.store.set('g_layers', this.layers);
    if (k === 'names' || k === 'roads') this.updateDetail();
    if (k === 'grid') this.updateGrid();
    this.dirty();
  }
  /** The places may have moved (a grid learned): the lines again. */
  placesChanged() { this.places.clear(); this.dirty(); }
  destroy() {
    this.dead = true;
    this.ro.disconnect();
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.detT);
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
    this.cv.remove(); this.labBox.remove(); this.attEl.remove();
  }

  /** The globe eases round to a station, far enough out to fit its QSO lines. */
  toStation(call: string) {
    const pl = this.placeOf(call);
    if (!pl || !this.active) return;
    let far = 0;
    for (const q of this.host.book.qsos.values()) if (q.a === call || q.b === call) { const g = this.geoOf(q); if (g) far = Math.max(far, g.ang); }
    this.easeTo(pl.p[0], pl.p[1], far ? Math.min(6, Math.max(2.4, 1.7 + far * 1.5)) : undefined);
  }
  /** The globe eases to a QSO's line. */
  toQso(q: Qso) {
    const gq = this.geoOf(q);
    if (gq) this.easeTo(gq.mid[0], gq.mid[1], Math.min(6, Math.max(2.2, 1.6 + gq.ang * 1.7)));
  }
  /** Whether a QSO's two ends have a place (it can be drawn). */
  placed(q: Qso) { return !!this.placeOf(q.a) && !!this.placeOf(q.b); }

  dirty = () => {
    if (!this.queued && this.active && this.gl && !this.dead) { this.queued = true; requestAnimationFrame(this.frame); }
  };

  // ── places ──
  private placeOf(call: string): GlobePlace | null {
    if (!this.places.has(call)) this.places.set(call, this.host.placeOf(call));
    return this.places.get(call)!;
  }

  // ── WebGL ──
  private prog(def: { vs: string; fs: string; u: string[] }): Prog {
    const gl = this.gl!;
    const sh = (t: number, s: string) => {
      const o = gl.createShader(t)!; gl.shaderSource(o, s); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o) ?? 'shader');
      return o;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, def.vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, def.fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
    const u: Prog['u'] = {};
    for (const n of def.u) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }
  private vao(prg: Prog, specs: [string, number][], data?: Float32Array): Vao {
    const gl = this.gl!;
    const v = gl.createVertexArray()!; gl.bindVertexArray(v);
    const b = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, b); if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const stride = specs.reduce((s, x) => s + x[1], 0) * 4;
    let off = 0;
    for (const [n, size] of specs) {
      const at = gl.getAttribLocation(prg.p, n);
      if (at >= 0) { gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, size, gl.FLOAT, false, stride, off); }
      off += size * 4;
    }
    gl.bindVertexArray(null);
    return { v, b };
  }
  private initGl() {
    const gl = this.gl!, P = this.P;
    P.bg = this.prog(BG); P.globe = this.prog(GLOBE); P.line = this.prog(LINE); P.dot = this.prog(DOT); P.flat = this.prog(FLAT);
    this.bgv = this.vao(P.bg, [['a', 2]], new Float32Array([-1, -1, 3, -1, -1, 3]));
    const NLA = 128, NLO = 256, sv: number[] = [], si: number[] = [];
    for (let i = 0; i <= NLA; i++) for (let j = 0; j <= NLO; j++) { const lat = 90 - i * 180 / NLA, lon = -180 + j * 360 / NLO; sv.push(...xyz(lat, lon), j / NLO, i / NLA); }
    for (let i = 0; i < NLA; i++) for (let j = 0; j < NLO; j++) { const a = i * (NLO + 1) + j, b = a + 1, c = a + NLO + 1, d = c + 1; si.push(a, c, b, b, c, d); }
    this.sph = this.vao(P.globe, [['a', 3], ['uv', 2]], new Float32Array(sv));
    gl.bindVertexArray(this.sph.v);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(si), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.sphN = si.length;
    this.lv = this.vao(P.line, [['a', 3], ['nx', 3], ['ts', 2]]);
    this.dv = this.vao(P.dot, [['a', 3], ['c', 4], ['k', 1]]);
    this.fv = this.vao(P.flat, [['a', 3]]);
    this.tex = gl.createTexture()!; this.blank = gl.createTexture()!; this.gtex = gl.createTexture()!;
    for (const t of [this.blank, this.tex]) { gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([t === this.tex ? 11 : 0, t === this.tex ? 19 : 0, t === this.tex ? 34 : 0, 255])); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); }
  }
  private upload(t: WebGLTexture, c: TexImageSource, wrap: boolean, pm = false) {
    const gl = this.gl!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, pm);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // ── online tiles ──
  private online() { return this.src in STYLES; }
  private style(): GlobeStyle | null { return this.online() ? STYLES[this.src as keyof typeof STYLES] : null; }
  private baseFailed(b: Base) { return b.err >= 10 && !b.ok; }
  /** a whole-world picture from one level's tiles, uploaded as they come (at most every 0.4 s) */
  private world(sp: TileSet, z: number, W: number, day: boolean): Base {
    const gl = this.gl!;
    const rows = sp.eq ? tileRows(z) : 2 ** z, cols = sp.eq ? tileCols(z) : 2 ** z, k = sp.eq ? W / 360 * tileDeg(z) : 256;
    const b: Base = { tex: gl.createTexture()!, ok: 0, err: 0, n: rows * cols, ready: false };
    const c = document.createElement('canvas'); c.width = sp.eq ? W : cols * 256; c.height = sp.eq ? W / 2 : rows * 256;
    const g = c.getContext('2d')!;
    if (day && sp.eq && this.offCanvas) g.drawImage(this.offCanvas, 0, 0, c.width, c.height);
    else { g.fillStyle = day ? sp.fill || '#232427' : '#000'; g.fillRect(0, 0, c.width, c.height); }
    let due = 0, timer: ReturnType<typeof setTimeout> | 0 = 0;
    const flush = () => { timer = 0; if (this.dead) return; this.upload(b.tex, c, true); b.ready = true; this.dirty(); };
    const later = () => { if (!timer) timer = setTimeout(flush, Math.max(0, due - performance.now())); due = performance.now() + 400; };
    const jobs: Promise<void>[] = [];
    for (let r = 0; r < rows; r++) for (let col = 0; col < cols; col++) {
      jobs.push(img(sp.tile(z, col, r)).then((i) => { g.drawImage(i, col * k, r * k, k, k); b.ok++; later(); this.att(); }, () => { b.err++; this.att(); }));
    }
    void Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } this.att(); });
    return b;
  }
  private baseOf(s: GlobeSource): Base {
    const st = STYLES[s as keyof typeof STYLES];
    return this.web.base[s] || (this.web.base[s] = this.world(st.base, st.base.z || 3, 4096, true));
  }
  private startWeb() {
    if (!this.gl || !this.online() || !this.offCanvas) return;   // the outline first: the base picture starts from it
    this.baseOf(this.src);
    if (this.web.started) return;
    this.web.started = true;
    this.dtex = this.gl.createTexture(); this.otex = this.gl.createTexture();
    this.web.nightB = this.world({ eq: true, tile: NIGHT }, 2, 2048, false);
    this.att();
  }
  /** the tiles under the view at the level its zoom needs: up to 6 × 6 lat/lon tiles or 8 × 8
   *  Mercator ones; null below `from` px a degree */
  private want(merc: boolean, sc: number, max: number, from: number): Patch | null {
    const M = this.M!, cam = this.cam, pxDeg = M.pxu * sc * RAD;
    if (pxDeg < from) return null;
    const w = this.cv.clientWidth * sc, h = this.cv.clientHeight * sc, cap = Math.acos(1 / cam.d) / RAD;
    const extLat = Math.min(h / 2 / pxDeg, cap) * 1.2, extLon = Math.min(180, Math.min(w / 2 / pxDeg, cap) * 1.2 / Math.max(0.15, Math.cos(cam.lat * RAD)));
    let z: number, x0: number, x1: number, y0: number, y1: number, n: number;
    if (!merc) {
      z = 4;
      while (z < max && 512 / tileDeg(z) < pxDeg * 0.85) z++;
      let d: number;
      for (;; z--) {
        d = tileDeg(z);
        x0 = Math.floor((cam.lon - extLon + 180) / d); x1 = Math.floor((cam.lon + extLon + 180) / d);
        y0 = Math.max(0, Math.floor((90 - cam.lat - extLat) / d)); y1 = Math.min(tileRows(z) - 1, Math.floor((90 - cam.lat + extLat) / d));
        if ((x1 - x0 < 6 && y1 - y0 < 6) || z === 4) break;
      }
      if (x1 - x0 > 5) { const m = Math.floor((cam.lon + 180) / d); x0 = m - 2; x1 = m + 3; }
      if (y1 - y0 > 5) { const m = Math.floor((90 - cam.lat) / d); y0 = Math.max(0, m - 2); y1 = Math.min(tileRows(z) - 1, y0 + 5); }
      n = tileCols(z); if (x0 < 0) { x0 += n; x1 += n; }
      return { z, x0, x1, y0, y1, n, px: 512, b: [x0 * d / 360, y0 * d / 180, (x1 + 1) * d / 360, (y1 + 1) * d / 180] };
    }
    const cl = Math.max(0.05, Math.cos(Math.min(85, Math.abs(cam.lat)) * RAD));
    z = 1;
    while (z < max && 256 * 2 ** z / 360 < pxDeg * cl * 0.85) z++;
    for (;; z--) {
      n = 2 ** z;
      x0 = Math.floor((cam.lon - extLon + 180) / 360 * n); x1 = Math.floor((cam.lon + extLon + 180) / 360 * n);
      y0 = Math.max(0, Math.floor(mercY(cam.lat + extLat) * n)); y1 = Math.min(n - 1, Math.floor(mercY(cam.lat - extLat) * n));
      if ((x1 - x0 < 8 && y1 - y0 < 8) || z === 1) break;
    }
    if (x1 - x0 + 1 >= n) { x0 = 0; x1 = n - 1; } else if (x1 - x0 > 7) { const m = Math.floor((cam.lon + 180) / 360 * n); x0 = m - 3; x1 = m + 4; }
    if (y1 - y0 > 7) { const m = Math.floor(mercY(cam.lat) * n); y0 = Math.max(0, m - 3); y1 = Math.min(n - 1, y0 + 7); }
    if (x0 < 0) { x0 += n; x1 += n; }
    return { z, x0, x1, y0, y1, n, px: 256, b: [x0 / n, y0 / n, (x1 + 1) / n, (y1 + 1) / n] };
  }
  /** a patch's tiles into one picture, shown as they come (at most every 0.3 s); the old patch
   *  stays until the first is in; a tile is its layers drawn in order ([url, opacity] each) */
  private loadPatch(slot: Slot, tex: WebGLTexture, key: string, g: Patch, layersOf: (x: number, y: number, z: number) => [string, number][]) {
    if ((slot.cur && slot.cur.key === key) || slot.want === key) return;
    const gen = ++slot.gen; slot.want = key;
    const nc = g.x1 - g.x0 + 1, nr = g.y1 - g.y0 + 1;
    const c = document.createElement('canvas'); c.width = nc * g.px; c.height = nr * g.px;
    const cx = c.getContext('2d')!;
    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    const flush = () => { timer = 0; if (gen !== slot.gen || this.dead) return; this.upload(tex, c, false, true); slot.cur = { key, b: g.b }; this.dirty(); };
    const jobs: Promise<void>[] = [];
    for (let y = g.y0; y <= g.y1; y++) for (let x = g.x0; x <= g.x1; x++) {
      const ls = layersOf(x % g.n, y, g.z);
      jobs.push(Promise.all(ls.map(([u]) => img(u).catch(() => null))).then((ims) => {
        if (gen !== slot.gen) return;
        ims.forEach((i, k) => { if (i) { cx.globalAlpha = ls[k][1]; cx.drawImage(i, (x - g.x0) * g.px, (y - g.y0) * g.px, g.px, g.px); } });
        if (!timer) timer = setTimeout(flush, 300);
      }));
    }
    void Promise.allSettled(jobs).then(() => { if (timer) { clearTimeout(timer); flush(); } });
  }
  private dropPatch(slot: Slot) { if (slot.cur || slot.want) { slot.cur = null; slot.want = ''; slot.gen++; this.dirty(); } }
  private updateDetail() {
    const st = this.style(), base = st && this.web.base[this.src];
    if (!st || !base || !base.ready || !this.M || !this.active) return;
    const dpr = window.devicePixelRatio || 1, d = st.det;
    const gd = this.want(!d.eq, d.dpr ? dpr : 1, d.max, d.from);
    if (!gd) this.dropPatch(this.web.det);
    else this.loadPatch(this.web.det, this.dtex!, `${this.src}/${gd.z}/${gd.x0}/${gd.x1}/${gd.y0}/${gd.y1}`, gd, (x, y, z) => [[d.tile(z, x, y), 1]]);
    const ov = ([this.layers.roads && st.roads && [st.roads, 0.6], this.layers.names && st.names && [st.names, 1]].filter(Boolean)) as [TileUrl, number][];
    const go = ov.length ? this.want(true, 1, 16, 0) : null;
    if (!go) this.dropPatch(this.web.ovl);
    else this.loadPatch(this.web.ovl, this.otex!, `${this.src}/${ov.length}${this.layers.names ? 'n' : ''}/${go.z}/${go.x0}/${go.x1}/${go.y0}/${go.y1}`, go, (x, y, z) => ov.map(([f, a]) => [f(z, x, y), a]));
  }
  private detailSoon() { clearTimeout(this.detT); this.detT = setTimeout(() => { this.updateDetail(); this.updateGrid(); }, 450); }
  private att() {
    const a = this.attEl, st = this.style(), b = st && this.web.base[this.src];
    a.hidden = !st || !this.active;
    if (!st || !b) return;
    const failed = this.baseFailed(b);
    const loading = !failed && b.ok + b.err < b.n ? ` · loading ${b.ok + b.err}/${b.n}` : '';
    a.textContent = failed ? 'The online map did not load (no internet?): the offline outline instead.' : st.credit + loading;
    a.classList.toggle('bad', failed);
  }
  private minD() { return this.style()?.minD ?? 1.35; }
  private applySrc() {
    if (this.online() && this.active) this.startWeb();
    if (this.goal.d < this.minD()) this.goal.d = this.minD();
    this.att(); this.detailSoon(); this.dirty();
  }

  // ── the Maidenhead grid, painted on the ground as a Web Mercator patch for the part in view
  // (its lettering a steady size on screen) ──
  private updateGrid() {
    if (!this.gl || !this.active) return;
    if (!this.layers.grid) { if (this.grid) { this.grid = null; this.dirty(); } return; }
    if (!this.M) { this.detailSoon(); return; }
    const cam = this.cam, dpr = window.devicePixelRatio || 1, pxDeg = this.M.pxu * RAD, w = this.cv.clientWidth, h = this.cv.clientHeight;
    const cap = Math.acos(1 / cam.d) / RAD, clat = Math.max(-85, Math.min(85, cam.lat)), cphi = Math.cos(clat * RAD);
    const clon = ((cam.lon + 180) % 360 + 360) % 360 - 180;
    const extLat = Math.min(h / 2 / pxDeg, cap) * 1.25, extLon = Math.min(180, Math.min(w / 2 / pxDeg, cap) * 1.25 / Math.max(0.15, cphi));
    const lonA = clon - extLon, lonB = clon + extLon, latT = Math.min(85, clat + extLat), latB = Math.max(-85, clat - extLat);
    let u0 = (lonA + 180) / 360, u1 = (lonB + 180) / 360;
    const v0 = mercY(latT), v1 = mercY(latB);
    const s = Math.min(360 * pxDeg * cphi * dpr, 4096 / (u1 - u0), 4096 / (v1 - v0));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.ceil((u1 - u0) * s)); c.height = Math.max(1, Math.ceil((v1 - v0) * s));
    const g = c.getContext('2d')!;
    const X = (lon: number) => ((lon + 180) / 360 - u0) * s, Y = (lat: number) => (mercY(lat) - v0) * s;
    const cpx = (lat: number) => s / (360 * Math.max(0.05, Math.cos(lat * RAD)) * pxDeg);
    for (const L of GRID) {
      const k0 = Math.ceil((lonA + 180) / L.dx), k1 = Math.floor((lonB + 180) / L.dx), j0 = Math.ceil((latB + 90) / L.dy), j1 = Math.floor((latT + 90) / L.dy);
      if (L.dx * pxDeg * cphi < L.min || k1 - k0 > 900 || j1 - j0 > 900) break;
      g.strokeStyle = `rgba(251, 191, 36, ${L.a})`; g.lineWidth = L.lw * cpx(clat);
      g.beginPath();
      for (let k = k0; k <= k1; k++) { const x = X(k * L.dx - 180); g.moveTo(x, 0); g.lineTo(x, c.height); }
      for (let j = j0; j <= j1; j++) { const y = Y(j * L.dy - 90); g.moveTo(0, y); g.lineTo(c.width, y); }
      g.stroke();
    }
    const fit = nameLevel((L) => [L.dx * pxDeg * cphi, L.dy * pxDeg]);
    if (fit) {
      const i0 = Math.floor((lonA + 180) / fit.dx), i1 = Math.floor((lonB + 180) / fit.dx), j0 = Math.floor((latB + 90) / fit.dy), j1 = Math.floor((latT + 90) / fit.dy);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) <= 2500) {
        g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
        for (let j = j0; j <= j1; j++) {
          const lat = (j + 0.5) * fit.dy - 90;
          if (lat > 85 || lat < -85) continue;
          const q = cpx(lat), y = Y(lat);
          g.font = GRID_FONT(fit.fs * q);
          g.lineWidth = 3 * q; g.strokeStyle = 'rgba(7, 9, 15, 0.75)'; g.fillStyle = 'rgba(253, 224, 140, 0.85)';
          for (let i = i0; i <= i1; i++) {
            const lon = (i + 0.5) * fit.dx - 180, name = locator(lat, ((lon + 540) % 360) - 180, fit.n), x = X(lon);
            g.strokeText(name, x, y); g.fillText(name, x, y);
          }
        }
      }
    }
    if (u0 < 0) { u0 += 1; u1 += 1; }
    this.upload(this.gtex, c, false, true);
    this.grid = { b: [u0, v0, u1, v1] };
    this.dirty();
  }

  // ── the camera: the point under the centre, the distance; drag with inertia, wheel to zoom ──
  private matrices(w: number, h: number) {
    const cam = this.cam, e = scale(xyz(cam.lat, cam.lon), cam.d), z = norm(e);
    const x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    const v = [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1];
    const f = 1 / Math.tan(FOV / 2), asp = w / h, nr = Math.min(0.05, (cam.d - 1) * 0.3), fr = 20;
    const p = [f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (fr + nr) / (nr - fr), -1, 0, 0, 2 * fr * nr / (nr - fr), 0];
    const m = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += p[k * 4 + r] * v[c * 4 + k]; m[c * 4 + r] = s; }
    return { mvp: m, eye: e, f, rpx: Math.tan(Math.asin(1 / cam.d)) * f * h / 2, pxu: f * h / 2 / (cam.d - 1) };
  }
  private project(v: Vec3, w: number, h: number): [number, number] {
    const m = this.M!.mvp, X = m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12], Y = m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13], Wc = m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15];
    return [(X / Wc * 0.5 + 0.5) * w, (0.5 - Y / Wc * 0.5) * h];
  }
  /** how far over the ground the dots and rings sit: enough to clear the mesh from afar, almost
   *  on the ground close up */
  private liftNow() { return 1 + Math.min(3e-4, Math.max(2e-5, (this.cam.d - 1) * 0.01)); }
  private facing(v: Vec3) { return dot(v, this.M!.eye) > 1.0; }
  easeTo(lat: number, lon: number, d?: number) {
    const goal = this.goal;
    let dl = lon - goal.lon; while (dl > 180) dl -= 360; while (dl < -180) dl += 360;
    goal.lat = Math.max(-80, Math.min(80, lat)); goal.lon = goal.lon + dl; if (d) goal.d = Math.max(this.minD(), d);
    this.vel = [0, 0]; this.dirty();
  }
  private saveCam() { this.host.store.set('g_cam', { lat: this.goal.lat, lon: this.goal.lon, d: this.goal.d }); }
  /** the point of the globe under a pixel of the canvas for a camera, or null off the globe */
  private under(sx: number, sy: number, k: Cam): LatLon | null {
    const w = this.cv.clientWidth, h = this.cv.clientHeight, e = scale(xyz(k.lat, k.lon), k.d), z = norm(e);
    const x = norm(cross([0, 1, 0], z)), y = cross(z, x), f = 1 / Math.tan(FOV / 2);
    const X = (sx / w * 2 - 1) * (w / h) / f, Y = (1 - sy / h * 2) / f;
    const d = norm([0, 1, 2].map((i) => x[i] * X + y[i] * Y - z[i]));
    const b = dot(e, d), c = dot(e, e) - 1, disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    return t > 0 ? ll([e[0] + d[0] * t, e[1] + d[1] * t, e[2] + d[2] * t]) : null;
  }
  private listen() {
    const cv = this.cv;
    cv.addEventListener('pointerdown', (e) => { this.drag = { x: e.clientX, y: e.clientY, moved: false, t: performance.now() }; this.vel = [0, 0]; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointermove', (e) => {
      const drag = this.drag;
      if (!drag) { this.hover(e); return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y, k = 0.25 * (this.cam.d - 1) / 2.2;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      drag.x = e.clientX; drag.y = e.clientY;
      this.goal.lon -= dx * k; this.goal.lat = Math.max(-80, Math.min(80, this.goal.lat + dy * k));
      this.cam.lon = this.goal.lon; this.cam.lat = this.goal.lat;
      const now = performance.now(), dt = Math.max(1, now - drag.t); drag.t = now;
      this.vel = [-dx * k / dt * 16, dy * k / dt * 16];
      this.dirty();
    });
    cv.addEventListener('pointerup', (e) => {
      const d = this.drag; this.drag = null;
      if (d && !d.moved) { const it = this.pick(e); if (it) this.host.select(it.call); }
      this.saveCam();
    });
    cv.addEventListener('pointerleave', (e) => this.host.tip?.(null, e, false));
    // the wheel: the height over the ground grows or shrinks by a steady step; the point under
    // the cursor stays under it (a first guess, then corrected by casting the cursor's ray again)
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const goal = this.goal;
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      const h0 = goal.d - 1, h1 = Math.max(this.minD() - 1, Math.min(6, h0 * Math.pow(1.0016, dy)));
      if (Math.abs(h1 - h0) < 1e-9) return;
      const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, p = this.under(sx, sy, goal);
      const next: Cam = { lat: goal.lat, lon: goal.lon, d: 1 + h1 };
      if (p) {
        const a = xyz(goal.lat, goal.lon), b = xyz(p[0], p[1]), ang = angle(a, b);
        if (ang > 1e-9 && ang < Math.PI / 2) { const c = ll(slerp(a, b, Math.max(-1, 1 - h1 / h0), ang)); next.lat = c[0]; next.lon = goal.lon + (((c[1] - goal.lon) % 360) + 540) % 360 - 180; }
        for (let i = 0; i < 4; i++) {
          const q = this.under(sx, sy, next);
          if (!q) break;
          let dl = p[1] - q[1]; while (dl > 180) dl -= 360; while (dl < -180) dl += 360;
          next.lat += p[0] - q[0]; next.lon += dl;
          if (Math.abs(p[0] - q[0]) + Math.abs(dl) < 1e-9) break;
        }
        if (Math.abs(next.lat) <= 80) { goal.lat = next.lat; goal.lon = next.lon; }
      }
      goal.d = 1 + h1; this.vel = [0, 0];
      this.saveCam();
      this.dirty();
    }, { passive: false });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.dirty(); });
  }
  private hoverQ = false; private hoverE: PointerEvent | null = null;
  private hover(e: PointerEvent) {
    this.hoverE = e;
    if (this.hoverQ) return;
    this.hoverQ = true;
    requestAnimationFrame(() => {
      this.hoverQ = false;
      const ev = this.hoverE!, it = this.pick(ev);
      this.cv.style.cursor = it ? 'pointer' : 'grab';
      this.host.tip?.(it ? it.call : null, ev, !!it && it.pl.exact);
    });
  }
  private pick(e: MouseEvent): Item | null {
    if (!this.M) return null;
    const r = this.cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best: Item | null = null, bd = 12;
    for (const it of this.items) {
      if (!this.facing(it.p) || it.pl.me) continue;
      const [px, py] = this.project(it.p, r.width, r.height), d = Math.hypot(px - x, py - y);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }

  // ── drawing ──
  private frame = (t: number) => {
    this.queued = false;
    if (!this.active || document.hidden || !this.gl || this.dead) return;
    const dt = Math.min(0.05, (t - this.lastT) / 1000 || 0.016); this.lastT = t;
    const cam = this.cam, goal = this.goal;
    if (!this.homed) {                                         // first time: turned to this station
      const home = this.host.home();
      if (home) { this.homed = true; if (!this.host.store.get('g_cam', null)) this.easeTo(home[0], home[1], 3.2); }
    }
    let moving = false;
    if (!this.drag && (Math.abs(this.vel[0]) + Math.abs(this.vel[1]) > 0.002)) {
      goal.lon += this.vel[0]; goal.lat = Math.max(-80, Math.min(80, goal.lat + this.vel[1]));
      this.vel = [this.vel[0] * Math.pow(0.05, dt), this.vel[1] * Math.pow(0.05, dt)]; moving = true;
    }
    const k = 1 - Math.exp(-dt / 0.13);
    for (const key of ['lat', 'lon', 'd'] as const) { const d = goal[key] - cam[key]; if (Math.abs(d) > 1e-4) { cam[key] += d * k; moving = true; } else cam[key] = goal[key]; }
    const anim = this.draw(t);
    if (moving) this.detailSoon();
    if (moving || anim) this.dirty();
  };
  private draw(t: number): boolean {
    const gl = this.gl!, P = this.P, cv = this.cv;
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return false;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const M = this.M = this.matrices(w, h);
    gl.viewport(0, 0, cv.width, cv.height);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
    gl.useProgram(P.bg.p); gl.uniform2f(P.bg.u.c, cv.width / 2, cv.height / 2); gl.uniform1f(P.bg.u.r, M.rpx * dpr);
    gl.bindVertexArray(this.bgv.v); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.clear(gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    const s = sunLL(new Date()), u = P.globe.u;
    gl.useProgram(P.globe.p);
    gl.uniformMatrix4fv(u.mvp, false, M.mvp); gl.uniform3fv(u.sun, xyz(s[0], s[1])); gl.uniform3fv(u.eye, M.eye);
    gl.uniform1f(u.night, this.layers.night ? 1 : 0);
    const st = this.style(), base = st && this.web.base[this.src], on = !!st && !!base && base.ready && !this.baseFailed(base);
    const nightB = this.web.nightB, nightOn = on && !!nightB && nightB.ready;
    const cur = (slot: Slot) => (on && slot.cur && slot.cur.key.startsWith(this.src + '/') ? slot.cur : null), det = cur(this.web.det), ovl = cur(this.web.ovl);
    gl.uniform1f(u.web, on ? st!.tone : 0); gl.uniform1f(u.nk, on ? st!.nk : 0.36);
    const zf = Math.max(0, Math.min(1, (M.pxu * RAD - 30) / 120));   // zoomed in to a region: the night lighter, its lights gone
    gl.uniform2f(u.lights, nightOn ? 1 - zf : 0, zf);
    gl.uniform3f(u.pj, on && !st!.base.eq ? 1 : 0, on && !st!.det.eq ? 1 : 0, 1);
    const gr = this.layers.grid ? this.grid : null;
    gl.uniform3f(u.on, det ? 1 : 0, ovl ? 1 : 0, gr ? 1 : 0); gl.uniform1f(u.flt, on && st!.flt ? 1 : 0);
    if (det) gl.uniform4fv(u.detB, det.b);
    if (ovl) gl.uniform4fv(u.ovB, ovl.b);
    if (gr) gl.uniform4fv(u.gB, gr.b);
    const bind = (unit: number, tex: WebGLTexture, name: string) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(u[name], unit); };
    bind(0, on ? base!.tex : this.tex, 'tex');
    bind(1, nightOn ? nightB!.tex : this.blank, 'ntex');
    bind(2, det ? this.dtex! : this.blank, 'dtex');
    bind(3, ovl ? this.otex! : this.blank, 'otex');
    bind(4, gr ? this.gtex : this.blank, 'gtex');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(this.sph.v); gl.drawElements(gl.TRIANGLES, this.sphN, gl.UNSIGNED_SHORT, 0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false);
    const sel = this.host.selected(), rc = (sel && this.placeOf(sel)?.p) || this.host.home();
    if (this.layers.rings && rc) this.rings(rc);
    const shown = this.host.book.shown(sel);
    const anim = this.layers.lines ? this.lines(t, shown, sel) : false;
    this.dots(shown, sel);
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
    this.labels(w, h, shown, sel);
    return anim;
  }
  private rings(c: LatLon) {
    const gl = this.gl!, P = this.P;
    const a = c[0] * RAD, b = c[1] * RAD, v: number[] = [], lr = this.liftNow() - 1e-5;
    for (const km of [1000, 5000, 10000]) {
      const d = km / 6371;
      for (let i = 0; i < 120; i++) for (const j of [i, i + 1]) {
        const br = j / 120 * 2 * Math.PI, la = Math.asin(Math.sin(a) * Math.cos(d) + Math.cos(a) * Math.sin(d) * Math.cos(br));
        const lo = b + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(a), Math.cos(d) - Math.sin(a) * Math.sin(la));
        v.push(...scale(xyz(la / RAD, lo / RAD), lr));
      }
    }
    gl.useProgram(P.flat.p); gl.uniformMatrix4fv(P.flat.u.mvp, false, this.M!.mvp); gl.uniform4f(P.flat.u.c, 0.24, 0.33, 0.48, 1);
    gl.bindVertexArray(this.fv.v); gl.bindBuffer(gl.ARRAY_BUFFER, this.fv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.LINES, 0, v.length / 3);
  }
  private geoOf(q: Qso): Geo | null {
    const A = this.placeOf(q.a), B = this.placeOf(q.b);
    if (!A || !B) return null;
    const k = A.p.join() + ' ' + B.p.join(), old = this.geo.get(q);
    if (old && old.k === k) return old;
    const va = xyz(A.p[0], A.p[1]), vb = xyz(B.p[0], B.p[1]), ang = angle(va, vb);
    const n = Math.max(8, Math.ceil(ang / RAD / 2)), lift = 0.012 + 0.2 * ang / Math.PI, pts: Vec3[] = [];
    for (let i = 0; i <= n; i++) { const t = i / n, p = slerp(va, vb, t, ang), r = 1 + 0.00003 + lift * Math.sin(Math.PI * t); pts.push(scale(p, r)); }
    const data = new Float32Array((n + 1) * 2 * 8);
    for (let i = 0, o = 0; i <= n; i++) {
      const p = pts[i], q2 = i < n ? pts[i + 1] : pts[i].map((x, j) => 2 * x - pts[i - 1][j]);
      for (const sd of [-1, 1]) { data.set([...p, ...q2, i / n, sd], o); o += 8; }
    }
    const g: Geo = { k, A, B, data, n, mid: ll(slerp(va, vb, 0.5, ang)), ang };
    this.geo.set(q, g);
    return g;
  }
  private lines(t: number, shown: Qso[], selCall: string | null): boolean {
    const gl = this.gl!, P = this.P, now = performance.now(), sec = Date.now() / 1000, dpr = window.devicePixelRatio || 1;
    let anim = false;
    gl.useProgram(P.line.p);
    gl.uniformMatrix4fv(P.line.u.mvp, false, this.M!.mvp); gl.uniform2f(P.line.u.vp, this.cv.width / 2, this.cv.height / 2);
    gl.bindVertexArray(this.lv.v); gl.bindBuffer(gl.ARRAY_BUFFER, this.lv.b);
    for (const q of shown) {
      const gq = this.geoOf(q);
      if (!gq) continue;
      const fade = qsoFade(q, sec, !!selCall && (q.a === selCall || q.b === selCall));
      if (fade <= 0) continue;
      gl.bufferData(gl.ARRAY_BUFFER, gq.data, gl.DYNAMIC_DRAW);
      gl.uniform3fv(P.line.u.col, hexRgb(this.host.qsoColor(q)));
      gl.uniform1f(P.line.u.alpha, (q.done ? 0.45 : 0.8) * fade);
      gl.uniform1f(P.line.u.wpx, (q.done ? 2.6 : 4.2) * dpr);
      // a new QSO: the line grows from the caller in 1.6 s (eased), then the far end flashes for 0.7 s
      const ga = q.born ? now - q.born : 1e9;
      if (ga < 2300) { const u = Math.min(1, ga / 1600); gl.uniform3f(P.line.u.grow, ga < 1600 ? 1 - Math.pow(1 - u, 3) : 1.01, q.bornDir ?? 1, ga < 1600 ? 0 : Math.max(0, 1 - (ga - 1600) / 700)); anim = true; }
      else { gl.uniform3f(P.line.u.grow, 0, 0, 0); q.born = 0; }
      const pul = new Float32Array(24);
      q.pulses = q.pulses.filter((p) => now - p.t0 < 2600);
      q.pulses.slice(-6).forEach((p, i) => {
        const u = Math.max(0, Math.min(1.15, (now - p.t0) / 2000));
        pul.set([p.dir > 0 ? u : 1 - u, p.dir, u > 0 ? 1.3 * (1 - Math.max(0, u - 1) / 0.15) : 0, 0], i * 4);
      });
      if (q.pulses.length) anim = true;
      gl.uniform4fv(P.line.u.pul, pul);
      const live = !q.done && sec - q.last < 120;
      gl.uniform1f(P.line.u.drift, live ? (t / 4000) % 1 : -1);
      if (live) anim = true;
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, (gq.n + 1) * 2);
    }
    return anim;
  }
  private dots(shown: Qso[], selCall: string | null) {
    const gl = this.gl!, P = this.P, v: number[] = [], lf = this.liftNow(), items: Item[] = [], seen = new Set<string>();
    const add = (call: string, pl: GlobePlace, col: string, a: number) => {
      const p = scale(xyz(pl.p[0], pl.p[1]), lf);
      v.push(...p, ...hexRgb(col), a, pl.me ? 2 : pl.exact ? 0 : 1);
      items.push({ call, p, pl }); seen.add(call);
    };
    const me = this.host.myCall(), home = this.host.home();
    for (const s of this.host.stations()) {
      if (s.call === me) continue;
      const pl = this.placeOf(s.call);
      if (pl) add(s.call, pl, s.color, s.alpha ?? (s.call === selCall ? 1 : 0.85));
    }
    for (const q of shown) for (const call of [q.a, q.b]) if (!seen.has(call) && call !== me) { const pl = this.placeOf(call); if (pl) add(call, pl, this.host.qsoColor(q), 0.9); }
    if (home) add(me || 'home', { p: home, exact: true, me: true }, '#fde68a', 1);
    this.items = items;
    if (!v.length) return;
    const M = this.M!;
    gl.useProgram(P.dot.p); gl.uniformMatrix4fv(P.dot.u.mvp, false, M.mvp); gl.uniform1f(P.dot.u.s, 14 * (window.devicePixelRatio || 1));
    gl.uniform3fv(P.dot.u.eye, M.eye); gl.uniform1f(P.dot.u.rw, 11 / M.pxu);   // a sprite's radius and more, in globe units
    gl.bindVertexArray(this.dv.v); gl.bindBuffer(gl.ARRAY_BUFFER, this.dv.b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.POINTS, 0, v.length / 8);
  }
  /** callsign labels, thinned where they crowd; the near side only */
  private labels(w: number, h: number, shown: Qso[], selCall: string | null) {
    const pool = this.pool, seen = new Set<string>();
    if (this.layers.labels) {
      const placed: [number, number, number][] = [], qcalls = new Set(shown.flatMap((q) => [q.a, q.b]));
      const order = [...this.items].sort((a, b) => +(b.call === selCall) - +(a.call === selCall) || +qcalls.has(b.call) - +qcalls.has(a.call));
      for (const it of order) {
        if (!this.facing(it.p)) continue;
        const [x, y] = this.project(it.p, w, h);
        if (x < 0 || y < 0 || x > w || y > h || placed.some((b) => x - 4 < b[2] && x + 12 + it.call.length * 7 > b[0] && Math.abs(b[1] - y) < 15)) continue;
        placed.push([x - 4, y, x + 12 + it.call.length * 7]);
        let el = pool.get(it.call);
        if (!el) {
          el = this.host.label(it.call, !!it.pl.me);
          el.classList.add('g-l');
          css(el, { position: 'absolute', left: '0', top: '0', whiteSpace: 'nowrap', pointerEvents: 'none' });
          this.labBox.append(el); pool.set(it.call, el);
        }
        seen.add(it.call);
        el.classList.toggle('sel', it.call === selCall);
        el.style.transform = `translate(${(x + 9).toFixed(1)}px, ${(y - 8).toFixed(1)}px)`;
      }
    }
    for (const [k, el] of pool) if (!seen.has(k)) { el.remove(); pool.delete(k); }
  }
  /** Labels made again (their colours changed). */
  relabel() { for (const el of this.pool.values()) el.remove(); this.pool.clear(); this.dirty(); }
}
