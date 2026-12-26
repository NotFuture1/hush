// Downloads the filter lists and compiles them into DNR rulesets + cosmetic data.
// Usage: node scripts/build-lists.mjs [--offline]   (offline = reuse .cache/)
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ABP = require('../src/shared/abp.js');
const { LISTS, GROUPS, compileGroup } = require('../src/shared/lists.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');
const offline = process.argv.includes('--offline');

async function fetchList(list) {
  const cached = path.join(CACHE, list.id + '.txt');
  if (!offline) {
    try {
      const res = await fetch(list.url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (!text.includes('[Adblock')) throw new Error('not a filter list');
      await mkdir(CACHE, { recursive: true });
      await writeFile(cached, text);
      return text;
    } catch (e) {
      if (!existsSync(cached)) throw new Error(`${list.id}: download failed (${e.message}) and no cache`);
      console.warn(`${list.id}: download failed (${e.message}), using cache`);
    }
  }
  return readFile(cached, 'utf8');
}

const meta = { built: new Date().toISOString(), lists: {}, cosmetic: {} };
await mkdir(path.join(ROOT, 'rules'), { recursive: true });
await mkdir(path.join(ROOT, 'cosmetic'), { recursive: true });

const texts = {};
for (const list of LISTS) texts[list.id] = await fetchList(list);

const FILES = { ads: ['generic.css', 'cosmetic.json'], cookies: ['cookies.css', 'cookies.json'] };
for (const group of GROUPS) {
  const { rules, lists, staticGeneric, db } = compileGroup(group, texts);
  for (const [id, info] of Object.entries(lists)) {
    await writeFile(path.join(ROOT, 'rules', id + '.json'), JSON.stringify(rules[id]));
    meta.lists[id] = info;
    console.log(`${id} ${info.version}: ${info.filters} network filters -> ${info.rules} rules, ${info.cosmetic} cosmetic`, info.skipped);
  }
  const [css, json] = FILES[group];
  await writeFile(path.join(ROOT, 'cosmetic', css), ABP.cssFor(staticGeneric) + '\n');
  await writeFile(path.join(ROOT, 'cosmetic', json), JSON.stringify(db));
  meta.cosmetic[group] = {
    staticGeneric: staticGeneric.length,
    conditionalGeneric: db.generic.length,
    specificHosts: Object.keys(db.specific).length,
    elemhide: db.elemhide.length,
    generichide: db.generichide.length,
  };
}
await writeFile(path.join(ROOT, 'rules', 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log('cosmetic', meta.cosmetic);
