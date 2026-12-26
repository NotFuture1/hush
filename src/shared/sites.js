/*
 * hush — settings defaults and per-site resolution. Shared by the service worker,
 * content bridge, popup and options page (classic script, also loads in Node).
 */
(function (root) {
  'use strict';

  const MODES = ['block', 'software', 'allow'];

  // Sites where DRM video is the product, not an ad.
  const DEFAULT_SITES = {
    'netflix.com': 'allow',
    'spotify.com': 'allow',
    'disneyplus.com': 'allow',
    'hulu.com': 'allow',
    'max.com': 'allow',
    'primevideo.com': 'allow',
    'amazon.com': 'allow',
    'tv.apple.com': 'allow',
    'music.apple.com': 'allow',
    'paramountplus.com': 'allow',
    'peacocktv.com': 'allow',
    'crunchyroll.com': 'allow',
    'youtube.com': 'allow',
    'tidal.com': 'allow',
    'deezer.com': 'allow',
    'dazn.com': 'allow',
  };

  const DEFAULTS = {
    enabled: true,
    defaultMode: 'block',
    sites: DEFAULT_SITES,
    paused: [],
    customFilters: '',
    cookies: true,
    cleanLinks: true,
    autoUpdate: true,
  };

  function normalizeHost(host) {
    return String(host || '').trim().toLowerCase().replace(/\.$/, '');
  }

  /** example.co.uk -> [example.co.uk, co.uk, uk] */
  function hostChain(host) {
    const h = normalizeHost(host);
    if (!h) return [];
    const parts = h.split('.');
    const out = [];
    for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join('.'));
    return out;
  }

  function withDefaults(stored) {
    const s = Object.assign({}, DEFAULTS, stored || {});
    if (!MODES.includes(s.defaultMode)) s.defaultMode = 'block';
    if (!s.sites || typeof s.sites !== 'object') s.sites = {};
    if (!Array.isArray(s.paused)) s.paused = [];
    return s;
  }

  /** The site key that currently decides `host`, or null if the default applies. */
  function matchingSiteKey(host, settings) {
    for (const h of hostChain(host)) if (settings.sites[h]) return h;
    return null;
  }

  function resolveMode(host, settings) {
    if (!settings.enabled) return 'allow';
    const key = matchingSiteKey(host, settings);
    return key ? settings.sites[key] : settings.defaultMode;
  }

  /** Key to store a new per-site choice under. */
  function siteKeyFor(host, settings) {
    return matchingSiteKey(host, settings) || normalizeHost(host).replace(/^www\./, '');
  }

  function pausedKey(host, settings) {
    const chain = hostChain(host);
    return settings.paused.find((p) => chain.includes(p)) || null;
  }

  function isPaused(host, settings) {
    return !settings.enabled || pausedKey(host, settings) !== null;
  }

  function isValidHost(host) {
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host);
  }

  const api = {
    MODES, DEFAULTS, DEFAULT_SITES, normalizeHost, hostChain, withDefaults,
    matchingSiteKey, resolveMode, siteKeyFor, pausedKey, isPaused, isValidHost,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushSites = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
