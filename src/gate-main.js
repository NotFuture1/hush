/*
 * hush DRM gate — runs in the page's own JS world at document_start, before any page
 * script, in every frame. Every navigator.requestMediaKeySystemAccess() call waits for
 * this frame's mode from the extension (see bridge.js) and is then:
 *   block    -> rejected like an unsupported key system
 *   software -> hardware robustness levels rewritten to software, hardware-only key systems rejected
 *   allow    -> passed through untouched
 * Hardware DRM is what makes Windows renegotiate HDCP (monitor blink) and blank out
 * screen capture, so keeping ads off that path is the whole point.
 */
(() => {
  'use strict';

  const EVT_CFG = 'hush:cfg';
  const EVT_HELLO = 'hush:hello';
  const EVT_LOG = 'hush:log';
  const CONFIG_TIMEOUT_MS = 3000;

  const proto = typeof Navigator === 'function' ? Navigator.prototype : null;
  const desc = proto && Object.getOwnPropertyDescriptor(proto, 'requestMediaKeySystemAccess');
  if (!desc || typeof desc.value !== 'function') return; // insecure context or no EME

  // Capture everything we use so page scripts can't tamper with it later.
  const original = desc.value;
  const doc = document;
  const { parse, stringify } = JSON;
  const addListener = EventTarget.prototype.addEventListener;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const CE = CustomEvent;
  const DOMEx = DOMException;
  const PromiseCtor = Promise;
  const then = Promise.prototype.then;
  const reflectApply = Reflect.apply;
  const arrayFrom = Array.from;
  const setTimer = setTimeout;
  const origin = location.origin;

  const HW_KEY_SYSTEM = /^com\.microsoft\.playready|^com\.widevine\.alpha\.experiment/i;
  const HW_ROBUSTNESS = /^HW_|^3000$/i;
  const CONFIG_KEYS = ['label', 'initDataTypes', 'audioCapabilities', 'videoCapabilities',
    'distinctiveIdentifier', 'persistentState', 'sessionTypes'];

  let mode = null;
  let release;
  const ready = new PromiseCtor((r) => { release = r; });
  const setMode = (m) => {
    if (mode) return;
    mode = m === 'allow' || m === 'software' ? m : 'block';
    release();
  };

  addListener.call(doc, EVT_CFG, (e) => {
    try { setMode(parse(e.detail).mode); } catch (_) { /* ignore malformed */ }
  });
  // Never leave a page hanging if the extension side is gone; fail closed.
  setTimer(() => setMode('block'), CONFIG_TIMEOUT_MS);
  dispatch.call(doc, new CE(EVT_HELLO));

  function robustnessOf(configs) {
    const out = [];
    try {
      for (const cfg of arrayFrom(configs || [])) {
        for (const key of ['videoCapabilities', 'audioCapabilities']) {
          for (const cap of arrayFrom((cfg && cfg[key]) || [])) {
            if (cap && cap.robustness && !out.includes(cap.robustness)) out.push(String(cap.robustness));
          }
        }
      }
    } catch (_) { /* best effort, for the log only */ }
    return out;
  }

  function report(action, keySystem, configs) {
    try {
      dispatch.call(doc, new CE(EVT_LOG, {
        detail: stringify({ action, keySystem: String(keySystem), robustness: robustnessOf(configs), frame: origin }),
      }));
    } catch (_) { /* logging must never break playback */ }
  }

  function unsupported() {
    return new DOMEx('Unsupported keySystem or supportedConfigurations.', 'NotSupportedError');
  }

  /** Copy the configs with every hardware robustness level replaced by a software one. */
  function toSoftware(configs) {
    let changed = false;
    const out = arrayFrom(configs, (cfg) => {
      if (!cfg || typeof cfg !== 'object') return cfg;
      const copy = {};
      for (const k of CONFIG_KEYS) if (cfg[k] !== undefined) copy[k] = cfg[k];
      for (const k of ['audioCapabilities', 'videoCapabilities']) {
        if (copy[k] == null) continue;
        copy[k] = arrayFrom(copy[k], (cap) => {
          if (!cap || typeof cap !== 'object') return cap;
          const c = {};
          if (cap.contentType !== undefined) c.contentType = cap.contentType;
          if (cap.encryptionScheme !== undefined) c.encryptionScheme = cap.encryptionScheme;
          if (cap.robustness !== undefined) c.robustness = cap.robustness;
          if (typeof c.robustness === 'string' && HW_ROBUSTNESS.test(c.robustness)) {
            c.robustness = k === 'videoCapabilities' ? 'SW_SECURE_DECODE' : 'SW_SECURE_CRYPTO';
            changed = true;
          }
          return c;
        });
      }
      return copy;
    });
    return { configs: out, changed };
  }

  function decide(target, self, args) {
    const keySystem = args[0];
    const configs = args[1];
    if (mode === 'allow') {
      report('allowed', keySystem, configs);
      return reflectApply(target, self, args);
    }
    if (mode === 'software') {
      if (HW_KEY_SYSTEM.test(String(keySystem))) {
        report('blocked', keySystem, configs);
        throw unsupported();
      }
      let sw;
      try {
        sw = toSoftware(configs);
      } catch (_) {
        // Malformed arguments: let the browser produce its own TypeError.
        return reflectApply(target, self, args);
      }
      report(sw.changed ? 'downgraded' : 'allowed', keySystem, sw.configs);
      return reflectApply(target, self, [keySystem, sw.configs]);
    }
    report('blocked', keySystem, configs);
    throw unsupported();
  }

  // A Proxy keeps the native name, length and toString() of the original function.
  const gate = new Proxy(original, {
    apply(target, self, args) {
      return then.call(ready, () => decide(target, self, args));
    },
  });
  Object.defineProperty(proto, 'requestMediaKeySystemAccess', {
    value: gate,
    writable: desc.writable,
    enumerable: desc.enumerable,
    configurable: desc.configurable,
  });
})();
