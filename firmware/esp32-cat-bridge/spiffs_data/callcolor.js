// Callsign colours: the web app's (src/lib/ft/callsignColor.ts), for the FT8 page and the band monitor.
// FNV-1a with the MurmurHash3 finisher; 40 hues less the muddy yellows, 3 saturations x 3 lightnesses,
// so a call has the same colour on every page and in the web app.
'use strict';
(() => {
  const USABLE_HUES = [...Array(40).keys()].map(i => Math.round(i * 9)).filter(h => h < 50 || h > 92);
  const darkScheme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  const cache = new Map();
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const GRID = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/;
  function callColor(call) {
    const key = call.trim().toUpperCase();
    const dark = !darkScheme || darkScheme.matches || document.documentElement.classList.contains('ui');   // the shared look (ui/): always dark
    const ck = (dark ? 'd' : 'l') + key;
    if (cache.has(ck)) return cache.get(ck);
    let h = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; h >>>= 0;
    const hue = USABLE_HUES[(h >>> 16) % USABLE_HUES.length];
    const sat = 68 + ((h >>> 8) % 3) * 15;
    const light = 60 + (h % 3) * 9 - (dark ? 0 : 30);  // the web app's are for a dark background
    const c = `hsl(${hue} ${sat}% ${light}%)`;
    cache.set(ck, c);
    return c;
  }
  const isCallWord = w => /\d/.test(w) && /[A-Z]/.test(w) && w.length >= 3 && !GRID.test(w) && !/^R?[+-]\d+$/.test(w) && !['RR73', 'RRR', '73'].includes(w);
  // a callsign as HTML in its colour; class callk + data-call: /ft8 opens its card on a click
  const callHtml = (call, shown) => `<span class="callk" data-call="${esc(call)}" style="color:${callColor(call)}">${esc(shown ?? call)}</span>`;
  // a message as HTML, each callsign in its colour (hashed <...> calls left plain)
  function colorMessage(text) {
    return String(text).trim().split(/\s+/).map(w => {
      const bare = w.replace(/^<|>$/g, '');
      if (w.startsWith('<...')) return esc(w);
      return isCallWord(bare) ? callHtml(bare, w) : esc(w);
    }).join(' ');
  }
  self.callColor = callColor;
  self.callHtml = callHtml;
  self.colorMessage = colorMessage;
})();
