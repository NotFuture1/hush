(async () => {
  'use strict';

  const Sites = globalThis.HushSites;
  const ALLOW_ID_BASE = 500000;
  const $ = (id) => document.getElementById(id);

  const HINTS = {
    block: "Pages and ads here can't start DRM video. Your monitors and clips stay untouched.",
    software: 'DRM video still plays, but through software decryption only: no monitor blink, capture keeps recording.',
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
  const effective = () => host ? `${Sites.resolveMode(host, settings)}|${Sites.isPaused(host, settings)}` : '';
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

  $('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;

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
        rule.rulesetId === '_dynamic' ? rule.ruleId >= 1000 && rule.ruleId < ALLOW_ID_BASE : rule.ruleId < ALLOW_ID_BASE);
      $('adCount').textContent = String(blocked.length);
    } catch (_) {
      $('adCount').textContent = '–'; // rate-limited
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session') renderActivity();
  });

  render();
  renderActivity();
  renderAdCount();
})();
