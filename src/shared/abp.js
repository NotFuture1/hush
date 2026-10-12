/*
 * hush — Adblock Plus / EasyList filter parsing and declarativeNetRequest conversion.
 * Classic script so it loads in the service worker (importScripts) and in Node (require).
 */
(function (root) {
  'use strict';

  const TYPE_MAP = {
    script: 'script',
    image: 'image',
    stylesheet: 'stylesheet',
    css: 'stylesheet',
    object: 'object',
    'object-subrequest': 'object',
    xmlhttprequest: 'xmlhttprequest',
    xhr: 'xmlhttprequest',
    subdocument: 'sub_frame',
    frame: 'sub_frame',
    ping: 'ping',
    beacon: 'ping',
    media: 'media',
    font: 'font',
    websocket: 'websocket',
    other: 'other',
    document: 'main_frame',
    doc: 'main_frame',
  };

  // Options DNR can't express. A filter that needs one of these is skipped rather
  // than converted into something broader than the author meant.
  const UNSUPPORTED = new Set([
    'rewrite', 'csp', 'redirect', 'redirect-rule', 'removeparam', 'queryprune', 'header',
    'sitekey', 'webrtc', 'genericblock', 'replace', 'permissions', 'badfilter', 'empty',
    'mp4', 'inline-script', 'inline-font', 'cname', 'denyallow', 'method', 'to', 'urltransform',
    'urlskip', 'uritransform', 'ipaddress', 'strict1p', 'strict3p', 'all',
  ]);

  // Procedural / scriptlet cosmetics that plain CSS can't do.
  const PROCEDURAL = /:-abp-|:(?:has-text|xpath|style|remove|upward|matches-[a-z]+|min-text-length|watch-attr|others|remove-attr|remove-class|nth-ancestor|contains|if|if-not)\(/;

  const PRIORITY = { block: 1, allow: 2, important: 3, allowAllRequests: 4 };
  const ALLOW_ID_BASE = 500000; // allow-type rule ids start here so block counts can be told apart

  const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
  const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

  function isCosmeticPrefix(prefix) {
    return /^[a-z0-9.,~*_-]*$/i.test(prefix);
  }

  function parseDomainList(value, sep) {
    const include = [];
    const exclude = [];
    let hadInclude = false;
    for (let raw of value.split(sep)) {
      raw = raw.trim().toLowerCase();
      if (!raw) continue;
      const neg = raw.startsWith('~');
      const d = neg ? raw.slice(1) : raw;
      if (!neg) hadInclude = true;
      // Entities (google.*), regex domains and IDN are not representable — drop them.
      if (!HOST_RE.test(d)) continue;
      (neg ? exclude : include).push(d);
    }
    return { include, exclude, hadInclude };
  }

  // Selectors become `sel{display:none!important}` rules, so they must not be able to
  // close the rule early or swallow the next one.
  function isSafeSelector(sel) {
    if (/[{}]|\/\*|@import|<\/?style/i.test(sel)) return false;
    let quote = null;
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (c === '\\') i++;
      else if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
    }
    return quote === null;
  }

  function parseCosmetic(line) {
    // Separators: ## #@# #?# #@?# #$# #@$# #$?# #%#
    const m = /^([^#]*?)#(@?)(\$\?|[?$%])?#(.*)$/.exec(line);
    if (!m || !isCosmeticPrefix(m[1])) return null;
    const [, prefix, at, kind, body] = m;
    if (kind) return { kind: 'skip', reason: 'extended-cosmetic' };
    const selector = body.trim();
    if (!selector || selector.startsWith('+js') || selector.startsWith('^')) {
      return { kind: 'skip', reason: 'scriptlet-or-html' };
    }
    if (PROCEDURAL.test(selector)) return { kind: 'skip', reason: 'procedural' };
    if (!isSafeSelector(selector)) return { kind: 'skip', reason: 'unsafe-selector' };
    const { include, exclude, hadInclude } = parseDomainList(prefix, ',');
    if (hadInclude && include.length === 0) return { kind: 'skip', reason: 'unsupported-domain' };
    return { kind: 'cosmetic', exception: at === '@', selector, domains: include, notDomains: exclude };
  }

  function parseNetwork(line) {
    let text = line;
    let action = 'block';
    if (text.startsWith('@@')) {
      action = 'allow';
      text = text.slice(2);
    }
    let pattern = text;
    let optText = '';
    const dollar = text.lastIndexOf('$');
    if (dollar > 0 || (dollar === 0 && text.length > 1)) {
      const tail = text.slice(dollar + 1);
      // Only treat the tail as options if it looks like an option list (a "$" can appear in URLs).
      if (/^[a-z0-9~_-]+(=[^,]*)?(,[a-z0-9~_-]+(=[^,]*)?)*$/i.test(tail)) {
        pattern = text.slice(0, dollar);
        optText = tail;
      }
    }
    if (/^\/.*\/$/.test(pattern) && pattern.length > 2) return { kind: 'skip', reason: 'regex' };

    const types = new Set();
    const notTypes = new Set();
    const cond = {};
    let important = false;
    let documentException = false;
    const cosmeticExc = { elemhide: false, generichide: false };
    let onlyPopup = false;
    let sawPopup = false;

    if (optText) {
      for (const rawOpt of optText.split(',')) {
        const eq = rawOpt.indexOf('=');
        let name = (eq === -1 ? rawOpt : rawOpt.slice(0, eq)).trim().toLowerCase();
        const value = eq === -1 ? '' : rawOpt.slice(eq + 1);
        const neg = name.startsWith('~');
        if (neg) name = name.slice(1);

        if (name === 'domain' || name === 'from') {
          const { include, exclude, hadInclude } = parseDomainList(value, '|');
          if (hadInclude && include.length === 0) return { kind: 'skip', reason: 'unsupported-domain' };
          if (include.length) cond.initiatorDomains = include;
          if (exclude.length) cond.excludedInitiatorDomains = exclude;
        } else if (name === 'third-party' || name === '3p') {
          cond.domainType = neg ? 'firstParty' : 'thirdParty';
        } else if (name === 'first-party' || name === '1p') {
          cond.domainType = neg ? 'thirdParty' : 'firstParty';
        } else if (name === 'match-case') {
          cond.isUrlFilterCaseSensitive = true;
        } else if (name === 'important') {
          important = true;
        } else if (name === 'popup' || name === 'popunder') {
          sawPopup = true;
        } else if (name === 'elemhide' || name === 'ehide') {
          cosmeticExc.elemhide = true;
        } else if (name === 'generichide' || name === 'ghide') {
          cosmeticExc.generichide = true;
        } else if (name === 'document' && action === 'allow' && !neg) {
          documentException = true;
        } else if (TYPE_MAP[name]) {
          (neg ? notTypes : types).add(TYPE_MAP[name]);
        } else if (UNSUPPORTED.has(name)) {
          return { kind: 'skip', reason: 'option:' + name };
        } else {
          return { kind: 'skip', reason: 'unknown-option:' + name };
        }
      }
      if (sawPopup && types.size === 0 && notTypes.size === 0 && !documentException) onlyPopup = true;
    }

    if (onlyPopup) return { kind: 'skip', reason: 'popup' };

    // Host-only pattern: ||example.com^
    const lowered = cond.isUrlFilterCaseSensitive ? pattern : pattern.toLowerCase();
    const hostMatch = /^\|\|([a-z0-9-]+(?:\.[a-z0-9-]+)+)\^?\|?$/.exec(lowered);
    const host = hostMatch && pattern.endsWith('^') ? hostMatch[1] : null;

    const isCosmeticOnly = action === 'allow' && !documentException && types.size === 0 && notTypes.size === 0 &&
      (cosmeticExc.elemhide || cosmeticExc.generichide);
    if (isCosmeticOnly) {
      if (!host) return { kind: 'skip', reason: 'cosmetic-exception-pattern' };
      return { kind: 'cosmetic-host', host, elemhide: cosmeticExc.elemhide, generichide: cosmeticExc.generichide };
    }
    // Cosmetic flags mixed with request types: the request part is converted, the rest dropped.

    let urlFilter = null;
    if (!host) {
      let p = pattern;
      // Leading/trailing * are implicit in ABP syntax.
      while (p.startsWith('*')) p = p.slice(1);
      while (p.endsWith('*')) p = p.slice(0, -1);
      if (p.startsWith('||*')) p = p.slice(3).replace(/^\*+/, '');
      if (p === '' || p === '|' || p === '||') return { kind: 'skip', reason: 'empty-pattern' };
      if (!PRINTABLE_ASCII.test(p)) return { kind: 'skip', reason: 'non-ascii' };
      urlFilter = p;
    }

    let dnrAction = action;
    if (documentException) {
      dnrAction = 'allowAllRequests';
      types.clear();
      types.add('main_frame');
      types.add('sub_frame');
      notTypes.clear();
    } else if (action === 'block' && important) {
      dnrAction = 'important';
    }

    if (types.size) cond.resourceTypes = [...types].sort();
    else if (notTypes.size) cond.excludedResourceTypes = [...notTypes].sort();

    const out = { kind: 'network', action: dnrAction, host, urlFilter, cond };
    if (documentException && host) out.cosmeticHost = { host, elemhide: true, generichide: false };
    return out;
  }

  /** Parse a single filter line. Returns null for comments/blank lines. */
  function parseFilter(rawLine) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) return null;
    const cosmetic = parseCosmetic(line);
    if (cosmetic) return cosmetic;
    return parseNetwork(line);
  }

  function dnrType(action) {
    return action === 'important' ? 'block' : action;
  }

  /**
   * Convert parsed network filters into DNR rules. Host-only filters that share the
   * same options collapse into one rule with a requestDomains list.
   */
  function toDnrRules(filters, opts = {}) {
    let blockId = opts.blockIdBase || 1;
    let allowId = opts.allowIdBase || ALLOW_ID_BASE;
    const grouped = new Map();
    const singles = new Map();

    for (const f of filters) {
      const sig = JSON.stringify([f.action, f.cond]);
      if (f.host) {
        let g = grouped.get(sig);
        if (!g) grouped.set(sig, (g = { f, domains: new Set() }));
        g.domains.add(f.host);
      } else {
        const key = sig + '\u0000' + f.urlFilter;
        if (!singles.has(key)) singles.set(key, f);
      }
    }

    const rules = [];
    const make = (f, condition) => {
      const type = dnrType(f.action);
      const id = type === 'block' ? blockId++ : allowId++;
      rules.push({ id, priority: PRIORITY[f.action], action: { type }, condition });
    };
    for (const { f, domains } of grouped.values()) {
      make(f, { requestDomains: [...domains].sort(), ...f.cond });
    }
    for (const f of singles.values()) {
      make(f, { urlFilter: f.urlFilter, ...f.cond });
    }
    return rules;
  }

  /**
   * Accumulates cosmetic filters from any number of lists. `finish()` yields the static
   * generic selectors (safe to inject everywhere) and a per-host database for the rest.
   */
  function createCosmeticBuilder() {
    const generic = new Set(); // generic selectors with no domain conditions
    const conditional = new Set(); // generic selectors that some domain opts out of
    const specific = new Map(); // host -> Set(selector)
    const except = new Map(); // host -> Set(selector)
    const globalExcept = new Set();
    const elemhide = new Set();
    const generichide = new Set();

    const addTo = (map, host, sel) => {
      let s = map.get(host);
      if (!s) map.set(host, (s = new Set()));
      s.add(sel);
    };

    return {
      add(f) {
        if (f.kind === 'cosmetic-host') {
          if (f.elemhide) elemhide.add(f.host);
          if (f.generichide) generichide.add(f.host);
          return;
        }
        if (f.kind === 'network' && f.cosmeticHost) {
          elemhide.add(f.cosmeticHost.host);
          return;
        }
        if (f.kind !== 'cosmetic') return;
        if (f.exception) {
          if (f.domains.length === 0) globalExcept.add(f.selector);
          for (const d of f.domains) addTo(except, d, f.selector);
          return;
        }
        if (f.domains.length === 0) {
          if (f.notDomains.length) conditional.add(f.selector);
          else generic.add(f.selector);
        } else {
          for (const d of f.domains) addTo(specific, d, f.selector);
        }
        for (const d of f.notDomains) addTo(except, d, f.selector);
      },
      finish() {
        // Anything a domain can opt out of can't live in the static stylesheet.
        const excepted = new Set();
        for (const set of except.values()) for (const s of set) excepted.add(s);
        const staticGeneric = [];
        for (const s of generic) {
          if (globalExcept.has(s)) continue;
          if (excepted.has(s)) conditional.add(s);
          else staticGeneric.push(s);
        }
        for (const s of globalExcept) conditional.delete(s);

        const selectors = [];
        const index = new Map();
        const idx = (s) => {
          let i = index.get(s);
          if (i === undefined) {
            i = selectors.length;
            selectors.push(s);
            index.set(s, i);
          }
          return i;
        };
        const mapToObj = (map) => {
          const o = {};
          for (const [k, set] of [...map].sort((a, b) => (a[0] < b[0] ? -1 : 1))) o[k] = [...set].map(idx);
          return o;
        };
        const db = {
          generic: [...conditional].map(idx),
          specific: mapToObj(specific),
          except: mapToObj(except),
          elemhide: [...elemhide].sort(),
          generichide: [...generichide].sort(),
        };
        db.selectors = selectors;
        return { staticGeneric, db };
      },
    };
  }

  function cssFor(selectors) {
    // One rule per selector: an invalid selector only kills its own rule.
    return selectors.map((s) => s + '{display:none!important}').join('\n');
  }

  const api = { parseFilter, toDnrRules, createCosmeticBuilder, cssFor, ALLOW_ID_BASE, PRIORITY };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushABP = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
