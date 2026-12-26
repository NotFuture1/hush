/* hush — controls and input helpers used by the popup and options page. */
(function (root) {
  'use strict';

  const LABELS = { block: 'Block', software: 'Software', allow: 'Allow' };

  /** Build a Block / Software / Allow control. onChange(mode) fires on user picks only. */
  function createModeSeg(onChange, label) {
    const el = document.createElement('div');
    el.className = 'seg';
    el.setAttribute('role', 'radiogroup');
    if (label) el.setAttribute('aria-label', label);
    const thumb = document.createElement('span');
    thumb.className = 'thumb';
    el.append(thumb);
    const buttons = Object.keys(LABELS).map((mode) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.mode = mode;
      b.setAttribute('role', 'radio');
      b.textContent = LABELS[mode];
      b.addEventListener('click', () => {
        if (b.getAttribute('aria-checked') === 'true') return;
        set(mode);
        onChange(mode);
      });
      el.append(b);
      return b;
    });

    function place(animate) {
      const active = buttons.find((b) => b.getAttribute('aria-checked') === 'true');
      if (!active || !active.offsetWidth) return;
      if (!animate) thumb.style.transition = 'none';
      thumb.style.width = active.offsetWidth + 'px';
      thumb.style.transform = `translateX(${active.offsetLeft - 2}px)`;
      if (!animate) {
        thumb.getBoundingClientRect();
        thumb.style.transition = '';
      }
    }

    let placed = false;
    function set(mode) {
      for (const b of buttons) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
      place(placed);
      placed = true;
    }

    // Re-measure once laid out (first set() may run before the element is in the DOM).
    new ResizeObserver(() => place(false)).observe(el);
    el.setMode = set;
    return el;
  }

  /** What someone typed as a site -> bare host, '' if empty, null if it isn't one. */
  function parseHost(input) {
    let v = input.trim().toLowerCase();
    if (!v) return '';
    try {
      if (/^[a-z]+:\/\//.test(v)) v = new URL(v).hostname;
    } catch (_) { return null; }
    v = v.replace(/\/.*$/, '').replace(/^www\./, '').replace(/\.$/, '');
    return HushSites.isValidHost(v) ? v : null;
  }

  root.HushUI = { createModeSeg, parseHost };
})(globalThis);
