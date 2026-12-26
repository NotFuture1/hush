/*
 * hush proxy — the service worker's half: keeps the server list, points Chrome at the chosen
 * server, answers its login, and checks that it works.
 *
 * Logins and the Webshare key stay in this extension's IndexedDB. Content scripts can read
 * chrome.storage.local, so only non-secret choices go there (the `proxy` key).
 */
(() => {
  'use strict';

  const PX = self.HushProxy;
  const API_URL = `https://${PX.API_HOST}/api/v2/proxy/list/`;
  const CHECK_URL = `https://${PX.CHECK_HOST}/`;
  const PROBE_URL = `http://${PX.CHECK_HOST}/`;
  const PAGE_SIZE = 100;
  const CHECK_TIMEOUT = 12000;
  const PROBE_TIMEOUT = 6000;
  const PROBE_MAX = 60;
  const PROBE_PARALLEL = 6;
  const RECHECK_GAP = 30000;
  const REFRESH_GAP = 60000;

  // ---------- account (IndexedDB) ----------

  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('hush', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).catch((e) => {
        dbPromise = null;
        throw e;
      });
    }
    return dbPromise;
  }

  async function kv(mode, run) {
    const tx = (await db()).transaction('kv', mode);
    const req = run(tx.objectStore('kv'));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }

  // { source: 'key' | 'list', key, servers, updated }
  let accountPromise = null;
  function getAccount() {
    if (!accountPromise) {
      accountPromise = kv('readonly', (s) => s.get('account')).then((a) => a || null).catch((e) => {
        accountPromise = null;
        throw e;
      });
    }
    return accountPromise;
  }

  async function setAccount(account) {
    await kv('readwrite', (s) => (account ? s.put(account, 'account') : s.delete('account')));
    accountPromise = Promise.resolve(account);
  }

  // ---------- choices and status ----------

  async function getState() {
    return PX.withDefaults((await chrome.storage.local.get('proxy')).proxy);
  }

  async function setState(patch) {
    const next = PX.withDefaults(Object.assign(await getState(), patch));
    await chrome.storage.local.set({ proxy: next });
    return next;
  }

  async function getStatus() {
    return (await chrome.storage.session.get('proxyStatus')).proxyStatus || { state: 'idle' };
  }

  const setStatus = (status) => chrome.storage.session.set({ proxyStatus: Object.assign({ at: Date.now() }, status) });

  // Changes to choices and Chrome's proxy setting happen one at a time.
  let chain = Promise.resolve();
  function serial(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  // ---------- Chrome's proxy setting ----------

  let probes = null; // servers being speed tested, each routed by its own address
  async function applyProxy() {
    const state = await getState();
    const account = await getAccount();
    const server = state.on && account ? PX.pick(account.servers, state.id) : null;
    if (server || probes) {
      await chrome.proxy.settings.set({
        scope: 'regular',
        value: { mode: 'pac_script', pacScript: { data: PX.buildPac(state, server, probes), mandatory: true } },
      });
    } else {
      await chrome.proxy.settings.clear({ scope: 'regular' });
    }
    const webrtc = chrome.privacy.network.webRTCIPHandlingPolicy;
    if (server && state.webrtc) await webrtc.set({ scope: 'regular', value: 'disable_non_proxied_udp' });
    else await webrtc.clear({ scope: 'regular' });
    return server;
  }

  /** True when another extension or a policy owns the proxy setting, so ours has no effect. */
  async function blockedByOther() {
    const { levelOfControl } = await chrome.proxy.settings.get({ incognito: false });
    return levelOfControl === 'controlled_by_other_extensions' || levelOfControl === 'not_controllable';
  }

  // ---------- proxy login ----------

  const challenged = new Set();
  async function login(details) {
    if (!details.isProxy) return {};
    const account = await getAccount();
    const { host, port } = details.challenger;
    const server = account && account.servers.find((s) => s.host === host && s.port === port);
    if (!server) return {}; // someone else's proxy: let Chrome ask
    // Asked twice for the same request means the login was refused. Stop, or it would loop.
    if (challenged.has(details.requestId) || !server.username) return { cancel: true };
    if (challenged.size > 1000) challenged.clear();
    challenged.add(details.requestId);
    return { authCredentials: { username: server.username, password: server.password } };
  }

  chrome.webRequest.onAuthRequired.addListener((details, done) => {
    login(details).then(done, () => done({ cancel: true }));
  }, { urls: ['<all_urls>'] }, ['asyncBlocking']);

  // ---------- checking ----------

  async function fetchIp(url, timeout) {
    const res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(timeout) });
    if (res.status === 407) throw new Error('login');
    const ip = (await res.text()).trim();
    if (!res.ok || !/^[0-9a-f.:]{3,45}$/i.test(ip)) throw new Error('answer');
    return ip;
  }

  /** The first request pays for connecting and logging in; the second is the real delay. */
  async function measure(url, timeout) {
    await fetchIp(url, timeout);
    const start = performance.now();
    const ip = await fetchIp(url, timeout);
    return { ip, ms: Math.max(1, Math.round(performance.now() - start)) };
  }

  let checkRun = 0;
  async function check(retry = true) {
    const run = ++checkRun;
    const state = await getState();
    if (!state.on) return setStatus({ state: 'idle' });
    if (await blockedByOther()) return setStatus({ state: 'error', error: 'other' });
    await setStatus({ state: 'checking' });
    let result;
    try {
      result = Object.assign({ state: 'ok' }, await measure(CHECK_URL, CHECK_TIMEOUT));
    } catch (_) {
      result = { state: 'error', error: 'unreachable' };
    }
    if (run !== checkRun) return undefined; // a newer check took over
    // Webshare swaps servers out now and then, so a dead one may just mean an old list.
    if (result.state === 'error' && retry) {
      const account = await getAccount();
      if (account && account.source === 'key' && Date.now() - account.updated > REFRESH_GAP) {
        const refreshed = await refresh().then(() => true, () => false);
        if (run !== checkRun) return undefined;
        if (refreshed) return check(false);
      }
    }
    return setStatus(result);
  }

  chrome.proxy.onProxyError.addListener(async () => {
    // One blocked website also raises this, so ask the server itself before calling it down.
    const status = await getStatus();
    if (status.state !== 'checking' && Date.now() - (status.at || 0) > RECHECK_GAP) check();
  });

  let testing = null;
  function findFastest() {
    if (!testing) testing = runTest().finally(() => { testing = null; });
    return testing;
  }

  async function runTest() {
    const account = await getAccount();
    if (!account) throw new Error('Add your Webshare servers first.');
    if (await blockedByOther()) throw new Error('Another extension controls the proxy.');
    const servers = PX.sample(account.servers, PROBE_MAX);
    const speeds = {};
    let done = 0;
    const progress = () => chrome.storage.session.set({ proxyTest: { done, total: servers.length, speeds } });
    await progress();
    probes = servers;
    try {
      await serial(applyProxy);
      const queue = servers.map((server, i) => ({ server, i }));
      await Promise.all(Array.from({ length: PROBE_PARALLEL }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          try {
            speeds[job.server.id] = (await measure(`${PROBE_URL}?hush=${job.i}&t=${Date.now()}`, PROBE_TIMEOUT)).ms;
          } catch (_) {
            speeds[job.server.id] = null;
          }
          done++;
          await progress();
        }
      }));
    } finally {
      probes = null;
      await serial(applyProxy);
    }
    const best = servers.filter((s) => speeds[s.id]).sort((a, b) => speeds[a.id] - speeds[b.id])[0];
    if (!best) throw new Error('None of the servers answered.');
    await change({ id: best.id });
  }

  // ---------- server list ----------

  async function apiPage(key, mode, page) {
    let res;
    try {
      res = await fetch(`${API_URL}?mode=${mode}&page=${page}&page_size=${PAGE_SIZE}`, {
        headers: { Authorization: `Token ${key}` },
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(CHECK_TIMEOUT),
      });
    } catch (_) {
      throw new Error("Couldn't reach Webshare. Check your connection and try again.");
    }
    if (res.status === 401 || res.status === 403) throw new Error("Webshare didn't accept that key.");
    if (res.status === 429) throw new Error('Webshare is limiting requests. Try again in a minute.');
    if (res.status === 400) return { results: [] }; // this plan doesn't offer that mode
    if (!res.ok) throw new Error(`Webshare answered with an error (${res.status}). Try again later.`);
    return res.json();
  }

  async function fetchServers(key) {
    // Residential plans only have the rotating endpoint, "backbone".
    for (const mode of ['direct', 'backbone']) {
      const rows = [];
      for (let page = 1; rows.length < PX.MAX_SERVERS; page++) {
        const { results = [], next } = await apiPage(key, mode, page);
        rows.push(...results);
        if (!next || !results.length) break;
      }
      const servers = PX.fromApi(rows);
      if (servers.length) return servers;
    }
    throw new Error('That Webshare account has no proxies yet.');
  }

  /** Swap in a new list, keeping the chosen server or the nearest thing to it. */
  async function useServers(account) {
    await serial(async () => {
      const old = await getAccount();
      const { id } = await getState();
      const previous = old && old.servers.find((s) => s.id === id);
      await setAccount(Object.assign({ updated: Date.now() }, account));
      await setState({ id: PX.pick(account.servers, id, previous && previous.country).id });
      await chrome.storage.session.remove('proxyTest');
      await applyProxy();
    });
  }

  async function refresh() {
    const account = await getAccount();
    if (!account || account.source !== 'key') throw new Error('There is no Webshare key to refresh from.');
    await useServers({ source: 'key', key: account.key, servers: await fetchServers(account.key) });
  }

  /** Change choices, apply them, then check the server in the background. */
  async function change(patch) {
    await serial(async () => {
      if (patch.on && !(await getAccount())) throw new Error('Add your Webshare servers first.');
      await setState(patch);
      await applyProxy();
    });
    if ('on' in patch || 'id' in patch) check();
  }

  // ---------- messages from the popup and settings page ----------

  async function snapshot() {
    const account = await getAccount();
    const { proxyTest = null } = await chrome.storage.session.get('proxyTest');
    return {
      state: await getState(),
      status: await getStatus(),
      test: proxyTest,
      testing: !!testing,
      incognito: await chrome.extension.isAllowedIncognitoAccess(),
      account: account && {
        source: account.source,
        updated: account.updated,
        servers: account.servers.map(PX.publicServer),
      },
    };
  }

  const ACTIONS = {
    get: async () => {},
    change: (msg) => change(msg.patch),
    check: () => check(),
    fastest: () => findFastest(),
    refresh: async () => {
      await refresh();
      check();
    },
    key: async ({ key }) => {
      const clean = String(key || '').trim();
      if (!/^[\x21-\x7e]{8,200}$/.test(clean)) throw new Error("That doesn't look like a Webshare key.");
      await useServers({ source: 'key', key: clean, servers: await fetchServers(clean) });
      check();
    },
    list: async ({ text }) => {
      const { servers } = PX.parseList(text);
      if (!servers.length) throw new Error('No proxies found. Use one per line, like 203.0.113.5:8080:user:password.');
      await useServers({ source: 'list', servers });
      check();
    },
    remove: () => serial(async () => {
      checkRun++;
      await setState({ on: false, id: null });
      await setAccount(null);
      await applyProxy();
      await chrome.storage.session.remove(['proxyStatus', 'proxyTest']);
    }),
  };

  async function onMessage(msg) {
    let error = null;
    try {
      if (!Object.hasOwn(ACTIONS, msg.action)) throw new Error('Unknown action.');
      await ACTIONS[msg.action](msg);
    } catch (e) {
      error = e.message;
    }
    return Object.assign(await snapshot(), { error });
  }

  /** Browser start or extension update: put the setting back, then log in before pages need it. */
  async function start() {
    await serial(applyProxy);
    await check();
  }

  self.HushProxyWorker = { onMessage, start };
})();
