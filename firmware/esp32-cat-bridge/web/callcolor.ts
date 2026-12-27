// Callsign colours for the bridge's pages (doc/plans/callsign-colour/PLAN.md): the web app's
// src/lib/colors/callColor.ts with the grid memory, built into spiffs_data/callcolor.js by
// `npm run build:bridge-callcolor`. Globals, as before: callColor(call), callHtml(call, shown),
// colorMessage(text); new: callGridLearn(call, grid), callPlace(call), callCountryColor(call).
//
// colorMessage learns the grid a message carries before it colours it. When a call's grid changes
// (a better colour), the spans already shown for it (.callk[data-call]) are recoloured in place and
// a `callcolor` event goes out (detail: the call) for pages that draw calls on a canvas.
import { callColor as colorOf, countryColor, placeOf } from '../../../src/lib/colors/callColor';
import { GridMemory, isCallWord } from '../../../src/lib/models/gridMemory';

let store: Storage | null = null;
try { store = self.localStorage; } catch { /* private mode: this page only */ }
const mem = new GridMemory(store);
const darkScheme = self.matchMedia && self.matchMedia('(prefers-color-scheme: dark)');
const isDark = () => !darkScheme || darkScheme.matches || document.documentElement.classList.contains('ui');   // the shared look (ui/): always dark
const cache = new Map<string, string>();
const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function callColor(call: string): string {
  const key = String(call || '').trim().toUpperCase(), dark = isDark();
  const ck = (dark ? 'd' : 'l') + key;
  let c = cache.get(ck);
  if (!c) { c = colorOf(key, mem.get(key), dark); cache.set(ck, c); }
  return c;
}

// the calls whose colour changed: their spans recoloured once per frame
const moved = new Set<string>();
let frame = 0;
function recolour() {
  frame = 0;
  for (const call of moved) {
    const c = callColor(call);
    document.querySelectorAll<HTMLElement>(`.callk[data-call="${CSS.escape(call)}"]`).forEach((el) => { el.style.color = c; });
    document.dispatchEvent(new CustomEvent('callcolor', { detail: call }));
  }
  moved.clear();
}
mem.onChange((call) => {
  cache.delete('d' + call); cache.delete('l' + call);
  moved.add(call);
  if (!frame) frame = requestAnimationFrame(recolour);
});
self.addEventListener('storage', (e) => { if (e.key === 'callgrid') mem.reload(); });   // another tab learned one
self.addEventListener('pagehide', () => mem.save());

// a callsign as HTML in its colour; class callk + data-call: /ft8 opens its card on a click
const callHtml = (call: string, shown?: string) => `<span class="callk" data-call="${esc(call)}" style="color:${callColor(call)}">${esc(shown ?? call)}</span>`;
// a message as HTML, each callsign in its colour (hashed <...> calls left plain)
function colorMessage(text: string): string {
  mem.learnMessage(text);
  return String(text).trim().split(/\s+/).map((w) => {
    const bare = w.replace(/^<|>$/g, '');
    if (w.startsWith('<...')) return esc(w);
    return isCallWord(bare) ? callHtml(bare, w) : esc(w);
  }).join(' ');
}
/** Learn a call's grid from elsewhere (the log, spots, the station's own settings). */
const callGridLearn = (call: string, grid: string) => mem.learn(String(call || ''), String(grid || ''));
/** Where a call's colour comes from: {lat, lon, how, label} or null. */
const callPlace = (call: string) => { const k = String(call || '').trim().toUpperCase(); return placeOf(k, mem.get(k)); };

/** The colour of a call's country (one per country, for grouping): null when the prefix is unknown. */
const callCountryColor = (call: string) => countryColor(String(call || ''), isDark());

Object.assign(self, { callColor, callHtml, colorMessage, callGridLearn, callPlace, callCountryColor });
