/*
 * hush — which filter lists there are and how they compile. Used by the build script
 * and by the in-browser updater, so both produce the same rules (also loads in Node).
 */
(function (root) {
  'use strict';

  const ABP = root.HushABP || (typeof require === 'function' ? require('./abp.js') : null);

  // `group` decides which switch controls a list and which stylesheet it lands in.
  const LISTS = [
    { id: 'easylist', group: 'ads', name: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt' },
    { id: 'easyprivacy', group: 'ads', name: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
    { id: 'cookies', group: 'cookies', name: 'EasyList Cookie', url: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt' },
  ];
  const GROUPS = ['ads', 'cookies'];

  /** texts: { listId: text } for every list in `group`. */
  function compileGroup(group, texts) {
    const cosmetic = ABP.createCosmeticBuilder();
    const rules = {};
    const lists = {};
    for (const list of LISTS.filter((l) => l.group === group)) {
      const text = texts[list.id];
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
      rules[list.id] = ABP.toDnrRules(network);
      lists[list.id] = {
        version: /^! (?:Version|Last modified): *(.+)$/m.exec(text)?.[1]?.trim() ?? 'unknown',
        filters: network.length,
        rules: rules[list.id].length,
        cosmetic: cosmeticCount,
        skipped,
      };
    }
    const { staticGeneric, db } = cosmetic.finish();
    return { rules, lists, staticGeneric, db };
  }

  const api = { LISTS, GROUPS, compileGroup };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushLists = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
