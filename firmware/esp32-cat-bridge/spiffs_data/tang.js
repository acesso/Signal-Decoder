// The Tang 20k block in the hardware card (index.html): the FPGA's running design and link, its
// settings (I/Q swap, the band monitor's common-mode canceller, the manual VFO) and the designs kept in
// the configuration flash's slots, with switching (GET/POST /fpga-mode, fpga_link.c;
// doc/plans/bridge-v3/MODE-DESIGNS.md). Polls only while the page is visible.
'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const card = $('tang');
  if (!card) return;
  const KINDS = { 1: 'band', 2: 'ft8' };
  const CAPS = ['full-span monitor', 'tracking slots', 'FT8 channel', 'station display', 'I/Q ring', 'LDPC engine', 'OSD engine', 'noise canceller'];
  const BUSY = ['checking', 'erasing', 'copying', 'verifying'];
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let mode = null, link = null, ft8 = null, mon = null, vfo = null, eng = null;
  let waitFor = null;                       // the design a switch put in slot 0, until it runs
  let slowAt = 0;

  async function get(u) {
    try { const r = await fetch(u, { cache: 'no-store' }); return r.ok ? await r.json() : null; } catch (e) { return null; }
  }
  async function post(u, body) {
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return r.ok ? await r.json() : null;
    } catch (e) { return null; }
  }
  const capsText = c => c < 0 ? 'not reported (designs before 0.23)' : (CAPS.filter((_, i) => c & (1 << i)).join(', ') || 'none');
  const setToggle = (attr, on) => {
    for (const b of card.querySelectorAll(`[${attr}]`)) b.classList.toggle('active', on !== null && b.getAttribute(attr) === String(on));
  };

  function draw() {
    const r = mode && mode.running;
    $('tang-sub').textContent = r ? `${KINDS[r.kind] || 'design'} ${r.version}` : (mode ? 'no design answers' : '…');
    let rows = r
      ? `<dt>Design</dt><dd>${esc(KINDS[r.kind] || (r.kind ? 'kind ' + r.kind : 'unnamed'))} ${esc(r.version)}</dd><dt>Has</dt><dd>${esc(capsText(r.caps))}</dd>`
      : `<dt>Design</dt><dd class="bad">${mode ? 'no FPGA design answers on the link' : '…'}</dd>`;
    if (link && link.present) {
      rows += `<dt>Link</dt><dd>SPI ${(link.sclk_hz / 1e6).toFixed(0)} MHz · ${link.reads} reads, ${link.read_errors} errors</dd>` +
              `<dt>I/Q in</dt><dd>${link.bclk ? `${(link.frame_rate / 1000).toFixed(1)} kHz from the WM8782` : '<span class="bad">no bit clock</span>'}` +
              `${link.pll_locked ? '' : ' · <span class="bad">PLL not locked</span>'}</dd>`;
    }
    if (eng && eng.present) {
      rows += `<dt>LDPC engine</dt><dd>${eng.use ? 'in use' : 'off'} · ${eng.calls} calls, ${eng.avg_us} µs each, ${eng.errors} link errors</dd>`;
      if (eng.osd && eng.osd.present) rows += `<dt>OSD engine</dt><dd>${eng.osd.calls} calls, ${eng.osd.avg_us} µs each, ${eng.osd.errors} link errors</dd>`;
    }
    $('tang-run').innerHTML = rows;
    setToggle('data-tang-swap', ft8 ? !!ft8.iq_swap : null);
    card.querySelector('[data-tang="cmc"]').hidden = !(mon && mon.cmc_present);
    setToggle('data-tang-cmc', mon ? !!mon.cmc : null);
    if (vfo) {
      if (document.activeElement !== $('tang-vfo') && vfo.manual_hz) $('tang-vfo').value = (vfo.manual_hz / 1000).toFixed(3);
      $('tang-vfo-src').textContent = vfo.source === 'cat' ? `in use: the radio's, ${(vfo.cat_hz / 1000).toFixed(3)} kHz over CAT`
                                    : vfo.source === 'manual' ? 'in use (CAT gives none)' : 'no VFO yet';
    }
    if (!mode) return;
    const busy = BUSY.includes(mode.switch.state);
    $('tang-slots').innerHTML = mode.slots.map(s => {
      if (s.empty) return `<tr><td>${s.slot}</td><td colspan="4" class="empty">empty</td></tr>`;
      const when = s.utc > 1e9 ? new Date(s.utc * 1000).toLocaleString() : '–';
      const tag = s.slot === 0 ? '<span class="boot">boots</span>'
                : `<button type="button" data-tang-slot="${s.slot}" ${busy ? 'disabled' : ''}>Switch to it</button>`;
      return `<tr><td>${s.slot}</td><td>${esc(s.name)}</td><td>${esc(s.version)}</td><td title="CRC ${esc(s.crc32)}, ${(s.bytes / 1024).toFixed(0)} KB">${esc(when)}</td><td>${tag}</td></tr>`;
    }).join('');
    const w = mode.switch, bar = $('tang-bar');
    bar.hidden = !busy;
    bar.firstElementChild.style.width = w.pct + '%';
    if (busy) $('tang-sw').textContent = `Slot ${w.slot} to slot 0: ${w.state}… ${w.pct}%`;
    else if (w.state === 'failed') $('tang-sw').innerHTML = `<span class="bad">Slot ${w.slot} to slot 0 failed: ${esc(w.error)}.</span> ` +
      (/slot 0|erase|program/.test(w.error) ? 'Slot 0 may be broken: do not power the Tang off or press KEY4; switch again.' : 'Slot 0 is untouched.');
    else if (w.state === 'done' && waitFor) {
      const b = mode.slots[0];
      $('tang-sw').innerHTML = waitFor.started
        ? `${esc(b.name)} ${esc(b.version)} is running (copied in ${(w.ms / 1000).toFixed(1)} s).`
        : `${esc(b ? b.name + ' ' + b.version : 'The design')} is in slot 0 (copied and verified in ${(w.ms / 1000).toFixed(1)} s). ` +
          `<span class="key">Press the Dock's reconfigure key (KEY4)</span> to start it.`;
    }
  }

  async function poll() {
    if (!document.hidden && !card.hidden) {
      const prev = mode && mode.running;
      const m = await get('/fpga-mode');
      if (m) {
        mode = m;
        // a design that went away and came back: the switch's design started
        if (waitFor && (!prev || !m.running || prev.version !== m.running.version || prev.caps !== m.running.caps)) waitFor.started = true;
      }
      const now = Date.now();
      if (now >= slowAt) {                   // the rest every 5 s: the monitor's answer carries the band map
        slowAt = now + 5000;
        [link, ft8, mon, vfo, eng] = await Promise.all(['/fpga-status', '/fpga-ft8', '/fpga-monitor', '/fpga-vfo', '/fpga-ldpc'].map(get));
      }
      draw();
    }
    const busy = mode && BUSY.includes(mode.switch.state);
    setTimeout(poll, busy || (waitFor && !waitFor.started) ? 500 : 3000);
  }

  card.addEventListener('click', async e => {
    const sw = e.target.closest('[data-tang-swap]');
    if (sw) { const r = await post('/fpga-ft8', { iq_swap: sw.dataset.tangSwap === 'true' }); if (r) { ft8 = r; draw(); } return; }
    const cm = e.target.closest('[data-tang-cmc]');
    if (cm) { const r = await post('/fpga-monitor', { cmc: cm.dataset.tangCmc === 'true' }); if (r) { mon = r; draw(); } return; }
    if (e.target.id === 'tang-vfo-set') {
      const khz = parseFloat($('tang-vfo').value);
      if (!(khz >= 1000 && khz <= 30000)) { $('tang-vfo-src').textContent = 'a dial between 1000 and 30000 kHz'; return; }
      const r = await post('/fpga-vfo', { manual_hz: Math.round(khz * 1000) });
      if (r) { vfo = r; draw(); }
      return;
    }
    const b = e.target.closest('button[data-tang-slot]');
    if (!b || !mode) return;
    const n = +b.dataset.tangSlot, s = mode.slots[n];
    if (!confirm(`Copy ${s.name} ${s.version} from slot ${n} over slot 0, the design the FPGA boots?`)) return;
    b.disabled = true;
    const r = await fetch('/fpga-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot: n }) });
    if (r.ok) { mode = await r.json(); waitFor = { slot: n, started: false }; draw(); }
    else { $('tang-sw').innerHTML = `<span class="bad">${esc(await r.text())}</span>`; b.disabled = false; }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) slowAt = 0; });
  poll();
})();
