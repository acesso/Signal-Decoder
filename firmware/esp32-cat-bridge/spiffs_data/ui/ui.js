// The new look's small helpers (doc/plans/bridge-web-ui/PLAN.md), shared by the /v2 views:
// the live pill, popovers, tabs, segmented controls, the view's own settings in this browser, and
// the links between the views. One global, UI; nothing here polls or opens a socket.
'use strict';
const UI = (() => {
  const $ = (id) => document.getElementById(id);
  const PREF = 'ui.';
  const get = (k, d) => { try { const v = localStorage.getItem(PREF + k); return v === null ? d : JSON.parse(v); } catch { return d; } };
  const set = (k, v) => { try { localStorage.setItem(PREF + k, JSON.stringify(v)); } catch { /* private mode */ } };

  // 7050000 -> "7.050.000" (the dial's form), mono in the page
  const fmtHz = (hz) => Math.round(hz).toString().padStart(7, '0').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

  // The live pill: beat() whenever data arrives; green while the last one is under staleMs old,
  // grey (or red with bad()) after, saying stale(). Driven by the data only, never by a timer pretending.
  function live(el, label, stale = () => 'Stale', staleMs = 3000) {
    let at = 0, badMsg = '';
    const txt = el.querySelector('span') || el;
    const paint = () => {
      const fresh = performance.now() - at < staleMs;
      el.classList.toggle('on', fresh && !badMsg);
      el.classList.toggle('bad', !!badMsg);
      txt.textContent = badMsg || (fresh ? label() : stale());
    };
    setInterval(paint, 500);
    return { beat() { at = performance.now(); badMsg = ''; paint(); }, bad(m) { badMsg = m; paint(); }, ok() { badMsg = ''; paint(); } };
  }

  // A popover under a button: one open at a time, closed by a click outside or Escape
  let openPop = null;
  function pop(btn, panel) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const was = panel.classList.contains('open');
      if (openPop) openPop.classList.remove('open');
      openPop = was ? null : panel;
      panel.classList.toggle('open', !was);
      btn.setAttribute('aria-expanded', String(!was));
    });
    panel.addEventListener('click', (e) => e.stopPropagation());
  }
  document.addEventListener('click', () => { if (openPop) { openPop.classList.remove('open'); openPop = null; } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openPop) { openPop.classList.remove('open'); openPop = null; } });

  // Tabs: buttons with data-tab="ID" in bar, panels .ui-tabp with that id; the choice kept under key
  function tabs(bar, key, onChange) {
    const btns = [...bar.querySelectorAll('button[data-tab]')];
    const show = (id) => {
      for (const b of btns) { const on = b.dataset.tab === id; b.classList.toggle('on', on); const p = $(b.dataset.tab); if (p) p.classList.toggle('on', on); }
      set(key, id);
      if (onChange) onChange(id);
    };
    bar.addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) show(b.dataset.tab); });
    const want = get(key, btns[0] && btns[0].dataset.tab);
    show(btns.some((b) => b.dataset.tab === want) ? want : btns[0].dataset.tab);
    return show;
  }

  // A segmented control: buttons with data-v; returns set(v)
  function seg(el, value, onChange) {
    const paint = (v) => { for (const b of el.querySelectorAll('button[data-v]')) b.classList.toggle('on', b.dataset.v === v); };
    el.addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b && !b.classList.contains('on')) { paint(b.dataset.v); onChange(b.dataset.v); } });
    paint(value);
    return paint;
  }

  // The links between the views: on a /v2 page, /, /band and /ft8 lead to their /v2 views, and a
  // "Classic" link goes back to the old page at the same place
  function links() {
    if (!location.pathname.startsWith('/v2')) return;
    const map = { '/': '/v2', '/band': '/v2/band', '/ft8': '/v2/ft8' };
    for (const a of document.querySelectorAll('a[href]')) {
      if (a.classList.contains('ui-classic')) continue;
      const u = new URL(a.getAttribute('href'), location.href);
      if (u.host !== location.host || !(u.pathname in map)) continue;
      a.setAttribute('href', map[u.pathname] + u.search + u.hash);
    }
  }
  function classicHref() {
    const p = location.pathname.replace(/^\/v2/, '') || '/';
    return p + location.search + location.hash;
  }

  // Throttle to one call a frame
  function frame(fn) {
    let q = false, args = null;
    return (...a) => { args = a; if (q) return; q = true; requestAnimationFrame(() => { q = false; fn(...args); }); };
  }

  return { $, get, set, fmtHz, live, pop, tabs, seg, links, classicHref, frame };
})();
