// The resource map of a build: one self-contained page (out/<design>/fpga-map.html) from the
// build's reports, to see where the device's room goes. Run after each build:
//
//     npx tsx tools/gen_fpga_map.ts out/ft8x      (make map-ft8x)
//
// Sources, all read-only: impl/gwsynthesis/<d>_syn_rsc.xml (the per-module split after synthesis),
// <d>.log there (the memories synthesis extracted), impl/pnr/<d>.rpt.txt (the totals after place
// and route), impl/pnr/<d>_tr_content.html (timing), cfg_<d>.v (the design's blocks) and rtl/*.v
// (module comments, memory shapes, bus widths). Gowin counts Logic as LUT + ALU + ROM16 + 6 per
// SSRAM; the map has one cell per logic unit of the device (20,736 on the GW2A-18), each module's
// cells in one zone (a logical map: Gowin writes no placement of the logic cells). With the
// placement file (impl/pnr/<d>.posp, PnR's -gen_posp 1: block RAM and DSP sites) the block RAM and
// DSP panels show the sites place and route chose; without it, a logical list.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = process.argv[2];
if (!arg || process.argv.length !== 3) {
  console.log('usage: tools/gen_fpga_map.ts out/<design>');
  process.exit(2);
}
const outDir = resolve(arg);
const design = basename(outDir);
const synDir = join(outDir, 'impl', 'gwsynthesis');
const pnrDir = join(outDir, 'impl', 'pnr');
const readOpt = (p: string | undefined) => (p && existsSync(p) ? readFileSync(p, 'utf8') : undefined);
const findIn = (dir: string, suffix: string) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(suffix)).map((f) => join(dir, f))[0] : undefined;
const pick = (dir: string, name: string, suffix: string) =>
  existsSync(join(dir, name)) ? join(dir, name) : findIn(dir, suffix);

const rscPath = pick(synDir, `${design}_syn_rsc.xml`, '_syn_rsc.xml');
if (!rscPath) { console.error(`${synDir}: no *_syn_rsc.xml (no synthesis yet?)`); process.exit(1); }
const rptPath = pick(pnrDir, `${design}.rpt.txt`, '.rpt.txt');
const trPath = pick(pnrDir, `${design}_tr_content.html`, '_tr_content.html');
const synLogPath = pick(synDir, `${design}.log`, '.log');
const synRptPath = pick(synDir, `${design}_syn.rpt.html`, '_syn.rpt.html');
const pospPath = findIn(pnrDir, '.posp');
const cfgPath = [join(outDir, `cfg_${design}.v`), join(ROOT, 'build', `cfg_${design}.v`)].find((p) => existsSync(p));

// ── small helpers ──
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = (n: number) => n.toLocaleString('en-US');
const pct = (a: number, b: number) => (b ? (100 * a / b).toFixed(1) : '0.0');
function vnum(s: string): number {
  const m = /^(\d+)?\s*'\s*[sS]?([hHdDbBoO])\s*([0-9a-fA-F_]+)$/.exec(s.trim());
  if (m) return parseInt(m[3].replace(/_/g, ''), ({ h: 16, d: 10, b: 2, o: 8 } as Record<string, number>)[m[2].toLowerCase()]);
  return Number(s.replace(/_/g, ''));
}
function parseDate(s: string | undefined): Date | undefined {
  const m = s && /(\w{3})\s+(\w{3})\s+(\d+)\s+([\d:]+)\s+(\d{4})/.exec(s);
  if (!m) return undefined;
  const d = new Date(`${m[2]} ${m[3]}, ${m[5]} ${m[4]}`);
  return isNaN(+d) ? undefined : d;
}
const stamp = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const stripTags = (s: string) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;?/g, ' ').replace(/\s+/g, ' ').trim();

// ── the design's defines ──
const defs: Record<string, string> = {};
const cfgText = readOpt(cfgPath) ?? '';
for (const m of cfgText.matchAll(/`define\s+(\w+)(?:[ \t]+([^\n]*?))?\s*(?:\/\/.*)?$/gm)) defs[m[1]] = (m[2] ?? '').trim() || '1';
const cfgDefs = { ...defs };            // the design's own, for the page
{
  const top = readOpt(join(ROOT, 'rtl', 'bridge_top.v')) ?? '';
  for (const m of top.matchAll(/`ifndef\s+(\w+)\s*\n\s*`define\s+\1[ \t]+([^\n]*?)\s*(?:\/\/.*)?\n/g)) if (defs[m[1]] === undefined) defs[m[1]] = m[2];
}

// ── the RTL: modules, parameters, instances ──
type Scope = Map<string, number>;
interface VParam { kind: string; name: string; expr: string }
interface VInst { type: string; name: string; label?: string; over: Record<string, string> }
interface VMod {
  name: string; file: string; text: string; raw: string; line0: number; line1: number;
  params: VParam[]; insts: VInst[]; comment: string;
}
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (c) => c.replace(/[^\n]/g, ' '));
}
function evalExpr(e: string, scope: Scope): number | undefined {
  let s = e;
  for (let i = 0; i < 3 && s.includes('`'); i++) s = s.replace(/`(\w+)/g, (_, d) => (defs[d] !== undefined ? `(${defs[d]})` : 'NaN'));
  s = s.replace(/(\d+)?\s*'\s*[sS]?([hHdDbBoO])\s*([0-9a-fA-F_]+)/g, (t) => String(vnum(t)));
  s = s.replace(/(\d)_(?=\d)/g, '$1').replace(/\$clog2\s*\(/g, 'CLOG2(');
  s = s.replace(/\b[A-Za-z_]\w*\b/g, (id) => (id === 'CLOG2' || id === 'NaN' ? id : scope.has(id) ? `(${scope.get(id)})` : 'NaN'));
  if (!/^[\d\s+\-*/%()<>=!&|^~?:.]*$/.test(s.replace(/CLOG2|NaN/g, ''))) return undefined;
  try {
    const v = Function('CLOG2', `return (${s});`)((x: number) => Math.ceil(Math.log2(x)));
    if (typeof v === 'boolean') return +v;
    return typeof v === 'number' && isFinite(v) ? Math.trunc(v) : undefined;
  } catch { return undefined; }
}
function splitTop(s: string): string[] {
  const out: string[] = []; let d = 0, st = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--;
    else if (c === ',' && d === 0) { out.push(s.slice(st, i)); st = i + 1; }
  }
  out.push(s.slice(st));
  return out;
}
const mods = new Map<string, VMod>();
const rtlDir = join(ROOT, 'rtl');
const rtlFiles = existsSync(rtlDir) ? readdirSync(rtlDir).filter((f) => f.endsWith('.v')) : [];
for (const f of rtlFiles) {
  const raw = readFileSync(join(rtlDir, f), 'utf8');
  const st = stripComments(raw);
  for (const m of st.matchAll(/\bmodule\s+(\w+)/g)) {
    const end = st.indexOf('endmodule', m.index);
    const text = st.slice(m.index, end < 0 ? undefined : end);
    const line0 = st.slice(0, m.index).split('\n').length;
    const line1 = line0 + text.split('\n').length - 1;
    // the comment lines just above `module` (past `timescale and the like)
    const rawLines = raw.split('\n');
    const cm: string[] = [];
    for (let i = line0 - 2; i >= 0; i--) {
      const l = rawLines[i].trim();
      if (l.startsWith('`') || l === '') { if (cm.length) break; continue; }
      if (!l.startsWith('//')) break;
      cm.unshift(l.replace(/^\/\/\s?/, ''));
    }
    const params: VParam[] = [];
    for (const p of text.matchAll(/\b(parameter|localparam)\b/g)) {
      let i = p.index + p[0].length, d = 0;
      for (; i < text.length; i++) {
        const c = text[i];
        if (c === '(' || c === '[' || c === '{') d++;
        else if (c === ')' || c === ']' || c === '}') { if (d === 0) break; d--; }
        else if (c === ';' && d === 0) break;
        else if (c === ',' && d === 0 && /^\s*(parameter|localparam)\b/.test(text.slice(i + 1, i + 40))) break;
      }
      for (let piece of splitTop(text.slice(p.index + p[0].length, i))) {
        piece = piece.trim();
        for (;;) { const n = piece.replace(/^(integer|signed|real|\[[^\]]*\])\s*/, ''); if (n === piece) break; piece = n; }
        const a = /^(\w+)\s*=\s*([\s\S]+)$/.exec(piece);
        if (a) params.push({ kind: p[1], name: a[1], expr: a[2].trim() });
      }
    }
    mods.set(m[1], { name: m[1], file: f, text, raw: rawLines.slice(line0 - 1, line1).join('\n'), line0, line1, params, insts: [], comment: cm.join(' ') });
  }
}
for (const mod of mods.values()) {
  const re = /\b([A-Za-z_]\w*)\s*(#\s*\(([^;]*?)\)\s*)?([A-Za-z_][\w]*)\s*\(/g;   // no ';' in #(...): a header's list
  for (const m of mod.text.matchAll(re)) {
    if (!mods.has(m[1]) || m[1] === mod.name) continue;
    const over: Record<string, string> = {};
    if (m[3]) for (const o of m[3].matchAll(/\.(\w+)\s*\(((?:[^()]|\([^()]*\))*)\)/g)) over[o[1]] = o[2];
    const before = mod.text.slice(0, m.index);
    const labels = [...before.matchAll(/\bbegin\s*:\s*(\w+)/g)];
    mod.insts.push({ type: m[1], name: m[4], label: labels.length ? labels[labels.length - 1][1] : undefined, over });
  }
}
function scopeOf(mod: VMod | undefined, over: Record<string, string>, parent: Scope): Scope {
  const sc: Scope = new Map();
  if (!mod) return sc;
  for (const p of mod.params) {
    const v = p.kind === 'parameter' && over[p.name] !== undefined ? evalExpr(over[p.name], parent) : evalExpr(p.expr, sc);
    if (v !== undefined) sc.set(p.name, v);
  }
  return sc;
}
// a signal's width in a module: its declaration's range, evaluated
function sigWidth(modName: string, sig: string, scope: Scope): number | undefined {
  const mod = mods.get(modName);
  if (!mod) return undefined;
  const m = new RegExp(`\\[([^\\]:]+):([^\\]]+)\\]\\s*(?:\\w+\\s*,\\s*)*${sig}\\b`).exec(mod.text);
  if (!m) return undefined;
  const hi = evalExpr(m[1], scope), lo = evalExpr(m[2], scope);
  return hi !== undefined && lo !== undefined ? Math.abs(hi - lo) + 1 : undefined;
}

// ── synthesis: the module tree ──
interface Res { lut: number; alu: number; rom16: number; ssram: number; reg: number; bsram: number; dsp: Record<string, number> }
interface RNode {
  name: string; path: string; own: Res; tot: Res; kids: RNode[]; parent?: RNode; level: number;
  type?: string; scope: Scope; group: number; idx: number; label: string; mems: Mem[];
}
const emptyRes = (): Res => ({ lut: 0, alu: 0, rom16: 0, ssram: 0, reg: 0, bsram: 0, dsp: {} });
const cellsOf = (r: Res) => r.lut + r.alu + r.rom16 + 6 * r.ssram;
const dspOf = (r: Res) => Object.values(r.dsp).reduce((a, b) => a + b, 0);
function resFrom(attrs: Record<string, string>, total: boolean): Res {
  const r = emptyRes();
  for (const [k0, v] of Object.entries(attrs)) {
    if (k0 === 'name') continue;
    if (total !== k0.startsWith('T_')) continue;
    const k = total ? k0.slice(2) : k0;
    const n = parseInt(v, 10) || 0;
    if (k === 'Lut') r.lut = n; else if (k === 'Alu') r.alu = n; else if (k === 'Rom16') r.rom16 = n;
    else if (k === 'Ssram') r.ssram = n; else if (k === 'Register') r.reg = n; else if (k === 'Bsram') r.bsram = n;
    else r.dsp[k] = n;
  }
  return r;
}
const rscText = readFileSync(rscPath, 'utf8');
let top: RNode | undefined;
{
  const stack: RNode[] = [];
  for (const m of rscText.matchAll(/<(\/?)(Module|SubModule)\b([^>]*?)(\/?)>/g)) {
    if (m[1]) { stack.pop(); continue; }
    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const parent = stack[stack.length - 1];
    const n: RNode = {
      name: attrs.name ?? '?', path: parent && parent !== top ? `${parent.path}/${attrs.name}` : parent ? attrs.name : '',
      own: resFrom(attrs, false), tot: resFrom(attrs, true), kids: [], parent, level: parent ? parent.level + 1 : 0,
      scope: new Map(), group: -1, idx: -1, label: attrs.name ?? '?', mems: [],
    };
    if (!attrs.T_Lut && !attrs.T_Register) n.tot = { ...n.own, dsp: { ...n.own.dsp } };
    if (parent) parent.kids.push(n); else top = n;
    if (!m[4]) stack.push(n);
  }
}
if (!top) { console.error(`${rscPath}: no <Module>`); process.exit(1); }
const topNode = top;
topNode.type = topNode.name;
topNode.scope = scopeOf(mods.get(topNode.name), {}, new Map());
const allNodes: RNode[] = [];
(function walk(n: RNode) {
  allNodes.push(n);
  for (const k of n.kids) {
    const segs = k.name.split('.');
    const inst = segs[segs.length - 1].replace(/\[\d+\]$/, '');
    const label = segs.length > 1 ? segs[segs.length - 2].replace(/\[\d+\]$/, '') : undefined;
    const pm = n.type ? mods.get(n.type) : undefined;
    const cands = pm ? pm.insts.filter((i) => i.name === inst) : [];
    const vi = cands.find((i) => i.label === label) ?? cands[0];
    if (vi) { k.type = vi.type; k.scope = scopeOf(mods.get(vi.type), vi.over, n.scope); }
    walk(k);
  }
})(topNode);

// ── fixed colours: a module's slot never depends on its size (stable between builds) ──
// slot 0-7: the palette's eight hues in order; -1: "other". Modules that share a slot are never in
// the same design (or are one block: the channel samples).
const REGISTRY: [string, number, string][] = [
  ['u_ft8', 0, 'FT8 channels'],
  ['u_osd', 1, 'OSD engine'], ['u_mon', 1, 'full-span monitor'],
  ['u_ldpc', 2, 'LDPC engine'], ['u_trk', 2, 'tracking slots'], ['u_lcd', 2, 'station display'],
  ['u_ddr', 3, 'DDR3 controller'],
  ['u_spi', 4, 'SPI registers'],
  ['u_store', 5, 'channel store'], ['u_arb', 5, 'store arbiter'], ['u_win', 5, 'FFT windows'],
  ['u_chq', 5, 'channel FIFO'], ['u_ring', 5, 'I/Q ring'],
  ['u_demod', 6, 'demodulator'], ['u_wf', 6, 'waterfall view'],
  ['u_flash', 7, 'flash writer'],
  ['u_rx', -1, 'I2S receiver'], ['u_sync_i2s', -1, 'I2S synchronizer'], ['u_sync_spi', -1, 'SPI synchronizer'],
  ['u_sync_cs', -1, 'SPI CS synchronizer'], ['u_pll', -1, 'system PLL'],
];
const SLOT_NAMES: Record<number, string> = { 5: 'channel samples' };
const baseName = (n: string) => n.split('.').pop()!.replace(/\[\d+\]$/, '');
interface Group { name: string; slot: number; kind: 'mod' | 'other' | 'extra' | 'unused'; nodes: RNode[]; note?: string }
const groups: Group[] = [];
{
  const deviceLogic = 20736;
  const tops = topNode.kids;
  const bySlot = new Map<number, RNode[]>();
  const other: RNode[] = [];
  const loose: RNode[] = [];
  for (const k of tops) {
    const r = REGISTRY.find((e) => e[0] === baseName(k.name));
    if (r) { k.label = r[2]; if (r[1] < 0) other.push(k); else bySlot.set(r[1], [...(bySlot.get(r[1]) ?? []), k]); }
    else loose.push(k);
  }
  for (const k of loose) {
    k.label = k.type ? `${baseName(k.name)} (${k.type})` : k.name;
    let free = -1;
    for (let s = 0; s < 8; s++) if (!bySlot.has(s)) { free = s; break; }
    if (cellsOf(k.tot) >= 0.01 * deviceLogic && free >= 0) { bySlot.set(free, [k]); k.label += ' *'; }
    else other.push(k);
  }
  for (let s = 0; s < 8; s++) {
    const ns = bySlot.get(s);
    if (!ns) continue;
    groups.push({ name: ns.length === 1 ? ns[0].label : SLOT_NAMES[s] ?? ns.map((n) => n.label).join(' + '), slot: s, kind: 'mod', nodes: ns });
  }
  groups.push({ name: 'other', slot: -1, kind: 'other', nodes: other, note: 'top-level glue, I2S receiver, synchronizers, PLL' });
}
// the top's own logic as a node of its own, in "other"
const glue: RNode = {
  name: '(top level)', path: '(top level)', own: topNode.own, tot: { ...topNode.own, dsp: { ...topNode.own.dsp } }, kids: [],
  parent: topNode, level: 1, type: topNode.name, scope: topNode.scope, group: -1, idx: -1,
  label: 'top-level glue', mems: [],
};
groups.find((g) => g.kind === 'other')!.nodes.unshift(glue);
// sub-nodes: labels from the instance and module
for (const n of allNodes) if (n.level >= 2) n.label = n.type ? `${n.name} (${n.type})` : n.name;
groups.forEach((g, gi) => { const mark = (n: RNode) => { n.group = gi; n.kids.forEach(mark); }; g.nodes.forEach(mark); });

// ── place and route totals ──
interface RptRow { name: string; sub: boolean; usage: string; util: string; used?: number; cap?: number }
const rpt = readOpt(rptPath);
const rows: RptRow[] = [];
let pnrTime: Date | undefined, part = '', toolVer = '';
if (rpt) {
  pnrTime = parseDate(/<Created Time>:\s*(.*)/.exec(rpt)?.[1]);
  part = /<Part Number>:\s*(.*)/.exec(rpt)?.[1].trim() ?? '';
  toolVer = /<Tool Version>:\s*(.*)/.exec(rpt)?.[1].trim() ?? '';
  const sec = /Resource Usage Summary([\s\S]*?)={10,}/.exec(rpt)?.[1] ?? '';
  for (const l of sec.split('\n')) {
    const m = /^\s*(--)?([^|-][^|]*?)\s*\|\s*([^|]*?)\s*(?:\|\s*(.*?))?\s*$/.exec(l);
    if (!m || m[2].startsWith('Resources')) continue;
    const r: RptRow = { name: m[2].trim(), sub: !!m[1], usage: m[3], util: m[4] ?? '' };
    const f = /^(\d+)\s*\/\s*(\d+)/.exec(m[3]);
    if (f) { r.used = +f[1]; r.cap = +f[2]; } else if (/^\d+$/.test(m[3])) r.used = +m[3];
    rows.push(r);
  }
}
const row = (name: string, sub = false) => rows.find((r) => r.name === name && r.sub === sub);
const synTot = topNode.tot;
const synLogic = cellsOf(synTot);
const LOGIC_CAP = row('Logic')?.cap ?? 20736;
const logicUsed = row('Logic')?.used ?? synLogic;
const REG_CAP = row('Register')?.cap ?? 16173;
const regUsed = row('Register')?.used ?? synTot.reg;
const BS_CAP = row('BSRAM')?.cap ?? 46;
const bsUsed = row('BSRAM')?.used ?? synTot.bsram;
const DSP_CAP = row('DSP')?.cap ?? 24;
const dspUsed = row('DSP')?.used ?? dspOf(synTot);
const lutRow = /(\d+)\((\d+) LUT, (\d+) ALU, (\d+) ROM16\)/.exec(row('LUT,ALU,ROM16', true)?.usage ?? '');
const pnrLut = lutRow ? +lutRow[2] : undefined, pnrAlu = lutRow ? +lutRow[3] : undefined;
const pnrSsram = row('SSRAM(RAM16)', true)?.used;

// ── timing ──
interface Clk { name: string; con: number; fmax?: number; levels?: string; tns?: number; tnsN?: number }
const clocks: Clk[] = [];
const trText = readOpt(trPath);
if (trText) {
  const table = (anchor: string) => {
    const i = trText.indexOf(`name="${anchor}"`);
    if (i < 0) return [] as string[][];
    const t = trText.slice(i, trText.indexOf('</table>', i));
    return [...t.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((r) => [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => stripTags(c[1])))
      .filter((r) => r.length);
  };
  for (const r of table('Max_Frequency_Report')) {
    clocks.push({ name: r[1], con: parseFloat(r[2]), fmax: parseFloat(r[3]), levels: r[4] });
  }
  for (const r of table('Total_Negative_Slack_Report')) {
    const c = clocks.find((k) => k.name === r[0]);
    if (c && r[1] === 'Setup') { c.tns = parseFloat(r[2]); c.tnsN = parseInt(r[3], 10); }
  }
  if (!clocks.length) {
    for (const r of table('Clock_Report')) if (r[2] === 'Base') clocks.push({ name: r[1], con: parseFloat(r[4]) });
  }
}
const clkMHz = (n: string, d: number) => clocks.find((c) => c.name === n)?.con ?? d;
const CLK_ROLE: Record<string, string> = {
  clk27: 'the board oscillator', clk108: 'system clock (PLL)', ddr_x1: 'DDR3 user clock', ddr_x4: 'DDR3 memory clock',
};

// ── synthesis log: the memories it extracted, and the build's time ──
interface Mem {
  id: string; file: string; line: number; width?: number; depth?: number; rom: boolean; dist: boolean;
  bram: boolean; est: number; comment: string;
}
const synLog = readOpt(synLogPath) ?? '';
const synRpt = readOpt(synRptPath);
const synTime = parseDate(synRpt ? /Created Time\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})/.exec(stripTags(synRpt))?.[1] : undefined)
  ?? statSync(rscPath).mtime;
const extracted: { id: string; file: string; line: number }[] = [];
// the line of a memory's declaration: the log's, or (the RTL changed since) the first declaration of
// that name in the file
function resolveLine(file: string, id: string, line: number): number | undefined {
  const p = join(rtlDir, file);
  if (!existsSync(p)) return undefined;
  const st = stripComments(readFileSync(p, 'utf8')).split('\n');
  const decl = new RegExp(`\\breg\\b[^;]*\\b${id}\\s*\\[`);
  if (decl.test(st[line - 1] ?? '')) return line;
  const i = st.findIndex((l) => decl.test(l));
  return i < 0 ? undefined : i + 1;
}
for (const m of synLog.matchAll(/Extracting RAM for identifier '(\w+)'\("([^"]+)":(\d+)\)/g)) {
  const f = basename(m[2]);
  const line = resolveLine(f, m[1], +m[3]);
  if (line !== undefined && !extracted.some((e) => e.file === f && e.line === line)) extracted.push({ id: m[1], file: f, line });
}
const BCFG: [number, number][] = [[16384, 1], [8192, 2], [4096, 4], [2048, 9], [1024, 18], [512, 36]];
const bramEst = (w: number, d: number) => Math.min(...BCFG.map(([cd, cw]) => Math.ceil(d / cd) * Math.ceil(w / cw)));
function commentAt(rawLines: string[], i: number): string {
  const t = /\/\/\s?(.*)$/.exec(rawLines[i].replace(/\/\*[\s\S]*?\*\//g, ''));
  if (t) return t[1].trim();
  const cm: string[] = [];
  for (let j = i - 1; j >= 0 && cm.length < 3; j--) {
    const l = rawLines[j].trim();
    if (!l.startsWith('//')) break;
    cm.unshift(l.replace(/^\/\/\s?/, ''));
  }
  return cm.join(' ').replace(/[─]+/g, '').trim();
}
for (const n of allNodes) {
  if (n === topNode || !n.type) continue;
  const mod = mods.get(n.type)!;
  const fileRaw = readFileSync(join(rtlDir, mod.file), 'utf8').split('\n');
  const fileSt = stripComments(fileRaw.join('\n')).split('\n');
  for (const e of extracted) {
    if (e.file !== mod.file || e.line < mod.line0 || e.line > mod.line1) continue;
    if (!new RegExp(`\\b${e.id}\\s*\\[`).test(fileSt[e.line - 1] ?? '')) continue;   // moved: see resolveLine
    const st = fileSt[e.line - 1] ?? '';
    const wm = /\breg\s+(?:signed\s+)?\[([^\]:]+):([^\]]+)\]/.exec(st);
    const dm = new RegExp(`\\b${e.id}\\s*\\[([^\\]:]+):([^\\]]+)\\]`).exec(st);
    const hi = wm ? evalExpr(wm[1], n.scope) : 0, lo = wm ? evalExpr(wm[2], n.scope) : 0;
    const a = dm ? evalExpr(dm[1], n.scope) : undefined, b = dm ? evalExpr(dm[2], n.scope) : undefined;
    const width = hi !== undefined && lo !== undefined ? Math.abs(hi - lo) + 1 : undefined;
    const depth = a !== undefined && b !== undefined ? Math.abs(b - a) + 1 : undefined;
    const dist = /distributed_ram|registers/.test(fileRaw[e.line - 1] ?? '');
    const rom = new RegExp(`\\$readmemh\\s*\\([^)]*\\b${e.id}\\s*\\)`).test(mod.text) && !new RegExp(`\\b${e.id}\\s*\\[[^\\]]*\\]\\s*<=`).test(mod.text);
    const bram = !dist && (width === undefined || depth === undefined || (width * depth >= 1024 && depth > 16));
    n.mems.push({ id: e.id, file: e.file, line: e.line, width, depth, rom, dist, bram, est: width && depth ? bramEst(width, depth) : 1, comment: commentAt(fileRaw, e.line - 1) });
  }
  // a ROM written as a case statement (ft8_rom.v): its address and data ports give the shape
  if (n.own.bsram > 0 && !n.mems.some((m) => m.bram) && /\bcase\s*\(/.test(mod.text) && [...mod.text.matchAll(/\b(input|output)\b/g)].length === 3) {
    const am = [...mod.text.matchAll(/input\s+wire\s*\[([^\]:]+):([^\]]+)\]\s*(\w+)/g)][0];
    const qm = /output\s+reg\s*\[([^\]:]+):([^\]]+)\]\s*(\w+)/.exec(mod.text);
    const aw = am ? evalExpr(am[1], n.scope) : undefined, qw = qm ? evalExpr(qm[1], n.scope) : undefined;
    const width = qw !== undefined ? qw + 1 : undefined, depth = aw !== undefined ? 2 ** (aw + 1) : undefined;
    n.mems.push({ id: baseName(n.name).replace(/^u_/, ''), file: mod.file, line: mod.line0, width, depth, rom: true, dist: false, bram: true, est: width && depth ? bramEst(width, depth) : 1, comment: mod.comment });
  }
}
const rtlNewer = rtlFiles.filter((f) => statSync(join(rtlDir, f)).mtime.getTime() > synTime.getTime() + 2000);

// ── the logic grid ──
interface Leaf { node: number; size: number; lut: number; alu: number; ss: number }
interface PNode { label: string; path: string; type: string; group: number; parent: number; level: number; own: Res; tot: Res; comment: string; mems: string[] }
const pnodes: PNode[] = [];
const leaves: Leaf[] = [];
const nodeLeaf = new Map<RNode, number>();
// pseudo groups: the part place and route adds over the synthesis split, and the free room
const gExtra = groups.length; groups.push({ name: 'not split by module', slot: -1, kind: 'extra', nodes: [], note: 'place and route total minus the synthesis split' });
const gUnused = groups.length; groups.push({ name: 'unused', slot: -1, kind: 'unused', nodes: [] });
function addPNode(n: RNode, parent: number): number {
  const i = pnodes.length;
  n.idx = i;
  const mod = n.type ? mods.get(n.type) : undefined;
  pnodes.push({
    label: n.label, path: n.path, type: n.type ?? '', group: n.group, parent, level: parent < 0 ? 1 : pnodes[parent].level + 1,
    own: n.own, tot: n.tot, comment: n === glue ? 'bridge_top itself: frame counters, keys, LEDs, the ring and status registers' : (mod?.comment ?? ''),
    mems: n.mems.map((m) => `${m.id} ${m.width ?? '?'} x ${m.depth ?? '?'}${m.rom ? ' ROM' : ''}${m.bram ? '' : ' (not BRAM)'}`),
  });
  leaves.push({ node: i, size: cellsOf(n.own), lut: n.own.lut + n.own.rom16, alu: n.own.alu, ss: 6 * n.own.ssram });
  nodeLeaf.set(n, leaves.length - 1);
  for (const k of n.kids) addPNode(k, i);
  return i;
}
const emptyNode = (label: string, group: number): PNode => ({ label, path: '', type: '', group, parent: -1, level: 1, own: emptyRes(), tot: emptyRes(), comment: '', mems: [] });
// leaf 0: unused, leaf 1: not split (their nodes 0 and 1)
pnodes.push(emptyNode('unused', gUnused)); leaves.push({ node: 0, size: 0, lut: 0, alu: 0, ss: 0 });
pnodes.push(emptyNode('not split by module', gExtra)); leaves.push({ node: 1, size: 0, lut: 0, alu: 0, ss: 0 });
for (const g of groups) for (const n of g.nodes) addPNode(n, -1);

const GW = 192, GH = 108;                    // the logical map: 20,736 cells, 16:9
const owner = new Uint16Array(GW * GH);
const kind = new Uint8Array(GW * GH);        // 0 LUT, 1 ALU, 2 SSRAM
let scaleNote = '';
// the placement file (PnR -gen_posp 1): block RAM and DSP sites only, e.g.
//   g_osd.u_osd/om_om_0_0_s PLACE_BSRAM_R28[4]
//   g_ft8m.u_ft8/n10028_s1 PLACE_DSP_R37[3][A] //R37C29[0]
const posp = readOpt(pospPath);
interface Loc { inst: string; node: number; r: number; i: number; h: string; cell: string }
const bsLocs: Loc[] = [], dspLocs: Loc[] = [];
function nodeOfInst(inst: string): number {
  const segs = inst.split('/');
  let n: RNode = topNode;
  for (let i = 0; i < segs.length - 1; i++) {
    const k = n.kids.find((c) => c.name === segs[i]);
    if (!k) break;
    n = k;
  }
  return n === topNode ? glue.idx : n.idx;
}
if (posp) {
  for (const m of posp.matchAll(/^\s*(\S+)\s+PLACE_(BSRAM|DSP)_R(\d+)\[(\d+)\](?:\[([AB])\])?\s*(?:\/\/\s*(\S+))?/gm)) {
    const l: Loc = { inst: m[1], node: nodeOfInst(m[1]), r: +m[3], i: +m[4], h: m[5] ?? '', cell: m[6] ?? '' };
    (m[2] === 'BSRAM' ? bsLocs : dspLocs).push(l);
  }
}
{
  const N = GW * GH;
  // the synthesis split, fitted to the place and route total
  const target = Math.min(logicUsed, N);
  let modSum = leaves.reduce((a, l) => a + l.size, 0);
  if (modSum > target) {
    const f = target / modSum;
    const raw = leaves.map((l) => l.size * f);
    const base = raw.map(Math.floor);
    let left = target - base.reduce((a, b) => a + b, 0);
    raw.map((v, i) => [v - base[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { base[i]++; left--; } });
    leaves.forEach((l, i) => {
      const sz = base[i];
      const ss = Math.min(sz, Math.round(l.ss * f)), alu = Math.min(sz - ss, Math.round(l.alu * f));
      l.size = sz; l.ss = ss; l.alu = alu; l.lut = sz - ss - alu;
    });
    scaleNote = `The synthesis split (${fmt(modSum)} cells) is more than place and route's ${fmt(logicUsed)}: each module is scaled down to fit.`;
    modSum = target;
  } else if (target > modSum) {
    leaves[1].size = target - modSum; leaves[1].lut = target - modSum;
  }
  leaves[0].size = N - leaves.reduce((a, l) => a + l.size, 0);
  leaves[0].lut = leaves[0].size;
  // a binary split treemap on whole cells: the items in fixed order, two halves of equal size, the
  // region's cells ordered along its long side; every zone gets exactly its count
  interface Item { size: number; leaf?: number; kids?: Item[] }
  const nodeItem = (n: RNode): Item => {
    const kids: Item[] = [{ size: leaves[nodeLeaf.get(n)!].size, leaf: nodeLeaf.get(n)! }, ...n.kids.map(nodeItem)];
    return { size: kids.reduce((a, k) => a + k.size, 0), kids };
  };
  const tops: Item[] = groups.filter((g) => g.kind === 'mod' || g.kind === 'other').map((g) => {
    const kids = g.nodes.map(nodeItem);
    return { size: kids.reduce((a, k) => a + k.size, 0), kids };
  });
  tops.push({ size: leaves[1].size, leaf: 1 }, { size: leaves[0].size, leaf: 0 });
  const order = (cells: number[]) => {
    let x0 = GW, x1 = 0, y0 = GH, y1 = 0;
    for (const c of cells) { const x = c % GW, y = (c / GW) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const byX = x1 - x0 >= y1 - y0;
    return cells.slice().sort((a, b) => {
      const ax = a % GW, ay = (a / GW) | 0, bx = b % GW, by = (b / GW) | 0;
      return byX ? ax - bx || ay - by : ay - by || ax - bx;
    });
  };
  const place = (cells: number[], items0: Item[]) => {
    const items = items0.filter((i) => i.size > 0);
    if (!items.length) return;
    if (items.length === 1) {
      const it = items[0];
      if (it.kids) return place(cells, it.kids);
      const l = leaves[it.leaf!];
      const o = order(cells);
      o.forEach((c, k) => { owner[c] = it.leaf!; kind[c] = k < l.lut ? 0 : k < l.lut + l.alu ? 1 : 2; });
      return;
    }
    const total = items.reduce((a, i) => a + i.size, 0);
    let best = 1, bestD = Infinity, acc = 0;
    for (let k = 1; k < items.length; k++) {
      acc += items[k - 1].size;
      const d = Math.abs(2 * acc - total);
      if (d < bestD) { bestD = d; best = k; }
    }
    const sa = items.slice(0, best).reduce((a, i) => a + i.size, 0);
    const o = order(cells);
    place(o.slice(0, sa), items.slice(0, best));
    place(o.slice(sa), items.slice(best));
  };
  place([...Array(N).keys()], tops);
}
// zones: every node's cells and bounding box; every group's
const NC = GW * GH;
const zone = pnodes.map(() => [GW, GH, -1, -1, 0]);
const gzone = groups.map(() => [GW, GH, -1, -1, 0]);
for (let c = 0; c < NC; c++) {
  const x = c % GW, y = (c / GW) | 0;
  const add = (z: number[]) => { z[0] = Math.min(z[0], x); z[1] = Math.min(z[1], y); z[2] = Math.max(z[2], x + 1); z[3] = Math.max(z[3], y + 1); z[4]++; };
  let ni = leaves[owner[c]].node;
  add(gzone[pnodes[ni].group]);
  for (; ni >= 0; ni = pnodes[ni].parent) add(zone[ni]);
}

// ── block RAM tiles ──
interface Tile { owner: number; title: string; sub: string; tip: string; loc?: string }
interface TRow { name: string; tiles: (Tile | undefined)[] }   // physical: a row of sites, undefined = free
const bramTiles: Tile[] = [];
let bramRows: TRow[] | undefined, dspRows: TRow[] | undefined;
const nodeChain = (ni: number) => { const a: string[] = []; for (let i = ni; i >= 0; i = pnodes[i].parent) a.unshift(pnodes[i].label); return a.join(' › '); };
const instShort = (ni: number) => baseName((pnodes[ni].path || pnodes[ni].label).split('/')[0]);
const rnodeOf = new Map<number, RNode>([...allNodes, glue].map((n) => [n.idx, n]));
const memTip = (m: Mem, part = '') =>
  `${m.id}${part}: ${m.width ?? '?'} bits x ${fmt(m.depth ?? 0)}${m.rom ? ', ROM' : ''}\n${m.file}:${m.line}${m.comment ? '\n' + m.comment : ''}`;
const ipTip = "Gowin's DDR3 IP (encrypted): its FIFOs";
if (bsLocs.length) {
  // the sites: each row seen, as wide as the widest index seen
  const width = Math.max(...bsLocs.map((b) => b.i)) + 1;
  const rowsSeen = [...new Set(bsLocs.map((b) => b.r))].sort((a, b) => a - b);
  const perMem = new Map<string, number>();
  const memOf = (b: Loc) => {
    const leaf = b.inst.split('/').pop()!;
    const id = /^(\w+?)_\1_/.exec(leaf)?.[1];
    const n = rnodeOf.get(b.node);
    return n?.mems.find((m) => m.id === id) ?? n?.mems.find((m) => m.bram && m.line === mods.get(n.type ?? '')?.line0);
  };
  for (const b of bsLocs) { const m = memOf(b); if (m) perMem.set(`${b.node}/${m.id}`, (perMem.get(`${b.node}/${m.id}`) ?? 0) + 1); }
  const seen = new Map<string, number>();
  bramRows = rowsSeen.map((r) => ({ name: `R${r}`, tiles: Array.from({ length: width }, (_, i) => {
    const b = bsLocs.find((q) => q.r === r && q.i === i);
    if (!b) return undefined;
    const m = memOf(b);
    const n = rnodeOf.get(b.node);
    const ip = !m && /ddr3/i.test(b.inst);
    let part = '';
    if (m) { const key = `${b.node}/${m.id}`; const k = (seen.get(key) ?? 0) + 1; seen.set(key, k); const of = perMem.get(key)!; if (of > 1) part = ` (${k} of ${of})`; }
    const t: Tile = {
      owner: b.node, title: m ? `${m.id}${m.rom ? ' ROM' : ''}` : ip ? 'FIFO' : b.inst.split('/').pop()!.replace(/_s\d*$/, ''), sub: instShort(b.node),
      loc: `R${r}[${i}]`, tip: `${nodeChain(b.node)}\n${m ? memTip(m, part) : ip ? ipTip : n?.type ?? ''}\nsite BSRAM_R${r}[${i}]: ${b.inst}`,
    };
    bramTiles.push(t);
    return t;
  }) }));
} else {
  for (const g of groups) {
    const visit = (n: RNode) => {
      let left = n.own.bsram;
      for (const m of n.mems.filter((q) => q.bram)) {
        for (let k = 0; k < m.est && left > 0; k++, left--) {
          bramTiles.push({
            owner: n.idx, title: `${m.id}${m.rom ? ' ROM' : ''}`, sub: instShort(n.idx),
            tip: `${nodeChain(n.idx)}\n${memTip(m, m.est > 1 ? ` (${k + 1} of ${m.est}, estimated)` : '')}`,
            loc: `${m.width ?? '?'} x ${m.depth ?? '?'}`,
          });
        }
      }
      for (; left > 0; left--) {
        const ip = !n.mems.length && /ddr3/i.test(`${n.type} ${n.name}`);
        bramTiles.push({
          owner: n.idx, title: ip ? 'FIFO' : 'block RAM', sub: instShort(n.idx),
          tip: `${nodeChain(n.idx)}\n${ip ? ipTip : "not matched to an RTL memory (Gowin's own mapping)"}`,
          loc: ip ? 'Gowin IP' : '?',
        });
      }
      n.kids.forEach(visit);
    };
    g.nodes.forEach(visit);
  }
}
// ── DSP tiles ──
const dspNodes = allNodes.filter((n) => n !== topNode && dspOf(n.own) > 0);
const dspTiles: Tile[] = [];
const primList = (n: RNode | undefined) => (n ? Object.entries(n.own.dsp).map(([k, v]) => `${v} ${k}`).join(', ') : '');
if (dspLocs.length) {
  // a site is a half (A or B) of a macro: the unit place and route counts
  const macros = Math.max(...dspLocs.map((d) => d.i)) + 1;
  const rowsSeen = [...new Set(dspLocs.map((d) => d.r))].sort((a, b) => a - b);
  dspRows = rowsSeen.map((r) => ({ name: `R${r}`, tiles: Array.from({ length: macros * 2 }, (_, k) => {
    const i = k >> 1, h = k & 1 ? 'B' : 'A';
    const here = dspLocs.filter((d) => d.r === r && d.i === i && (d.h || 'A') === h);
    if (!here.length) return undefined;
    const t: Tile = {
      owner: here[0].node, title: instShort(here[0].node), sub: `${here.length} primitive${here.length > 1 ? 's' : ''}`, loc: `R${r}[${i}]${h}`,
      tip: `${nodeChain(here[0].node)}\nsite DSP_R${r}[${i}][${h}]: ${here.map((d) => `${d.inst.split('/').pop()}${d.cell ? ` at ${d.cell}` : ''}`).join(', ')}\nthe module's primitives: ${primList(rnodeOf.get(here[0].node))}`,
    };
    dspTiles.push(t);
    return t;
  }) }));
} else {
  const prims = dspNodes.reduce((a, n) => a + dspOf(n.own), 0);
  const share = dspNodes.map((n) => (dspUsed * dspOf(n.own)) / (prims || 1));
  const base = share.map(Math.floor);
  let left = dspUsed - base.reduce((a, b) => a + b, 0);
  share.map((v, i) => [v - base[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { base[i]++; left--; } });
  dspNodes.forEach((n, i) => {
    for (let k = 0; k < base[i]; k++) dspTiles.push({ owner: n.idx, title: instShort(n.idx), sub: 'DSP unit', tip: `${nodeChain(n.idx)}\n${primList(n)}` });
  });
}

// ── RTL facts for the DDR3 panel and the block diagram ──
const T = topNode.scope;
const stScope = allNodes.find((n) => n.type === 'ch_store')?.scope ?? scopeOf(mods.get('ch_store'), {}, T);
const dmMod = mods.get('ft8_demod');
const dmScope = scopeOf(dmMod, {}, T);
const RB = stScope.get('RB') ?? 18;
const YBASE = dmScope.get('YBASE') ?? 0x042000, OBASE = dmScope.get('OBASE') ?? 0x043000, NY = dmScope.get('NY') ?? 2552;
const DFT_BEATS = 79 * 8;              // ft8_demod: a beat at OBASE + 0x800 obuf + 8 s + k, s < 79, k < 8
const ddrHdr = /\((\d+) MB, (\d+)-bit\)/.exec(mods.get('ddr_if')?.comment ?? '');
const DDR_MB = ddrHdr ? +ddrHdr[1] : 128, DDR_W = ddrHdr ? +ddrHdr[2] : 16;
const present = (b: string) => allNodes.some((n) => n !== topNode && baseName(n.name) === b);
const nodeBy = (b: string) => allNodes.find((n) => n !== topNode && baseName(n.name) === b);
const demodWired = present('u_demod') || /\bft8_demod\s+(#|\w)/.test(mods.get('bridge_top')?.text ?? '');
const NCH = T.get('FT8_NCH') ?? 1;
const w = (mod: string, sig: string, sc: Scope, d: number) => sigWidth(mod, sig, sc) ?? d;
const ft8Sc = nodeBy('u_ft8')?.scope ?? T;
const BUS = {
  iq: w('bridge_top', 'in_i', T, 24),
  ch: w('bridge_top', 'ch_data', T, 36),
  inst: w('ch_store', 'in_data', stScope, 108),
  user: w('ddr_if', 'wr_data', T, 128),
  addr: w('ddr_if', 'addr', T, 28),
  dq: w('bridge_top', 'ddr_dq', T, DDR_W),
  beat: w('ch_store', 'c_beat', stScope, 24),
  len: w('ch_store', 'c_len', stScope, 6),
  win: w('ch_win', 'rd', T, 36),
  winDepth: 512,
  port: w('ft8_multi', 'port_data', ft8Sc, 8),
  llr: w('ldpc_bp', 'llr_data', T, 6),
  osd: w('osd_eng', 'in_data', T, 8),
  fl: w('flash_spi', 'wd', T, 8),
  chqDepth: 2 ** (nodeBy('u_chq')?.scope.get('AW') ?? 10),
};
{
  const wm = nodeBy('u_win')?.mems.find((m) => m.id === 'mem');
  if (wm?.depth) BUS.winDepth = wm.depth;
}
const F_SYS = clkMHz('clk108', 108), F_DX1 = clkMHz('ddr_x1', 99.562), F_DX4 = clkMHz('ddr_x4', 398.248);
const ver = /VER_MAJ\s*=\s*8'd(\d+),\s*VER_MIN\s*=\s*8'd(\d+)/.exec(mods.get('spi_regs')?.text ?? '');
const VERSION = ver ? `${ver[1]}.${ver[2]}` : '?';
const KIND = defs.CFG_KIND ? ({ '1': 'band', '2': 'ft8' } as Record<string, string>)[defs.CFG_KIND] ?? defs.CFG_KIND : '';

// ── page parts ──
const gvar = (g: Group) => (g.kind === 'mod' ? `var(--s${g.slot + 1})` : `var(--${g.kind})`);
const swatch = (g: Group) => `<i class="sw ${g.kind}" style="background:${gvar(g)}"></i>`;

function meter(label: string, used: number, cap: number, extra = ''): string {
  const p = (100 * used) / cap;
  const warn = p >= 90;
  return `<div class="stat"><div class="k">${esc(label)}</div><div class="v">${fmt(used)}<span> / ${fmt(cap)}</span></div>
<div class="bar"><b style="width:${Math.min(100, p).toFixed(2)}%"></b></div><div class="p">${p.toFixed(1)}%${warn ? ' <span class="st warn"><i>▲</i> nearly full</span>' : ''}${extra}</div></div>`;
}

function timingHtml(): string {
  if (!clocks.length) return '<p class="note">No timing report (impl/pnr/*_tr_content.html).</p>';
  const rowsH = clocks.map((c) => {
    const ok = c.fmax === undefined ? undefined : c.fmax >= c.con;
    const st = ok === undefined ? '' : ok ? '<span class="st good">✓ meets</span>' : `<span class="st bad">✕ fails by ${(100 * (c.con - c.fmax!) / c.con).toFixed(1)}%</span>`;
    return `<tr><td>${esc(c.name)}</td><td class="t2">${esc(CLK_ROLE[c.name] ?? '')}</td><td class="n">${c.con.toFixed(2)}</td><td class="n">${c.fmax?.toFixed(2) ?? '–'}</td>
<td class="n">${c.fmax !== undefined ? (c.fmax >= c.con ? '+' : '') + (100 * (c.fmax - c.con) / c.con).toFixed(1) + '%' : ''}</td><td class="n">${c.levels ?? ''}</td>
<td class="n">${c.tns !== undefined ? c.tns.toFixed(3) + (c.tnsN ? ` (${c.tnsN})` : '') : ''}</td><td>${st}</td></tr>`;
  }).join('');
  return `<table class="tbl"><thead><tr><th>clock</th><th></th><th class="n">wanted MHz</th><th class="n">Fmax MHz</th><th class="n">margin</th><th class="n">logic levels</th><th class="n">setup TNS ns (endpoints)</th><th></th></tr></thead><tbody>${rowsH}</tbody></table>`;
}

function legendHtml(): string {
  const items = groups.map((g, gi) => {
    const cells = gzone[gi][4];
    if (!cells && g.kind !== 'unused') return '';
    const members = g.kind === 'mod' && g.nodes.length > 1 ? `: ${g.nodes.map((n) => n.label).join(', ')}` : g.note ? `: ${g.note}` : '';
    return `<span class="lg" data-group="${gi}" data-tip="${esc(g.name + members)}">${swatch(g)}${esc(g.name)} <em>${fmt(cells)}</em></span>`;
  });
  return items.join('');
}

function tableHtml(): string {
  const tr: string[] = [];
  const line = (ni: number, n: RNode | undefined, depth: number) => {
    const p = pnodes[ni];
    const g = groups[p.group];
    const t = p.tot, c = cellsOf(t);
    tr.push(`<tr data-node="${ni}"><td style="padding-left:${6 + depth * 16}px">${depth ? '' : swatch(g)}${esc(p.label)}</td><td class="t2">${esc(n ? n.path : '')}</td><td class="t2">${esc(p.type)}</td>
<td class="n">${fmt(c)}</td><td class="n">${pct(c, LOGIC_CAP)}%</td><td class="n">${fmt(t.lut + t.rom16)}</td><td class="n">${fmt(t.alu)}</td><td class="n">${fmt(t.ssram)}</td>
<td class="n">${fmt(t.reg)}</td><td class="n">${fmt(t.bsram)}</td><td class="n">${fmt(dspOf(t))}</td></tr>`);
    n?.kids.forEach((k) => line(k.idx, k, depth + 1));
  };
  for (const g of groups) for (const n of g.nodes) line(n.idx, n, 0);
  const s = synTot;
  tr.push(`<tr class="sum"><td>synthesis total</td><td></td><td></td><td class="n">${fmt(synLogic)}</td><td class="n">${pct(synLogic, LOGIC_CAP)}%</td><td class="n">${fmt(s.lut + s.rom16)}</td><td class="n">${fmt(s.alu)}</td><td class="n">${fmt(s.ssram)}</td><td class="n">${fmt(s.reg)}</td><td class="n">${fmt(s.bsram)}</td><td class="n">${fmt(dspOf(s))}</td></tr>`);
  if (rpt) tr.push(`<tr class="sum"><td>place and route</td><td></td><td></td><td class="n">${fmt(logicUsed)}</td><td class="n">${pct(logicUsed, LOGIC_CAP)}%</td><td class="n">${pnrLut !== undefined ? fmt(pnrLut) : ''}</td><td class="n">${pnrAlu !== undefined ? fmt(pnrAlu) : ''}</td><td class="n">${pnrSsram !== undefined ? fmt(pnrSsram) : ''}</td><td class="n">${fmt(regUsed)}</td><td class="n">${fmt(bsUsed)}</td><td class="n">${fmt(dspUsed)}</td></tr>`);
  return `<table class="tbl mods"><thead><tr><th>module</th><th>instance</th><th>RTL module</th><th class="n">logic cells</th><th class="n">of device</th><th class="n">LUT</th><th class="n">ALU</th><th class="n">SSRAM</th><th class="n">registers</th><th class="n">BSRAM</th><th class="n">DSP</th></tr></thead><tbody>${tr.join('')}</tbody></table>`;
}

function tileHtml(t: Tile | undefined, freeLabel: string): string {
  if (!t) return `<div class="tile free" data-tip="${esc(freeLabel)}"><i></i><b>free</b></div>`;
  const g = groups[pnodes[t.owner].group];
  return `<div class="tile" data-node="${t.owner}" data-tip="${esc(t.tip)}"><i style="background:${gvar(g)}"></i><b>${esc(t.title)}</b><span>${esc(t.sub)}</span>${t.loc ? `<span class="t2">${esc(t.loc)}</span>` : ''}</div>`;
}
function tilesHtml(tiles: Tile[], cap: number, freeLabel: string, prows?: TRow[]): string {
  if (prows) {
    const drawn = prows.reduce((a, r) => a + r.tiles.length, 0);
    const out = prows.map((r) => `<div class="trow"><span class="rl">${esc(r.name)}</span><div class="tiles" style="grid-template-columns:repeat(${r.tiles.length},minmax(0,1fr))">${r.tiles.map((t, i) => tileHtml(t, `${freeLabel}: site ${r.name}[${i}]`)).join('')}</div></div>`);
    // sites in rows with nothing placed: not in the file, so not drawn by place
    if (cap > drawn) out.push(`<div class="trow"><span class="rl">other rows</span><div class="tiles" style="grid-template-columns:repeat(${Math.min(cap - drawn, 16)},minmax(0,1fr))">${Array.from({ length: cap - drawn }, () => tileHtml(undefined, `${freeLabel}, in a row with nothing placed`)).join('')}</div></div>`);
    return out.join('');
  }
  const out = tiles.map((t) => tileHtml(t, freeLabel));
  for (let i = tiles.length; i < cap; i++) out.push(tileHtml(undefined, freeLabel));
  return `<div class="tiles flow">${out.join('')}</div>`;
}

function regBarHtml(): string {
  const segs: { flex: number; col: string; tip: string; label: string; group?: number; free?: boolean }[] = [];
  groups.forEach((g, gi) => {
    if (g.kind !== 'mod' && g.kind !== 'other') return;
    const r = g.nodes.reduce((a, n) => a + n.tot.reg, 0);
    if (r) segs.push({ flex: r, col: gvar(g), group: gi, label: `${g.name} ${fmt(r)}`, tip: `${g.name}: ${fmt(r)} registers (${pct(r, REG_CAP)}% of ${fmt(REG_CAP)})` });
  });
  const d = regUsed - synTot.reg;
  if (d > 0) segs.push({ flex: d, col: 'var(--extra)', label: '', tip: `not split by module: ${fmt(d)} (place and route ${fmt(regUsed)}, synthesis ${fmt(synTot.reg)})` });
  const free = REG_CAP - Math.max(regUsed, synTot.reg);
  segs.push({ flex: free, col: 'var(--unused)', free: true, label: `free ${fmt(free)}`, tip: `free: ${fmt(free)}` });
  const attrs = (x: (typeof segs)[number]) => `style="flex:${x.flex} 1 0"${x.group !== undefined ? ` data-group="${x.group}"` : ''} data-tip="${esc(x.tip)}"`;
  return `<div class="hbar">${segs.map((x) => `<b ${attrs(x)} class="${x.free ? 'free' : ''}"><i style="background:${x.col}"></i></b>`).join('')}</div>
<div class="hlab">${segs.map((x) => `<span ${attrs(x)}>${(x.flex / REG_CAP) * 1300 >= x.label.length * 6.8 + 8 ? esc(x.label) : ''}</span>`).join('')}</div>`;
}

// the DDR3: the ports, and the address map in beats (128 bits)
function ddrSvg(): string {
  const beats = (DDR_MB * 2 ** 20 * 8) / BUS.user;
  const ring = 2 ** RB, peak = (BUS.user * F_DX1 * 1e6) / 8e9;
  const store = nodeBy('u_store');
  const ddr = nodeBy('u_ddr');
  const dg = ddr ? groups[ddr.group] : undefined, sg = store ? groups[store.group] : undefined;
  const hx = (n: number) => '0x' + n.toString(16).toUpperCase().padStart(6, '0');
  const X0 = 40, X1 = 1160, BW = X1 - X0;
  const plan = demodWired ? '' : 'planned: ';
  // row: the label's line under the zoomed bar (-1: no label); end: anchored at the bar's right end
  const regions = [
    { a: 0, b: ring, name: `sample ring: beats 0 .. 2^${RB}`, sub: `${fmt(ring * 16 / 2 ** 20)} MB, ${(ring / 3200).toFixed(1)} s of instants at 3.2 kHz`, col: sg ? gvar(sg) : 'var(--s6)', who: 'ch_store', row: 0, end: false },
    { a: ring, b: ring + 64, name: 'copy of the first 64 beats', sub: 'a read near the end runs on into it', col: sg ? gvar(sg) : 'var(--s6)', who: 'ch_store', row: 1, end: false },
    { a: YBASE, b: YBASE + NY, name: `${plan}y, ${fmt(NY)} beats at YBASE ${hx(YBASE)}`, sub: '200 Hz samples, one a beat', col: 'var(--s7)', who: 'ft8_demod', row: 0, end: false },
    { a: OBASE, b: OBASE + DFT_BEATS, name: `${plan}DFTs, 2 buffers of 79 x 8 beats`, sub: `at OBASE ${hx(OBASE)} and ${hx(OBASE + 0x800)}`, col: 'var(--s7)', who: 'ft8_demod', row: 1, end: true },
    { a: OBASE + 0x800, b: OBASE + 0x800 + DFT_BEATS, name: `${plan}DFTs, buffer 1`, sub: '', col: 'var(--s7)', who: 'ft8_demod', row: -1, end: true },
  ];
  const svg: string[] = [];
  // the ports
  const box = (x: number, y: number, bw: number, bh: number, title: string, lines: string[], col?: string, tip?: string) => {
    svg.push(`<g${tip ? ` data-tip="${esc(tip)}"` : ''}><rect class="blk" x="${x}" y="${y}" width="${bw}" height="${bh}" rx="6"/>${col ? `<rect x="${x}" y="${y}" width="6" height="${bh}" rx="3" style="fill:${col}"/>` : ''}
<text class="bt" x="${x + 16}" y="${y + 22}">${esc(title)}</text>${lines.map((l, i) => `<text class="bs" x="${x + 16}" y="${y + 40 + i * 16}">${esc(l)}</text>`).join('')}</g>`);
  };
  const arrow = (x1: number, x2: number, y: number, t1: string, t2: string) => {
    svg.push(`<path class="bus" d="M${x1} ${y}H${x2}" marker-end="url(#ah)" marker-start="url(#ah2)"/><text class="bl" x="${(x1 + x2) / 2}" y="${y - 8}" text-anchor="middle">${esc(t1)}</text><text class="bs" x="${(x1 + x2) / 2}" y="${y + 18}" text-anchor="middle">${esc(t2)}</text>`);
  };
  const iqr = nodeBy('u_ring'), rg = iqr ? groups[iqr.group] : undefined;
  box(40, 20, 250, 92, 'clients (user clock)', store ? ['ch_store: samples in, port for', `ch_win${demodWired ? ', ft8_demod' : ''} (through ch_arb)`, `${F_DX1.toFixed(2)} MHz`]
    : iqr ? ['iq_ring: the I/Q ring and its', 'readers (rtl/iq_ring.v)', `${F_DX1.toFixed(2)} MHz`] : [`${F_DX1.toFixed(2)} MHz`], sg ? gvar(sg) : rg ? gvar(rg) : undefined);
  box(470, 20, 260, 92, 'DDR3 controller', [ddr ? `u_ddr3 (Gowin IP): ${fmt(cellsOf(ddr.tot))} cells` : 'not in this design', ddr ? `${fmt(ddr.tot.reg)} registers, ${ddr.tot.bsram} BSRAM` : '', 'DDR3-800 at 1:4'], dg ? gvar(dg) : undefined);
  box(910, 20, 250, 92, `DDR3 chip, ${DDR_MB} MB`, [`${DDR_W}-bit, ${(2 * F_DX4).toFixed(1)} MT/s`, `${fmt(beats)} beats of ${BUS.user} bits`]);
  arrow(296, 464, 60, `${BUS.user}-bit beats, ${BUS.addr}-bit address`, `${F_DX1.toFixed(2)} MHz: ${peak.toFixed(2)} GB/s peak`);
  arrow(736, 904, 60, `${BUS.dq}-bit DDR3`, `${F_DX4.toFixed(2)} MHz clock, both edges`);
  // the full map
  if (!store) return `<svg class="ddr" viewBox="0 0 1200 130" role="img" aria-label="DDR3 ports">${defsSvg}${svg.join('')}</svg>`;
  const y1 = 160, bh = 26;
  svg.push(`<text class="bt" x="${X0}" y="${y1 - 10}">the address map, in ${BUS.user}-bit beats (a beat = ${BUS.user / 8} bytes)</text>`);
  svg.push(`<rect class="free" x="${X0}" y="${y1}" width="${BW}" height="${bh}" rx="3" data-tip="free"/>`);
  const sx = (b: number) => X0 + (BW * b) / beats;
  for (const r of regions) svg.push(`<rect x="${sx(r.a).toFixed(1)}" y="${y1}" width="${Math.max(2, sx(r.b) - sx(r.a)).toFixed(1)}" height="${bh}" style="fill:${r.col}" data-tip="${esc(`${r.name} (${r.who})\nbeats ${hx(r.a)} .. ${hx(r.b - 1)}\n${r.sub}`)}"/>`);
  svg.push(`<text class="bs" x="${X0}" y="${y1 + bh + 16}">0</text><text class="bs" x="${X1}" y="${y1 + bh + 16}" text-anchor="end">${hx(beats)} (${DDR_MB} MB)</text>`);
  svg.push(`<text class="bs" x="${sx(OBASE + 0x800 + DFT_BEATS) + 8}" y="${y1 + 17}">${pct(OBASE + 0x800 + DFT_BEATS, beats)}% of the beats used (up to ${hx(OBASE + 0x800 + DFT_BEATS)}), the rest free</text>`);
  // the zoom: the ring's end and what follows
  const za = ring - 0x800, zb = OBASE + 0x800 + DFT_BEATS + 0x200;
  const y2 = 250;
  const zx = (b: number) => X0 + (BW * (b - za)) / (zb - za);
  svg.push(`<path class="zoom" d="M${sx(za)} ${y1 + bh}L${X0} ${y2}M${sx(zb)} ${y1 + bh}L${X1} ${y2}"/>`);
  svg.push(`<rect class="free" x="${X0}" y="${y2}" width="${BW}" height="${bh}" rx="3" data-tip="free"/>`);
  regions.forEach((r) => {
    const a = Math.max(za, r.a), b = Math.min(zb, r.b);
    const x = zx(a), wd = Math.max(3, zx(b) - x);
    svg.push(`<rect x="${x.toFixed(1)}" y="${y2}" width="${wd.toFixed(1)}" height="${bh}" style="fill:${r.col}" data-tip="${esc(`${r.name} (${r.who})\nbeats ${hx(r.a)} .. ${hx(r.b - 1)}${r.sub ? '\n' + r.sub : ''}`)}"/>`);
    const ly = y2 + bh + 20 + Math.max(0, r.row) * 38;
    svg.push(`<path class="tick" d="M${(x + wd / 2).toFixed(1)} ${y2 + bh}V${ly - 12}"/>`);
    if (r.row < 0) return;
    const tx = r.end ? X1 : x, an = r.end ? 'end' : 'start';
    svg.push(`<text class="bs" x="${tx.toFixed(1)}" y="${ly}" text-anchor="${an}">${esc(r.name)}</text><text class="bs t2" x="${tx.toFixed(1)}" y="${ly + 14}" text-anchor="${an}">${esc(r.sub)}</text>`);
  });
  svg.push(`<text class="bs" x="${X0}" y="${y2 - 6}">${hx(za)}</text><text class="bs" x="${X1}" y="${y2 - 6}" text-anchor="end">${hx(zb)}</text>`);
  return `<svg class="ddr" viewBox="0 0 1200 360" role="img" aria-label="DDR3 ports and address map">${defsSvg}${svg.join('')}</svg>`;
}
const defsSvg = `<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" class="ahd"/></marker>
<marker id="ah2" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M10 0L0 5L10 10z" class="ahd"/></marker></defs>`;

// the block diagram: blocks at fixed places, drawn if the design has them
function diagramSvg(): string {
  interface B { key: string; x: number; y: number; w: number; h: number; title: string; lines: string[]; ext?: boolean; dashed?: boolean }
  const nodeInfo = (k: string) => {
    const n = nodeBy(k);
    return n ? `${fmt(cellsOf(n.tot))} cells, ${fmt(n.tot.reg)} reg${n.tot.bsram ? `, ${n.tot.bsram} BSRAM` : ''}${dspOf(n.tot) ? `, ${dspOf(n.tot)} DSP prim.` : ''}` : '';
  };
  const blocks: B[] = [
    { key: 'radio', x: 20, y: 90, w: 150, h: 64, title: 'uSDX radio', lines: ['WM8782 ADC,', 'I2S master'], ext: true },
    { key: 'u_rx', x: 260, y: 90, w: 150, h: 64, title: 'I2S receiver', lines: ['i2s_rx', nodeInfo('u_rx')] },
    { key: 'u_ft8', x: 500, y: 60, w: 270, h: 150, title: `FT8 channels (${NCH})`, lines: [nodeBy('u_ft8')?.type === 'ft8_chan' ? 'ft8_chan: one channel' : 'ft8_multi: one datapath, channels in turn', 'mixer (NCO), CIC / 5, FIR / 6', 'to 3.2 kHz, Hann + 1024-point FFT', 'rows of 900 bins for the S3', nodeInfo('u_ft8')] },
    { key: 'u_chq', x: 910, y: 60, w: 200, h: 64, title: 'channel FIFO', lines: [`ch_fifo, ${fmt(BUS.chqDepth)} x ${BUS.ch}`, nodeInfo('u_chq')] },
    { key: 'u_ldpc', x: 910, y: 170, w: 200, h: 64, title: 'LDPC engine', lines: ['ldpc_bp (174,91)', nodeInfo('u_ldpc')] },
    { key: 'u_osd', x: 910, y: 260, w: 200, h: 64, title: 'OSD engine', lines: ['osd_eng', nodeInfo('u_osd')] },
    { key: 'u_flash', x: 910, y: 350, w: 200, h: 64, title: 'flash writer', lines: ['flash_spi, 256 B page', nodeInfo('u_flash')] },
    { key: 'flash', x: 925, y: 476, w: 170, h: 56, title: 'config flash', lines: ['SPI NOR (MSPI pins)'], ext: true },
    { key: 'u_spi', x: 1250, y: 60, w: 150, h: 354, title: 'SPI registers', lines: ['spi_regs:', 'register file,', 'read ports', nodeInfo('u_spi').replace(/, /g, ',\n')] },
    { key: 's3', x: 1470, y: 60, w: 110, h: 354, title: 'ESP32-S3', lines: ['SPI master,', 'decoders,', 'I2S in'], ext: true },
    { key: 'u_win', x: 240, y: 300, w: 170, h: 64, title: 'FFT windows', lines: [`ch_win, ${BUS.winDepth} x ${BUS.win} buffer`, nodeInfo('u_win')] },
    { key: 'u_arb', x: 240, y: 470, w: 170, h: 56, title: 'store arbiter', lines: ['ch_arb: ports a and b'] },
    { key: 'u_store', x: 500, y: 470, w: 270, h: 64, title: 'channel store', lines: ['ch_store: 8 instants a write', nodeInfo('u_store')] },
    { key: 'u_demod', x: 20, y: 600, w: 170, h: 64, title: 'demodulator', lines: demodWired ? ['ft8_demod', nodeInfo('u_demod')] : ['ft8_demod: next,', 'not wired yet'], dashed: !demodWired },
    { key: 'u_ddr', x: 500, y: 620, w: 270, h: 64, title: 'DDR3 controller', lines: ['ddr_if + Gowin IP, own PLL', nodeInfo('u_ddr')] },
    { key: 'ddr', x: 910, y: 620, w: 170, h: 64, title: `DDR3, ${DDR_MB} MB`, lines: [`${DDR_W}-bit, on the core board`], ext: true },
  ];
  const has = (k: string) => {
    if (['radio', 's3'].includes(k)) return true;
    if (k === 'flash') return present('u_flash');
    if (k === 'ddr') return present('u_ddr');
    if (k === 'u_arb') return present('u_store');
    if (k === 'u_demod') return present('u_store') || present('u_demod');
    return present(k);
  };
  const B = new Map(blocks.filter((b) => has(b.key)).map((b) => [b.key, b]));
  const out: string[] = [];
  // clock domains
  const hasDdr = present('u_ddr');
  out.push(`<rect class="dom" x="226" y="36" width="1194" height="${hasDdr ? 402 : 640}" rx="10"/><text class="dl" x="1408" y="${hasDdr ? 432 : 664}" text-anchor="end">clk108: system clock, ${F_SYS.toFixed(2)} MHz</text>`);
  if (hasDdr) out.push(`<rect class="dom d2" x="8" y="448" width="790" height="262" rx="10"/><text class="dl" x="786" y="698" text-anchor="end">ddr_x1: DDR3 user clock, ${F_DX1.toFixed(2)} MHz</text>`);
  const cy = (b: B) => b.y + b.h / 2, cx = (b: B) => b.x + b.w / 2, R = (b: B) => b.x + b.w, Bt = (b: B) => b.y + b.h;
  // an edge: its path, and its label's place (above a horizontal run, beside a vertical one)
  interface E { a: string; b: string; t: string; t2?: string; both?: boolean; dashed?: boolean; geo: (a: B, b: B) => { d: string; x: number; y: number; anchor: string } }
  const hz = (x1: number, x2: number, y: number) => ({ d: `M${x1} ${y}H${x2}`, x: (x1 + x2) / 2, y: y - 6, anchor: 'middle' });
  const vt = (x: number, y1: number, y2: number) => ({ d: `M${x} ${y1}V${y2}`, x: x + 8, y: (y1 + y2) / 2 - 2, anchor: 'start' });
  const edges: E[] = [
    { a: 'radio', b: 'u_rx', t: 'I2S', t2: '96 kHz frames', geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'u_rx', b: 'u_ft8', t: `I, Q ${BUS.iq}+${BUS.iq}`, t2: '96 kHz', geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'u_ft8', b: 'u_chq', t: `${BUS.ch}-bit {I,Q}`, t2: 'ch 0, 3.2 kHz', geo: (a, b) => hz(R(a), b.x, cy(b)) },
    { a: 'u_chq', b: 'u_spi', t: '6 B a sample', geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'u_ft8', b: 'u_spi', t: `rows, ${BUS.port}-bit port (4 slots of 1 KB)`, geo: (a, b) => ({ ...hz(R(a), b.x, a.y + 0.62 * a.h), x: R(a) + 10, anchor: 'start' }) },
    { a: 'u_spi', b: 's3', t: 'SPI', t2: '10 MHz', both: true, geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'radio', b: 's3', t: 'I2S pass-through to the S3 (re-timed)', dashed: true, geo: (a, b) => ({ d: `M${cx(a)} ${a.y}V18H${cx(b)}V${b.y}`, x: (cx(a) + cx(b)) / 2, y: 12, anchor: 'middle' }) },
    { a: 'u_spi', b: 'u_ldpc', t: `LLRs ${BUS.llr}-bit`, t2: 'decisions out', both: true, geo: (a, b) => hz(a.x, R(b), cy(b)) },
    { a: 'u_spi', b: 'u_osd', t: `${BUS.osd}-bit in`, t2: 'best out', both: true, geo: (a, b) => hz(a.x, R(b), cy(b)) },
    { a: 'u_spi', b: 'u_flash', t: `${BUS.fl}-bit page`, both: true, geo: (a, b) => hz(a.x, R(b), cy(b)) },
    { a: 'u_flash', b: 'flash', t: 'SPI', both: true, geo: (a, b) => vt(cx(a), Bt(a), b.y) },
    { a: 'u_ft8', b: 'u_store', t: `${BUS.inst}-bit instants`, t2: '{ch2, ch1, ch0}, 3.2 kHz', geo: (a, b) => vt(a.x + 0.6 * a.w, Bt(a), b.y) },
    { a: 'u_store', b: 'u_ddr', t: `${BUS.user}-bit beats`, t2: `${BUS.addr}-bit address`, both: true, geo: (a, b) => vt(cx(a), Bt(a), b.y) },
    { a: 'u_ddr', b: 'ddr', t: `${BUS.dq}-bit DDR3`, t2: `${F_DX4.toFixed(0)} MHz`, both: true, geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'u_arb', b: 'u_store', t: 'client port', t2: `≤ ${2 ** BUS.len} beats`, both: true, geo: (a, b) => hz(R(a), b.x, cy(a)) },
    { a: 'u_win', b: 'u_arb', t: 'port a: reads', both: true, geo: (a, b) => vt(cx(a), Bt(a), b.y) },
    { a: 'u_demod', b: 'u_arb', t: demodWired ? 'port b' : 'port b: tied off', both: true, dashed: !demodWired,
      geo: (a, b) => ({ d: `M${R(a)} ${cy(a)}H${cx(b)}V${Bt(b)}`, x: cx(b) - 6, y: cy(a) - 6, anchor: 'end' }) },
    { a: 'u_store', b: 'u_win', t: `${BUS.user}-bit read beats`,
      geo: (a, b) => ({ d: `M${a.x + 27} ${a.y}V${cy(b)}H${R(b)}`, x: a.x + 35, y: cy(b) - 6, anchor: 'start' }) },
    { a: 'u_win', b: 'u_ft8', t: `windows, ${BUS.win}-bit`, t2: '{I,Q} 18 + 18',
      geo: (a, b) => ({ d: `M${cx(a)} ${a.y}V${b.y + 0.8 * b.h}H${b.x}`, x: cx(a) + 8, y: b.y + 0.8 * b.h - 6, anchor: 'start' }) },
  ];
  for (const e of edges) {
    const A = B.get(e.a), Bb = B.get(e.b);
    if (!A || !Bb) continue;
    const g = e.geo(A, Bb);
    out.push(`<path class="bus${e.dashed ? ' dash' : ''}" d="${g.d}" marker-end="url(#ah)"${e.both ? ' marker-start="url(#ah2)"' : ''}/>`);
    const lab = (cls: string, y: number, t: string) =>
      `<text class="${cls} halo" x="${g.x}" y="${y}" text-anchor="${g.anchor}">${esc(t)}</text><text class="${cls}" x="${g.x}" y="${y}" text-anchor="${g.anchor}">${esc(t)}</text>`;
    out.push(lab('bl', g.y, e.t));
    if (e.t2) out.push(lab('bs', g.y + 21, e.t2));
  }
  for (const b of B.values()) {
    const n = nodeBy(b.key);
    const sn = nodeBy('u_store');
    const g = n ? groups[n.group] : b.key === 'u_arb' && sn ? groups[sn.group] : undefined;
    const tip = n ? `${nodeChain(n.idx)}\n${pnodes[n.idx].comment}`
      : b.key === 'u_arb' ? `${mods.get('ch_arb')?.comment ?? ''}\n(no line of its own in the synthesis report: merged into the top)`
      : b.key === 'u_demod' ? (dmMod?.comment ?? '') : '';
    out.push(`<g class="node${b.ext ? ' ext' : ''}${b.dashed ? ' dash' : ''}"${n ? ` data-node="${n.idx}"` : ''}${tip ? ` data-tip="${esc(tip)}"` : ''}><rect class="blk" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="6"/>`);
    if (g) out.push(`<rect x="${b.x}" y="${b.y}" width="6" height="${b.h}" rx="3" style="fill:${gvar(g)}"/>`);
    out.push(`<text class="bt" x="${b.x + 14}" y="${b.y + 20}">${esc(b.title)}</text>`);
    const lines = b.lines.flatMap((l) => l.split('\n')).filter(Boolean);
    lines.forEach((l, i) => out.push(`<text class="bs${i === lines.length - 1 && n ? ' t2' : ''}" x="${b.x + 14}" y="${b.y + 37 + i * 15}">${esc(l)}</text>`));
    out.push('</g>');
  }
  const extra = topNode.kids.filter((k) => !blocks.some((b) => b.key === baseName(k.name)) && !REGISTRY.some((r) => r[0] === baseName(k.name) && r[1] < 0));
  if (extra.length) out.push(`<text class="bs" x="20" y="734">also in this design (not drawn): ${esc(extra.map((k) => k.label).join(', '))}</text>`);
  return `<svg class="diag" viewBox="0 0 1600 ${extra.length ? 748 : 720}" role="img" aria-label="block diagram">${defsSvg}${out.join('')}</svg>`;
}

// ── the page's style and script (no template substitutions inside) ──
const CSS = String.raw`
:root{color-scheme:light;
 --surface:#ffffff;--page:#f9f9f9;--ink:#191919;--ink2:#666666;--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,.10);--hover:rgba(11,11,11,.04);
 --s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;--s6:#008a17;--s7:#6a4ce2;--s8:#ec4647;
 --other:#7d7d7d;--extra:#b8b8b8;--unused:#ececec;--tint:rgba(37,125,224,.035);
 --on-fill:#ffffff;--on-s4:#0b0b0b;--on-unused:#191919;--on-extra:#191919;
 --good:#006c10;--warn:#fbb315;--bad:#dc3c3d}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])){color-scheme:dark;
 --surface:#191919;--page:#0b0b0b;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);--hover:rgba(255,255,255,.05);
 --s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef;--s8:#eb6263;
 --other:#8a8a8a;--extra:#5a5a5a;--unused:#2a2a2a;--tint:rgba(51,140,237,.05);
 --on-fill:#ffffff;--on-s4:#ffffff;--on-unused:#efefef;--on-extra:#efefef;
 --good:#53c556;--warn:#fbb315;--bad:#eb6263}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
header,section{max-width:1440px;margin:0 auto;padding:12px 24px}
header{padding-top:22px}
h1{margin:0;font-size:24px;font-weight:650}h1 span{font-weight:500}h1 small{font-size:15px;font-weight:500;color:var(--ink2);margin-left:6px}
h2{font-size:16px;font-weight:650;margin:10px 0 4px}
.sub,.note{color:var(--ink2);margin:4px 0 8px;max-width:1100px}
.note{font-size:13px}
.chips{margin:6px 0}.chip,.tag{display:inline-block;font-size:11.5px;padding:1px 8px;border:1px solid var(--border);border-radius:10px;margin:0 4px 4px 0;color:var(--ink2);background:var(--surface)}
.tag{font-weight:500;vertical-align:2px;margin-left:6px}
.warnline{margin:6px 0;font-size:13px}.st{white-space:nowrap}.st.warn i{color:var(--warn);font-style:normal}
.st.good{color:var(--good);font-weight:600}.st.bad{color:var(--bad);font-weight:600}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}
.stat{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px 12px}
.stat .k{font-size:12px;color:var(--ink2)}.stat .v{font-size:22px;font-weight:600}.stat .v span{font-size:13px;font-weight:400;color:var(--ink2)}
.stat .bar{height:6px;background:var(--grid);border-radius:3px;margin:6px 0 4px;overflow:hidden}.stat .bar b{display:block;height:100%;background:var(--ink2);border-radius:3px}
.stat .p{font-size:12px;color:var(--ink2)}
.tbl{border-collapse:collapse;background:var(--surface);border:1px solid var(--border);border-radius:8px;font-size:12.5px;width:100%}
.tbl th{font-weight:600;color:var(--ink2);text-align:left;font-size:12px}
.tbl th,.tbl td{padding:4px 10px;border-bottom:1px solid var(--grid)}
.tbl .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.t2{color:var(--ink2)}
.tbl tbody tr:hover{background:var(--hover)}.tbl tr.sum td{font-weight:600}
.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.legend{display:flex;flex-wrap:wrap;gap:4px 16px;margin:6px 0 8px;font-size:12.5px}
.lg{cursor:default}.lg em{font-style:normal;color:var(--ink2);margin-left:2px}
.mapwrap{position:relative;background:var(--surface);border:1px solid var(--border);border-radius:8px;overflow:hidden}
#map{display:block;width:100%;cursor:grab;touch-action:none}#map.drag{cursor:grabbing}
.tools{position:absolute;bottom:8px;right:8px;display:flex;gap:4px}
.tools button{font:inherit;font-size:13px;min-width:30px;padding:3px 9px;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--ink);cursor:pointer}
.tools button:hover{background:var(--page)}
.tiles{display:grid;gap:4px}.tiles.flow{grid-template-columns:repeat(auto-fill,minmax(96px,1fr))}
.trow{display:flex;gap:8px;align-items:stretch;margin-bottom:4px}.trow .tiles{flex:1}
.rl{width:68px;flex:none;font-size:12px;color:var(--ink2);padding-top:16px}
.tile{position:relative;background:var(--surface);border:1px solid var(--border);border-radius:5px;padding:13px 5px 4px;font-size:11px;line-height:1.3;min-height:56px;overflow:hidden}
.tile i{position:absolute;left:0;right:0;top:0;height:8px}
.tile b,.tile span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tile b{font-weight:600}
.tile.free{background:transparent;color:var(--ink2)}.tile.free i{background:var(--unused)}.tile.free b{font-weight:400}
.tile:hover{outline:2px solid var(--ink2);outline-offset:-1px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:24px}
@media (max-width:900px){.two{grid-template-columns:1fr}}
.hbar,.hlab{display:flex;gap:2px}.hbar{height:28px;margin:8px 0 3px}.hbar b{min-width:2px;display:flex}.hbar i{flex:1;border-radius:3px}
.hlab span{min-width:2px;font-size:11.5px;color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
svg{display:block;width:100%;height:auto;background:var(--surface);border:1px solid var(--border);border-radius:8px}
svg text{font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.blk{fill:var(--surface);stroke:var(--axis)}.ext .blk{fill:var(--page)}.dash .blk{stroke-dasharray:5 4}
.node:hover .blk{stroke:var(--ink2);stroke-width:2}
.bt{font-size:13px;font-weight:600;fill:var(--ink)}.bs{font-size:11.5px;fill:var(--ink2)}.bs.t2{fill:var(--ink2);opacity:.8}
.bl{font-size:11.5px;font-weight:500;fill:var(--ink)}
.halo{stroke:var(--surface);stroke-width:4px;stroke-linejoin:round;fill:var(--surface)}
.bus{stroke:var(--ink2);stroke-width:1.5;fill:none}.bus.dash{stroke-dasharray:5 4}.ahd{fill:var(--ink2)}
.dom{fill:none;stroke:var(--grid);stroke-width:1.5}.dom.d2{fill:var(--tint)}.dl{font-size:12px;font-weight:600;fill:var(--ink2)}
.zoom,.tick{stroke:var(--axis);fill:none}svg rect.free{fill:var(--unused)}
#tip{position:fixed;z-index:10;display:none;pointer-events:none;max-width:440px;background:var(--surface);color:var(--ink);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.18);padding:8px 10px;font-size:12px;line-height:1.4;white-space:pre-line}
#tip b{font-weight:600}#tip .t2{color:var(--ink2)}
`;

const CLIENT = String.raw`
(function () {
'use strict';
var D = JSON.parse(document.getElementById('map-data').textContent);
var W = D.grid.w, H = D.grid.h, N = W * H;
function dec(s) { var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
var ob = dec(D.grid.owner), owner = new Uint16Array(N), kind = dec(D.grid.kind);
for (var i = 0; i < N; i++) owner[i] = ob[2 * i] | (ob[2 * i + 1] << 8);
var nodes = D.nodes, groups = D.groups, leaves = D.leaves;
var cellNode = new Int32Array(N);
for (i = 0; i < N; i++) cellNode[i] = leaves[owner[i]];
function topOf(n) { while (nodes[n].parent >= 0) n = nodes[n].parent; return n; }
var cellTop = new Int32Array(N);
for (i = 0; i < N; i++) cellTop[i] = topOf(cellNode[i]);
function within(n, a) { for (; n >= 0; n = nodes[n].parent) if (n === a) return true; return false; }
var fmt = function (n) { return n.toLocaleString('en-US'); };

// colours, from the page's CSS (light or dark)
var C = {};
function hex(h) { h = h.trim().replace('#', ''); var n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
function readColors() {
  var cs = getComputedStyle(document.documentElement);
  var v = function (n) { return cs.getPropertyValue(n).trim(); };
  C.surface = hex(v('--surface')); C.ink = hex(v('--ink')); C.surfaceS = v('--surface'); C.inkS = v('--ink');
  groups.forEach(function (g) {
    var key = g.kind === 'mod' ? '--s' + (g.slot + 1) : '--' + g.kind;
    g.rgb = hex(v(key));
    g.on = g.kind === 'mod' ? (g.slot === 3 ? v('--on-s4') : v('--on-fill')) : g.kind === 'other' ? v('--on-fill') : v('--on-' + g.kind);
  });
}

var cv = document.getElementById('map'), ctx = cv.getContext('2d');
var off = document.createElement('canvas'); off.width = W; off.height = H;
var octx = off.getContext('2d'), img = octx.createImageData(W, H), pix = img.data;
var hl = null;                     // {node} or {group}: the rest is dimmed
function lit(n) { if (!hl) return true; if (hl.group !== undefined) return nodes[n].group === hl.group; return within(n, hl.node); }
function paint() {
  for (var i = 0; i < N; i++) {
    var n = cellNode[i], g = groups[nodes[n].group], c = g.rgb, k = kind[i];
    if (g.kind === 'mod' || g.kind === 'other') { if (k === 1) c = mix(c, C.surface, 0.5); else if (k === 2) c = mix(c, C.ink, 0.3); }
    if (!lit(n)) c = mix(c, C.surface, 0.75);
    pix[4 * i] = c[0]; pix[4 * i + 1] = c[1]; pix[4 * i + 2] = c[2]; pix[4 * i + 3] = 255;
  }
  octx.putImageData(img, 0, 0);
}

// zone borders, in cell units: between groups, between top-level modules, between submodules
var segs = [[], [], []];
(function () {
  function lvl(a, b) {
    var na = cellNode[a], nb = cellNode[b];
    if (nodes[na].group !== nodes[nb].group) return 0;
    if (cellTop[a] !== cellTop[b]) return 1;
    if (na !== nb) return 2;
    return -1;
  }
  var x, y, run, l;
  for (x = 0; x < W - 1; x++) {
    run = null;
    for (y = 0; y <= H; y++) {
      l = y < H ? lvl(y * W + x, y * W + x + 1) : -1;
      if (run && run[1] !== l) { segs[run[1]].push(x + 1, run[0], x + 1, y); run = null; }
      if (!run && l >= 0) run = [y, l];
    }
  }
  for (y = 0; y < H - 1; y++) {
    run = null;
    for (x = 0; x <= W; x++) {
      l = x < W ? lvl(y * W + x, (y + 1) * W + x) : -1;
      if (run && run[1] !== l) { segs[run[1]].push(run[0], y + 1, x, y + 1); run = null; }
      if (!run && l >= 0) run = [x, l];
    }
  }
})();

var view = { s: 1, ox: 0, oy: 0 }, cw = 0, ch = 0, dpr = 1, fitted = true;
function fit() {
  view.s = Math.min(cw / W, ch / H);
  view.ox = (cw - W * view.s) / 2; view.oy = (ch - H * view.s) / 2; fitted = true;
}
function resize() {
  dpr = window.devicePixelRatio || 1;
  cw = cv.clientWidth; ch = Math.round(Math.min(cw * H / W, window.innerHeight * 0.78));
  cv.style.height = ch + 'px';
  cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
  if (fitted) fit();
  draw();
}

function labelFor(z, name, cells, maxW, maxH, big) {
  var p = (100 * cells / D.cap).toFixed(1) + '%';
  var f1 = (big ? 600 : 600) + ' ' + (big ? 14 : 12) + 'px system-ui, sans-serif', f2 = '11px system-ui, sans-serif';
  ctx.font = f1; var w1 = ctx.measureText(name).width;
  ctx.font = f2; var l2 = fmt(cells) + ' cells · ' + p, w2 = ctx.measureText(l2).width;
  var h1 = big ? 17 : 15;
  if (Math.max(w1, w2) + 10 <= maxW && h1 + 15 + 6 <= maxH) return { f1: f1, f2: f2, t1: name, t2: l2, w: Math.max(w1, w2), h: h1 + 15 };
  if (w1 + 10 <= maxW && h1 + 4 <= maxH) return { f1: f1, t1: name, w: w1, h: h1 };
  if (big) { ctx.font = '600 11px system-ui, sans-serif'; w1 = ctx.measureText(name).width; if (w1 + 6 <= maxW && 18 <= maxH) return { f1: ctx.font, t1: name, w: w1, h: 13 }; }
  return null;
}
function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = C.surfaceS; ctx.fillRect(0, 0, cw, ch);
  var s = view.s, ox = view.ox, oy = view.oy;
  if (s < 6) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, ox, oy, W * s, H * s);
  } else {
    var x0 = Math.max(0, Math.floor(-ox / s)), x1 = Math.min(W, Math.ceil((cw - ox) / s));
    var y0 = Math.max(0, Math.floor(-oy / s)), y1 = Math.min(H, Math.ceil((ch - oy) / s));
    var gap = s >= 12 ? 1.5 : 1;
    for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) {
      var i = y * W + x;
      ctx.fillStyle = 'rgb(' + pix[4 * i] + ',' + pix[4 * i + 1] + ',' + pix[4 * i + 2] + ')';
      ctx.fillRect(ox + x * s, oy + y * s, s - gap, s - gap);
    }
  }
  // borders: a surface-coloured gap between zones
  ctx.strokeStyle = C.surfaceS; ctx.lineCap = 'square';
  var widths = [Math.max(1.5, Math.min(3, s * 0.6)), Math.min(2, s * 0.35), 1];
  var minS = [0, 1.2, 3];
  for (var l = 0; l < 3; l++) {
    if (s < minS[l]) continue;
    var a = segs[l]; ctx.lineWidth = widths[l]; ctx.beginPath();
    for (var k = 0; k < a.length; k += 4) { ctx.moveTo(ox + a[k] * s, oy + a[k + 1] * s); ctx.lineTo(ox + a[k + 2] * s, oy + a[k + 3] * s); }
    ctx.stroke();
  }
  // labels: groups first, then modules, then submodules, where they fit and do not overlap
  var placed = [], cands = [];
  groups.forEach(function (g, gi) { if (g.zone[4] && (g.n !== 1 || g.kind !== 'mod')) cands.push({ z: g.zone, name: g.name, g: gi, big: true }); });
  nodes.forEach(function (n, ni) {
    if (!n.zone[4] || ni < 2) return;
    var g = groups[n.group];
    if (n.level === 1 && g.n === 1 && g.kind === 'mod') cands.push({ z: n.zone, name: g.name, g: n.group, big: true });
    else cands.push({ z: n.zone, name: n.label, g: n.group, big: false, lv: n.level });
  });
  cands.sort(function (a, b) { return (a.big ? 0 : a.lv) - (b.big ? 0 : b.lv); });
  ctx.textBaseline = 'top';
  cands.forEach(function (c) {
    var z = c.z, zx = ox + z[0] * s, zy = oy + z[1] * s, zw = (z[2] - z[0]) * s, zh = (z[3] - z[1]) * s;
    var vx0 = Math.max(zx, 0), vy0 = Math.max(zy, 0), vx1 = Math.min(zx + zw, cw), vy1 = Math.min(zy + zh, ch);
    if (vx1 - vx0 < 30 || vy1 - vy0 < 14) return;
    var L = labelFor(z, c.name, z[4], (vx1 - vx0) * 0.96, (vy1 - vy0) * 0.92, c.big);
    if (!L) return;
    var lx = (vx0 + vx1) / 2 - L.w / 2, ly = (vy0 + vy1) / 2 - L.h / 2;
    var r = [lx - 4, ly - 3, lx + L.w + 4, ly + L.h + 3];
    for (var p = 0; p < placed.length; p++) { var q = placed[p]; if (r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]) return; }
    placed.push(r);
    var g = groups[c.g];
    var dim = hl && !(hl.group !== undefined ? hl.group === c.g : true);
    ctx.globalAlpha = dim ? 0.45 : 1;
    ctx.fillStyle = 'rgba(' + C.surface.join(',') + ',0.86)';
    ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(r[0], r[1], r[2] - r[0], r[3] - r[1], 4); else ctx.rect(r[0], r[1], r[2] - r[0], r[3] - r[1]); ctx.fill();
    ctx.fillStyle = C.inkS; ctx.textAlign = 'left';
    ctx.font = L.f1; ctx.fillText(L.t1, lx, ly);
    if (L.t2) { ctx.font = L.f2; ctx.fillText(L.t2, lx, ly + (c.big ? 18 : 16)); }
    ctx.globalAlpha = 1;
  });
}

// the tooltip
var tip = document.getElementById('tip');
function esc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function showTip(html, e) {
  tip.innerHTML = html; tip.style.display = 'block';
  var r = tip.getBoundingClientRect(), x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, y) + 'px';
}
function hideTip() { tip.style.display = 'none'; }
var KIND = ['LUT', 'ALU', 'SSRAM (6 cells)'];
function resLine(r) {
  var p = [];
  if (r[0]) p.push(fmt(r[0]) + ' LUT'); if (r[1]) p.push(fmt(r[1]) + ' ALU'); if (r[2]) p.push(fmt(r[2]) + ' SSRAM');
  if (r[3]) p.push(fmt(r[3]) + ' registers'); if (r[4]) p.push(r[4] + ' BSRAM'); if (r[5]) p.push(r[5] + ' DSP prim.');
  return p.join(' · ') || 'nothing';
}
function nodeTip(ni, cell) {
  var n = nodes[ni], g = groups[n.group], chain = [];
  for (var j = ni; j >= 0; j = nodes[j].parent) chain.unshift(nodes[j].label);
  var h = '<b>' + esc(chain.join(' › ')) + '</b>';
  if (ni < 2) {
    h = '<b>' + esc(g.name) + '</b>\n' + fmt(g.zone[4]) + ' cells (' + (100 * g.zone[4] / D.cap).toFixed(1) + '% of the device)';
    if (ni === 1) h += '\nplace and route\'s total minus the synthesis split by module';
    return h;
  }
  if (n.path) h += '\n<span class="t2">' + esc(n.path) + (n.type ? ' (' + esc(n.type) + ')' : '') + '</span>';
  h += '\ncells here: ' + fmt(n.zone[4]) + ' (' + (100 * n.zone[4] / D.cap).toFixed(1) + '% of the device)';
  h += '\nwith submodules: ' + esc(resLine(n.tot));
  if (String(n.own) !== String(n.tot)) h += '\nits own: ' + esc(resLine(n.own));
  if (n.mems.length) h += '\nmemories: ' + esc(n.mems.join(', '));
  if (n.comment) h += '\n<span class="t2">' + esc(n.comment.length > 260 ? n.comment.slice(0, 257) + '...' : n.comment) + '</span>';
  if (cell !== undefined) h += '\n<span class="t2">this cell: ' + KIND[kind[cell]] + ', at ' + (cell % W) + ', ' + ((cell / W) | 0) + ' on the map</span>';
  return h;
}
function setHl(h) {
  var same = (h === null && hl === null) || (h && hl && h.node === hl.node && h.group === hl.group);
  if (same) return;
  hl = h; paint(); draw();
}
function cellAt(e) {
  var r = cv.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  var x = Math.floor((mx - view.ox) / view.s), y = Math.floor((my - view.oy) / view.s);
  return x >= 0 && y >= 0 && x < W && y < H ? y * W + x : -1;
}

// zoom and pan
var drag = null;
function zoomAt(mx, my, f) {
  var fitS = Math.min(cw / W, ch / H), s2 = Math.max(fitS * 0.5, Math.min(80, view.s * f));
  view.ox = mx - (mx - view.ox) * (s2 / view.s); view.oy = my - (my - view.oy) * (s2 / view.s); view.s = s2; fitted = false; draw();
}
cv.addEventListener('wheel', function (e) {
  e.preventDefault();
  var r = cv.getBoundingClientRect(), d = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
  zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-d * 0.0015));
}, { passive: false });
cv.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY, ox: view.ox, oy: view.oy }; cv.setPointerCapture(e.pointerId); cv.classList.add('drag'); hideTip(); });
cv.addEventListener('pointerup', function () { drag = null; cv.classList.remove('drag'); });
cv.addEventListener('pointermove', function (e) {
  if (drag) { view.ox = drag.ox + e.clientX - drag.x; view.oy = drag.oy + e.clientY - drag.y; fitted = false; draw(); return; }
  var c = cellAt(e);
  if (c < 0) { hideTip(); setHl(null); return; }
  var n = cellNode[c];
  showTip(nodeTip(n, c), e);
  setHl(n < 2 ? null : { node: cellTop[c] });
});
cv.addEventListener('pointerleave', function () { hideTip(); setHl(null); });
cv.addEventListener('dblclick', function (e) {
  var c = cellAt(e); if (c < 0) return;
  var n = cellNode[c], z = n < 2 ? groups[nodes[n].group].zone : (nodes[n].level > 2 ? nodes[nodes[n].parent].zone : nodes[n].zone);
  if (nodes[n].level === 1 || n < 2) z = n < 2 ? z : nodes[cellTop[c]].zone;
  var zw = z[2] - z[0], zh = z[3] - z[1];
  view.s = Math.min(80, 0.9 * Math.min(cw / zw, ch / zh));
  view.ox = cw / 2 - (z[0] + zw / 2) * view.s; view.oy = ch / 2 - (z[1] + zh / 2) * view.s; fitted = false; draw();
});
document.getElementById('zin').onclick = function () { zoomAt(cw / 2, ch / 2, 1.5); };
document.getElementById('zout').onclick = function () { zoomAt(cw / 2, ch / 2, 1 / 1.5); };
document.getElementById('zreset').onclick = function () { fit(); draw(); };

// hovering the rest of the page: the tooltip, and its module lit on the map
document.addEventListener('mouseover', function (e) {
  var t = e.target.closest && e.target.closest('[data-tip],[data-node],[data-group]');
  if (!t || t === cv) return;
  var n = t.getAttribute('data-node'), g = t.getAttribute('data-group');
  if (n !== null) setHl({ node: +n }); else if (g !== null) setHl({ group: +g });
});
document.addEventListener('mouseout', function (e) {
  var t = e.target.closest && e.target.closest('[data-tip],[data-node],[data-group]');
  if (t && t !== cv && !(e.relatedTarget && t.contains(e.relatedTarget))) { hideTip(); setHl(null); }
});
document.addEventListener('mousemove', function (e) {
  if (e.target === cv) return;
  var t = e.target.closest && e.target.closest('[data-tip],[data-node]');
  if (!t) return;
  var s = t.getAttribute('data-tip'), n = t.getAttribute('data-node');
  if (s) showTip(esc(s).replace(/^([^\n]*)/, '<b>$1</b>'), e); else if (n !== null) showTip(nodeTip(+n), e);
});

readColors(); paint();
new ResizeObserver(resize).observe(cv);
resize();
var mq = window.matchMedia('(prefers-color-scheme: dark)');
if (mq.addEventListener) mq.addEventListener('change', function () { readColors(); paint(); draw(); });
})();
`;

// ── notes ──
const notes: string[] = [];
if (pnrTime && synTime && synTime.getTime() - pnrTime.getTime() > 60_000)
  notes.push(`The synthesis (${stamp(synTime)}) is newer than place and route (${stamp(pnrTime)}): a build is running or its place and route failed, so the per-module split and the totals come from different runs.`);
if (rtlNewer.length) notes.push(`Changed since this synthesis: ${rtlNewer.map((f) => `rtl/${f}`).join(', ')}. The memory shapes, bus widths and version on this page are read from the RTL as it is now.`);
if (scaleNote) notes.push(scaleNote);
const pospName = pospPath ? `impl/pnr/${basename(pospPath)}` : '';
const layoutNote = `A logical map: each module's cells are drawn together in one zone, sized from the synthesis split; it does not show where on the chip they are (Gowin's placement file${pospName ? `, ${pospName},` : ''} lists only the block RAM and DSP sites).`;

// ── the page ──
const data = {
  grid: { w: GW, h: GH, owner: Buffer.from(owner.buffer).toString('base64'), kind: Buffer.from(kind.buffer).toString('base64') },
  leaves: leaves.map((l) => l.node),
  nodes: pnodes.map((p, i) => ({
    label: p.label, path: p.path, type: p.type, group: p.group, parent: p.parent, level: p.level, comment: p.comment, mems: p.mems,
    own: [p.own.lut + p.own.rom16, p.own.alu, p.own.ssram, p.own.reg, p.own.bsram, dspOf(p.own)],
    tot: [p.tot.lut + p.tot.rom16, p.tot.alu, p.tot.ssram, p.tot.reg, p.tot.bsram, dspOf(p.tot)],
    zone: zone[i],
  })),
  groups: groups.map((g, i) => ({ name: g.name, slot: g.slot, kind: g.kind, zone: gzone[i], n: g.nodes.length })),
  cap: LOGIC_CAP,
};
const json = JSON.stringify(data).replace(/</g, '\\u003c');
const title = `${design} ${VERSION}: FPGA resource map`;
const cfgChips = Object.entries(cfgDefs).map(([k, v]) => `<span class="chip">${esc(k.replace(/^CFG_/, ''))}${v !== '1' || k === 'CFG_KIND' ? ` ${esc(v)}` : ''}</span>`).join('');
const cls = row('CLS'), io = row('I/O Port');
const bsTypes = rows.filter((r) => r.sub && rows.indexOf(r) > rows.findIndex((q) => q.name === 'BSRAM') && rows.indexOf(r) < rows.findIndex((q) => q.name === 'DSP'));
const dspTypes = rows.filter((r) => r.sub && rows.indexOf(r) > rows.findIndex((q) => q.name === 'DSP'));
const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<header>
  <h1>${esc(design)} <span>${esc(VERSION)}</span> <small>FPGA resource map</small></h1>
  <p class="sub">${esc(part || 'GW2A-LV18PG256C8/I7')}${KIND ? ` · kind ${esc(KIND)}` : ''} · synthesis ${esc(stamp(synTime))}${pnrTime ? ` · place and route ${esc(stamp(pnrTime))}` : ''}${toolVer ? ` · Gowin ${esc(toolVer)}` : ''} · page made ${esc(stamp(new Date()))}</p>
  <p class="chips">${cfgChips}</p>
  ${notes.map((n) => `<p class="warnline"><span class="st warn"><i>▲</i></span> ${esc(n)}</p>`).join('')}
</header>
<section class="stats">
  ${meter('Logic (LUT + ALU + 6 x SSRAM)', logicUsed, LOGIC_CAP)}
  ${meter('Registers', regUsed, REG_CAP)}
  ${cls?.used && cls.cap ? meter('CLS (packed slices)', cls.used, cls.cap) : ''}
  ${meter('Block RAM (BSRAM)', bsUsed, BS_CAP)}
  ${meter('DSP', dspUsed, DSP_CAP)}
  ${io?.used && io.cap ? meter('I/O ports', io.used, io.cap) : ''}
</section>
<section>
  <h2>Timing</h2>
  ${timingHtml()}
</section>
<section>
  <h2>Logic cells: ${fmt(LOGIC_CAP)}, one square each <span class="tag">logical</span></h2>
  <p class="note">${esc(layoutNote)} Gowin counts Logic as LUT + ALU + ROM16 + 6 cells per SSRAM (a 16 x 4 LUT RAM). Within a zone: LUTs in the module's colour, ALUs a shade toward the background, SSRAM a shade toward the text colour. Wheel to zoom, drag to move, double-click a zone to fit it.</p>
  <div class="legend">${legendHtml()}</div>
  <div class="mapwrap">
    <canvas id="map" aria-label="logic cell map"></canvas>
    <div class="tools"><button id="zin" title="zoom in">+</button><button id="zout" title="zoom out">−</button><button id="zreset">reset</button></div>
  </div>
</section>
<section>
  <h2>Block RAM: ${bsUsed} of ${BS_CAP} <span class="tag">${bsLocs.length ? 'physical sites' : 'logical list'}</span></h2>
  <p class="note">${bsLocs.length
    ? `Each tile is an 18 Kbit block at the site place and route chose (${esc(pospName)}: BSRAM row R, place 0 at the left), colored by its module; names and shapes from the RTL and the synthesis log. Rows are drawn as wide as the widest place used: the device has ${BS_CAP} blocks, so ${Math.max(0, (bramRows ?? []).reduce((a, r) => a + r.tiles.length, 0) - BS_CAP)} of the empty places drawn may not be real sites.`
    : 'No placement file (impl/pnr/*.posp), so a logical list: each tile is one 18 Kbit block, colored by its module; names and shapes from the RTL and the synthesis log, the blocks per memory estimated (Gowin maps the final shape).'}${bsTypes.length ? ` Primitives: ${bsTypes.map((r) => `${r.used} ${r.name}`).join(', ')}.` : ''}${synTot.bsram !== bsUsed ? ` Synthesis counted ${synTot.bsram}.` : ''}</p>
  ${tilesHtml(bramTiles, BS_CAP, 'a free block RAM', bramRows)}
</section>
<section>
    <h2>DSP: ${dspUsed} of ${DSP_CAP} <span class="tag">${dspLocs.length ? 'physical sites' : 'logical list'}</span></h2>
    <p class="note">${dspLocs.length
      ? `Each tile is a DSP unit (half A or B of a macro) at the site place and route chose, with the primitives in it; rows with nothing placed are not in the file and are drawn last.`
      : 'No placement file: the used units split by each module\'s share of the primitives.'} Place and route counts ${dspUsed} units for ${dspOf(synTot)} primitives (${dspTypes.map((r) => `${r.used} ${r.name}`).join(', ') || Object.entries(synTot.dsp).map(([k, v]) => `${v} ${k}`).join(', ')}).</p>
    ${tilesHtml(dspTiles, DSP_CAP, 'a free DSP unit', dspRows)}
</section>
<section>
    <h2>Registers: ${fmt(regUsed)} of ${fmt(REG_CAP)} <span class="tag">logical</span></h2>
    <p class="note">By module from the synthesis (${fmt(synTot.reg)}); place and route has ${fmt(regUsed)}.</p>
    ${regBarHtml()}
</section>
<section>
  <h2>DDR3</h2>
  <p class="note">${present('u_store') ? `The store's layout from rtl/ch_store.v (RB ${RB}) and rtl/ft8_demod.v (YBASE, OBASE, NY ${fmt(NY)}). ${demodWired ? '' : 'The demodulator\'s areas are planned: ft8_demod is not wired into bridge_top yet (ch_arb\'s port b is tied off).'}` : present('u_ring') ? 'This design keeps the I/Q ring in the DDR3 (rtl/iq_ring.v has its layout).' : ''}</p>
  ${present('u_ddr') ? ddrSvg() : '<p class="note">This design has no DDR3.</p>'}
</section>
<section>
  <h2>The design</h2>
  <p class="note">Blocks in this build, colored as on the map; arrows carry their bus widths and rates (widths read from the RTL). Hover a block for its notes.</p>
  ${diagramSvg()}
</section>
<section>
  <h2>Modules</h2>
  <p class="note">The synthesis split (impl/gwsynthesis/${esc(basename(rscPath))}), totals including submodules. Place and route merges and duplicates some logic, so its totals (last row) differ a little; the map shows the difference as "not split by module".</p>
  ${tableHtml()}
</section>
<div id="tip" role="tooltip"></div>
<script type="application/json" id="map-data">${json}</script>
<script>${CLIENT}</script>
</body>
</html>
`;
const outPath = join(outDir, 'fpga-map.html');
writeFileSync(outPath, html);
console.log(`${outPath}: block RAM and DSP ${bsLocs.length ? `sites from ${pospName}` : 'logical (no .posp)'}, logic ${fmt(logicUsed)}/${fmt(LOGIC_CAP)}, ${bramTiles.length} block RAM tiles, ${dspTiles.length} DSP tiles`);
