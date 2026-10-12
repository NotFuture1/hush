const test = require('node:test');
const assert = require('node:assert/strict');
const Sites = require('../../src/shared/sites.js');
const Cos = require('../../src/shared/cosmetic.js');
const ABP = require('../../src/shared/abp.js');

const settings = (o = {}) => Sites.withDefaults({ sites: { 'netflix.com': 'allow', 'ads.netflix.com': 'block', 'odd.tv': 'software' }, ...o });

test('hostChain walks up to the TLD', () => {
  assert.deepEqual(Sites.hostChain('WWW.Example.co.uk.'), ['www.example.co.uk', 'example.co.uk', 'co.uk', 'uk']);
});

test('resolveMode uses the most specific rule, then the default', () => {
  const s = settings();
  assert.equal(Sites.resolveMode('www.netflix.com', s), 'allow');
  assert.equal(Sites.resolveMode('ads.netflix.com', s), 'block');
  assert.equal(Sites.resolveMode('odd.tv', s), 'software');
  assert.equal(Sites.resolveMode('random.com', s), 'block');
  assert.equal(Sites.resolveMode('random.com', settings({ defaultMode: 'software' })), 'software');
  assert.equal(Sites.resolveMode('random.com', settings({ enabled: false })), 'allow');
});

test('siteKeyFor reuses the matching key or strips www', () => {
  const s = settings();
  assert.equal(Sites.siteKeyFor('www.netflix.com', s), 'netflix.com');
  assert.equal(Sites.siteKeyFor('www.news.com', s), 'news.com');
});

test('paused matches subdomains', () => {
  const s = settings({ paused: ['news.com'] });
  assert.equal(Sites.isPaused('m.news.com', s), true);
  assert.equal(Sites.isPaused('other.com', s), false);
});

test('withDefaults repairs bad stored values', () => {
  const s = Sites.withDefaults({ defaultMode: 'nope', sites: null, paused: 'x' });
  assert.equal(s.defaultMode, 'block');
  assert.deepEqual(s.sites, {});
  assert.deepEqual(s.paused, []);
});

function db(lines) {
  const b = ABP.createCosmeticBuilder();
  for (const l of lines) b.add(ABP.parseFilter(l));
  return Cos.loadDb(JSON.parse(JSON.stringify(b.finish().db)));
}

test('selectorsFor merges specific, conditional generic, and exceptions', () => {
  const d = db(['##.sometimes', 'news.com#@#.sometimes', 'site.com##.s1', 'm.site.com##.s2', 'site.com,~safe.site.com##.s3']);
  assert.deepEqual(Cos.selectorsFor('m.site.com', [d]).sort(), ['.s1', '.s2', '.s3', '.sometimes']);
  assert.deepEqual(Cos.selectorsFor('safe.site.com', [d]).sort(), ['.s1', '.sometimes']);
  assert.deepEqual(Cos.selectorsFor('www.news.com', [d]), []);
});

test('generichide and elemhide hosts', () => {
  const d = db(['##.g', 'news.com#@#.g', 'gh.com##.own', '@@||gh.com^$generichide', '@@||eh.com^$elemhide', 'eh.com##.x']);
  assert.deepEqual(Cos.selectorsFor('gh.com', [d]), ['.own']);
  assert.deepEqual(Cos.selectorsFor('eh.com', [d]), []);
  const hosts = Cos.genericExcludedHosts([d], Sites.withDefaults({ paused: ['p.com'] }));
  assert.deepEqual(hosts, ['eh.com', 'gh.com', 'p.com']);
  assert.deepEqual(Cos.excludePatterns(['a.com', '10.0.0.1']), ['*://*.a.com/*', '*://10.0.0.1/*']);
});

test('custom filters work the same way', () => {
  const custom = Cos.customDb(['localhost##.mine', '##.everywhere', 'skip.com#@#.everywhere'].map(ABP.parseFilter));
  assert.deepEqual(Cos.selectorsFor('localhost', [custom]).sort(), ['.everywhere', '.mine']);
  assert.deepEqual(Cos.selectorsFor('skip.com', [custom]), []);
});
