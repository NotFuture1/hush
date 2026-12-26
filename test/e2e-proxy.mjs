// End-to-end for the proxy: two local HTTP proxies that demand a login, plus a stand-in for
// Webshare's API and IP check. No real proxy or account is touched.
import { chromium } from 'playwright';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = process.env.HUSH_EXT_DIR ? path.resolve(process.env.HUSH_EXT_DIR) : ROOT;
const ARTIFACTS = path.join(ROOT, 'test', 'artifacts');
await mkdir(ARTIFACTS, { recursive: true });
const tmp = await mkdtemp(path.join(os.tmpdir(), 'hush-proxy-'));

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=webshare.io',
  '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem')], { stdio: 'ignore' });
const tls = { key: await readFile(path.join(tmp, 'k.pem')), cert: await readFile(path.join(tmp, 'c.pem')) };
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const closers = [];

/** A proxy that answers every site itself, with its own name and exit address. */
async function makeProxy({ name, ip, user, pass, delay = 0 }) {
  const p = { name, seen: [], refused: 0, sockets: new Set() };
  const want = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const secure = https.createServer(tls, (req, res) => setTimeout(() => res.end(ip), delay));
  const securePort = await listen(secure);
  const deny = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
  const server = http.createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== want) {
      p.refused++;
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"', 'content-length': 0 }).end();
      return;
    }
    p.seen.push(req.url);
    setTimeout(() => {
      if (req.url.startsWith('http://ipv4.webshare.io/')) res.end(ip);
      else res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${name}</title>via ${name}`);
    }, delay);
  });
  server.on('connect', (req, socket) => {
    socket.on('error', () => {});
    if (req.headers['proxy-authorization'] !== want) {
      p.refused++;
      socket.end(deny); // Node stops parsing this socket after CONNECT, so the retry needs a new one
      return;
    }
    p.seen.push(req.url);
    const up = net.connect(securePort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
  });
  server.on('connection', (s) => {
    p.sockets.add(s);
    s.on('close', () => p.sockets.delete(s));
  });
  p.port = await listen(server);
  p.stop = () => {
    server.close();
    for (const s of p.sockets) s.destroy();
  };
  closers.push(p.stop, () => secure.close());
  return p;
}

const slow = await makeProxy({ name: 'slow', ip: '198.51.100.1', user: 'u1', pass: 'p1', delay: 150 });
const fast = await makeProxy({ name: 'fast', ip: '198.51.100.2', user: 'u2', pass: 'p2' });

const KEY = 'test-key-0123456789';
const row = (id, p, user, pass, country_code, city_name) =>
  ({ id, username: user, password: pass, proxy_address: '127.0.0.1', port: p.port, valid: true, country_code, city_name });
let apiRows = [row('d-1', slow, 'u1', 'p1', 'US', 'Dallas'), row('d-2', fast, 'u2', 'p2', 'DE', 'Frankfurt')];
const apiCalls = [];
const apiServer = https.createServer(tls, (req, res) => {
  apiCalls.push(req.url);
  const ok = req.headers.authorization === `Token ${KEY}`;
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { count: apiRows.length, next: null, results: apiRows } : { detail: 'Invalid token.' }));
});
const apiPort = await listen(apiServer);
closers.push(() => apiServer.close());

const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--ignore-certificate-errors',
    `--host-resolver-rules=MAP proxy.webshare.io 127.0.0.1:${apiPort}, MAP *.test ~NOTFOUND`],
});

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('  ok  ', name);
  } catch (e) {
    failures++;
    console.log('  FAIL', name, '\n       ', e.message.split('\n').join('\n        '));
  }
}

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  const inSw = (fn, arg) => sw.evaluate(fn, arg);
  const status = () => inSw(async () => (await chrome.storage.session.get('proxyStatus')).proxyStatus);
  const settled = async () => {
    for (let i = 0; i < 150; i++) {
      const s = await status();
      if (s && s.state !== 'checking') return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('check never finished: ' + JSON.stringify(await status()));
  };
  const setting = () => inSw(async () => (await chrome.proxy.settings.get({})).value.mode);
  // A new tab each time: Chrome's error page would interrupt the next navigation.
  const visit = async (url) => {
    const page = await context.newPage();
    try {
      await page.goto(url, { timeout: 8000 });
      return await page.textContent('body');
    } catch (e) {
      return /net::(\S+)/.exec(e.message)?.[1] || e.message;
    } finally {
      await page.close();
    }
  };

  const opts = await context.newPage();
  await opts.setViewportSize({ width: 900, height: 900 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html#proxy`);
  const send = (action, extra) => opts.evaluate((m) => chrome.runtime.sendMessage(m), { type: 'proxy', action, ...extra });
  const change = async (patch) => {
    const out = await send('change', { patch });
    assert.equal(out.error, null);
    await new Promise((r) => setTimeout(r, 100));
    return out;
  };

  console.log('setup');
  await check('a fresh install leaves Chrome\'s proxy setting alone', async () => {
    assert.equal(await setting(), 'system');
    assert.equal(await opts.isVisible('#proxySetup'), true);
    await opts.locator('#proxy').screenshot({ path: path.join(ARTIFACTS, 'proxy-setup.png') });
  });
  await check('a wrong Webshare key says so', async () => {
    await opts.fill('#proxyKey', 'wrong-key-000');
    await opts.click('#proxyConnect');
    await opts.waitForSelector('#proxyError:not([hidden])');
    assert.equal(await opts.textContent('#proxyError'), "Webshare didn't accept that key.");
  });
  await check('the right key loads the servers', async () => {
    await opts.fill('#proxyKey', KEY);
    await opts.click('#proxyConnect');
    await opts.waitForSelector('#proxyReady:not([hidden])');
    assert.equal(await opts.textContent('#proxyCount'), '2 servers in 2 countries');
    assert.equal(await opts.inputValue('#proxyKey'), '');
    await opts.waitForTimeout(200);
    assert.equal(await opts.isVisible('#proxyError'), false);
    assert.equal(await setting(), 'system');
  });
  await check('the key and logins are out of reach of content scripts and the UI', async () => {
    const stored = JSON.stringify(await inSw(async () => [await chrome.storage.local.get(null), await chrome.storage.session.get(null)]));
    const shown = JSON.stringify(await send('get'));
    for (const text of [stored, shown]) for (const secret of [KEY, '"u1"', '"p1"', 'password']) assert.ok(!text.includes(secret), secret);
  });

  console.log('browsing');
  await check('turning it on logs in and reports the exit address', async () => {
    await opts.click('#proxyOn + span');
    await opts.waitForTimeout(200);
    const s = await settled();
    assert.equal(s.state, 'ok', JSON.stringify(s));
    assert.equal(s.ip, '198.51.100.1');
    assert.match(await opts.textContent('#proxyStatus'), /^Sites see 198\.51\.100\.1 · \d+ ms$/);
  });
  await check('pages go through the chosen server', async () => assert.equal(await visit('http://news.test/'), 'via slow'));
  await check('https goes through it too', async () => {
    await visit('https://secure.test/');
    assert.ok(slow.seen.includes('secure.test:443'), slow.seen.join());
  });
  await check('WebRTC may not go around the proxy', async () => {
    const get = () => inSw(async () => (await chrome.privacy.network.webRTCIPHandlingPolicy.get({})).value);
    assert.equal(await get(), 'disable_non_proxied_udp');
    await change({ webrtc: false });
    assert.equal(await get(), 'default');
    await change({ webrtc: true });
  });
  await check('switching servers switches where pages go', async () => {
    await change({ id: 'd-2' });
    assert.equal((await settled()).ip, '198.51.100.2');
    assert.equal(await visit('http://news.test/'), 'via fast');
  });
  await check('an excepted site and its subdomains skip the proxy', async () => {
    await change({ except: ['bank.test'] });
    assert.equal(await visit('http://www.bank.test/'), 'ERR_NAME_NOT_RESOLVED');
    assert.equal(await visit('http://news.test/'), 'via fast');
  });
  await check('"only these sites" proxies nothing else', async () => {
    await change({ scope: 'only', only: ['shop.test'] });
    assert.equal(await visit('http://shop.test/'), 'via fast');
    assert.equal(await visit('http://news.test/'), 'ERR_NAME_NOT_RESOLVED');
    await change({ scope: 'all', except: [] });
  });
  await check('turning hush off keeps the proxy on', async () => {
    await inSw(async () => {
      await chrome.storage.local.set({ enabled: false });
      await applyNow(); // eslint-disable-line no-undef
    });
    assert.equal(await visit('http://news.test/'), 'via fast');
    await inSw(() => chrome.storage.local.set({ enabled: true }));
  });

  console.log('speed test');
  await check('find fastest measures every server and picks the quickest', async () => {
    await change({ id: 'd-1' });
    await settled();
    const out = await send('fastest');
    assert.equal(out.error, null);
    assert.equal(out.state.id, 'd-2');
    assert.ok(out.test.speeds['d-1'] >= 150 && out.test.speeds['d-2'] < 100, JSON.stringify(out.test));
    await settled();
  });
  await check('it also works with the proxy off, and leaves it off', async () => {
    await change({ on: false, id: 'd-1' });
    const out = await send('fastest');
    assert.equal(out.state.id, 'd-2');
    assert.equal(out.state.on, false);
    assert.equal(await setting(), 'system');
    await change({ on: true });
    await settled();
  });

  console.log('ui');
  const page = await context.newPage();
  await page.goto('http://news.test/');
  const tabId = await inSw(async () => (await chrome.tabs.query({})).find((t) => t.url === 'http://news.test/').id);
  for (const scheme of ['light', 'dark']) {
    const popup = await context.newPage();
    await popup.emulateMedia({ colorScheme: scheme });
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${tabId}`);
    await popup.waitForSelector('#proxyBody:not([hidden])');
    await popup.waitForTimeout(300);
    await check(`popup shows the server and fits Chrome's 600px limit (${scheme})`, async () => {
      assert.match(await popup.textContent('#proxyStatus'), /^Sites see 198\.51\.100\.2/);
      assert.equal(await popup.inputValue('#proxyServer'), 'd-2');
      const h = await popup.evaluate(() => document.body.scrollHeight);
      assert.ok(h <= 600, `${h}px tall`);
      await popup.setViewportSize({ width: 320, height: h });
    });
    await popup.screenshot({ path: path.join(ARTIFACTS, `popup-proxy-${scheme}.png`) });
    if (scheme === 'light') {
      await check('the popup can take this site off the proxy', async () => {
        await popup.click('#proxySite + span');
        await popup.waitForTimeout(250);
        assert.deepEqual((await send('get')).state.except, ['news.test']);
        assert.equal(await popup.isVisible('#reload'), true);
        await popup.click('#proxySite + span');
        await popup.waitForTimeout(250);
        assert.deepEqual((await send('get')).state.except, []);
        assert.equal(await popup.isVisible('#reload'), false);
      });
    }
    await popup.close();
    await opts.emulateMedia({ colorScheme: scheme });
    await opts.waitForTimeout(300);
    await opts.locator('#proxy').screenshot({ path: path.join(ARTIFACTS, `proxy-ready-${scheme}.png`) });
  }
  await check('the settings page adds and removes an exception', async () => {
    await opts.fill('#proxyHost', 'https://www.Bank.test/login');
    await opts.press('#proxyHost', 'Enter');
    await opts.waitForSelector('#proxySites li');
    assert.deepEqual((await send('get')).state.except, ['bank.test']);
    await opts.click('#proxySites .remove');
    await opts.waitForSelector('#proxySitesEmpty:not([hidden])');
  });

  console.log('failures');
  await check('a dead server stops pages instead of showing the real address', async () => {
    fast.stop();
    assert.equal(await visit('http://news.test/'), 'ERR_PROXY_CONNECTION_FAILED');
    await send('check');
    assert.equal((await settled()).error, 'unreachable');
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${tabId}`);
    await popup.waitForSelector('#proxyStatus.error');
    // The tallest it gets: an error, the reload button and a full log.
    await inSw(() => chrome.storage.session.set({
      log: Array.from({ length: 12 }, () => ({ t: Date.now(), tabId: 1, topHost: 'news.test', frame: 'https://ads.test/', keySystem: 'com.widevine.alpha', action: 'blocked' })),
    }));
    await popup.click('.seg button[data-mode="software"]');
    await popup.waitForTimeout(300);
    assert.equal(await popup.isVisible('#reload'), true);
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-proxy-error.png') });
    assert.ok(await popup.evaluate(() => document.documentElement.scrollHeight) <= 600, 'taller than 600px');
    assert.equal(await popup.evaluate(() => {
      const box = document.querySelector('footer').getBoundingClientRect();
      return box.bottom <= 600 && document.querySelector('.log').getBoundingClientRect().bottom <= box.top + 1;
    }), true);
    await popup.close();
  });
  await check('refresh still works then, and replaces a server that is gone', async () => {
    apiRows = apiRows.slice(0, 1);
    const out = await send('refresh');
    assert.equal(out.error, null);
    assert.equal(out.state.id, 'd-1');
    assert.equal((await settled()).ip, '198.51.100.1');
    assert.equal(await visit('http://news.test/'), 'via slow');
  });
  await check('remove clears everything and gives Chrome its setting back', async () => {
    const out = await send('remove');
    assert.equal(out.account, null);
    assert.equal(await setting(), 'system');
    assert.equal(await visit('http://news.test/'), 'ERR_NAME_NOT_RESOLVED');
  });
  await check('a pasted list with a wrong password fails once, without looping', async () => {
    const other = await makeProxy({ name: 'other', ip: '198.51.100.3', user: 'u3', pass: 'p3' });
    await send('list', { text: `127.0.0.1:${other.port}:u3:nope` });
    await change({ on: true });
    assert.equal((await settled()).error, 'unreachable');
    assert.ok(other.refused > 0 && other.refused < 12, `${other.refused} attempts`);
    await send('list', { text: `127.0.0.1:${other.port}:u3:p3` });
    assert.equal((await settled()).ip, '198.51.100.3');
    assert.equal(await visit('http://news.test/'), 'via other');
  });
} finally {
  await context.close();
  for (const close of closers) close();
  await rm(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : '\nall proxy checks passed');
process.exit(failures ? 1 : 0);
