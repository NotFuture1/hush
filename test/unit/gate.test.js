// Runs src/gate-main.js in a VM with a fake Navigator to check each mode's decisions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '../../src/gate-main.js'), 'utf8');

function setup(mode, { respond = true } = {}) {
  const calls = [];
  const logs = [];
  class Navigator {}
  Navigator.prototype.requestMediaKeySystemAccess = function requestMediaKeySystemAccess(ks, cfgs) {
    calls.push({ ks, cfgs });
    return Promise.resolve({ keySystem: ks });
  };
  const document = new EventTarget();
  document.addEventListener('hush:log', (e) => logs.push(JSON.parse(e.detail)));
  if (respond) {
    document.addEventListener('hush:hello', () => {
      document.dispatchEvent(new CustomEvent('hush:cfg', { detail: JSON.stringify({ mode }) }));
    });
  }
  const timers = [];
  const ctx = vm.createContext({
    Navigator, document, EventTarget, CustomEvent, DOMException,
    location: { origin: 'https://ads.example' },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
  });
  vm.runInContext(SRC, ctx);
  const nav = new Navigator();
  return { nav, calls, logs, timers, ctx, Navigator };
}

const WIDEVINE_HW = [{
  initDataTypes: ['cenc'],
  videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"', robustness: 'HW_SECURE_ALL' }],
  audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness: 'SW_SECURE_CRYPTO' }],
}];

test('block rejects with NotSupportedError and never reaches the browser', async () => {
  const { nav, calls, logs } = setup('block');
  await assert.rejects(nav.requestMediaKeySystemAccess('com.widevine.alpha', WIDEVINE_HW), (e) => e.name === 'NotSupportedError');
  assert.equal(calls.length, 0);
  assert.equal(logs[0].action, 'blocked');
  assert.deepEqual(logs[0].robustness, ['HW_SECURE_ALL', 'SW_SECURE_CRYPTO']);
  assert.equal(logs[0].frame, 'https://ads.example');
});

test('allow passes the original arguments through', async () => {
  const { nav, calls, logs } = setup('allow');
  const r = await nav.requestMediaKeySystemAccess('com.widevine.alpha', WIDEVINE_HW);
  assert.equal(r.keySystem, 'com.widevine.alpha');
  assert.equal(calls[0].cfgs, WIDEVINE_HW);
  assert.equal(logs[0].action, 'allowed');
});

test('software rewrites hardware robustness and keeps the rest', async () => {
  const { nav, calls, logs } = setup('software');
  await nav.requestMediaKeySystemAccess('com.widevine.alpha', WIDEVINE_HW);
  const cfg = calls[0].cfgs[0];
  assert.equal(cfg.videoCapabilities[0].robustness, 'SW_SECURE_DECODE');
  assert.equal(cfg.videoCapabilities[0].contentType, WIDEVINE_HW[0].videoCapabilities[0].contentType);
  assert.equal(cfg.audioCapabilities[0].robustness, 'SW_SECURE_CRYPTO');
  assert.deepEqual([...cfg.initDataTypes], ['cenc']);
  assert.equal(WIDEVINE_HW[0].videoCapabilities[0].robustness, 'HW_SECURE_ALL', 'caller config not mutated');
  assert.equal(logs[0].action, 'downgraded');
});

test('software leaves software-only requests alone', async () => {
  const { nav, logs } = setup('software');
  await nav.requestMediaKeySystemAccess('org.w3.clearkey', [{ initDataTypes: ['keyids'] }]);
  assert.equal(logs[0].action, 'allowed');
});

test('software rejects hardware-only key systems', async () => {
  const { nav, calls } = setup('software');
  await assert.rejects(nav.requestMediaKeySystemAccess('com.microsoft.playready.recommendation.3000', WIDEVINE_HW), (e) => e.name === 'NotSupportedError');
  assert.equal(calls.length, 0);
});

test('without config it fails closed after the timeout', async () => {
  const { nav, calls, timers } = setup('allow', { respond: false });
  const pending = nav.requestMediaKeySystemAccess('com.widevine.alpha', WIDEVINE_HW);
  assert.equal(timers.length, 1);
  timers[0].fn();
  await assert.rejects(pending, (e) => e.name === 'NotSupportedError');
  assert.equal(calls.length, 0);
});

test('first config wins, later spoofed configs are ignored', async () => {
  const s = setup('block');
  s.ctx.document.dispatchEvent(new CustomEvent('hush:cfg', { detail: JSON.stringify({ mode: 'allow' }) }));
  await assert.rejects(s.nav.requestMediaKeySystemAccess('com.widevine.alpha', WIDEVINE_HW));
});

test('wrapper keeps the native function shape', () => {
  const { Navigator } = setup('block');
  const fn = Navigator.prototype.requestMediaKeySystemAccess;
  assert.equal(fn.name, 'requestMediaKeySystemAccess');
  assert.equal(fn.length, 2);
});
