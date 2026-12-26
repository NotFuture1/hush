/*
 * hush — "hide something": point at it, click, gone. Injected on demand into the top
 * frame; Esc leaves. The choice is saved as an ordinary filter for this site.
 */
(() => {
  'use strict';
  if (window.__hushPicker) return;
  window.__hushPicker = true;

  const host = document.createElement('div');
  host.id = 'hush-picker';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    .box { position: fixed; pointer-events: none; z-index: 2147483646; border: 2px solid #c2410c; background: #c2410c2e; border-radius: 3px; }
    .bar { position: fixed; z-index: 2147483647; left: 50%; bottom: 16px; transform: translateX(-50%); display: flex; gap: 14px; align-items: center;
      padding: 9px 14px; border-radius: 10px; background: #1c1917; color: #f5f5f4; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 6px 24px #0006; white-space: nowrap; }
    button { all: unset; cursor: pointer; font-weight: 600; color: #fb923c; }
    button:focus-visible { outline: 2px solid #fb923c; outline-offset: 2px; }
    button[hidden] { display: none; }
  </style><div class="box" hidden></div>
  <div class="bar"><span role="status">Click what you want hidden</span><button class="undo" hidden>Undo</button><button class="done">Done</button></div>`;
  const box = shadow.querySelector('.box');
  const label = shadow.querySelector('span');
  const undo = shadow.querySelector('.undo');
  document.documentElement.append(host);

  const hidden = []; // { selector, style }

  const stable = (name) => !/\d{3,}|[a-z]\d+[a-z]\d|^(css|sc|jsx)-|__[A-Za-z0-9]{5}$/.test(name) && name.length < 40;
  const count = (selector) => document.querySelectorAll(selector).length;

  /** Prefer an id or class names that will still be there tomorrow, else the element's position. */
  function selectorFor(el) {
    const path = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const tag = node.localName;
      if (node.id && stable(node.id)) {
        const byId = `#${CSS.escape(node.id)}`;
        if (count(byId) === 1) return [byId, ...path].join(' > ');
      }
      const classes = [...node.classList].filter(stable).slice(0, 3);
      let part = CSS.escape(tag) + classes.map((c) => '.' + CSS.escape(c)).join('');
      if (classes.length && count([part, ...path].join(' > ')) === 1) return [part, ...path].join(' > ');
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === tag) : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      path.unshift(part);
      if (count(path.join(' > ')) === 1) break;
    }
    return path.join(' > ');
  }

  const pickable = (el) => el && el !== host && el !== document.body && el !== document.documentElement;

  function outline(e) {
    const el = e.target;
    box.hidden = !pickable(el);
    if (box.hidden) return;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left - 2 + 'px', top: r.top - 2 + 'px', width: r.width + 'px', height: r.height + 'px' });
  }

  async function pick(el) {
    const selector = selectorFor(el);
    const res = await chrome.runtime.sendMessage({ type: 'hide', selector }).catch(() => null);
    if (!res || !res.ok) {
      label.textContent = "Couldn't hide that one";
      return;
    }
    const style = document.createElement('style');
    style.textContent = `${selector}{display:none!important}`;
    document.documentElement.append(style);
    hidden.push({ selector, style });
    box.hidden = true;
    label.textContent = 'Hidden. Click another, or press Done';
    undo.hidden = false;
  }

  // Nothing on the page may react while picking.
  function swallow(e) {
    if (e.composedPath().includes(host)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'click' && pickable(e.target)) pick(e.target);
  }
  const EVENTS = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick', 'contextmenu'];
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); leave(); } };

  function leave() {
    for (const t of EVENTS) window.removeEventListener(t, swallow, true);
    window.removeEventListener('mouseover', outline, true);
    window.removeEventListener('keydown', onKey, true);
    host.remove();
    window.__hushPicker = false;
  }

  undo.addEventListener('click', async () => {
    const last = hidden.pop();
    if (!last) return;
    await chrome.runtime.sendMessage({ type: 'unhide', selector: last.selector }).catch(() => {});
    last.style.remove();
    label.textContent = 'Brought it back';
    undo.hidden = !hidden.length;
  });
  shadow.querySelector('.done').addEventListener('click', leave);
  for (const t of EVENTS) window.addEventListener(t, swallow, true);
  window.addEventListener('mouseover', outline, true);
  window.addEventListener('keydown', onKey, true);
})();
