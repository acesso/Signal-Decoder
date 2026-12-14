// Collapsible, movable panels for the bridge's pages (/, /band, /ft8).
//
// A page marks its layout with data-panels="<page>" on a root element, the places
// panels may go with data-zone="<name>" (data-grid on a zone whose panels may span
// its whole row), and each panel with data-panel (it needs an id; its first h2 is
// its header). The header gets a grip (drag it to move the panel, to another zone
// too), a full-row toggle in grid zones and a collapse toggle. The layout is kept
// per page in this browser (localStorage "layout:<page>"); a [data-layout-reset]
// button puts the page's own back.
'use strict';
(function () {
  const css = `
.pgrip { cursor: grab; user-select: none; touch-action: none; color: var(--muted, #8a909c); margin-right: 6px; font-size: 13px; letter-spacing: -2px; padding: 0 2px; }
.pgrip:hover { color: var(--fg, inherit); }
h2.ph { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; flex: 1 1 auto; }
h2.ph .hlink { margin-left: auto; text-transform: none; font-weight: 500; letter-spacing: 0; }
.pctl { margin-left: auto; display: inline-flex; gap: 2px; }
h2.ph .hlink ~ .pctl { margin-left: 8px; }
.pctl button { font-size: 11px; line-height: 1; padding: 2px 5px; min-width: 20px; border-radius: 4px; color: var(--muted, #8a909c);
  background: transparent; border: 1px solid transparent; cursor: pointer; text-transform: none; letter-spacing: 0; }
.pctl button:hover { border-color: var(--border, #ccc); color: var(--fg, inherit); }
.pctl button.on { color: var(--fg, inherit); }
.pcollapsed > :not(.phead) { display: none !important; }
.pcollapsed h2.ph { margin-bottom: 0; }
.pcollapsed { padding-bottom: 8px; }
.pmoving { opacity: .55; outline: 2px dashed var(--mark, var(--accent, #2a6fdb)); outline-offset: 2px; }
body.pdragging { cursor: grabbing; user-select: none; }
body.pdragging [data-zone] { outline: 1px dashed var(--border, #ccc); outline-offset: 3px; min-height: 48px; border-radius: 6px; }
`;
  const st = document.createElement('style');
  st.textContent = css;
  document.head.appendChild(st);

  function init() {
    const root = document.querySelector('[data-panels]');
    if (!root) return;
    const KEY = `layout:${root.dataset.panels}`;
    const zones = () => [...root.querySelectorAll('[data-zone]')];
    const panels = () => [...root.querySelectorAll('[data-panel]')].filter((p) => p.id);
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { saved = {}; }
    const collapsed = new Set(saved.collapsed || []);
    const wide = saved.wide || {};          // id -> true/false, only those changed from the page's own

    // the saved order: each zone's listed panels first, then the rest in page order
    if (saved.zones) {
      for (const z of zones()) for (const id of saved.zones[z.dataset.zone] || []) {
        const p = document.getElementById(id);
        if (p && p.hasAttribute('data-panel') && root.contains(p)) z.appendChild(p);
      }
      for (const z of zones()) {
        const ids = saved.zones[z.dataset.zone] || [];
        const mine = [...z.children].filter((c) => c.hasAttribute('data-panel'));
        const listed = ids.map((id) => mine.find((p) => p.id === id)).filter(Boolean);
        for (const p of listed.concat(mine.filter((p) => !listed.includes(p)))) z.appendChild(p);
      }
    }

    function save() {
      const z = {};
      for (const zone of zones()) z[zone.dataset.zone] = [...zone.children].filter((c) => c.hasAttribute('data-panel') && c.id).map((c) => c.id);
      try { localStorage.setItem(KEY, JSON.stringify({ zones: z, collapsed: [...collapsed], wide })); } catch { /* private window */ }
    }

    for (const p of panels()) {
      const h = p.querySelector('h2');
      if (!h) continue;
      let head = h;
      while (head.parentElement && head.parentElement !== p) head = head.parentElement;
      head.classList.add('phead');
      h.classList.add('ph');
      const grip = document.createElement('span');
      grip.className = 'pgrip';
      grip.textContent = '⠿';
      grip.title = 'Drag to move this panel';
      h.prepend(grip);
      const ctl = document.createElement('span');
      ctl.className = 'pctl';
      const own = p.classList.contains('pwide');
      p.dataset.ownWide = own ? '1' : '';
      if (p.id in wide) p.classList.toggle('pwide', !!wide[p.id]);
      const wb = document.createElement('button');
      wb.type = 'button';
      wb.textContent = '⇔';
      wb.title = 'Full row / one column';
      wb.onclick = (e) => {
        e.stopPropagation();
        const on = !p.classList.contains('pwide');
        p.classList.toggle('pwide', on);
        if (on === !!p.dataset.ownWide) delete wide[p.id]; else wide[p.id] = on;
        wb.classList.toggle('on', on);
        save();
        window.dispatchEvent(new Event('resize'));
      };
      wb.classList.toggle('on', p.classList.contains('pwide'));
      const cb = document.createElement('button');
      cb.type = 'button';
      const showC = () => { const c = p.classList.contains('pcollapsed'); cb.textContent = c ? '▸' : '▾'; cb.title = c ? 'Expand' : 'Collapse'; };
      cb.onclick = (e) => {
        e.stopPropagation();
        p.classList.toggle('pcollapsed');
        if (p.classList.contains('pcollapsed')) collapsed.add(p.id); else collapsed.delete(p.id);
        showC();
        save();
        window.dispatchEvent(new Event('resize'));
      };
      if (collapsed.has(p.id)) p.classList.add('pcollapsed');
      showC();
      ctl.append(wb, cb);
      h.appendChild(ctl);
      const showWide = () => { wb.hidden = !(p.parentElement && p.parentElement.hasAttribute('data-grid')); };
      showWide();
      p._showWide = showWide;
      grip.addEventListener('pointerdown', (e) => startDrag(e, p));
    }

    // dragging: the panel moves live to where the pointer is, in any zone of the page
    function startDrag(e, p) {
      e.preventDefault();
      p.classList.add('pmoving');
      document.body.classList.add('pdragging');
      const move = (ev) => {
        const r = p.getBoundingClientRect();
        if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) return;
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        if (!el || !root.contains(el)) return;
        const t = el.closest('[data-panel]');
        if (t && t !== p && t.parentElement && t.parentElement.hasAttribute('data-zone')) {
          const tr = t.getBoundingClientRect();
          const grid = t.parentElement.hasAttribute('data-grid') && !t.classList.contains('pwide');
          const before = grid ? ev.clientX < tr.left + tr.width / 2 : ev.clientY < tr.top + tr.height / 2;
          if (before) { if (t.previousElementSibling !== p) t.before(p); } else if (t.nextElementSibling !== p) t.after(p);
          return;
        }
        const z = el.closest('[data-zone]');
        if (z && z !== p.parentElement && !t) z.appendChild(p);
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        p.classList.remove('pmoving');
        document.body.classList.remove('pdragging');
        for (const q of panels()) if (q._showWide) q._showWide();
        save();
        window.dispatchEvent(new Event('resize'));
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    }

    for (const b of document.querySelectorAll('[data-layout-reset]')) {
      b.title = b.title || "This page's own panel order, sizes and collapsed panels";
      b.addEventListener('click', () => { try { localStorage.removeItem(KEY); } catch { /* */ } location.reload(); });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
