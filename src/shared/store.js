/* hush — a small key/value store in the extension's IndexedDB. Content scripts can't read it. */
(function (root) {
  'use strict';

  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('hush', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).catch((e) => {
        dbPromise = null;
        throw e;
      });
    }
    return dbPromise;
  }

  async function kv(mode, run) {
    const tx = (await db()).transaction('kv', mode);
    const req = run(tx.objectStore('kv'));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }

  root.HushStore = {
    get: (key) => kv('readonly', (s) => s.get(key)).then((v) => v ?? null),
    set: (key, value) => kv('readwrite', (s) => (value === null ? s.delete(key) : s.put(value, key))),
  };
})(globalThis);
