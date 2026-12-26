/*
 * hush lists — the service worker's half of the filter lists: which copy is in use
 * (bundled or downloaded), the DNR rules for it, and the daily download.
 *
 * A packaged extension can't rewrite its own files, so a downloaded copy runs as
 * dynamic rules, with the bundled static rulesets switched off.
 */
(() => {
  'use strict';

  const Lists = self.HushLists;
  const Cos = self.HushCosmetic;
  const Store = self.HushStore;

  const BLOCK_ID = 1000000;
  const ALLOW_ID = 2000000;
  const MAX_AGE = 24 * 3600 * 1000;
  const TIMEOUT = 60000;
  const ALARM = 'hush-lists';

  const bundledText = (p) => fetch(chrome.runtime.getURL(p)).then((r) => r.text());
  const bundledJson = (p) => bundledText(p).then(JSON.parse);
  const GENERIC_CSS = { ads: 'cosmetic/generic.css', cookies: 'cosmetic/cookies.css' };
  const DB_JSON = { ads: 'cosmetic/cosmetic.json', cookies: 'cosmetic/cookies.json' };

  const activeGroups = (s) => (s.cookies ? Lists.GROUPS : ['ads']);

  /** The downloaded copy, unless a newer hush release has replaced it. */
  async function downloaded() {
    const saved = await Store.get('lists');
    if (!saved) return null;
    const { built } = await bundledJson('rules/meta.json');
    if (saved.bundle === built) return saved;
    await Store.set('lists', null);
    return null;
  }

  const dbCache = new Map();
  async function cosmeticDbs(settings) {
    return Promise.all(activeGroups(settings).map((group) => {
      if (!dbCache.has(group)) {
        dbCache.set(group, downloaded()
          .then((saved) => (saved ? saved.db[group] : bundledJson(DB_JSON[group])))
          .then(Cos.loadDb)
          .catch((e) => {
            dbCache.delete(group);
            throw e;
          }));
      }
      return dbCache.get(group);
    }));
  }

  function numbered(rules) {
    let block = BLOCK_ID;
    let allow = ALLOW_ID;
    return rules.map((r) => Object.assign({}, r, { id: r.action.type === 'block' ? block++ : allow++ }));
  }

  async function apply(settings) {
    const saved = await downloaded();
    const groups = settings.enabled ? activeGroups(settings) : [];
    const wanted = saved
      ? numbered(Lists.LISTS.filter((l) => groups.includes(l.group)).flatMap((l) => saved.rules[l.id]))
      : [];

    const stamp = `${saved ? saved.fetched : 0}|${groups.join()}`;
    const current = (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= BLOCK_ID);
    if (current.length !== wanted.length || (await Store.get('listStamp')) !== stamp) {
      // One call, so there is never a moment with half a list.
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: current.map((r) => r.id), addRules: wanted });
      await Store.set('listStamp', stamp);
    }

    const all = Lists.LISTS.map((l) => l.id);
    const want = saved ? [] : Lists.LISTS.filter((l) => groups.includes(l.group)).map((l) => l.id);
    const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
    const enableRulesetIds = want.filter((id) => !enabled.includes(id));
    const disableRulesetIds = enabled.filter((id) => all.includes(id) && !want.includes(id));
    if (enableRulesetIds.length || disableRulesetIds.length) {
      await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
    }
  }

  async function download(list, fewest) {
    const res = await fetch(list.url, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT) });
    if (!res.ok) throw new Error(`${list.name}: the server answered ${res.status}`);
    const text = await res.text();
    if (!text.startsWith('[Adblock') || text.split('\n').length < fewest) throw new Error(`${list.name}: that wasn't the whole list`);
    return text;
  }

  async function runUpdate() {
    const meta = await bundledJson('rules/meta.json');
    const next = { bundle: meta.built, fetched: Date.now(), rules: {}, db: {}, lists: {} };
    const texts = {};
    // A list that suddenly shrinks to half is broken, not improved: keep what we have.
    await Promise.all(Lists.LISTS.map(async (l) => {
      texts[l.id] = await download(l, Math.floor(meta.lists[l.id].filters / 2));
    }));
    for (const group of Lists.GROUPS) {
      const out = Lists.compileGroup(group, texts);
      for (const [id, info] of Object.entries(out.lists)) {
        if (info.rules < meta.lists[id].rules / 2) throw new Error(`${id}: the new list is missing most of its rules`);
      }
      // The bundled stylesheet stays registered; only what's new has to be injected per frame.
      const shipped = new Set((await bundledText(GENERIC_CSS[group])).split('\n').map((line) => line.replace(/\{display:none!important\}$/, '')));
      const db = out.db;
      for (const selector of out.staticGeneric) {
        if (!shipped.has(selector)) db.generic.push(db.selectors.push(selector) - 1);
      }
      Object.assign(next.rules, out.rules);
      Object.assign(next.lists, out.lists);
      next.db[group] = db;
    }
    await Store.set('lists', next);
    dbCache.clear();
    await self.applyNow();
  }

  let updating = null;
  function update() {
    if (!updating) {
      updating = runUpdate()
        .then(() => chrome.storage.local.set({ listError: '' }))
        .catch(async (e) => {
          await chrome.storage.local.set({ listError: e.name === 'Error' ? e.message : "Couldn't download the lists" });
        })
        .finally(() => { updating = null; });
    }
    return updating;
  }

  async function updateIfStale() {
    const { autoUpdate = true } = await chrome.storage.local.get('autoUpdate');
    if (!autoUpdate) return;
    const saved = await downloaded();
    if (!saved || Date.now() - saved.fetched > MAX_AGE) await update();
  }

  async function schedule() {
    if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { delayInMinutes: 2, periodInMinutes: 360 });
  }
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) updateIfStale(); });
  schedule();

  async function onMessage(msg) {
    if (msg.action === 'update') await update();
    const saved = await downloaded();
    const meta = await bundledJson('rules/meta.json');
    const { listError = '' } = await chrome.storage.local.get('listError');
    return {
      downloaded: !!saved,
      updated: saved ? saved.fetched : Date.parse(meta.built),
      lists: saved ? saved.lists : meta.lists,
      error: listError,
    };
  }

  self.HushListsWorker = { apply, cosmeticDbs, onMessage, update, GENERIC_CSS, BLOCK_ID };
})();
