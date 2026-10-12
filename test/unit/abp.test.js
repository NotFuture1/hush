const test = require('node:test');
const assert = require('node:assert/strict');
const ABP = require('../../src/shared/abp.js');

const p = (l) => ABP.parseFilter(l);

test('comments and headers are ignored', () => {
  assert.equal(p('! comment'), null);
  assert.equal(p('[Adblock Plus 2.0]'), null);
  assert.equal(p('   '), null);
});

test('host-only filters group into requestDomains', () => {
  const rules = ABP.toDnrRules(['||ads.example.com^', '||track.example.net^', '||x.org^$third-party'].map(p));
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].condition, { requestDomains: ['ads.example.com', 'track.example.net'] });
  assert.equal(rules[0].action.type, 'block');
  assert.deepEqual(rules[1].condition, { requestDomains: ['x.org'], domainType: 'thirdParty' });
});

test('path filters become urlFilter with options', () => {
  const f = p('/banner/ads/*$script,image,domain=a.com|~b.a.com');
  assert.equal(f.kind, 'network');
  assert.equal(f.urlFilter, '/banner/ads/');
  assert.deepEqual(f.cond, { initiatorDomains: ['a.com'], excludedInitiatorDomains: ['b.a.com'], resourceTypes: ['image', 'script'] });
});

test('negated types become excludedResourceTypes', () => {
  assert.deepEqual(p('||cdn.x.com/ad.js$~script').cond, { excludedResourceTypes: ['script'] });
});

test('exceptions get allow ids and higher priority', () => {
  const rules = ABP.toDnrRules([p('||ads.com^'), p('@@||ads.com/ok.js')]);
  const allow = rules.find((r) => r.action.type === 'allow');
  assert.ok(allow.id >= ABP.ALLOW_ID_BASE);
  assert.ok(allow.priority > rules.find((r) => r.action.type === 'block').priority);
});

test('$document exception becomes allowAllRequests and disables cosmetics', () => {
  const f = p('@@||trusted.com^$document');
  assert.equal(f.action, 'allowAllRequests');
  assert.deepEqual(f.cond.resourceTypes, ['main_frame', 'sub_frame']);
  assert.deepEqual(f.cosmeticHost, { host: 'trusted.com', elemhide: true, generichide: false });
});

test('generichide exception is cosmetic-only', () => {
  assert.deepEqual(p('@@||site.com^$generichide'), { kind: 'cosmetic-host', host: 'site.com', elemhide: false, generichide: true });
});

test('unsupported things are skipped, not broadened', () => {
  assert.equal(p('||x.com^$popup').kind, 'skip');
  assert.equal(p('||x.com^$csp=script-src none').kind, 'skip');
  assert.equal(p('/ad[0-9]+/').kind, 'skip');
  assert.equal(p('||x.com^$domain=google.*').kind, 'skip'); // only an entity domain -> would apply everywhere
  assert.equal(p('||x.com^$bogusoption').kind, 'skip');
  assert.equal(p('/ads/ü').kind, 'skip');
});

test('wildcard edges are trimmed', () => {
  assert.equal(p('*/ad-frame.*').urlFilter, '/ad-frame.');
  assert.equal(p('||*.cdn.com/x').urlFilter, '.cdn.com/x');
});

test('cosmetic parsing', () => {
  assert.deepEqual(p('##.ad-box'), { kind: 'cosmetic', exception: false, selector: '.ad-box', domains: [], notDomains: [] });
  assert.deepEqual(p('a.com,~b.a.com##div[id^="ad"]'), { kind: 'cosmetic', exception: false, selector: 'div[id^="ad"]', domains: ['a.com'], notDomains: ['b.a.com'] });
  assert.equal(p('a.com#@#.ad').exception, true);
  assert.equal(p('a.com#?#div:-abp-has(.x)').kind, 'skip');
  assert.equal(p('a.com#$#log hi').kind, 'skip');
  assert.equal(p('a.com##.x {color:red}').kind, 'skip');
  assert.equal(p('a.com##a[onclick^="go(\'x\')"]').kind, 'cosmetic');
  assert.equal(p('a.com##a[title="unclosed]').kind, 'skip');
  assert.equal(p('google.*##.ad').kind, 'skip');
});

test('cosmetic builder splits static and conditional generic', () => {
  const b = ABP.createCosmeticBuilder();
  for (const l of ['##.always', '##.sometimes', 'news.com#@#.sometimes', '~shop.com##.not-shop', 'site.com##.only-site', 'site.com#@#.only-site', '##.gone', '#@#.gone']) b.add(p(l));
  b.add(p('@@||clean.com^$elemhide'));
  const { staticGeneric, db } = b.finish();
  assert.deepEqual(staticGeneric, ['.always']);
  const sel = (ids) => ids.map((i) => db.selectors[i]).sort();
  assert.deepEqual(sel(db.generic), ['.not-shop', '.sometimes']);
  assert.deepEqual(sel(db.specific['site.com']), ['.only-site']);
  assert.deepEqual(sel(db.except['news.com']), ['.sometimes']);
  assert.deepEqual(db.elemhide, ['clean.com']);
});

test('cssFor emits one rule per selector', () => {
  assert.equal(ABP.cssFor(['.a', '#b']), '.a{display:none!important}\n#b{display:none!important}');
});
