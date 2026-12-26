/* hush — the rules that strip tracking tags from page addresses (also loads in Node). */
(function (root) {
  'use strict';

  // Only tags that exist to follow a click. Anything a page might need to work stays.
  const PARAMS = [
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id', 'utm_name',
    'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
    'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'twclid', 'ttclid', 'yclid', 'igshid',
    'mc_eid', 'mc_cid', '_hsenc', '_hsmi', 'mkt_tok', 'vero_id', 'oly_enc_id', 'oly_anon_id',
  ];
  const ID_BASE = 100;
  const PRIORITY = 50; // above the lists' own allow rules, below "pause on this site"

  function rules() {
    // One cheap substring match per tag family; every rule removes the whole set.
    const needles = [...new Set(PARAMS.map((p) => (p.startsWith('utm_') ? 'utm_' : p + '=')))];
    return needles.map((urlFilter, i) => ({
      id: ID_BASE + i,
      priority: PRIORITY,
      action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: PARAMS } } } },
      condition: { urlFilter, resourceTypes: ['main_frame'], requestMethods: ['get'] },
    }));
  }

  const api = { PARAMS, rules };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HushClean = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
