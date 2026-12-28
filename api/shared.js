/* ArkPile shared mode — injected by the Worker on the shared origin only.
   The GitHub Pages build never loads this file and stays fully local.
   Face descriptors stay on this device: sync sends tags, box
   coordinates/labels, and reference-photo crops only. */
(function () {
  "use strict";
  const $s = sel => document.querySelector(sel);
  let me = null, applyingRemote = false, pollTimer = null;
  const pendingPush = new Map();       // hash -> {entry, timer}
  const knownRemote = new Set(JSON.parse(localStorage.getItem("arkpile_shared_known") || "[]"));
  const saveKnown = () => { try { localStorage.setItem("arkpile_shared_known", JSON.stringify([...knownRemote].slice(-5000))); } catch (e) {} };

  const css = document.createElement("style");
  css.textContent = `
    #shared-bar{position:fixed;top:calc(env(safe-area-inset-top,0px) + 10px);right:10px;z-index:9000;cursor:pointer;
      display:flex;gap:6px;align-items:center;background:rgba(255,250,238,.94);border:1px solid #e2d5b8;
      border-radius:999px;padding:5px 6px 5px 12px;font:600 12.5px/1.2 system-ui,sans-serif;color:#3d3627;
      box-shadow:0 4px 18px rgba(61,54,39,.16);backdrop-filter:blur(6px)}
    #shared-bar button{border:0;border-radius:999px;background:#3e7c59;color:#fff;font:700 12px system-ui;
      padding:6px 10px;cursor:pointer}
    #shared-bar button.ghost{background:transparent;color:#3e7c59}
    #shared-bar:not(.open) button{display:none}
    #shared-bar .dot{width:8px;height:8px;border-radius:50%;background:#3e7c59;flex:none}
    #shared-bar .dot.busy{background:#d99a3d;animation:sharedPulse 1s infinite alternate}
    @keyframes sharedPulse{from{opacity:.4}to{opacity:1}}
    #shared-overlay{position:fixed;inset:0;z-index:10000;background:#f7f2e7;display:flex;
      align-items:center;justify-content:center;padding:20px;font-family:system-ui,sans-serif}
    #shared-overlay .card{background:#fffdf6;border:1px solid #e2d5b8;border-radius:20px;max-width:380px;
      width:100%;padding:28px 24px;box-shadow:0 12px 40px rgba(61,54,39,.14);text-align:center}
    #shared-overlay h1{font-size:26px;margin:0 0 4px;color:#3d3627}
    #shared-overlay p{color:#6b6250;font-size:14.5px;line-height:1.45}
    #shared-overlay button{width:100%;border:0;border-radius:12px;background:#3e7c59;color:#fff;
      font:700 16px system-ui;padding:14px;cursor:pointer;margin-top:10px}
    #shared-overlay button.secondary{background:#efe6cf;color:#3d3627}
    #shared-overlay input{width:100%;box-sizing:border-box;border:1.5px solid #d8c9a3;border-radius:12px;
      padding:13px;font-size:16px;text-align:center;letter-spacing:2px;text-transform:uppercase;margin-top:14px}
    #shared-overlay .err{color:#b5452f;min-height:20px;font-size:13.5px}
    #shared-banner{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 122px);
      z-index:9000;background:#3d3627;color:#fff8e8;border-radius:12px;padding:10px 16px;
      font:600 13.5px system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);max-width:92vw;text-align:center}
    #shared-statusbar{position:fixed;left:50%;transform:translateX(-50%);
      bottom:calc(env(safe-area-inset-bottom,0px) + 78px);z-index:8999;width:min(92vw,520px);
      background:rgba(255,250,238,.96);border:1px solid #e2d5b8;border-radius:999px;
      padding:7px 14px;font:600 12.5px/1.25 system-ui,sans-serif;color:#3d3627;
      box-shadow:0 4px 16px rgba(61,54,39,.16);display:none;align-items:center;gap:10px;
      overflow:hidden;pointer-events:none}
    #shared-statusbar.show{display:flex}
    #shared-statusbar .fill{position:absolute;inset:0;width:0;background:rgba(62,124,89,.16);
      transition:width .35s ease}
    #shared-statusbar.failed .fill{background:rgba(181,69,47,.14);width:100%}
    #shared-statusbar .label{position:relative;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #shared-statusbar button{position:relative;pointer-events:auto;border:0;border-radius:999px;
      background:#b5452f;color:#fff;font:700 12px system-ui;padding:5px 11px;cursor:pointer}
    .shared-phone-only{position:absolute;left:6px;bottom:6px;z-index:3;background:rgba(61,54,39,.88);
      color:#fff8e8;border-radius:999px;padding:3px 8px;font:700 10.5px system-ui,sans-serif;pointer-events:none}
    .tile-media{position:relative}
    #viewer-sync-state{font:600 12.5px system-ui,sans-serif;color:#3e7c59;margin-top:2px}
    #viewer-sync-state.local-only{color:#b5452f}
    #lib-sync-count{font:600 12.5px system-ui,sans-serif;color:#6b6250;margin:6px 2px}
    @media (prefers-reduced-motion:reduce){#shared-bar .dot.busy{animation:none}
      #shared-statusbar .fill{transition:none}}`;
  document.head.appendChild(css);
  const fixCopy = () => { document.querySelectorAll("p,div,span").forEach(el => {
    if (el.children.length) return;
    if (el.textContent.includes("Everything happens on this device")) el.textContent = el.textContent.replace("Everything happens on this device.", "Face detection stays on this device; photos go to your shared family pile.");
    if (el.textContent.trim() === "ON THIS DEVICE") { el.style.display = "none"; return; }
    if (el.textContent.includes("Stored only on this device")) el.textContent = el.textContent.replace("Stored only on this device.", "Shared with your family pile.");
  }); };
  new MutationObserver(() => { fixCopy(); scheduleDecorate(); })
    .observe(document.documentElement, {childList:true, subtree:true});

  function banner(msg, ms) {
    let el = $s("#shared-banner");
    if (!el) { el = document.createElement("div"); el.id = "shared-banner"; document.body.appendChild(el); }
    el.textContent = msg; el.style.display = "block";
    clearTimeout(el._t);
    if (ms) el._t = setTimeout(() => { el.style.display = "none"; }, ms);
  }

  /* ---------- persistent status bar ----------
     One slim bar for background shared work (upload, previews, faces,
     sync, recovery). Transient banners keep completion/failure
     summaries; this shows live progress and a tappable retry. */
  const bgTasks = new Map();  // id -> {label, pct|null, failed, retry, ts}
  function renderStatusBar() {
    let el = $s("#shared-statusbar");
    if (!el) {
      el = document.createElement("div"); el.id = "shared-statusbar";
      el.setAttribute("role", "status"); el.setAttribute("aria-live", "polite");
      el.innerHTML = '<div class="fill"></div><span class="label"></span>';
      document.body.appendChild(el);
    }
    const tasks = [...bgTasks.values()].sort((a, b) => b.ts - a.ts);
    const active = tasks.find(t => !t.failed);
    const shown = active || tasks[0];
    if (!shown) { el.className = ""; el.style.display = "none"; return; }
    el.className = "show" + (shown.failed ? " failed" : "");
    el.style.display = "flex";
    const extra = tasks.length > 1 ? " · +" + (tasks.length - 1) + " more" : "";
    el.querySelector(".label").textContent = shown.label + extra;
    el.querySelector(".fill").style.width =
      shown.failed ? "100%" : (shown.pct == null ? "35%" : Math.min(100, shown.pct) + "%");
    let btn = el.querySelector("button");
    if (shown.failed && shown.retry) {
      if (!btn) { btn = document.createElement("button"); el.appendChild(btn); }
      btn.textContent = shown.actionLabel || "Retry";
      btn.onclick = () => { const r = shown.retry; clearTask(shown.id); r(); };
    } else if (btn) btn.remove();
  }
  function setTask(id, label, pct) {
    bgTasks.set(id, { id, label, pct: pct == null ? null : pct, failed: false, ts: Date.now() });
    renderStatusBar();
  }
  function clearTask(id) { if (bgTasks.delete(id)) renderStatusBar(); }
  function failTask(id, label, retry, actionLabel) {
    bgTasks.set(id, { id, label, pct: 100, failed: true, retry, actionLabel, ts: Date.now() });
    renderStatusBar();
  }
  function setStatus(text, busy) {
    const el = $s("#shared-status");
    if (el) el.textContent = /shared \u2713$/.test(text) ? syncCountLabel() : text.replace(/^[^·]+· /,"");
    const dot = $s("#shared-dot"); if (dot) dot.className = "dot" + (busy ? " busy" : "");
  }
  /* ---------- local-vs-shared visibility ----------
     Library All counts the local catalog union; the shared pile may
     hold fewer (interrupted upload, lost file handles). Every count
     must explain itself: chip + Library line + tile badge + viewer. */
  function syncCounts() {
    let shared = 0; const localOnly = [];
    try {
      for (const hash of state.catalog.keys()) {
        if (knownRemote.has(hash)) shared++;
        else localOnly.push(hash);
      }
    } catch (e) {}
    const withFile = localOnly.filter(h =>
      state.items.some(x => x.hash === h && x.file));
    return { shared, localOnly, withFile,
      total: shared + localOnly.length };
  }
  function syncCountLabel() {
    const c = syncCounts();
    if (!c.total) return "shared \u2713";
    return c.localOnly.length
      ? c.shared + " shared \u00b7 " + c.localOnly.length + " on this phone"
      : c.shared + " shared \u2713";
  }
  function openAdd() {
    const btn = document.querySelector('[data-goto="add"]') ||
      document.querySelector("#btn-lib-add");
    if (btn) { btn.click(); return; }
    const panel = $s("#panel-add");
    if (panel) { panel.classList.remove("hidden"); panel.scrollIntoView(); }
  }
  let decorateTimer = null, decorating = false;
  function decorateSyncUI() {
    if (decorating || !me) return;
    decorating = true;
    try {
      const c = syncCounts();
      const localSet = new Set(c.localOnly);
      const status = $s("#shared-status");
      if (status && !/Uploading|Syncing|Loading|Adding|Checking|Learning/.test(status.textContent))
        status.textContent = syncCountLabel();
      const libCount = $s("#lib-sync-count");
      if (libCount) {
        const label = c.total ? syncCountLabel() +
          (c.localOnly.length ? " \u2014 Library shows all " + c.total : "") : "";
        if (libCount.textContent !== label) libCount.textContent = label;
        libCount.style.display = label ? "" : "none";
      }
      document.querySelectorAll("[data-lib-open]").forEach(tile => {
        const hash = tile.getAttribute("data-lib-open");
        const media = tile.querySelector(".tile-media") || tile;
        let badge = media.querySelector(":scope > .shared-phone-only");
        if (localSet.has(hash)) {
          if (!badge) {
            badge = document.createElement("span");
            badge.className = "shared-phone-only";
            badge.textContent = "on this phone";
            media.appendChild(badge);
          }
        } else if (badge) badge.remove();
      });
      const viewer = $s("#viewer-card");
      if (viewer && state.viewerHashes && state.viewerIdx >= 0) {
        const hash = state.viewerHashes[state.viewerIdx];
        let line = viewer.querySelector("#viewer-sync-state");
        if (!line) {
          line = document.createElement("p");
          line.id = "viewer-sync-state";
          const head = viewer.querySelector(".viewer-head div") || viewer;
          head.appendChild(line);
        }
        const local = localSet.has(hash);
        const text = local ? "On this phone only \u2014 not shared yet" : "Shared \u2713";
        if (line.textContent !== text) line.textContent = text;
        line.classList.toggle("local-only", local);
      }
    } catch (e) {} finally { decorating = false; }
  }
  function scheduleDecorate() {
    clearTimeout(decorateTimer);
    decorateTimer = setTimeout(decorateSyncUI, 250);
  }
  /* Local-only items: upload automatically while file handles exist;
     otherwise say exactly how many need re-adding, tappable to Add. */
  function handleLocalOnly() {
    if (!me) return;
    const c = syncCounts();
    decorateSyncUI();
    if (!c.localOnly.length) { clearTask("localonly"); return; }
    if (c.withFile.length) {
      clearTask("localonly");
      uploadNewItems().catch(() => {});
      return;
    }
    failTask("localonly",
      c.localOnly.length + " on this phone only \u2014 re-add to share",
      openAdd, "Re-add");
  }
  async function api(path, opts) {
    const r = await fetch(path, { credentials: "same-origin", ...opts,
      headers: { "Content-Type": "application/json", ...(opts && opts.headers || {}) } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
    return data;
  }
  const b64urlToBuf = s => {
    s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };
  const bufToB64url = buf => {
    const b = new Uint8Array(buf); let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  /* ---------- auth overlay ---------- */
  function showOverlay() {
    const ov = document.createElement("div");
    ov.id = "shared-overlay";
    ov.innerHTML = `<div class="card">
      <h1>ArkPile</h1><p>Preserving what matters — together.<br>Sign in with your passkey.</p>
      <button id="sh-login">Sign in with passkey</button>
      <input id="sh-invite" placeholder="Invite code" autocomplete="one-time-code">
      <button id="sh-register" class="secondary">First time? Use invite code</button>
      <p class="err" id="sh-err"></p>
      <p style="font-size:12.5px">Shared pile: originals, previews and tags sync to your private bucket.
      Face data stays on this device.</p></div>`;
    document.body.appendChild(ov);
    const errEl = ov.querySelector("#sh-err");
    ov.querySelector("#sh-login").onclick = async ev => {
      ev.target.disabled = true; errEl.textContent = "";
      try {
        const { challenge_id, options } = await api("/api/auth/login/options", { method: "POST", body: "{}" });
        options.challenge = b64urlToBuf(options.challenge);
        const cred = await navigator.credentials.get({ publicKey: options });
        const out = await api("/api/auth/login/verify", { method: "POST", body: JSON.stringify({
          challenge_id, id: cred.id,
          clientDataJSON: bufToB64url(cred.response.clientDataJSON),
          authenticatorData: bufToB64url(cred.response.authenticatorData),
          signature: bufToB64url(cred.response.signature),
        })});
        me = out.user; ov.remove(); startShared();
      } catch (e) { errEl.textContent = friendly(e); ev.target.disabled = false; }
    };
    ov.querySelector("#sh-register").onclick = async ev => {
      const invite = ov.querySelector("#sh-invite").value.trim();
      if (!invite) { errEl.textContent = "Enter your invite code first."; return; }
      ev.target.disabled = true; errEl.textContent = "";
      try {
        const { challenge_id, options, name } = await api("/api/auth/register/options",
          { method: "POST", body: JSON.stringify({ invite }) });
        options.challenge = b64urlToBuf(options.challenge);
        options.user.id = b64urlToBuf(options.user.id);
        options.excludeCredentials = (options.excludeCredentials || []).map(c => ({ ...c, id: b64urlToBuf(c.id) }));
        banner("Creating passkey for " + name + "…");
        const cred = await navigator.credentials.create({ publicKey: options });
        const out = await api("/api/auth/register/verify", { method: "POST", body: JSON.stringify({
          challenge_id,
          clientDataJSON: bufToB64url(cred.response.clientDataJSON),
          attestationObject: bufToB64url(cred.response.attestationObject),
          transports: cred.response.getTransports ? cred.response.getTransports() : [],
        })});
        me = out.user; ov.remove(); banner("Welcome, " + me.name + " ✓", 3000); startShared();
      } catch (e) { errEl.textContent = friendly(e); ev.target.disabled = false; }
    };
  }
  function friendly(e) {
    const m = String(e && e.message || e);
    if (/NotAllowed|not allowed|timed out|cancel/i.test(m)) return "Passkey prompt didn't complete. First time here? Tap \u201cFirst time? Use invite code\u201d and approve with Face ID / fingerprint. Make sure you're in Safari/Chrome, not an in-app browser.";
    if (/invite/i.test(m)) return "That invite code isn't valid (used or expired).";
    if (/unknown passkey/i.test(m)) return "No ArkPile passkey on this device yet — use an invite code.";
    return m;
  }

  /* ---------- shared bar ---------- */
  function showBar() {
    if ($s("#shared-bar")) return;
    const bar = document.createElement("div");
    bar.id = "shared-bar";
    bar.innerHTML = `<span class="dot" id="shared-dot"></span><span id="shared-status">${me.name}</span>
      <button id="sh-refs" title="Sync face reference photos">Faces</button>
      ${me.is_admin ? '<button id="sh-invite-btn" class="ghost">Invite</button>' : ""}
      <button id="sh-out" class="ghost">Sign out</button>`;
    document.body.appendChild(bar);
    bar.onclick = e => { if (e.target === bar || e.target.id === "shared-status" || e.target.id === "shared-dot") bar.classList.toggle("open"); };
    bar.querySelector("#sh-refs").onclick = syncRefs;
    bar.querySelector("#sh-out").onclick = async () => {
      await api("/api/auth/logout", { method: "POST", body: "{}" }).catch(() => {});
      location.reload();
    };
    const inv = bar.querySelector("#sh-invite-btn");
    if (inv) inv.onclick = async () => {
      const name = prompt("Invite who? (name)");
      if (!name) return;
      try {
        const out = await api("/api/admin/invites", { method: "POST",
          body: JSON.stringify({ name, for_existing_name: true }) });
        prompt("Invite code for " + name + " (valid 7 days, one use):", out.invite);
      } catch (e) { banner(friendly(e), 4000); }
    };
  }

  /* ---------- pull / merge ---------- */
  async function pull(first) {
    if (first) setTask("sync", "Loading shared pile…");
    let data;
    try { data = await api("/api/bootstrap"); }
    catch (e) { if (first) failTask("sync", "Couldn't load shared pile (" + friendly(e).slice(0, 90) + ")",
      () => pull(true).catch(() => {})); throw e; }
    if (first) clearTask("sync");
    applyingRemote = true;
    knownRemote.clear();   // bootstrap is authoritative, not localStorage
    try {
      const names = data.people.map(p => p.name);
      if (names.length && JSON.stringify(names) !== JSON.stringify(PEOPLE)) setPeople(names);
      data.people.forEach(p => { if (p.birthdate) state.birthdates[p.name] = p.birthdate; });
      let changed = 0;
      for (const item of data.items) {
        knownRemote.add(item.hash);
        if (pendingPush.has(item.hash)) continue;
        const clean = sanitizeCatalogEntry(item);
        if (!clean) continue;
        const prev = state.catalog.get(item.hash);
        if (!prev || prev.updated !== clean.updated) changed++;
        state.catalog.set(item.hash, clean);
        if (item.preview_url) {
          const cur = state.previews.get(item.hash);
          if (!cur || !cur.startsWith("blob:")) state.previews.set(item.hash, item.preview_url);
        }
        if (item.original_url && !state.videos.has(item.hash))
          state.videos.set(item.hash, item.original_url);
        const local = state.items.find(x => x.hash === item.hash && !x.file);
        if (local) Object.assign(local, {
          people: clean.people, noPeople: clean.noPeople, fav: clean.fav, del: clean.del,
          keeper: clean.keeper, notes: clean.notes, peopleSource: clean.peopleSource,
          autoPeople: clean.autoPeople, faceChecked: clean.faceChecked,
          url: item.original_url || item.preview_url || local.url,
        });
      }
      for (const m of data.memories) state.memories.set(m.id, m);
      saveKnown();
      if (changed || first) { renderLibrary(); renderPiles(); updateSteps(); }
      setStatus(me.name + " · shared ✓", false);
      backfillPreviews(data.items).catch(() => {});
      repairBlackVideoPreviews(data.items).catch(() => {});
      handleLocalOnly();
      return data;
    } finally { applyingRemote = false; }
  }

  /* ---------- push item edits ---------- */
  function queuePush(entry) {
    if (!me || applyingRemote || !entry || !entry.hash) return;
    const prev = pendingPush.get(entry.hash);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(async () => {
      pendingPush.delete(entry.hash);
      if (!knownRemote.has(entry.hash)) return; // upload flow creates it first
      try {
        setStatus("Syncing…", true);
        const out = await api("/api/items/" + entry.hash, { method: "PUT",
          body: JSON.stringify({ entry, version: entry._version }) });
        if (out.item) entry._version = out.item.version;
        setStatus(me.name + " · shared ✓", false);
      } catch (e) { setStatus("Sync failed — will retry", false); setTimeout(() => queuePush(entry), 15000); }
    }, 800);
    pendingPush.set(entry.hash, { entry, timer });
  }

  /* ---------- upload ---------- */
  function putWithProgress(url, blob, onPct) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.upload.onprogress = e => { if (e.lengthComputable) onPct(e.loaded, e.total); };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
        ? resolve(xhr.getResponseHeader("ETag") || "")
        : reject(new Error("upload " + xhr.status));
      xhr.onerror = () => reject(new Error("upload failed"));
      xhr.send(blob);
    });
  }
  async function presign(method, key) {
    const out = await api("/api/presign", { method: "POST", body: JSON.stringify({ method, key }) });
    return out.url;
  }
  async function presignBatch(requests) {
    const urls = [];
    for (let i = 0; i < requests.length; i += 150) {
      const out = await api("/api/presign/batch", { method: "POST",
        body: JSON.stringify({ requests: requests.slice(i, i + 150) }) });
      urls.push(...out.urls);
    }
    return urls;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function withRetry(fn, tries = 3) {
    let last;
    for (let i = 0; i < tries; i++) {
      try { return await fn(); } catch (e) { last = e; await sleep(800 * (i + 1)); }
    }
    throw last;
  }
  /* Pending creates survive a refresh: if an original landed but its
     catalog row didn't, the next load finishes the job. */
  const pendingCreates = new Map(Object.entries(
    JSON.parse(localStorage.getItem("arkpile_pending_creates") || "{}")));
  const savePending = () => { try {
    localStorage.setItem("arkpile_pending_creates", JSON.stringify(Object.fromEntries(pendingCreates)));
  } catch (e) {} };
  function rememberPending(hash, stagingKey, entry) {
    pendingCreates.set(hash, { staging_key: stagingKey, entry, ts: Date.now() });
    savePending();
  }
  function forgetPending(hash) { if (pendingCreates.delete(hash)) savePending(); }

  async function createItem(hash, entry, stagingKey) {
    const out = await withRetry(() => api("/api/items", { method: "POST",
      body: JSON.stringify({ hash, entry, staging_key: stagingKey, preview_key: "" }) }));
    knownRemote.add(hash); saveKnown(); forgetPending(hash);
    const pending = pendingPush.get(hash);
    if (pending) queuePush(pending.entry);
    return out;
  }

  async function localPreviewBlob(cur) {
    if (!cur || typeof cur !== "string") return null;
    if (cur.startsWith("data:") && typeof dataURLToBlob === "function") {
      const b = dataURLToBlob(cur); return b && b.size ? b : null;
    }
    if (cur.startsWith("blob:")) {
      try {
        const b = await (await fetch(cur)).blob();
        return b && b.size ? b : null;
      } catch (e) { return null; }
    }
    return null;
  }
  const previewInFlight = new Set();   // hashes with a preview upload running
  const previewDone = new Set();       // hashes attached this session
  async function attachPreview(item, previewUrl) {
    if (previewInFlight.has(item.hash) || previewDone.has(item.hash)) return false;
    previewInFlight.add(item.hash);
    try {
      let blob = null;
      for (let i = 0; i < 30 && !blob; i++) {
        blob = await localPreviewBlob(state.previews.get(item.hash));
        if (!blob) await sleep(1000);
      }
      if (!blob && typeof makePreviewBlob === "function" && item.file)
        blob = await makePreviewBlob(item).catch(() => null);
      if (!blob) return false;
      await withRetry(() => putWithProgress(previewUrl, blob, () => {}), 2);
      await withRetry(() => api("/api/items/" + item.hash + "/preview", { method: "POST",
        body: JSON.stringify({ preview_key: "previews/" + item.hash + ".jpg" }) }), 2);
      previewDone.add(item.hash);
      return true;
    } catch (e) { return false; /* backfill on next pull retries; never silent there */ }
    finally { previewInFlight.delete(item.hash); }
  }
  /* ---------- preview backfill ----------
     Recovered orphans and items whose preview was not ready at upload
     time used to keep preview_key empty forever, so other devices saw
     placeholders. On every pull, shared items with an original in
     staging but no preview get one: local preview/file first, else
     decode the staging original on this device (HEIC included). */
  let backfillRunning = false, backfillQueued = null;
  const previewAttempted = new Map();  // hash -> last failed attempt ts
  function isVideoItem(item) {
    return /^video\//.test(item.type || "") ||
      /\.(mov|mp4|m4v|webm|3gp)$/i.test(item.name || "");
  }
  function canvasLuminance(canvas) {
    try {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const w = Math.min(32, canvas.width), h = Math.min(32, canvas.height);
      const data = ctx.getImageData(0, 0, w, h).data;
      let sum = 0, n = 0;
      for (let i = 0; i < data.length; i += 16) {
        sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        n++;
      }
      return n ? sum / n : 0;
    } catch (e) { return 255; }
  }
  /* Posters grabbed at t\u22480/1s are often fade-in black frames — the
     black Library tiles. Try several seek points, keep first non-black. */
  async function videoPosterFromUrl(url) {
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.preload = "auto";
    video.crossOrigin = "anonymous";
    // Blob source seeks reliably where a streamed presigned URL may not.
    let objectUrl = "";
    try {
      const res = await fetch(url);
      if (res.ok) { objectUrl = URL.createObjectURL(await res.blob()); }
    } catch (e) {}
    video.src = objectUrl || url;
    video.style.cssText = "position:fixed;width:2px;height:2px;opacity:0;pointer-events:none";
    document.body.appendChild(video);
    const waitEvent = (name, ms) => new Promise(resolve => {
      const t = setTimeout(() => resolve(false), ms);
      video.addEventListener(name, () => { clearTimeout(t); resolve(true); }, { once: true });
    });
    try {
      if (!await waitEvent("loadedmetadata", 15000)) return null;
      await waitEvent("canplay", 8000);
      // Some browsers won't seek a never-played clip; nudge it.
      try { await video.play(); video.pause(); } catch (e) {}
      const dur = isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const times = dur
        ? [...new Set([0.5, 1, dur * 0.25, dur * 0.5, dur * 0.75]
            .map(t => Math.max(0, Math.min(t, Math.max(0, dur - 0.05)))) )]
        : [0.5, 1, 2, 3, 5];   // streamed/WebM: duration unknown
      const seekTo = async t => {
        // Register before seeking and poll currentTime: a stale
        // "seeked" can otherwise resolve before the seek lands.
        const done = waitEvent("seeked", 8000);
        video.currentTime = t;
        await done;
        for (let i = 0; i < 40 && Math.abs(video.currentTime - t) > 0.35; i++)
          await sleep(100);
        return Math.abs(video.currentTime - t) <= 0.35;
      };
      for (const t of times) {
        if (!await seekTo(t)) continue;
        const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        if (canvasLuminance(canvas) < 12) continue;   // fade-in black frame
        return await new Promise(res => canvas.toBlob(res, "image/jpeg", 0.82));
      }
      return null;
    } catch (e) { return null; }
    finally { video.removeAttribute("src"); video.remove();
      if (objectUrl) URL.revokeObjectURL(objectUrl); }
  }
  /* Existing shared video previews may be black posters: check once per
     hash, regenerate from the original at a non-black frame, replace. */
  const blackChecked = new Set(JSON.parse(
    localStorage.getItem("arkpile_preview_checked") || "[]"));
  const saveBlackChecked = () => { try {
    localStorage.setItem("arkpile_preview_checked",
      JSON.stringify([...blackChecked].slice(-2000))); } catch (e) {} };
  let blackRepairRunning = false;
  async function repairBlackVideoPreviews(items) {
    if (blackRepairRunning || !Array.isArray(items)) return;
    const candidates = items.filter(it => it && it.hash && it.preview_url &&
      it.original_url && isVideoItem(it) && !blackChecked.has(it.hash));
    if (!candidates.length) return;
    blackRepairRunning = true;
    let repaired = 0;
    try {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, async () => {
        while (next < candidates.length) {
          const item = candidates[next++];
          try {
            const blob = await (await fetch(item.preview_url)).blob();
            const canvas = await imageToCanvas(blob, 64);
            if (canvasLuminance(canvas) >= 12) { blackChecked.add(item.hash); continue; }
            const poster = (typeof videoPosterBlob === "function"
              ? await videoPosterBlob({ url: item.original_url, duration: item.duration })
              : null) || await videoPosterFromUrl(item.original_url);
            if (!poster) { blackChecked.add(item.hash); continue; }
            const putUrl = await presign("PUT", "previews/" + item.hash + ".jpg");
            await putWithProgress(putUrl, poster, () => {});
            await api("/api/items/" + item.hash + "/preview", { method: "POST",
              body: JSON.stringify({ preview_key: "previews/" + item.hash + ".jpg" }) });
            if (typeof storePreview === "function") storePreview(item.hash, poster).catch(() => {});
            else state.previews.set(item.hash, URL.createObjectURL(poster));
            blackChecked.add(item.hash);
            repaired++;
          } catch (e) { /* retry next pull; not marked checked */ }
        }
      }));
      saveBlackChecked();
      if (repaired) {
        banner("Fixed " + repaired + " black video preview" + (repaired === 1 ? "" : "s") + " \u2713", 4000);
        if (typeof renderLibrary === "function") renderLibrary();
        scheduleDecorate();
      }
    } finally { blackRepairRunning = false; }
  }
  async function previewBlobFor(item, originalUrl) {
    // 1. Preview already on this device (IndexedDB blob / data URL).
    const localBlob = await localPreviewBlob(state.previews.get(item.hash));
    if (localBlob) return localBlob;
    // 2. Local file / keyframe still in the batch.
    const local = state.items.find(x => x.hash === item.hash);
    if (local && local.keyframeThumb && typeof dataURLToBlob === "function") {
      const blob = dataURLToBlob(local.keyframeThumb);
      if (blob && blob.size) return blob;
    }
    if (item.keyframeThumb && typeof dataURLToBlob === "function") {
      const blob = dataURLToBlob(item.keyframeThumb);
      if (blob && blob.size) return blob;
    }
    if (local && local.file && typeof makePreviewBlob === "function") {
      const blob = await makePreviewBlob(local).catch(() => null);
      if (blob && blob.size) return blob;
    }
    // 3. Decode the staging original on this device.
    if (!originalUrl) return null;
    if (isVideoItem(item))
      return (typeof videoPosterBlob === "function"
        ? await videoPosterBlob({ url: originalUrl, duration: item.duration })
        : null) || videoPosterFromUrl(originalUrl);
    const res = await fetch(originalUrl);
    if (!res.ok) throw new Error("original download " + res.status);
    const original = await res.blob();
    const canvas = await imageToCanvas(original, 800); // HEIC decodes on-device
    return await new Promise(res2 => canvas.toBlob(res2, "image/jpeg", 0.82));
  }
  async function backfillPreviews(items) {
    if (!me || !Array.isArray(items)) return;
    if (backfillRunning || uploading) { backfillQueued = items; return; }
    const now = Date.now();
    const candidates = items.filter(it => it && it.hash && it.staging_key && !it.preview_key &&
      !previewDone.has(it.hash) && !previewInFlight.has(it.hash) &&
      now - (previewAttempted.get(it.hash) || 0) > 10 * 60e3);
    if (!candidates.length) return;
    backfillRunning = true;
    try {
      // Let the app finish loading local previews before deciding a
      // preview must be regenerated from the original.
      for (let i = 0; i < 30 && state.catalogLoading; i++) await sleep(500);
      const saveData = !!(navigator.connection && navigator.connection.saveData);
      const jobs = candidates.map(item => {
        const cur = state.previews.get(item.hash);
        const local = state.items.find(x => x.hash === item.hash);
        const hasLocal = !!((cur && (cur.startsWith("blob:") || cur.startsWith("data:"))) ||
          (local && (local.file || local.keyframeThumb)) || item.keyframeThumb);
        return { item, hasLocal, needsOriginal: !hasLocal };
      });
      const runnable = jobs.filter(j => j.hasLocal || !saveData);
      const deferred = jobs.length - runnable.length;
      if (!runnable.length) {
        const fresh = jobs.filter(j => !previewAttempted.has(j.item.hash));
        jobs.forEach(j => previewAttempted.set(j.item.hash, Date.now()));
        if (fresh.length)
          banner("Previews for " + deferred + " shared photo" + (deferred === 1 ? "" : "s") +
            " deferred on data saver — they will add on Wi-Fi", 6000);
        return;
      }
      // One round-trip: preview PUT for all, original GET only where needed.
      const requests = [];
      runnable.forEach(j => {
        j.putIdx = requests.length;
        requests.push({ method: "PUT", key: "previews/" + j.item.hash + ".jpg" });
        // Always presign the original too: if the local preview turns
        // out unreadable, decode-from-original is the fallback.
        j.getIdx = requests.length;
        requests.push({ method: "GET", key: j.item.staging_key });
      });
      const urls = await presignBatch(requests);
      let done = 0, failed = 0, settled = 0, lastBanner = 0, firstError = "";
      const progress = () => {
        const t = Date.now();
        if (t - lastBanner < 400 && settled < runnable.length) return;
        lastBanner = t;
        setStatus("Adding previews " + settled + "/" + runnable.length + "…", true);
        setTask("previews", "Adding previews " + settled + " of " + runnable.length,
          runnable.length ? settled / runnable.length * 100 : 100);
      };
      progress();
      let next = 0;
      const lanes = Math.min(3, uploadConcurrency(), runnable.length);
      await Promise.all(Array.from({ length: lanes }, async () => {
        while (next < runnable.length) {
          const job = runnable[next++];
          const { item } = job;
          previewInFlight.add(item.hash);
          try {
            const blob = await previewBlobFor(item,
              job.getIdx != null ? urls[job.getIdx] : "");
            if (!blob || !blob.size) throw new Error("could not make preview");
            await withRetry(() => putWithProgress(urls[job.putIdx], blob, () => {}), 2);
            await withRetry(() => api("/api/items/" + item.hash + "/preview", { method: "POST",
              body: JSON.stringify({ preview_key: "previews/" + item.hash + ".jpg" }) }), 2);
            previewDone.add(item.hash);
            previewAttempted.delete(item.hash);
            if (typeof storePreview === "function") storePreview(item.hash, blob).catch(() => {});
            else state.previews.set(item.hash, URL.createObjectURL(blob));
            done++;
          } catch (e) {
            failed++;
            if (!firstError) firstError = friendly(e).slice(0, 90);
            previewAttempted.set(item.hash, Date.now());
          } finally {
            previewInFlight.delete(item.hash);
            settled++;
            progress();
          }
        }
      }));
      setStatus(me.name + " · shared ✓", false);
      if (done && typeof renderLibrary === "function") renderLibrary();
      if (failed) failTask("previews",
        "Previews: " + done + " added, " + failed + " failed" +
          (firstError ? " (" + firstError + ")" : ""),
        () => { previewAttempted.clear(); pull(false).catch(() => {}); });
      else clearTask("previews");
      banner(failed
        ? "Previews added for " + done + " photo" + (done === 1 ? "" : "s") + " ✓ — " +
          failed + " couldn't be added" + (firstError ? " (" + firstError + ")" : "") +
          "; tap Retry in the status bar"
        : "Previews added for " + done + " shared photo" + (done === 1 ? "" : "s") + " ✓" +
          (deferred ? " (" + deferred + " deferred on data saver)" : ""),
        failed ? 8000 : 4500);
    } catch (e) {
      failTask("previews", "Couldn't add previews (" + friendly(e).slice(0, 90) + ")",
        () => pull(false).catch(() => {}));
      banner("Couldn't add previews — " + friendly(e) + " Tap Retry in the status bar.", 7000);
    } finally {
      backfillRunning = false;
      if (backfillQueued) { const q = backfillQueued; backfillQueued = null; backfillPreviews(q); }
    }
  }
  async function uploadMultipart(item, stagingKey, onLoaded) {
    const partSize = 8 * 1024 * 1024;
    const parts = Math.ceil(item.file.size / partSize);
    const mp = action => api("/api/presign/multipart", { method: "POST",
      body: JSON.stringify({ action, key: stagingKey, upload_id: uploadId }) }).then(o => o.url);
    let uploadId = "";
    const createUrl = await api("/api/presign/multipart", { method: "POST",
      body: JSON.stringify({ action: "create", key: stagingKey }) }).then(o => o.url);
    const createRes = await fetch(createUrl, { method: "POST" });
    if (!createRes.ok) throw new Error("multipart start " + createRes.status);
    const m = (await createRes.text()).match(/<UploadId>([^<]+)<\/UploadId>/);
    if (!m) throw new Error("multipart start: no upload id");
    uploadId = m[1];
    try {
      const partUrls = await Promise.all(Array.from({ length: parts }, (_, i) =>
        api("/api/presign/multipart", { method: "POST", body: JSON.stringify({
          action: "part", key: stagingKey, upload_id: uploadId, part_number: i + 1 }) })
          .then(o => o.url)));
      const etags = new Array(parts);
      const loaded = new Array(parts).fill(0);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, parts) }, async () => {
        while (next < parts) {
          const i = next++;
          const slice = item.file.slice(i * partSize, Math.min(item.file.size, (i + 1) * partSize));
          etags[i] = await withRetry(() => putWithProgress(partUrls[i], slice,
            (l) => { loaded[i] = l; onLoaded(loaded.reduce((a, b) => a + b, 0)); }), 2);
          loaded[i] = slice.size; onLoaded(loaded.reduce((a, b) => a + b, 0));
        }
      }));
      const xml = "<CompleteMultipartUpload>" + etags.map((e, i) =>
        `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join("") +
        "</CompleteMultipartUpload>";
      const completeRes = await fetch(await mp("complete"),
        { method: "POST", body: xml, headers: { "Content-Type": "application/xml" } });
      const text = await completeRes.text();
      if (!completeRes.ok || /<Error>/.test(text)) throw new Error("multipart complete failed");
    } catch (e) {
      fetch(await mp("abort").catch(() => ""), { method: "DELETE" }).catch(() => {});
      throw e;
    }
  }
  function uploadConcurrency() {
    const c = navigator.connection || {};
    if (c.saveData) return 2;
    if (/slow-2g|2g/.test(c.effectiveType || "")) return 2;
    if ((c.effectiveType || "") === "3g" || (c.downlink && c.downlink < 2)) return 3;
    return 6;
  }
  let uploading = false, uploadAgain = false;
  async function uploadNewItems() {
    if (uploading) { uploadAgain = true; return; }
    uploading = true;
    try {
      do { uploadAgain = false; await uploadBatch(); } while (uploadAgain);
    } finally {
      uploading = false;
      if (backfillQueued) { const q = backfillQueued; backfillQueued = null; backfillPreviews(q); }
    }
  }
  async function uploadBatch() {
    const mine = state.items.filter(x => x.file && x.hash && !knownRemote.has(x.hash));
    if (!mine.length) return;
    let existing = [], staging = {};
    try {
      const out = await api("/api/items/check", { method: "POST",
        body: JSON.stringify({ hashes: mine.map(x => x.hash), check_staging: true }) });
      existing = out.existing || []; staging = out.staging || {};
    } catch (e) { /* offline: try uploads anyway */ }
    const todo = [];
    let recovered = 0;
    for (const item of mine) {
      if (existing.includes(item.hash)) { knownRemote.add(item.hash); forgetPending(item.hash); continue; }
      if (staging[item.hash]) {
        // Original already in the bucket — just create the row.
        try {
          await createItem(item.hash, catalogEntryFor(item), staging[item.hash]);
          recovered++;
          presign("PUT", "previews/" + item.hash + ".jpg")
            .then(u => attachPreview(item, u)).catch(() => {});
        } catch (e) { todo.push(item); }
        continue;
      }
      todo.push(item);
    }
    saveKnown();
    if (!todo.length) {
      if (recovered) banner("Shared pile updated ✓ (" + recovered + " recovered)", 3500);
      pull(false).catch(() => {});
      return;
    }
    const jobs = todo.map(item => {
      const safeName = item.name.replace(/[^\w.\-]+/g, "_").slice(-80);
      return { item, stagingKey: "staging/" + item.hash + "/" + safeName,
        previewKey: "previews/" + item.hash + ".jpg", loaded: 0 };
    });
    let urls;
    try {
      urls = await presignBatch(jobs.flatMap(j => [
        { method: "PUT", key: j.stagingKey }, { method: "PUT", key: j.previewKey }]));
    } catch (e) {
      failTask("upload", "Upload couldn't start (" + friendly(e).slice(0, 90) + ")",
        () => uploadNewItems().catch(() => {}));
      banner("Couldn't start upload — " + friendly(e), 5000);
      return;
    }
    jobs.forEach((j, i) => { j.stagingUrl = urls[i * 2]; j.previewUrl = urls[i * 2 + 1]; });
    const totalBytes = jobs.reduce((a, j) => a + (j.item.file.size || 0), 0) || 1;
    let done = 0, failed = 0, lastBanner = 0;
    const progress = () => {
      const now = Date.now();
      if (now - lastBanner < 300 && done < jobs.length) return;
      lastBanner = now;
      const loaded = jobs.reduce((a, j) => a + j.loaded, 0);
      const pct = Math.min(100, Math.round(loaded / totalBytes * 100));
      setStatus("Uploading " + done + "/" + jobs.length + "…", true);
      setTask("upload", "Uploading " + done + " of " + jobs.length + " · " + pct + "%", pct);
    };
    progress();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(uploadConcurrency(), jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        const { item } = job;
        try {
          const entry = catalogEntryFor(item);
          rememberPending(item.hash, job.stagingKey, entry);
          if (item.file.size > 25 * 1024 * 1024)
            await uploadMultipart(item, job.stagingKey, l => { job.loaded = l; progress(); });
          else
            await withRetry(() => putWithProgress(job.stagingUrl, item.file,
              l => { job.loaded = l; progress(); }), 2);
          job.loaded = item.file.size;
          // Row first, preview after — no orphan originals.
          await createItem(item.hash, entry, job.stagingKey);
          attachPreview(item, job.previewUrl);
          done++;
        } catch (e) {
          failed++;
          banner("Couldn't upload " + item.name + " — " + friendly(e) +
            " It stays on this device; re-add to retry.", 6000);
        }
        progress();
      }
    }));
    setStatus(me.name + " · shared ✓", false);
    if (failed) failTask("upload", "Upload: " + done + " done, " + failed + " failed — re-add to retry",
      () => uploadNewItems().catch(() => {}));
    else clearTask("upload");
    banner(failed
      ? "Shared pile updated ✓ — " + failed + " didn't upload, re-add to retry"
      : "Shared pile updated ✓ (" + (done + recovered) + ")", 4000);
    decorateSyncUI();
    pull(false).catch(() => {});
  }
  /* Recover originals that landed without a catalog row (interrupted
     batch, refresh mid-upload): local catalog + staging lookup. */
  let reconciled = false;
  async function reconcileOrphans() {
    if (reconciled || !me) return;
    reconciled = true;
    try {
      const candidates = new Map();
      for (const [hash, p] of pendingCreates)
        if (!knownRemote.has(hash)) candidates.set(hash, p);
      for (const [hash, entry] of state.catalog)
        if (!knownRemote.has(hash) && !candidates.has(hash))
          candidates.set(hash, { staging_key: "", entry });
      const hashes = [...candidates.keys()].slice(0, 200);
      if (!hashes.length) return;
      setTask("recovery", "Checking for uploaded photos to recover…");
      const out = await api("/api/items/check", { method: "POST",
        body: JSON.stringify({ hashes, check_staging: true }) });
      const existing = new Set(out.existing || []), staging = out.staging || {};
      let recovered = 0;
      for (const hash of hashes) {
        if (existing.has(hash)) { knownRemote.add(hash); forgetPending(hash); continue; }
        const key = staging[hash] || candidates.get(hash).staging_key;
        if (!staging[hash]) continue; // original never landed; needs the file again
        const entry = candidates.get(hash).entry;
        if (!entry) continue;
        await createItem(hash, entry, key);
        recovered++;
        const local = state.items.find(x => x.hash === hash);
        if (local) presign("PUT", "previews/" + hash + ".jpg")
          .then(u => attachPreview(local, u)).catch(() => {});
      }
      saveKnown();
      clearTask("recovery");
      handleLocalOnly();
      if (recovered) {
        banner("Recovered " + recovered + " photo" + (recovered === 1 ? "" : "s") +
          " already uploaded ✓", 4500);
        pull(false).catch(() => {});
      }
    } catch (e) { reconciled = false;
      failTask("recovery", "Recovery check failed (" + friendly(e).slice(0, 90) + ")",
        () => reconcileOrphans()); }
  }

  /* ---------- face reference sync (D2) ---------- */
  async function syncRefs() {
    try {
      setStatus("Syncing faces…", true);
      setTask("faces", "Syncing face references…");
      const data = await api("/api/bootstrap");
      const serverIds = new Set(data.refs.map(r => r.id));
      const refs = loadRefs();
      let uploaded = 0, downloaded = 0, failed = 0, repaired = 0;
      const skippedNoThumb = {};   // person -> count, reported, never silent
      // A thumb-less reference (e.g. thumbs stripped by an old storage-quota
      // fallback) can sometimes be repaired: if its source photo is in the
      // catalog with a preview, re-detect faces there and crop the one whose
      // descriptor matches this reference.
      async function repairThumb(person, ref) {
        try {
          if (!ref.name || !ref.d || !ref.d.length) return false;
          let previewUrl = "";
          for (const [hash, entry] of state.catalog) {
            if (entry && entry.name === ref.name && state.previews.get(hash)) {
              previewUrl = state.previews.get(hash); break;
            }
          }
          if (!previewUrl) return false;
          const blob = await (await fetch(previewUrl)).blob();
          const canvas = await imageToCanvas(blob, 1024);
          const found = await detectFacesInCanvas(canvas, {});
          let best = -1, bestDist = Infinity;
          (found.faces || []).forEach((d, i) => {
            if (!d) return;
            let sum = 0;
            for (let k = 0; k < Math.min(d.length, ref.d.length); k++) {
              const diff = d[k] - ref.d[k]; sum += diff * diff;
            }
            const dist = Math.sqrt(sum);
            if (dist < bestDist) { bestDist = dist; best = i; }
          });
          if (best < 0 || bestDist > 0.45) return false;
          const thumb = makeFaceThumb(canvas, found.boxes[best]);
          if (!thumb) return false;
          ref.thumb = thumb;
          return true;
        } catch (e) { return false; }
      }
      // upload local crops that the server doesn't have
      for (const person of PEOPLE) {
        for (const ref of refs[person] || []) {
          if (!ref.id) ref.id = "ref-" + Math.random().toString(36).slice(2, 10);
          if (serverIds.has(ref.id)) continue;
          if (!ref.thumb) {
            if (await repairThumb(person, ref)) repaired++;
            else { skippedNoThumb[person] = (skippedNoThumb[person] || 0) + 1; continue; }
          }
          const blob = dataURLToBlob(ref.thumb);
          if (!blob) { skippedNoThumb[person] = (skippedNoThumb[person] || 0) + 1; continue; }
          try {
            const key = "face-references/" + person + "/" + ref.id + ".jpg";
            await putWithProgress(await presign("PUT", key), blob, () => {});
            await api("/api/refs", { method: "POST",
              body: JSON.stringify({ id: ref.id, person, src: ref.src, key }) });
            uploaded++;
          } catch (e) { failed++; }
        }
      }
      if (uploaded || repaired) saveRefs(refs);
      // download crops this device lacks; descriptors generated locally
      const localIds = new Set();
      PEOPLE.forEach(p => (refs[p] || []).forEach(r => { if (r.id) localIds.add(r.id); }));
      const missing = data.refs.filter(r => !localIds.has(r.id) && PEOPLE.includes(r.person));
      if (missing.length) {
        setTask("faces", "Learning " + missing.length + " face reference" + (missing.length === 1 ? "" : "s") + " on this device…");
        banner("Learning " + missing.length + " shared face reference" + (missing.length === 1 ? "" : "s") + " on this device…");
        const faceapi = await loadFaceLib();
        for (const r of missing) {
          try {
            const blob = await (await fetch(r.url)).blob();
            const img = await createImageBitmap(blob).catch(() => null);
            let el = img;
            if (!el) {
              el = new Image(); el.src = URL.createObjectURL(blob);
              await el.decode();
            }
            const det = await faceapi.detectSingleFace(el, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.3 }))
              .withFaceLandmarks().withFaceDescriptor();
            if (!det) { failed++; continue; }
            const thumb = await new Promise(res => {
              const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob);
            });
            refs[r.person].push({ d: Array.from(det.descriptor), name: "", thumb,
              src: r.src === "learned" ? "learned" : "enrolled", id: r.id, ts: Date.now() });
            downloaded++;
          } catch (e) { failed++; }
        }
        if (downloaded) { saveRefs(refs); renderFaceRefs(); }
      }
      setStatus(me.name + " · shared ✓", false);
      if (failed) failTask("faces", "Face sync: " + failed + " failed", () => syncRefs());
      else clearTask("faces");
      const skipNote = Object.entries(skippedNoThumb)
        .map(([p, n]) => n + " of " + p + "'s couldn't sync (no crop on this device — re-enrol to share)")
        .join("; ");
      banner("Face references synced: " + uploaded + " up, " + downloaded + " learned here" +
        (repaired ? ", " + repaired + " repaired" : "") +
        (failed ? ", " + failed + " failed" : "") +
        (skipNote ? ". " + skipNote : "") + (skipNote ? "" : " ✓"), skipNote ? 9000 : 5000);
    } catch (e) {
      setStatus("Face sync failed", false);
      failTask("faces", "Face sync failed (" + friendly(e).slice(0, 90) + ")", () => syncRefs());
      banner("Face sync failed — " + friendly(e), 5000);
    }
  }

  /* ---------- hooks into the app ---------- */
  function installHooks() {
    const origCatalogPut = catalogPut;
    catalogPut = function (entry) {
      const r = origCatalogPut(entry);
      queuePush(entry);
      scheduleDecorate();
      return r;
    };
    const origAddFiles = addFiles;
    addFiles = async function (fileList, sourceLabel) {
      const r = await origAddFiles(fileList, sourceLabel);
      uploadNewItems().catch(() => {});
      return r;
    };
    const origSetPeople = setPeople;
    setPeople = function (names) {
      origSetPeople(names);
      if (me && !applyingRemote) pushPeople();
    };
    const origSaveBirthdates = saveBirthdatesPersist;
    saveBirthdatesPersist = async function () {
      const r = await origSaveBirthdates();
      if (me && !applyingRemote) pushPeople();
      return r;
    };
    const origMemoryPut = memoryPut;
    memoryPut = async function (mem) {
      const r = await origMemoryPut(mem);
      if (me && !applyingRemote)
        api("/api/memories/" + mem.id, { method: "PUT", body: JSON.stringify({ memory: mem }) }).catch(() => {});
      return r;
    };
    const origMemoryDelete = memoryDeletePersist;
    memoryDeletePersist = async function (id) {
      const r = await origMemoryDelete(id);
      if (me && !applyingRemote) api("/api/memories/" + id, { method: "DELETE" }).catch(() => {});
      return r;
    };
  }
  let peopleTimer = null;
  function pushPeople() {
    clearTimeout(peopleTimer);
    peopleTimer = setTimeout(() => {
      api("/api/people", { method: "PUT", body: JSON.stringify({
        people: PEOPLE.map(name => ({ name, birthdate: state.birthdates[name] || "" })),
      })}).catch(() => banner("People sync failed — will retry on next change", 4000));
    }, 600);
  }

  async function startShared() {
    showBar();
    installHooks();
    setStatus("Loading shared pile…", true);
    try { await pull(true); reconcileOrphans(); } catch (e) { banner("Couldn't load shared pile — " + friendly(e), 5000); }
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (!document.hidden) pull(false).catch(() => {}); }, 30000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pull(false).catch(() => {});
    });
  }

  // boot: who am I?
  api("/api/me").then(out => { me = out.user; startShared(); })
    .catch(() => showOverlay());
})();
