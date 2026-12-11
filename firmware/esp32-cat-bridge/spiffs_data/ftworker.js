// The band view's FT8/FT4 decoder in the browser (engines.js): ft8_lib's WASM (ft8lib.js, ft8lib.wasm,
// copied from the web app by `npm run build:bridge-decoders`). A message {id, samples (12 kHz audio,
// one window), rate, ft4} answers {id, msgs: [{freq, dt, snr, msg}]} or {id, error}.
'use strict';
let ready = null;
function load() {
  if (!ready) ready = (async () => {
    const wasmBinary = await (await fetch('/ft8lib.wasm')).arrayBuffer();
    importScripts('/ft8lib.js');
    return createFT8Module({ wasmBinary, print() {}, printErr() {} });
  })();
  return ready;
}
onmessage = async e => {
  const { id, samples, rate, ft4 } = e.data;
  try {
    const m = await load();
    const p = m._malloc(samples.length * 4);
    m.HEAPF32.set(samples, p >> 2);
    const msgs = JSON.parse(m.UTF8ToString(m._ft8_decode(p, samples.length, rate, ft4 ? 1 : 0)));
    m._free(p);
    postMessage({ id, msgs });
  } catch (err) { postMessage({ id, error: String(err) }); }
};
