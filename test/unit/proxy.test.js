const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const P = require('../../src/shared/proxy.js');

const server = { id: 'a', host: '203.0.113.5', port: 8080, username: 'u', password: 'p', country: 'US', city: 'Dallas' };
const pac = (state, main = server, probes = []) => {
  const ctx = vm.createContext({});
  vm.runInContext(P.buildPac(P.withDefaults(state), main, probes), ctx);
  return (url) => ctx.FindProxyForURL(url, new URL(url).hostname);
};
const VIA = 'PROXY 203.0.113.5:8080';

test('parseList reads the usual proxy list formats', () => {
  const { servers, skipped } = P.parseList(`
# comment
203.0.113.5:8080:user:pa:ss
user2:p@ss@203.0.113.6:81
http://user3:pw@proxy.example.com:3128/
203.0.113.7:9000
203.0.113.5:8080:again:dup
not a proxy
203.0.113.8:99999:u:p
evil";alert(1):80:u:p`);
  assert.deepEqual(servers.map((s) => [s.id, s.username, s.password]), [
    ['203.0.113.5:8080', 'user', 'pa:ss'],
    ['203.0.113.6:81', 'user2', 'p@ss'],
    ['proxy.example.com:3128', 'user3', 'pw'],
    ['203.0.113.7:9000', '', ''],
  ]);
  assert.equal(skipped, 3);
});

test('rotating logins each get their own port', () => {
  const { servers } = P.parseList('p.webshare.io:80:user-1:pw\np.webshare.io:80:user-2:pw');
  assert.deepEqual(servers.map((s) => [s.port, s.username]), [[9999, 'user-1'], [10000, 'user-2']]);
  const api = P.fromApi([
    { id: 'b-1', username: 'u-1', password: 'p', proxy_address: null, port: 80, valid: true, country_code: 'DE' },
    { id: 'b-2', username: 'u-2', password: 'p', proxy_address: null, port: 80, valid: true, country_code: 'FR' },
  ]);
  assert.deepEqual(api.map((s) => [s.id, s.host, s.port]), [['b-1', 'p.webshare.io', 9999], ['b-2', 'p.webshare.io', 10000]]);
});

test('fromApi drops servers Webshare marks as down, unless all are', () => {
  const row = (id, valid) => ({ id, username: 'u', password: 'p', proxy_address: `203.0.113.${id}`, port: 80, valid, country_code: 'US', city_name: 'X' });
  assert.deepEqual(P.fromApi([row(1, true), row(2, false)]).map((s) => s.id), ['1']);
  assert.equal(P.fromApi([row(1, false), row(2, false)]).length, 2);
});

test('publicServer never carries the login', () => {
  assert.deepEqual(Object.keys(P.publicServer(server)).sort(), ['city', 'country', 'host', 'id', 'port']);
});

test('pick falls back to the same country, then the first server', () => {
  const list = [{ id: '1', country: 'DE' }, { id: '2', country: 'US' }];
  assert.equal(P.pick(list, '2').id, '2');
  assert.equal(P.pick(list, 'gone', 'US').id, '2');
  assert.equal(P.pick(list, 'gone', 'JP').id, '1');
  assert.equal(P.pick([], 'x'), null);
});

test('PAC proxies everything public and never falls back to a direct connection', () => {
  const go = pac({ on: true });
  for (const u of ['https://example.com/', 'http://8.8.8.8/', 'https://10.example.com/', 'https://172.32.0.1/', 'http://[2001:db8::1]/', 'https://ipv4.webshare.io/']) {
    assert.equal(go(u), VIA, u);
  }
});

test('PAC leaves this computer, the local network and the Webshare API direct', () => {
  const go = pac({ on: true });
  for (const u of ['http://localhost:3000/', 'http://router/', 'http://nas.local/', 'http://127.0.0.1/', 'http://10.0.0.2/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://[::1]/', 'http://[fd00::1]/', 'https://proxy.webshare.io/api/']) {
    assert.equal(go(u), 'DIRECT', u);
  }
});

test('PAC follows the site lists, subdomains included', () => {
  const except = pac({ on: true, except: ['bank.com'] });
  assert.equal(except('https://www.bank.com/'), 'DIRECT');
  assert.equal(except('https://notbank.com/'), VIA);
  const only = pac({ on: true, scope: 'only', only: ['shop.com'] });
  assert.equal(only('https://cdn.shop.com/'), VIA);
  assert.equal(only('https://example.com/'), 'DIRECT');
  assert.equal(only('https://constructor/'), 'DIRECT');
  assert.equal(only('https://ipv4.webshare.io/'), VIA);
});

test('PAC sends each speed probe through its own server', () => {
  const go = pac({}, null, [server, { host: '203.0.113.9', port: 90 }]);
  assert.equal(go('http://ipv4.webshare.io/?hush=1&n=2'), 'PROXY 203.0.113.9:90');
  assert.equal(go('http://ipv4.webshare.io/?hush=7'), 'DIRECT');
  assert.equal(go('https://example.com/'), 'DIRECT');
});

test('buildPac refuses an address that could break out of the script', () => {
  assert.throws(() => P.buildPac(P.withDefaults(), { host: 'x"; DIRECT', port: 80 }, []));
});

test('siteToggle edits the list the current scope uses', () => {
  const all = P.withDefaults({ on: true, except: ['bank.com', 'x.com'] });
  assert.deepEqual(P.siteToggle('www.bank.com', all, true), { except: ['x.com'] });
  assert.deepEqual(P.siteToggle('www.news.com', all, false), { except: ['bank.com', 'x.com', 'news.com'] });
  const only = P.withDefaults({ on: true, scope: 'only' });
  assert.deepEqual(P.siteToggle('news.com', only, true), { only: ['news.com'] });
  assert.equal(P.usesProxy('news.com', P.withDefaults({ on: true, scope: 'only', only: ['news.com'] })), true);
  assert.equal(P.usesProxy('news.com', only), false);
  assert.equal(P.usesProxy('news.com', P.withDefaults({})), false);
});

test('withDefaults throws out junk', () => {
  assert.deepEqual(P.withDefaults({ on: 'yes', scope: 'x', except: ['ok.com', 'no no', 4], webrtc: false }), {
    on: false, id: null, scope: 'all', except: ['ok.com'], only: [], webrtc: false,
  });
});

test('sample spreads over the list', () => {
  assert.deepEqual(P.sample([0, 1, 2, 3, 4, 5], 3), [0, 2, 4]);
  assert.deepEqual(P.sample([1, 2], 5), [1, 2]);
});
