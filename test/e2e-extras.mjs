// End-to-end for cookie banners, clean links, click to hide and list updates, with a local
// stand-in for every site involved (including the list servers).
import { chromium } from 'playwright';
import https from 'node:https';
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
const tmp = await mkdtemp(path.join(os.tmpdir(), 'hush-extras-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test',
  '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem')], { stdio: 'ignore' });
const tls = { key: await readFile(path.join(tmp, 'k.pem')), cert: await readFile(path.join(tmp, 'c.pem')) };

const cookieClass = /^\.([a-zA-Z][\w-]*)\{/m.exec(await readFile(path.join(EXT, 'cosmetic', 'cookies.css'), 'utf8'))[1];

let broken = false;
const fakeList = (name) => {
  if (broken) return '[Adblock Plus 2.0]\n||only.one.test^\n';
  const lines = ['[Adblock Plus 2.0]', '! Version: 999'];
  for (let i = 0; i < 6000; i++) lines.push(`-fake-${name}-${i}.`);
  for (let i = 0; i < 26000; i++) lines.push(`||d${i}.${name}.test^`);
  lines.push('##.fresh-ad', 'news.test##.fresh-local');
  return lines.join('\n');
};
const seen = [];
const server = https.createServer(tls, (req, res) => {
  const host = req.headers.host.split(':')[0];
  if (host === 'easylist.to' || host === 'secure.fanboy.co.nz') {
    res.end(fakeList(path.basename(req.url, '.txt')));
    return;
  }
  seen.push(host + req.url);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>t</title>
    <div class="${cookieClass}" id="cookie">We use cookies</div>
    <div class="fresh-ad" id="fresh">new ad</div><div class="fresh-local" id="local">local</div>
    <main><div class="promo box" style="padding:20px"><p id="inner">Buy now</p></div><div class="box">keep</div></main>
    <a href="/clicked" id="link">link</a>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const at = `127.0.0.1:${server.address().port}`;

const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--ignore-certificate-errors',
    `--host-resolver-rules=MAP easylist.to ${at}, MAP secure.fanboy.co.nz ${at}, MAP news.test ${at}`],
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
  const set = (patch) => inSw(async (p) => {
    await chrome.storage.local.set(p);
    await applyNow(); // eslint-disable-line no-undef
  }, patch);
  await inSw(async () => {
    for (let i = 0; i < 50 && !(await chrome.storage.local.get('sites')).sites; i++) await new Promise((r) => setTimeout(r, 100));
    await applyNow(); // eslint-disable-line no-undef
  });

  const page = await context.newPage();
  const open = async (url = 'https://news.test/') => {
    await page.goto(url);
    await page.waitForTimeout(250);
  };
  const shown = (sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).display !== 'none', sel);

  console.log('cookie banners');
  await open();
  await check('a listed cookie banner is hidden', async () => assert.equal(await shown('#cookie'), false));
  await check('the switch brings it back', async () => {
    await set({ cookies: false });
    await open();
    assert.equal(await shown('#cookie'), true);
    assert.ok(!(await inSw(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('cookies'));
    await set({ cookies: true });
  });

  console.log('clean links');
  await check('tracking tags are removed before the page loads, the rest stays', async () => {
    seen.length = 0;
    await open('https://news.test/a?id=7&utm_source=x&fbclid=abc&q=1#top');
    assert.equal(page.url(), 'https://news.test/a?id=7&q=1#top');
    assert.deepEqual(seen.filter((s) => s.startsWith('news.test/a')), ['news.test/a?id=7&q=1']);
  });
  await check('an address that only looks tagged loads without a redirect loop', async () => {
    await open('https://news.test/utm_guide/gclid=1');
    assert.equal(page.url(), 'https://news.test/utm_guide/gclid=1');
  });
  await check('paused sites and the switch leave addresses alone', async () => {
    await set({ paused: ['news.test'] });
    await open('https://news.test/a?fbclid=1');
    assert.equal(page.url(), 'https://news.test/a?fbclid=1');
    await set({ paused: [], cleanLinks: false });
    await open('https://news.test/a?fbclid=2');
    assert.equal(page.url(), 'https://news.test/a?fbclid=2');
    await set({ cleanLinks: true });
  });

  console.log('click to hide');
  await open();
  const tabId = await inSw(async () => (await chrome.tabs.query({})).find((t) => t.url === 'https://news.test/').id);
  const startPicker = () => inSw((id) => chrome.scripting.executeScript({ target: { tabId: id }, files: ['src/picker.js'] }), tabId);
  const filters = () => inSw(async () => (await chrome.storage.local.get('customFilters')).customFilters);
  await check('the popup offers it', async () => {
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${tabId}`);
    await popup.waitForSelector('#pick:not([hidden])');
    await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-hide.png') });
    await popup.close();
    await page.bringToFront();
  });
  await check('clicking an element hides it without triggering the page', async () => {
    await startPicker();
    assert.equal(await page.locator('#hush-picker .undo').isVisible(), false);
    await page.hover('#link');
    await page.screenshot({ path: path.join(ARTIFACTS, 'picker.png') });
    await page.click('#link');
    await page.waitForTimeout(400);
    assert.equal(page.url(), 'https://news.test/');
    assert.equal(await shown('#link'), false);
    assert.equal(await filters(), 'news.test###link');
  });
  await check('undo brings it back and drops the filter', async () => {
    await page.locator('#hush-picker .undo').click();
    await page.waitForTimeout(400);
    assert.equal(await shown('#link'), true);
    assert.equal(await filters(), '');
  });
  await check('an element without an id is still picked precisely, and stays hidden after reload', async () => {
    await page.click('.promo', { position: { x: 6, y: 6 } });
    await page.waitForTimeout(400);
    await page.click('#inner', { force: true }).catch(() => {});
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#hush-picker').count(), 0);
    assert.match(await filters(), /^news\.test##/);
    await open();
    assert.equal(await shown('.promo'), false, await filters());
    assert.equal(await shown('main > .box:nth-of-type(2)'), true, await filters());
  });

  console.log('list updates');
  const opts = await context.newPage();
  await opts.setViewportSize({ width: 900, height: 900 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForSelector('#lists tr:nth-child(4)');
  const dnr = () => inSw(async () => ({
    static: await chrome.declarativeNetRequest.getEnabledRulesets(),
    listRules: (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 1000000).length,
  }));
  const blocked = (url) => inSw(async (u) => (await chrome.declarativeNetRequest.testMatchOutcome({ url: u, type: 'script', initiator: 'https://news.test' })).matchedRules.length > 0, url);
  const update = async () => {
    await opts.click('#updateNow');
    await opts.waitForFunction(() => !document.getElementById('updateNow').disabled, null, { timeout: 60000 });
  };
  await check('starts on the bundled lists', async () => {
    assert.match(await opts.textContent('#built'), /came with hush/);
    assert.equal((await dnr()).listRules, 0);
  });
  await check('"Update now" swaps in the downloaded lists', async () => {
    await update();
    assert.match(await opts.textContent('#built'), /^Downloaded /);
    const d = await dnr();
    assert.deepEqual(d.static, []);
    assert.ok(d.listRules > 12000, String(d.listRules));
    assert.equal(await blocked('https://x.test/a-fake-easylist-5.js'), true);
  });
  await check('new element-hiding rules apply to pages', async () => {
    await open();
    assert.equal(await shown('#fresh'), false);
    assert.equal(await shown('#local'), false);
    assert.equal(await shown('#cookie'), false);
  });
  await check('cookie switch and off switch cover downloaded rules', async () => {
    const all = (await dnr()).listRules;
    await set({ cookies: false });
    assert.ok((await dnr()).listRules < all);
    await set({ cookies: true, enabled: false });
    assert.deepEqual(await dnr(), { static: [], listRules: 0 });
    await set({ enabled: true });
    assert.equal((await dnr()).listRules, all);
  });
  await check('a broken download keeps the working lists and says so', async () => {
    const before = await dnr();
    broken = true;
    await update();
    assert.match(await opts.textContent('#listStatus'), /Last update failed/);
    assert.deepEqual(await dnr(), before);
  });
  await opts.screenshot({ path: path.join(ARTIFACTS, 'options-extras.png'), fullPage: true });
} finally {
  await context.close();
  server.close();
  await rm(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : '\nall extras checks passed');
process.exit(failures ? 1 : 0);
