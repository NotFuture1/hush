/*
 * hush — per-host cosmetic selector lookup over the database built from the lists,
 * plus the user's own filters.
 */
(function (root) {
  'use strict';

  const Sites = root.HushSites || (typeof require === 'function' ? require('./sites.js') : null);

  /** Turn the JSON from cosmetic/cosmetic.json into lookup maps. */
  function loadDb(json) {
    const sel = json.selectors;
    const toMap = (obj) => {
      const m = new Map();
      for (const k of Object.keys(obj)) m.set(k, obj[k].map((i) => sel[i]));
      return m;
    };
    return {
      generic: json.generic.map((i) => sel[i]),
      specific: toMap(json.specific),
      except: toMap(json.except),
      elemhide: new Set(json.elemhide),
      generichide: new Set(json.generichide),
    };
  }

  /** Same shape as loadDb, from the user's parsed custom filters. */
  function customDb(filters) {
    const db = { generic: [], specific: new Map(), except: new Map(), elemhide: new Set(), generichide: new Set() };
    const add = (map, k, s) => {
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(s);
    };
    for (const f of filters) {
      if (f.kind === 'cosmetic-host') {
        if (f.elemhide) db.elemhide.add(f.host);
        if (f.generichide) db.generichide.add(f.host);
      } else if (f.kind === 'cosmetic') {
        if (f.exception) {
          for (const d of f.domains) add(db.except, d, f.selector);
        } else if (f.domains.length === 0) {
          db.generic.push(f.selector);
          for (const d of f.notDomains) add(db.except, d, f.selector);
        } else {
          for (const d of f.domains) add(db.specific, d, f.selector);
          for (const d of f.notDomains) add(db.except, d, f.selector);
        }
      }
    }
    return db;
  }

  /**
   * Selectors to inject for a frame on `host`. The static generic stylesheet is
   * handled separately (registered content script); this covers everything else.
   */
  function selectorsFor(host, dbs) {
    const chain = Sites.hostChain(host);
    if (chain.some((h) => dbs.some((db) => db.elemhide.has(h)))) return [];
    const skipGeneric = chain.some((h) => dbs.some((db) => db.generichide.has(h)));
    const out = new Set();
    const ex = new Set();
    for (const db of dbs) {
      if (!skipGeneric) for (const s of db.generic) out.add(s);
      for (const h of chain) {
        for (const s of db.specific.get(h) || []) out.add(s);
        for (const s of db.except.get(h) || []) ex.add(s);
      }
    }
    return [...out].filter((s) => !ex.has(s));
  }

  /** Hosts the static generic stylesheet must not be injected into. */
  function genericExcludedHosts(dbs, settings) {
    const hosts = new Set(settings.paused);
    for (const db of dbs) {
      for (const h of db.elemhide) hosts.add(h);
      for (const h of db.generichide) hosts.add(h);
    }
    return [...hosts].filter(Sites.isValidHost).sort();
  }

  /** Match patterns covering a host and all its subdomains. */
  function excludePatterns(hosts) {
    const out = [];
    for (const h of hosts) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) out.push(`*://${h}/*`);
      else out.push(`*://*.${h}/*`);
    }
    return out;
  }

  const api = { loadDb, customDb, selectorsFor, genericExcludedHosts, excludePatterns };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushCosmetic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
