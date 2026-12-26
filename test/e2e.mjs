// End-to-end: loads the unpacked extension into Chromium and checks every layer.
// Needs `npm run build` first. Screenshots land in test/artifacts/.
import { chromium } from 'playwright';
import http from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// HUSH_EXT_DIR points the test at an unpacked release zip instead of the source tree.
const EXT = process.env.HUSH_EXT_DIR ? path.resolve(process.env.HUSH_EXT_DIR) : ROOT;
const PAGES = path.join(ROOT, 'test', 'pages');
const ARTIFACTS = path.join(ROOT, 'test', 'artifacts');
await mkdir(ARTIFACTS, { recursive: true });

// ---- local server (localhost and 127.0.0.1 are two different sites) ----
const server = http.createServer(async (req, res) => {
  const file = path.join(PAGES, new URL(req.url, 'http://x').pathname);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, r));
const PORT = server.address().port;
const TOP = `http://localhost:${PORT}`;
const OTHER = `http://127.0.0.1:${PORT}`;

const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'hush-e2e-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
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
  const setSettings = async (patch) => {
    await inSw(async (p) => {
      await chrome.storage.local.set(p);
      await applyNow(); // eslint-disable-line no-undef
    }, patch);
  };
  // onInstalled seeds defaults and applies; wait for it.
  await inSw(async () => {
    for (let i = 0; i < 50; i++) {
      const s = await chrome.storage.local.get('sites');
      if (s.sites) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await applyNow(); // eslint-disable-line no-undef
  });
  const tabIdFor = (url) => inSw(async (u) => (await chrome.tabs.query({})).find((t) => (t.url || t.pendingUrl || "").startsWith(u))?.id, url);

  console.log('setup');
  await check('static rulesets enabled', async () => {
    const ids = await inSw(() => chrome.declarativeNetRequest.getEnabledRulesets());
    assert.deepEqual(ids.sort(), ['cookies', 'easylist', 'easyprivacy']);
  });
  await check('DRM header rule installed with allowlist exclusions', async () => {
    const rules = await inSw(() => chrome.declarativeNetRequest.getDynamicRules());
    const header = rules.find((r) => r.id === 1);
    assert.equal(header.action.type, 'modifyHeaders');
    assert.ok(header.condition.excludedRequestDomains.includes('netflix.com'));
  });
  await check('generic cosmetic stylesheet registered', async () => {
    const reg = await inSw(() => chrome.scripting.getRegisteredContentScripts());
    assert.equal(reg[0].id, 'hush-generic');
    assert.ok(reg[0].excludeMatches.length > 100);
  });

  console.log('network');
  await check('ad server script request is blocked', async () => {
    const out = await inSw(() => chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js', type: 'script', initiator: 'https://news.example',
    }));
    assert.ok(out.matchedRules.length > 0, JSON.stringify(out));
  });
  await check('tracker pixel request is blocked', async () => {
    const out = await inSw(() => chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://www.google-analytics.com/collect?v=1', type: 'ping', initiator: 'https://news.example',
    }));
    assert.ok(out.matchedRules.length > 0, JSON.stringify(out));
  });
  await check('ordinary request is not blocked', async () => {
    const out = await inSw(() => chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://news.example/article/today.html', type: 'sub_frame', initiator: 'https://news.example',
    }));
    assert.equal(out.matchedRules.length, 0, JSON.stringify(out));
  });

  console.log('DRM gate, default (block)');
  const page = await context.newPage();
  await page.goto(`${TOP}/drm.html?frame=${encodeURIComponent(OTHER + '/frame.html')}`);
  const frame = () => page.frames().find((f) => f.url().startsWith(OTHER));
  await page.waitForFunction(() => document.getElementById('ad').contentWindow);
  await page.waitForTimeout(300);

  await check('header policy disables encrypted-media in the page', async () => {
    assert.equal(await page.evaluate(() => drmPolicy()), false);
  });
  await check('top page DRM request is blocked', async () => {
    assert.equal(await page.evaluate(() => tryDrm('org.w3.clearkey')), 'NotSupportedError');
  });
  await check('cross-origin ad frame DRM request is blocked', async () => {
    assert.equal(await frame().evaluate(() => tryDrm('org.w3.clearkey')), 'NotSupportedError');
  });
  await check('blocks are logged and counted on the badge', async () => {
    await page.waitForTimeout(300);
    const tabId = await tabIdFor(TOP);
    const { log } = await inSw(() => chrome.storage.session.get('log'));
    assert.ok(log.length >= 2);
    assert.equal(log[0].action, 'blocked');
    assert.ok(log.some((e) => e.frame.includes('127.0.0.1') && e.topHost === 'localhost'), JSON.stringify(log));
    const badge = await inSw((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    assert.equal(badge, '2');
  });

  console.log('DRM gate, site set to allow');
  await setSettings({ sites: { localhost: 'allow' } });
  await page.reload();
  await page.waitForTimeout(300);
  await check('badge resets on navigation', async () => {
    const tabId = await tabIdFor(TOP);
    assert.equal(await inSw((id) => chrome.action.getBadgeText({ tabId: id }), tabId), '');
  });
  await check('header not applied on an allowed site', async () => {
    assert.equal(await page.evaluate(() => drmPolicy()), true);
  });
  await check('allowed site can use DRM', async () => {
    assert.equal(await page.evaluate(() => tryDrm('org.w3.clearkey')), 'ok:org.w3.clearkey');
  });
  await check('frames on an allowed site follow the site, not their own origin', async () => {
    assert.equal(await frame().evaluate(() => tryDrm('org.w3.clearkey')), 'ok:org.w3.clearkey');
  });

  console.log('DRM gate, software mode');
  await setSettings({ sites: { localhost: 'software' } });
  await page.reload();
  await page.waitForTimeout(300);
  await check('software mode still plays software DRM', async () => {
    assert.equal(await page.evaluate(() => tryDrm('org.w3.clearkey')), 'ok:org.w3.clearkey');
  });
  await check('software mode refuses hardware-only key systems', async () => {
    assert.equal(await page.evaluate(() => tryDrm('com.microsoft.playready.recommendation.3000')), 'NotSupportedError');
  });

  console.log('global off switch');
  await setSettings({ enabled: false, sites: {} });
  await page.reload();
  await page.waitForTimeout(300);
  await check('turning hush off allows DRM and disables lists', async () => {
    assert.equal(await page.evaluate(() => tryDrm('org.w3.clearkey')), 'ok:org.w3.clearkey');
    assert.deepEqual(await inSw(() => chrome.declarativeNetRequest.getEnabledRulesets()), []);
  });
  await setSettings({ enabled: true });

  console.log('cosmetic');
  const genericCss = await readFile(path.join(EXT, 'cosmetic', 'generic.css'), 'utf8');
  const genericClass = /^\.([a-zA-Z][\w-]*)\{/m.exec(genericCss)[1];
  await setSettings({ customFilters: 'localhost##.hush-custom\n||blocked.hush.test^\nnot a ## valid $$ filter$bogus' });
  const cpage = await context.newPage();
  await cpage.goto(`${TOP}/cosmetic.html`);
  await cpage.evaluate((c) => { document.getElementById('generic').className = c; }, genericClass);
  await cpage.waitForTimeout(300);
  const display = (id) => cpage.evaluate((i) => getComputedStyle(document.getElementById(i)).display, id);
  await check(`generic list selector .${genericClass} is hidden`, async () => assert.equal(await display('generic'), 'none'));
  await check('custom element-hiding filter is applied', async () => assert.equal(await display('custom'), 'none'));
  await check('normal content stays visible', async () => assert.equal(await display('control'), 'block'));
  await check('custom network filter becomes a block rule', async () => {
    const out = await inSw(() => chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://blocked.hush.test/x.js', type: 'script', initiator: 'https://news.example',
    }));
    assert.ok(out.matchedRules.some((r) => r.rulesetId === '_dynamic'), JSON.stringify(out));
  });

  console.log('pause ad blocking on a site');
  await setSettings({ paused: ['localhost'] });
  await cpage.reload();
  await cpage.evaluate((c) => { document.getElementById('generic').className = c; }, genericClass);
  await cpage.waitForTimeout(300);
  await check('paused site gets no cosmetic hiding', async () => {
    assert.equal(await display('generic'), 'block');
    assert.equal(await display('custom'), 'block');
  });
  await check('paused site still has the DRM gate', async () => {
    await page.reload();
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => tryDrm('org.w3.clearkey')), 'NotSupportedError');
  });
  await check('pause rule outranks list rules but not the DRM header', async () => {
    const rules = await inSw(() => chrome.declarativeNetRequest.getDynamicRules());
    const pause = rules.find((r) => r.id === 10);
    assert.deepEqual(pause.condition.requestDomains, ['localhost']);
    assert.ok(rules.find((r) => r.id === 1).priority > pause.priority);
    assert.equal(await page.evaluate(() => drmPolicy()), false);
  });

  console.log('ui');
  // Generate a few log entries from different frames for the popup.
  await setSettings({ paused: [], sites: { 'netflix.com': 'allow' } });
  await page.reload();
  await page.waitForTimeout(200);
  await page.evaluate(() => tryDrm('com.widevine.alpha', 'HW_SECURE_ALL'));
  await frame().evaluate(() => tryDrm('com.microsoft.playready.recommendation'));
  await page.waitForTimeout(300);
  const tabId = await tabIdFor(TOP);
  for (const scheme of ['light', 'dark']) {
    const popup = await context.newPage();
    await popup.emulateMedia({ colorScheme: scheme });
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tab=${tabId}`);
    await popup.waitForTimeout(400);
    await check(`popup renders (${scheme})`, async () => {
      assert.equal(await popup.textContent('#host'), 'localhost');
      assert.ok((await popup.locator('#log li').count()) >= 2);
      // The light pass below switches localhost to software, so the dark pass sees that.
      const expected = scheme === 'light' ? ['default', 'block'] : ['set for this site', 'software'];
      assert.equal(await popup.textContent('#modeSource'), expected[0]);
      assert.equal(await popup.getAttribute(`.seg button[data-mode="${expected[1]}"]`, 'aria-checked'), 'true');
    });
    const h = await popup.evaluate(() => document.body.scrollHeight);
    await popup.setViewportSize({ width: 320, height: h });
    await popup.screenshot({ path: path.join(ARTIFACTS, `popup-${scheme}.png`) });
    if (scheme === 'light') {
      await check('picking a mode in the popup saves it and offers a reload', async () => {
        await popup.click('.seg button[data-mode="software"]');
        await popup.waitForTimeout(250);
        const { sites } = await inSw(() => chrome.storage.local.get('sites'));
        assert.equal(sites.localhost, 'software');
        assert.equal(await popup.isVisible('#reload'), true);
        await popup.screenshot({ path: path.join(ARTIFACTS, 'popup-after-change.png') });
      });
      await check('turning ad blocking off in the popup pauses the site', async () => {
        await popup.click('.row .switch');
        await popup.waitForTimeout(200);
        const { paused } = await inSw(() => chrome.storage.local.get('paused'));
        assert.deepEqual(paused, ['localhost']);
      });
    }
    await popup.close();
  }

  const opts = await context.newPage();
  await opts.setViewportSize({ width: 900, height: 900 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForTimeout(400);
  await check('options page lists sites and filter lists', async () => {
    assert.ok((await opts.locator('#sites li').count()) >= 2);
    assert.ok((await opts.locator('#lists tr').count()) === 4);
    assert.match(await opts.textContent('#filterStatus'), /2 filters active · 1 not supported/);
  });
  await check('options page adds a site', async () => {
    await opts.fill('#newHost', 'https://www.Hulu.com/watch/123');
    await opts.press('#newHost', 'Enter');
    await opts.waitForTimeout(150);
    const { sites } = await inSw(() => chrome.storage.local.get('sites'));
    assert.equal(sites['hulu.com'], 'allow');
  });
  await opts.screenshot({ path: path.join(ARTIFACTS, 'options-light.png'), fullPage: true });
  await opts.emulateMedia({ colorScheme: 'dark' });
  await opts.waitForTimeout(400); // let color transitions settle
  await opts.screenshot({ path: path.join(ARTIFACTS, 'options-dark.png'), fullPage: true });
} finally {
  await context.close();
  server.close();
  await rm(userDataDir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} failed` : '\nall e2e checks passed');
process.exit(failures ? 1 : 0);
