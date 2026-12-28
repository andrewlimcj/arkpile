/* ArkPile service worker — Background Fetch via same-origin proxy.
   Presigned S3 PUT cannot run in Background Fetch (CORS preflight
   unsupported); same-origin PUT /api/upload/:hash can, Worker streams
   to S3. One background fetch per batch. On success this
   worker creates the catalog row via the API (session cookie included);
   if that fails, the pending record stays in IndexedDB and the page
   reconciles on next open (staging lookup, no re-upload).
   Face descriptors never pass through here. */
"use strict";
const SW_VERSION = "2026-12-28-bootsplash1"; // no fetch handler: never caches app shell
const DB_NAME = "arkpile-bg", STORE = "pending";
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "hash" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbAll() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}
async function idbDelete(hash) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(hash);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
async function idbPut(record) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
async function notifyClients(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  clients.forEach(c => c.postMessage(msg));
}
async function completeRecord(record) {
  // Catalog row first-class: session cookie rides along same-origin.
  const r = await fetch("/api/items", {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hash: record.hash, entry: record.entry,
      staging_key: record.stagingKey, preview_key: record.previewKey || "" }),
  });
  if (!r.ok) throw new Error("item create " + r.status);
  await idbDelete(record.hash);
}
self.addEventListener("install", e => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.map(k => caches.delete(k)));
  // Abort Background Fetch batches queued by an older build (or still
  // at 0 uploaded): their progress claim must not survive a refresh.
  // The page shows the honest local-only / re-add state instead.
  try {
    const bf = self.registration && self.registration.backgroundFetch;
    if (bf) {
      const prefix = "arkpile-" + SW_VERSION + "-";
      for (const id of await bf.getIds()) {
        if (!String(id).startsWith("arkpile-")) continue;
        const reg = await bf.get(id).catch(() => null);
        if (reg && reg.result !== "success" &&
            (!String(id).startsWith(prefix) || !(reg.uploaded > 0)))
          await reg.abort().catch(() => {});
      }
    }
  } catch (err) {}
  await self.clients.claim();
})()));
self.addEventListener("backgroundfetchsuccess", e => {
  e.waitUntil((async () => {
    const records = (await idbAll()).filter(r => r.bgId === e.registration.id);
    let done = 0;
    for (const record of records) {
      try { await completeRecord(record); done++; }
      catch (err) {
        record.state = "uploaded-pending-row";
        await idbPut(record).catch(() => {});
      }
    }
    await notifyClients({ type: "arkpile-bg-success", id: e.registration.id, done });
    if (e.updateUI) await e.updateUI({
      title: done ? "ArkPile: upload complete ✓" : "ArkPile: upload saved — open to finish" });
  })());
});
self.addEventListener("backgroundfetchfail", e => {
  e.waitUntil((async () => {
    const records = (await idbAll()).filter(r => r.bgId === e.registration.id);
    for (const record of records) {
      record.state = "failed"; record.failureReason = e.failureReason || "";
      await idbPut(record).catch(() => {});
    }
    await notifyClients({ type: "arkpile-bg-fail", id: e.registration.id,
      reason: e.failureReason || "" });
    if (e.updateUI) await e.updateUI({ title: "ArkPile: upload paused — open to retry" });
  })());
});
self.addEventListener("backgroundfetchabort", e => {
  e.waitUntil((async () => {
    const records = (await idbAll()).filter(r => r.bgId === e.registration.id);
    for (const record of records) {
      record.state = "aborted";
      await idbPut(record).catch(() => {});
    }
    await notifyClients({ type: "arkpile-bg-abort", id: e.registration.id });
  })());
});
self.addEventListener("backgroundfetchclick", e => {
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (clients.length) clients[0].focus();
    else self.clients.openWindow("/");
  })());
});
