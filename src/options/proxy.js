/* hush — the Proxy section of the settings page. */
(async () => {
  'use strict';

  const Text = globalThis.HushProxyText;
  const $ = (id) => document.getElementById(id);

  let proxy = null;

  async function call(action, extra) {
    if (proxy) proxy.error = null;
    proxy = await chrome.runtime.sendMessage(Object.assign({ type: 'proxy', action }, extra));
    render();
    return !proxy.error;
  }

  function showError(text) {
    $('proxyError').textContent = text || '';
    $('proxyError').hidden = !text;
  }

  function renderSites() {
    const field = proxy.state.scope === 'only' ? 'only' : 'except';
    const hosts = [...proxy.state[field]].sort();
    $('proxySites').replaceChildren(...hosts.map((host) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'site-host';
      name.textContent = host;
      const remove = document.createElement('button');
      remove.className = 'remove';
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${host}`);
      remove.addEventListener('click', () => {
        call('change', { patch: { [field]: proxy.state[field].filter((h) => h !== host) } });
      });
      li.append(name, remove);
      return li;
    }));
    $('proxySitesEmpty').hidden = hosts.length > 0;
    $('proxySitesEmpty').textContent = field === 'only'
      ? 'No sites yet, so nothing uses the proxy.'
      : 'No exceptions. Every site uses the proxy.';
  }

  function render() {
    const { state, account, status } = proxy;
    $('proxySetup').hidden = !!account;
    $('proxyReady').hidden = !account;
    showError(proxy.error);
    if (!account) return;

    $('proxyOn').checked = state.on;
    const line = Text.status(state, status);
    $('proxyStatus').textContent = line.text;
    $('proxyStatus').classList.toggle('error', !!line.error);

    const n = account.servers.length;
    const places = new Set(account.servers.map((s) => s.country).filter(Boolean)).size;
    $('proxyCount').textContent = `${n} server${n === 1 ? '' : 's'}${places > 1 ? ` in ${places} countries` : ''}`;
    const when = new Date(account.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    $('proxyUpdated').textContent = account.source === 'key' ? `From Webshare, updated ${when}` : `Pasted ${when}`;
    $('proxyRefresh').hidden = account.source !== 'key';
    $('proxyWebrtc').checked = state.webrtc;
    $('proxyScope').value = state.scope;
    $('proxyIncognito').hidden = proxy.incognito;
    renderSites();
  }

  /** Run a slow action with its button held down so it can't be sent twice. */
  async function busy(button, label, run) {
    const text = button.textContent;
    button.disabled = true;
    button.textContent = label;
    showError('');
    try {
      return await run();
    } finally {
      button.disabled = false;
      button.textContent = text;
    }
  }

  $('proxyKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = $('proxyKey').value.trim();
    if (key && await busy($('proxyConnect'), 'Connecting', () => call('key', { key }))) $('proxyKey').value = '';
  });
  $('proxyListForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await busy(e.submitter, 'Saving', () => call('list', { text: $('proxyList').value }))) $('proxyList').value = '';
  });
  $('proxyRefresh').addEventListener('click', (e) => busy(e.currentTarget, 'Refreshing', () => call('refresh')));
  $('proxyRemove').addEventListener('click', () => call('remove'));
  $('proxyOn').addEventListener('change', (e) => call('change', { patch: { on: e.target.checked } }));
  $('proxyWebrtc').addEventListener('change', (e) => call('change', { patch: { webrtc: e.target.checked } }));
  $('proxyScope').addEventListener('change', (e) => call('change', { patch: { scope: e.target.value } }));

  $('proxyAddSite').addEventListener('submit', async (e) => {
    e.preventDefault();
    const host = HushUI.parseHost($('proxyHost').value);
    if (host === null) return showError("That doesn't look like a site name. Try something like example.com.");
    if (!host) return undefined;
    const field = proxy.state.scope === 'only' ? 'only' : 'except';
    if (await call('change', { patch: { [field]: [...new Set(proxy.state[field].concat(host))] } })) $('proxyHost').value = '';
    return undefined;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'session' && changes.proxyStatus) || (area === 'local' && changes.proxy)) {
      chrome.runtime.sendMessage({ type: 'proxy', action: 'get' }).then((next) => {
        proxy = Object.assign(next, { error: proxy.error });
        render();
      });
    }
  });

  await call('get');
  // The section was hidden when the browser looked for #proxy.
  if (location.hash === '#proxy') $('proxy').scrollIntoView();
})();
