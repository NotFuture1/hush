/*
 * hush service worker. Owns everything that isn't per-frame:
 *  - the Permissions-Policy header rule that forbids DRM on non-allowed sites
 *  - static filter rulesets, pause rules and the user's custom filters
 *  - the generic cosmetic stylesheet registration
 *  - per-frame cosmetic CSS, the DRM log and the toolbar badge
 * The proxy lives in proxy-worker.js, the filter lists in lists-worker.js.
 */
importScripts('shared/sites.js', 'shared/abp.js', 'shared/cosmetic.js', 'shared/proxy.js',
  'shared/lists.js', 'shared/store.js', 'lists-worker.js', 'proxy-worker.js', 'shared/clean.js');

const Sites = self.HushSites;
const ABP = self.HushABP;
const Cos = self.HushCosmetic;
const ListsW = self.HushListsWorker;

const RULE_ID = { headerDefault: 1, headerListed: 2, pause: 10 };
const CUSTOM_BLOCK_ID_BASE = 1000;
const HEADER_PRIORITY = 1000; // above every allow rule, or the header would be skipped on allowlisted pages
const PAUSE_PRIORITY = 100;
const GENERIC_SCRIPT_ID = { ads: 'hush-generic', cookies: 'hush-cookies' };
const LOG_LIMIT = 100;
const BADGE_COLOR = '#c2410c';

const DRM_POLICY_HEADER = {
  type: 'modifyHeaders',
  responseHeaders: [{ header: 'Permissions-Policy', operation: 'append', value: 'encrypted-media=()' }],
};

// ---------- settings ----------

let settingsCache = null;
async function getSettings() {
  if (!settingsCache) settingsCache = Sites.withDefaults(await chrome.storage.local.get(null));
  return settingsCache;
}

let customCache = { text: null };
function customFilters(settings) {
  const text = settings.customFilters || '';
  if (customCache.text !== text) {
    const parsed = text.split('\n').map(ABP.parseFilter).filter((f) => f && f.kind !== 'skip');
    customCache = {
      text,
      network: parsed.filter((f) => f.kind === 'network'),
      db: Cos.customDb(parsed),
    };
  }
  return customCache;
}

// ---------- applying settings ----------

function coreDynamicRules(s) {
  const rules = [];
  if (!s.enabled) return rules;
  const entries = Object.entries(s.sites).filter(([h, m]) => Sites.isValidHost(h) && Sites.MODES.includes(m));
  const nonBlock = entries.filter(([, m]) => m !== 'block').map(([h]) => h);
  const block = entries.filter(([, m]) => m === 'block').map(([h]) => h);

  if (s.defaultMode === 'block') {
    const condition = { resourceTypes: ['main_frame'] };
    if (nonBlock.length) condition.excludedRequestDomains = nonBlock;
    rules.push({ id: RULE_ID.headerDefault, priority: HEADER_PRIORITY, action: DRM_POLICY_HEADER, condition });
  }
  // Explicit "block" entries (e.g. a subdomain of an allowed site, or any site when the default isn't block).
  if (block.length) {
    rules.push({
      id: RULE_ID.headerListed,
      priority: HEADER_PRIORITY,
      action: DRM_POLICY_HEADER,
      condition: { resourceTypes: ['main_frame'], requestDomains: block },
    });
  }
  if (s.cleanLinks) rules.push(...self.HushClean.rules());
  const paused = s.paused.filter(Sites.isValidHost);
  if (paused.length) {
    rules.push({
      id: RULE_ID.pause,
      priority: PAUSE_PRIORITY,
      action: { type: 'allowAllRequests' },
      condition: { resourceTypes: ['main_frame'], requestDomains: paused },
    });
  }
  return rules;
}

async function applyDynamicRules(s) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  // Core rules first, on their own, so a bad custom filter can never cost us the DRM header.
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.filter((r) => r.id < ListsW.BLOCK_ID).map((r) => r.id),
    addRules: coreDynamicRules(s),
  });

  const errors = [];
  if (s.enabled) {
    const rules = ABP.toDnrRules(customFilters(s).network, { blockIdBase: CUSTOM_BLOCK_ID_BASE });
    try {
      if (rules.length) await chrome.declarativeNetRequest.updateDynamicRules({ addRules: rules });
    } catch (_) {
      // Find the offenders one by one.
      for (const rule of rules) {
        try {
          await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [rule] });
        } catch (e) {
          errors.push(`${rule.condition.urlFilter || rule.condition.requestDomains.join(', ')}: ${e.message}`);
        }
      }
    }
  }
  await chrome.storage.session.set({ customErrors: errors });
}

async function applyGenericCosmetics(s) {
  const dbs = s.enabled ? await ListsW.cosmeticDbs(s) : [];
  const excludeMatches = s.enabled ? Cos.excludePatterns(Cos.genericExcludedHosts([...dbs, customFilters(s).db], s)) : [];
  for (const [group, id] of Object.entries(GENERIC_SCRIPT_ID)) {
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
    if (!s.enabled || (group === 'cookies' && !s.cookies)) {
      if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: [id] });
      continue;
    }
    const script = {
      id,
      css: [ListsW.GENERIC_CSS[group]],
      matches: ['<all_urls>'],
      excludeMatches,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      persistAcrossSessions: true,
    };
    if (registered.length) await chrome.scripting.updateContentScripts([script]);
    else await chrome.scripting.registerContentScripts([script]);
  }
}

async function apply() {
  settingsCache = null;
  cssCache.clear();
  const s = await getSettings();
  await applyDynamicRules(s);
  await ListsW.apply(s);
  await applyGenericCosmetics(s);
}

let applyChain = Promise.resolve();
let applyTimer = null;
function scheduleApply() {
  clearTimeout(applyTimer);
  applyTimer = setTimeout(() => {
    applyChain = applyChain.then(apply).catch((e) => console.error('hush: apply failed', e));
  }, 50);
}
// Lets tests and the options page wait for settings to take effect.
function applyNow() {
  clearTimeout(applyTimer);
  applyChain = applyChain.then(apply).catch((e) => console.error('hush: apply failed', e));
  return applyChain;
}

// ---------- per-frame cosmetics ----------

const cssCache = new Map();
async function cssForHost(host) {
  if (cssCache.has(host)) return cssCache.get(host);
  const s = await getSettings();
  const selectors = Cos.selectorsFor(host, [...await ListsW.cosmeticDbs(s), customFilters(s).db]);
  const css = selectors.length ? ABP.cssFor(selectors) : '';
  if (cssCache.size > 500) cssCache.clear();
  cssCache.set(host, css);
  return css;
}

async function onFrame(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined || tabId < 0) return;
  if (msg.isTop) resetTab(tabId);
  const s = await getSettings();
  if (Sites.isPaused(msg.topHost, s) || !msg.frameHost) return;
  const css = await cssForHost(Sites.normalizeHost(msg.frameHost));
  if (!css) return;
  const target = sender.documentId ? { tabId, documentIds: [sender.documentId] } : { tabId, frameIds: [sender.frameId] };
  await chrome.scripting.insertCSS({ target, css, origin: 'USER' }).catch(() => {});
}

// ---------- click to hide ----------

/** The filter line for something picked on a page. The site comes from Chrome, never the page. */
function hideFilter(selector, sender) {
  const host = Sites.normalizeHost(new URL(sender.url).hostname).replace(/^www\./, '');
  const line = `${host}##${String(selector)}`;
  const f = Sites.isValidHost(host) && !/[\r\n]/.test(line) && ABP.parseFilter(line);
  return f && f.kind === 'cosmetic' && !f.exception ? line : null;
}

async function onHide(msg, sender) {
  const line = sender.tab && sender.frameId === 0 ? hideFilter(msg.selector, sender) : null;
  if (!line) return { ok: false };
  const { customFilters: text = '' } = await chrome.storage.local.get('customFilters');
  const lines = text.split('\n').filter((l) => l && l !== line);
  if (msg.type === 'hide') lines.push(line);
  await chrome.storage.local.set({ customFilters: lines.join('\n') });
  await applyNow();
  return { ok: true };
}

// ---------- DRM log + badge ----------

let sessionChain = Promise.resolve();
function serial(fn) {
  sessionChain = sessionChain.then(fn).catch((e) => console.error('hush:', e));
  return sessionChain;
}

function setBadge(tabId, count) {
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
}

function resetTab(tabId) {
  return serial(async () => {
    const { tabs = {} } = await chrome.storage.session.get('tabs');
    if (tabs[tabId]) {
      delete tabs[tabId];
      await chrome.storage.session.set({ tabs });
    }
    setBadge(tabId, 0);
  });
}

function onDrm(msg, sender) {
  const tabId = sender.tab ? sender.tab.id : -1;
  const entry = {
    t: Date.now(),
    tabId,
    topHost: String(msg.topHost || ''),
    frame: String(msg.frame || ''),
    keySystem: msg.keySystem,
    action: ['blocked', 'downgraded', 'allowed'].includes(msg.action) ? msg.action : 'blocked',
    robustness: msg.robustness,
  };
  return serial(async () => {
    const { log = [], tabs = {} } = await chrome.storage.session.get(['log', 'tabs']);
    log.unshift(entry);
    if (log.length > LOG_LIMIT) log.length = LOG_LIMIT;
    const update = { log };
    if (entry.action !== 'allowed' && tabId >= 0) {
      tabs[tabId] = (tabs[tabId] || 0) + 1;
      update.tabs = tabs;
      setBadge(tabId, tabs[tabId]);
    }
    await chrome.storage.session.set(update);
  });
}

// ---------- wiring ----------

// The popup or settings page, as opposed to a content script inside a website.
const fromOwnPage = (sender) => String(sender.url || '').startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'frame') onFrame(msg, sender);
  else if (msg.type === 'drm') onDrm(msg, sender);
  else if (msg.type === 'hide' || msg.type === 'unhide') {
    onHide(msg, sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  } else if (msg.type === 'lists' && fromOwnPage(sender)) {
    ListsW.onMessage(msg).then(sendResponse);
    return true;
  } else if (msg.type === 'apply' && fromOwnPage(sender)) {
    applyNow().then(() => sendResponse({ ok: true }));
    return true;
  } else if (msg.type === 'proxy' && fromOwnPage(sender)) {
    HushProxyWorker.onMessage(msg).then(sendResponse);
    return true;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || Object.keys(changes).every((k) => k === 'proxy' || k === 'listError')) return;
  settingsCache = null;
  scheduleApply();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serial(async () => {
    const { tabs = {} } = await chrome.storage.session.get('tabs');
    if (tabs[tabId]) {
      delete tabs[tabId];
      await chrome.storage.session.set({ tabs });
    }
  });
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(null);
  const missing = {};
  for (const [k, v] of Object.entries(Sites.DEFAULTS)) if (!(k in stored)) missing[k] = v;
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  applyNow();
  HushProxyWorker.start();
});

chrome.runtime.onStartup.addListener(() => {
  applyNow();
  HushProxyWorker.start();
});

chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
chrome.action.setBadgeTextColor({ color: '#ffffff' });
