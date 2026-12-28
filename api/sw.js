/* ArkPile service worker — KILL SWITCH (28 Dec 2026).
   Background upload reverted at Andrew's direction: foreground only.
   This file exists only so browsers holding the old registration
   update to it, abort stale Background Fetch batches, clear caches,
   and unregister. It never registers fresh (client no longer calls
   serviceWorker.register), has no fetch handler, never claims
   clients, and never reloads a page. PWA installability relies on
   manifest + icons, which modern Chrome accepts without a SW. */
"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  try {
    const bf = self.registration && self.registration.backgroundFetch;
    if (bf) for (const id of await bf.getIds().catch(() => [])) {
      if (!String(id).startsWith("arkpile-")) continue;
      const reg = await bf.get(id).catch(() => null);
      if (reg && reg.result !== "success") await reg.abort().catch(() => {});
    }
  } catch (err) {}
  try {
    const keys = await caches.keys();
    await Promise.all(keys.map(k => caches.delete(k)));
  } catch (err) {}
  try { await self.registration.unregister(); } catch (err) {}
})()));
