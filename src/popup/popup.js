(async () => {
  'use strict';

  const Sites = globalThis.HushSites;
  const PX = globalThis.HushProxy;
  const Text = globalThis.HushProxyText;
  const ALLOW_ID_BASE = 500000;
  const $ = (id) => document.getElementById(id);

  const HINTS = {
    block: "Pages and ads here can't start DRM video. Your monitors and clips stay untouched.",
    software: 'DRM video plays through software only. No monitor blink, and capture keeps recording.',
    allow: 'Hardware DRM is allowed. Protected video here can blink your monitors and pause capture.',
  };

  // ?tab=<id> lets the popup be opened as a page for testing.
  const params = new URLSearchParams(location.search);
  const tab = params.has('tab')
    ? await chrome.tabs.get(Number(params.get('tab')))
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

  let host = '';
  try {
    const u = new URL(tab.url);
    if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
  } catch (_) { /* no url = page we can't touch */ }

  let settings = Sites.withDefaults(await chrome.storage.local.get(null));
  const callProxy = (action, extra) => chrome.runtime.sendMessage(Object.assign({ type: 'proxy', action }, extra));
  let proxy = await callProxy('get').catch(() => null);
  // What a reload would change about this page.
  const route = () => !!proxy && !!proxy.account && PX.usesProxy(host, proxy.state) && proxy.state.id;
  const effective = () => host ? `${Sites.resolveMode(host, settings)}|${Sites.isPaused(host, settings)}|${route()}` : '';
  const initial = effective();

  const seg = HushUI.createModeSeg((mode) => {
    const sites = Object.assign({}, settings.sites, { [Sites.siteKeyFor(host, settings)]: mode });
    save({ sites });
  }, 'DRM video on this site');
  $('modeSlot').append(seg);

  async function save(patch) {
    settings = Object.assign({}, settings, patch);
    render();
    await chrome.storage.local.set(patch);
  }

  function render() {
    $('enabled').checked = settings.enabled;
    $('host').textContent = host || 'This page';
    $('unsupported').hidden = !!host;

    const key = host ? Sites.matchingSiteKey(host, settings) : null;
    const mode = key ? settings.sites[key] : settings.defaultMode;
    seg.setMode(mode);
    $('modeSource').textContent = key ? (key === host ? 'set for this site' : `set for ${key}`) : 'default';
    $('modeHint').textContent = settings.enabled ? HINTS[mode] : 'hush is off everywhere.';
    $('adblock').checked = host ? !Sites.pausedKey(host, settings) : false;

    const usable = !!host && settings.enabled;
    seg.setAttribute('aria-disabled', String(!usable));
    $('adblock').disabled = !usable;
    $('pick').hidden = !host || !settings.enabled || Sites.isPaused(host, settings);
    $('reload').hidden = !host || effective() === initial;
  }

  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));

  $('adblock').addEventListener('change', (e) => {
    const existing = Sites.pausedKey(host, settings);
    let paused = settings.paused.filter((p) => p !== existing);
    if (!e.target.checked) paused = paused.concat(Sites.siteKeyFor(host, settings));
    save({ paused });
  });

  $('reload').addEventListener('click', () => {
    chrome.tabs.reload(tab.id);
    window.close();
  });

  $('pick').addEventListener('click', async () => {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/picker.js'] }).catch(() => {});
    window.close();
  });

  $('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;

  // ---- proxy ----
  // Separate from hush's own switch: turning ad blocking off must not expose the real address.

  function renderProxy() {
    $('proxy').hidden = !proxy;
    if (!proxy) return;
    const { state, account, status, test, testing } = proxy;
    $('proxySetup').hidden = !!account;
    $('proxySwitch').hidden = !account;
    $('proxyBody').hidden = !account;
    if (!account) return;

    $('proxyOn').checked = state.on;
    Text.fillServers($('proxyServer'), account.servers, state.id, test ? test.speeds : {});
    $('proxyServer').disabled = testing;
    $('proxyFastest').disabled = testing;
    $('proxyFastest').hidden = account.servers.length < 2;

    const line = testing && test
      ? { text: `Testing servers, ${test.done} of ${test.total}` }
      : proxy.error ? { text: proxy.error, error: true } : Text.status(state, status);
    $('proxyStatus').textContent = line.text;
    $('proxyStatus').classList.toggle('error', !!line.error);

    $('proxySiteRow').hidden = !host || !state.on;
    $('proxySite').checked = !!host && PX.usesProxy(host, state);
  }

  async function doProxy(action, extra) {
    proxy = await callProxy(action, extra);
    renderProxy();
    render();
  }
  const changeProxy = (patch) => {
    proxy = Object.assign({}, proxy, { state: Object.assign({}, proxy.state, patch), error: null });
    return doProxy('change', { patch });
  };

  $('proxySetup').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#proxy') });
    window.close();
  });
  $('proxyOn').addEventListener('change', (e) => changeProxy({ on: e.target.checked }));
  $('proxyServer').addEventListener('change', (e) => changeProxy({ id: e.target.value }));
  $('proxySite').addEventListener('change', (e) => changeProxy(PX.siteToggle(host, proxy.state, e.target.checked)));
  $('proxyFastest').addEventListener('click', () => {
    proxy = Object.assign({}, proxy, { error: null });
    doProxy('fastest');
  });

  // ---- activity ----

  function keyName(ks) {
    if (/widevine/i.test(ks)) return 'Widevine';
    if (/playready/i.test(ks)) return 'PlayReady';
    if (/clearkey/i.test(ks)) return 'ClearKey';
    if (/fairplay/i.test(ks)) return 'FairPlay';
    return ks;
  }

  function frameHostOf(frame) {
    try { return new URL(frame).hostname; } catch (_) { return frame; }
  }

  async function renderActivity() {
    const { log = [], tabs = {} } = await chrome.storage.session.get(['log', 'tabs']);
    $('drmCount').textContent = String(tabs[tab.id] || 0);

    const list = $('log');
    list.replaceChildren();
    for (const e of log.slice(0, 20)) {
      const li = document.createElement('li');
      const when = document.createElement('span');
      when.className = 'when num';
      when.textContent = new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = e.topHost || '(unknown page)';
      const what = document.createElement('span');
      what.className = 'what ' + e.action;
      what.textContent = e.action;
      const detail = document.createElement('span');
      detail.className = 'detail';
      const parts = [keyName(e.keySystem)];
      const fh = frameHostOf(e.frame);
      if (fh && fh !== e.topHost) parts.push('from ' + fh);
      if ((e.robustness || []).some((r) => /^HW_|^3000$/.test(r))) parts.push('asked for hardware');
      detail.textContent = parts.join(' · ');
      li.append(when, who, what, detail);
      list.append(li);
    }
    $('empty').hidden = log.length > 0;
  }

  async function renderAdCount() {
    if (!host) return;
    try {
      const { rulesMatchedInfo } = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab.id });
      const blocked = rulesMatchedInfo.filter(({ rule }) =>
        rule.rulesetId === '_dynamic' ? (rule.ruleId >= 1000 && rule.ruleId < ALLOW_ID_BASE) || (rule.ruleId >= 1000000 && rule.ruleId < 2000000) : rule.ruleId < ALLOW_ID_BASE);
      $('adCount').textContent = String(blocked.length);
    } catch (_) {
      $('adCount').textContent = '–'; // rate-limited
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    if (changes.log || changes.tabs) renderActivity();
    if (changes.proxyStatus || changes.proxyTest) callProxy('get').then((next) => {
      proxy = Object.assign(next, { error: proxy && proxy.error });
      renderProxy();
      render();
    });
  });

  render();
  renderProxy();
  renderActivity();
  renderAdCount();
})();
