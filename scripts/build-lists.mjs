// Downloads the filter lists and compiles them into DNR rulesets + cosmetic data.
// Usage: node scripts/build-lists.mjs [--offline]   (offline = reuse .cache/)
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ABP = require('../src/shared/abp.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');
const offline = process.argv.includes('--offline');

export const LISTS = [
  { id: 'easylist', url: 'https://easylist.to/easylist/easylist.txt' },
  { id: 'easyprivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
];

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

function listVersion(text) {
  return /^! Version: *(.+)$/m.exec(text)?.[1]?.trim() ?? 'unknown';
}

const cosmetic = ABP.createCosmeticBuilder();
const meta = { built: new Date().toISOString(), lists: {} };
await mkdir(path.join(ROOT, 'rules'), { recursive: true });
await mkdir(path.join(ROOT, 'cosmetic'), { recursive: true });

for (const list of LISTS) {
  const text = await fetchList(list);
  const network = [];
  const skipped = {};
  let cosmeticCount = 0;
  for (const line of text.split(/\r?\n/)) {
    const f = ABP.parseFilter(line);
    if (!f) continue;
    if (f.kind === 'skip') {
      const r = f.reason.replace(/:.*/, '');
      skipped[r] = (skipped[r] || 0) + 1;
    } else if (f.kind === 'network') {
      network.push(f);
      if (f.cosmeticHost) cosmetic.add(f);
    } else {
      cosmetic.add(f);
      cosmeticCount++;
    }
  }
  const rules = ABP.toDnrRules(network);
  await writeFile(path.join(ROOT, 'rules', list.id + '.json'), JSON.stringify(rules));
  meta.lists[list.id] = {
    version: listVersion(text),
    filters: network.length,
    rules: rules.length,
    cosmetic: cosmeticCount,
    skipped,
  };
  console.log(`${list.id} ${meta.lists[list.id].version}: ${network.length} network filters -> ${rules.length} rules, ${cosmeticCount} cosmetic`, skipped);
}

const { staticGeneric, db } = cosmetic.finish();
await writeFile(path.join(ROOT, 'cosmetic', 'generic.css'), ABP.cssFor(staticGeneric) + '\n');
await writeFile(path.join(ROOT, 'cosmetic', 'cosmetic.json'), JSON.stringify(db));
meta.cosmetic = {
  staticGeneric: staticGeneric.length,
  conditionalGeneric: db.generic.length,
  specificHosts: Object.keys(db.specific).length,
  elemhide: db.elemhide.length,
  generichide: db.generichide.length,
};
await writeFile(path.join(ROOT, 'rules', 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log('cosmetic', meta.cosmetic);
