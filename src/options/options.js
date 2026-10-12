(async () => {
  'use strict';

  const Sites = globalThis.HushSites;
  const ABP = globalThis.HushABP;
  const $ = (id) => document.getElementById(id);

  let settings = Sites.withDefaults(await chrome.storage.local.get(null));

  async function save(patch) {
    settings = Object.assign({}, settings, patch);
    await chrome.storage.local.set(patch);
  }

  // ---- default mode ----
  const defaultSeg = HushUI.createModeSeg((mode) => save({ defaultMode: mode }), 'Default for other sites');
  $('defaultSlot').append(defaultSeg);

  // ---- site list ----
  const siteSegs = new Map();
  function renderSites() {
    const list = $('sites');
    list.replaceChildren();
    siteSegs.clear();
    for (const host of Object.keys(settings.sites).sort()) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'site-host';
      name.textContent = host;
      const seg = HushUI.createModeSeg((mode) => {
        save({ sites: Object.assign({}, settings.sites, { [host]: mode }) });
      }, `DRM video on ${host}`);
      const remove = document.createElement('button');
      remove.className = 'remove';
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${host}`);
      remove.addEventListener('click', async () => {
        const sites = Object.assign({}, settings.sites);
        delete sites[host];
        await save({ sites });
        renderSites();
      });
      li.append(name, seg, remove);
      list.append(li);
      seg.setMode(settings.sites[host]);
      siteSegs.set(host, seg);
    }
  }

  function parseHost(input) {
    let v = input.trim().toLowerCase();
    if (!v) return '';
    try {
      if (/^[a-z]+:\/\//.test(v)) v = new URL(v).hostname;
    } catch (_) { return null; }
    v = v.replace(/\/.*$/, '').replace(/^www\./, '').replace(/\.$/, '');
    return Sites.isValidHost(v) ? v : null;
  }

  $('addSite').addEventListener('submit', async (e) => {
    e.preventDefault();
    const host = parseHost($('newHost').value);
    $('addError').hidden = host !== null;
    if (host === null) {
      $('addError').textContent = "That doesn't look like a site name. Try something like example.com.";
      return;
    }
    if (!host) return;
    if (!settings.sites[host]) {
      await save({ sites: Object.assign({}, settings.sites, { [host]: 'allow' }) });
    }
    $('newHost').value = '';
    renderSites();
  });

  // ---- paused ----
  function renderPaused() {
    const list = $('paused');
    list.replaceChildren();
    for (const host of [...settings.paused].sort()) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'site-host';
      name.textContent = host;
      const resume = document.createElement('button');
      resume.className = 'remove';
      resume.type = 'button';
      resume.textContent = 'Resume blocking';
      resume.addEventListener('click', async () => {
        await save({ paused: settings.paused.filter((p) => p !== host) });
        renderPaused();
      });
      li.append(name, resume);
      list.append(li);
    }
    $('pausedEmpty').hidden = settings.paused.length > 0;
  }

  // ---- custom filters ----
  function describeFilters(text) {
    let used = 0;
    const skipped = [];
    for (const line of text.split('\n')) {
      const f = ABP.parseFilter(line);
      if (!f) continue;
      if (f.kind === 'skip') skipped.push(line.trim());
      else used++;
    }
    return { used, skipped };
  }

  async function renderFilterStatus() {
    const { used, skipped } = describeFilters(settings.customFilters || '');
    const { customErrors = [] } = await chrome.storage.session.get('customErrors');
    const parts = [`${used} filter${used === 1 ? '' : 's'} active`];
    if (skipped.length) parts.push(`${skipped.length} not supported (${skipped.slice(0, 2).join(', ')}${skipped.length > 2 ? ', …' : ''})`);
    if (customErrors.length) parts.push(`${customErrors.length} rejected by Chrome: ${customErrors[0]}`);
    $('filterStatus').textContent = parts.join(' · ');
  }

  $('filters').value = settings.customFilters || '';
  $('saveFilters').addEventListener('click', async () => {
    await save({ customFilters: $('filters').value });
    await chrome.runtime.sendMessage({ type: 'apply' });
    renderFilterStatus();
  });

  // ---- list info ----
  async function renderLists() {
    let meta;
    try {
      meta = await (await fetch(chrome.runtime.getURL('rules/meta.json'))).json();
    } catch (_) { return; }
    const table = $('lists');
    const head = document.createElement('tr');
    head.innerHTML = '<th>List</th><th>Version</th><th class="num">Filters</th><th class="num">Rules</th>';
    table.append(head);
    const names = { easylist: 'EasyList', easyprivacy: 'EasyPrivacy' };
    for (const [id, info] of Object.entries(meta.lists)) {
      const tr = document.createElement('tr');
      for (const [text, cls] of [[names[id] || id], [info.version], [info.filters.toLocaleString(), 'num'], [info.rules.toLocaleString(), 'num']]) {
        const td = document.createElement('td');
        td.textContent = text;
        if (cls) td.className = cls;
        tr.append(td);
      }
      table.append(tr);
    }
    $('built').textContent = `Bundled ${new Date(meta.built).toLocaleDateString()}, with ${meta.cosmetic.staticGeneric.toLocaleString()} element-hiding rules for every site and more for ${meta.cosmetic.specificHosts.toLocaleString()} specific sites. Lists update when you install a newer release.`;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    settings = Sites.withDefaults(Object.assign({}, settings, Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.newValue]))));
    if (changes.defaultMode) defaultSeg.setMode(settings.defaultMode);
    if (changes.sites) {
      const hosts = Object.keys(settings.sites);
      const sameHosts = hosts.length === siteSegs.size && hosts.every((h) => siteSegs.has(h));
      if (sameHosts) for (const [h, seg] of siteSegs) seg.setMode(settings.sites[h]);
      else renderSites();
    }
    if (changes.paused) renderPaused();
  });

  defaultSeg.setMode(settings.defaultMode);
  renderSites();
  renderPaused();
  renderFilterStatus();
  renderLists();
})();
