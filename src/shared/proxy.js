/*
 * hush — proxy settings, server list parsing and the PAC script that routes Chrome.
 * No chrome.* calls and no secrets in anything it returns to the UI
 * (classic script, also loads in Node).
 */
(function (root) {
  'use strict';

  const BACKBONE_HOST = 'p.webshare.io';
  // Webshare's rotating endpoint takes any of these ports. Chrome remembers proxy logins per
  // host:port, so every login needs a port of its own.
  const BACKBONE_PORT_MIN = 9999;
  const BACKBONE_PORT_MAX = 19999;
  const API_HOST = 'proxy.webshare.io';
  const CHECK_HOST = 'ipv4.webshare.io';
  const MAX_SERVERS = 1000;

  // `scope`: "all" proxies everything but `except`; "only" proxies nothing but `only`.
  const DEFAULTS = { on: false, id: null, scope: 'all', except: [], only: [], webrtc: true };

  const HOST_RE = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
  const isHost = (h) => typeof h === 'string' && HOST_RE.test(h);
  const isPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;
  const hostList = (v) => (Array.isArray(v) ? [...new Set(v.filter(isHost))] : []);

  function withDefaults(stored) {
    const s = Object.assign({}, DEFAULTS, stored || {});
    return {
      on: s.on === true,
      id: typeof s.id === 'string' ? s.id : null,
      scope: s.scope === 'only' ? 'only' : 'all',
      except: hostList(s.except),
      only: hostList(s.only),
      webrtc: s.webrtc !== false,
    };
  }

  /** Unique host:port per server, with rotating-endpoint logins spread over their own ports. */
  function finish(servers) {
    const seen = new Set();
    const out = [];
    let port = BACKBONE_PORT_MIN;
    for (const s of servers) {
      if (out.length >= MAX_SERVERS) break;
      if (s.host === BACKBONE_HOST && port <= BACKBONE_PORT_MAX) s.port = port++;
      const at = `${s.host}:${s.port}`;
      if (seen.has(at)) continue;
      seen.add(at);
      out.push(Object.assign(s, { id: s.id || at }));
    }
    return out;
  }

  /** One line of a pasted list: host:port:user:pass, user:pass@host:port or host:port. */
  function parseLine(line) {
    const text = line.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
    let host, port, username = '', password = '';
    const at = text.lastIndexOf('@');
    if (at >= 0) {
      const login = text.slice(0, at);
      const colon = login.indexOf(':');
      username = colon < 0 ? login : login.slice(0, colon);
      password = colon < 0 ? '' : login.slice(colon + 1);
      [host, port] = text.slice(at + 1).split(':');
    } else {
      const parts = text.split(':');
      [host, port, username = ''] = parts;
      password = parts.slice(3).join(':');
    }
    host = String(host || '').toLowerCase();
    port = /^\d+$/.test(port || '') ? Number(port) : NaN;
    if (!isHost(host) || !isPort(port)) return null;
    return { host, port, username, password, country: '', city: '' };
  }

  function parseList(text) {
    const servers = [];
    let skipped = 0;
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const server = parseLine(line);
      if (server) servers.push(server);
      else skipped++;
    }
    return { servers: finish(servers), skipped };
  }

  /** Results of GET /api/v2/proxy/list/. Rotating plans have no proxy_address. */
  function fromApi(results) {
    const usable = (results || []).filter((r) => r && r.username);
    const valid = usable.filter((r) => r.valid !== false);
    return finish((valid.length ? valid : usable).map((r) => ({
      id: r.id ? String(r.id) : '',
      host: String(r.proxy_address || BACKBONE_HOST).toLowerCase(),
      port: Number(r.port),
      username: String(r.username),
      password: String(r.password || ''),
      country: /^[A-Z]{2}$/.test(r.country_code || '') ? r.country_code : '',
      city: String(r.city_name || ''),
    })).filter((s) => isHost(s.host) && isPort(s.port)));
  }

  /** What the popup and settings page may see. */
  function publicServer(s) {
    return { id: s.id, host: s.host, port: s.port, country: s.country, city: s.city };
  }

  /** The chosen server; if it's gone from the list, one in the same country, else the first. */
  function pick(servers, id, country) {
    return servers.find((s) => s.id === id)
      || (country && servers.find((s) => s.country === country))
      || servers[0] || null;
  }

  function listedKey(host, list) {
    const h = String(host || '').toLowerCase();
    return list.find((d) => h === d || h.endsWith('.' + d)) || null;
  }

  function usesProxy(host, state) {
    if (!state.on) return false;
    return state.scope === 'only' ? !!listedKey(host, state.only) : !listedKey(host, state.except);
  }

  /** The change that turns the proxy on or off for one site under the current scope. */
  function siteToggle(host, state, use) {
    const field = state.scope === 'only' ? 'only' : 'except';
    const add = (state.scope === 'only') === use;
    const rest = state[field].filter((d) => !listedKey(host, [d]));
    return { [field]: add ? rest.concat(host.replace(/^www\./, '')) : rest };
  }

  /* Runs inside Chrome's PAC sandbox, so it can only use what's passed in. */
  function route(url, host, cfg) {
    host = host.toLowerCase().replace(/\.$/, '');
    if (host === cfg.api) return 'DIRECT'; // the server list must load even when a server is dead
    if (host === cfg.check) {
      const probe = /[?&]hush=(\d+)/.exec(url);
      if (probe && cfg.probes[probe[1]]) return cfg.probes[probe[1]];
      return cfg.main || 'DIRECT';
    }
    if (!cfg.main) return 'DIRECT';
    // This computer and the local network aren't reachable through a proxy.
    if (host.indexOf(':') >= 0) {
      if (/^\[?(::1|fe[89ab]|f[cd])/.test(host)) return 'DIRECT';
    } else if (host.indexOf('.') < 0 || /\.(local|localhost)$/.test(host)
      || /^(127|10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))\.[\d.]+$/.test(host)) {
      return 'DIRECT';
    }
    let listed = false;
    for (let h = host; h && !listed; h = h.indexOf('.') < 0 ? '' : h.slice(h.indexOf('.') + 1)) {
      listed = Object.prototype.hasOwnProperty.call(cfg.hosts, h);
    }
    // Never "PROXY x; DIRECT": if the server dies, pages must fail instead of showing the real IP.
    return listed === cfg.only ? cfg.main : 'DIRECT';
  }

  /** `server` null routes only the speed probes. */
  function buildPac(state, server, probes) {
    const entry = (s) => {
      if (!isHost(s.host) || !isPort(s.port)) throw new Error('bad server address');
      return `PROXY ${s.host}:${s.port}`;
    };
    const cfg = {
      api: API_HOST,
      check: CHECK_HOST,
      main: server ? entry(server) : null,
      probes: (probes || []).map(entry),
      only: state.scope === 'only',
      hosts: Object.fromEntries(state[state.scope === 'only' ? 'only' : 'except'].map((h) => [h, 1])),
    };
    return `var cfg = ${JSON.stringify(cfg)};\n${route}\nfunction FindProxyForURL(url, host) { return route(url, host, cfg); }\n`;
  }

  /** Up to `max` servers spread evenly over the list. */
  function sample(servers, max) {
    if (servers.length <= max) return servers.slice();
    return Array.from({ length: max }, (_, i) => servers[Math.floor((i * servers.length) / max)]);
  }

  const api = {
    DEFAULTS, API_HOST, CHECK_HOST, MAX_SERVERS, withDefaults, parseList, fromApi, publicServer, pick,
    listedKey, usesProxy, siteToggle, buildPac, sample,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushProxy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
