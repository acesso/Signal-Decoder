// The bridge page (/) and the FT8 page (/ft8) in the shared look (doc/plans/bridge-web-ui/PLAN.md,
// phase 7). index.html and ft8.html load this (with ui.css and skin.css) before their own scripts: it
// gives them the header bar and the links between the pages. Their controls keep their elements (and
// ids), so nothing they do changes.
'use strict';
(() => {
  const ft8 = document.documentElement.classList.contains('ui-ft8');
  const nav = (on) => `<nav class="ui-nav"><a href="/"${on === 'bridge' ? ' class="on"' : ''}>Bridge</a>` +
    `<a href="/ft8" data-feature="ft8_rx"${on === 'ft8' ? ' class="on"' : ''}>FT8</a><a href="/band" data-feature="fpga_link">Band</a>` +
    `<a href="/#tang">Tang</a></nav>`;
  if (ft8) {
    // the page's own header becomes the bar: its state, clock, window and buttons stay where they are
    const h = document.querySelector('body > header');
    h.classList.add('ui-hdr', 'skin');
    const h1 = h.querySelector('h1');
    h1.innerHTML = `<span class="ui-brand"><i></i>${h1.textContent}</span>`;
    for (const a of [...h.querySelectorAll(':scope > a')]) a.remove();
    h.insertAdjacentHTML('beforeend', nav('ft8'));
    for (const a of h.querySelectorAll('.ui-nav a[data-feature]')) a.removeAttribute('data-feature');
  } else {
    const h1 = document.querySelector('body > h1');
    const hdr = document.createElement('header');
    hdr.className = 'ui-hdr skin';
    hdr.innerHTML = `<h1><span class="ui-brand"><i></i>uSDX CAT bridge</span></h1><span class="ui-grow"></span>${nav('bridge')}`;
    const badge = document.getElementById('board-badge'), reset = h1.querySelector('[data-layout-reset]');
    if (badge) hdr.querySelector('h1').append(badge);
    if (reset) { reset.classList.remove('layout-reset'); hdr.querySelector('.ui-grow').after(reset); }
    h1.before(hdr);
  }
})();
