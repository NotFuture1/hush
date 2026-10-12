/*
 * hush bridge — isolated content script in every frame. Hands the DRM gate its mode,
 * forwards DRM events to the service worker, and asks for this frame's cosmetic CSS.
 */
(() => {
  'use strict';

  const EVT_CFG = 'hush:cfg';
  const EVT_HELLO = 'hush:hello';
  const EVT_LOG = 'hush:log';
  const Sites = globalThis.HushSites;

  const isTop = window === window.top;
  const ancestors = location.ancestorOrigins;
  const hostOf = (origin) => {
    try { return new URL(origin).hostname; } catch (_) { return ''; }
  };
  // DRM mode is decided by the site in the address bar, not by whichever ad frame asks.
  const topHost = isTop || !ancestors || !ancestors.length
    ? location.hostname
    : hostOf(ancestors[ancestors.length - 1]);
  // about:blank / srcdoc frames inherit their parent's origin.
  const frameHost = location.hostname || (ancestors && ancestors.length ? hostOf(ancestors[0]) : '');

  let cfg = null;
  const sendConfig = () => {
    if (cfg) document.dispatchEvent(new CustomEvent(EVT_CFG, { detail: JSON.stringify(cfg) }));
  };
  document.addEventListener(EVT_HELLO, sendConfig);

  const send = (msg) => {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (_) {
      // Extension was reloaded; this frame's content script is orphaned.
    }
  };

  document.addEventListener(EVT_LOG, (e) => {
    let detail;
    try { detail = JSON.parse(e.detail); } catch (_) { return; }
    send({
      type: 'drm',
      action: String(detail.action),
      keySystem: String(detail.keySystem).slice(0, 100),
      robustness: Array.isArray(detail.robustness) ? detail.robustness.slice(0, 8).map(String) : [],
      frame: location.origin === 'null' ? frameHost : location.origin,
      topHost,
      isTop,
    });
  });

  chrome.storage.local.get(null).then((stored) => {
    const settings = Sites.withDefaults(stored);
    cfg = { mode: Sites.resolveMode(topHost, settings) };
    sendConfig();
  }, () => {
    cfg = { mode: 'block' };
    sendConfig();
  });

  send({ type: 'frame', isTop, topHost, frameHost });
})();
