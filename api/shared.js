/* ArkPile shared mode — injected by the Worker on the shared origin only.
   The GitHub Pages build never loads this file and stays fully local.
   Face descriptors stay on this device: sync sends tags, box
   coordinates/labels, and reference-photo crops only. */
(function () {
  "use strict";
  window.__arkpileBooted = true; // watchdog checks __arkpileUiReady, not this
  window.__arkpileSharedMode = true;
  document.documentElement.classList.add("arkpile-shared-mode");
  const $s = sel => document.querySelector(sel);
  let me = null, applyingRemote = false, pollTimer = null;
  /* End-to-end trace ids: session per page load (minted in boot
     script), activity per upload/face/Promote/auth/test run. */
  if (!window.__arkpileSessionId)
    window.__arkpileSessionId = "s-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 12);
  if (!window.__arkpileCurrentActivity)
    window.__arkpileCurrentActivity = window.__arkpileSessionId;
  /* A labelled test survives reload: A test is marked,
     reloads, enrols — without this the enrolment ran under a fresh
     boot-sync activity and recent-test showed nothing (30 Dec).
     Restore a test activity marked within the last 2 hours. */
  try {
    const savedTest = JSON.parse(localStorage.getItem("arkpile_test_activity") || "null");
    if (savedTest && /^test-[A-Za-z0-9-]{7,63}$/.test(savedTest.aid || "") &&
        Date.now() - (savedTest.at || 0) < 2 * 3600e3)
      window.__arkpileCurrentActivity = savedTest.aid;
  } catch (e) {}
  /* Test-activity inheritance (upload6): a labelled test owns every
     child activity (upload/face/preview/promote/sync/auth) until it
     expires or a new test is marked, so "debug upload6" is one
     timeline instead of 44 test rows + 440 time-window rows. The
     boot watchdog defines a minter first, so always override it. */
  window.__arkpileNewActivity = kind => {
    if (kind !== "test" && window.__arkpileActiveTestActivity) {
      const testAid = window.__arkpileActiveTestActivity();
      if (testAid) { window.__arkpileCurrentActivity = testAid; return testAid; }
    }
    const id = String(kind || "act").replace(/[^a-z0-9-]/gi, "").slice(0, 16) +
      "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
    window.__arkpileCurrentActivity = id; return id;
  };
  /* The active labelled test, if any: current activity, or the saved
     marker (a face-check/upload sub-activity may have clobbered the
     current id since marking). Ref sync uses this so enrolment ->
     reference sync stays one trace (enrollment2, 30 Dec: sync ran
     under a separate face- activity and recent-test ended early). */
  window.__arkpileActiveTestActivity = () => {
    if (/^test-/.test(window.__arkpileCurrentActivity || ""))
      return window.__arkpileCurrentActivity;
    try {
      const saved = JSON.parse(localStorage.getItem("arkpile_test_activity") || "null");
      if (saved && /^test-[A-Za-z0-9-]{7,63}$/.test(saved.aid || "") &&
          Date.now() - (saved.at || 0) < 2 * 3600e3)
        return saved.aid;
    } catch (e) {}
    return "";
  };
  window.__arkpileTrace = () => ({ session_id: window.__arkpileSessionId,
    activity_id: window.__arkpileCurrentActivity });
  /* Bounded lanes: run worker over items with at most `lanes` in
     flight. Ref sync uploads were sequential presign->PUT->POST per
     crop (~1.8s each, 37s for 20 on 30 Dec); lanes overlap the
     round trips while the global PUT semaphore still caps S3. */
  window.__arkpileRunLanes = async (items, lanes, worker) => {
    let cursor = 0;
    const lane = async () => {
      while (cursor < items.length) {
        const i = cursor++;
        await worker(items[i], i);
      }
    };
    const n = Math.max(1, Math.min(lanes || 1, items.length));
    await Promise.all(Array.from({ length: n }, lane));
  };
  /* Labelled test marker: Andrew taps/asks "debug my recent test",
     everything after this beacon shares the test activity id until
     the next activity starts, and admin timeline can fetch it by
     label or as the most recent test. */
  window.__arkpileMarkTest = label => {
    const clean = String(label || "test").replace(/[^A-Za-z0-9 _-]/g, "")
      .trim().slice(0, 60) || "test";
    const aid = window.__arkpileNewActivity("test");
    try { localStorage.setItem("arkpile_test_activity",
      JSON.stringify({ aid, label: clean, at: Date.now() })); } catch (e) {}
    try { beacon("test-start", "label=" + clean.replace(/\s+/g, "-"), true, aid); } catch (e) {}
    return aid;
  };
  const pendingPush = new Map();       // hash -> {entry, timer}
  /* Durable push outbox (1 Jan added video): pending pushes were
     memory-only, so a push that errored while hidden / before a
     reload vanished; the next pull then overwrote the local catalog
     with the server copy and detection boxes/faceChecked silently
     reverted (local unchecked=0, server faceChecked=false, 0 boxes).
     Every queued push snapshots entry + diff base to localStorage,
     clears only on ack, and replays after the first pull. */
  const PUSH_OUTBOX_KEY = "arkpile_push_outbox_v1";
  const pushOutbox = (() => { try {
    const o = JSON.parse(localStorage.getItem(PUSH_OUTBOX_KEY) || "{}");
    return o && typeof o === "object" ? o : {}; } catch (e) { return {}; } })();
  const savePushOutbox = () => { try {
    localStorage.setItem(PUSH_OUTBOX_KEY, JSON.stringify(pushOutbox));
  } catch (e) {} };
  window.__arkpilePushOutbox = pushOutbox;
  const pushInFlight = new Map();      // hash -> promise (serialize per item)
  const ackedPushSig = new Map();      // hash -> signature server last acked/merged
  const ackedPushEntry = new Map();    // hash -> entry server last acked/merged (diff base)
  const knownRemote = new Set(JSON.parse(localStorage.getItem("arkpile_shared_known") || "[]")); window.__arkpileKnownRemote = knownRemote;
  window.__arkpileIsShared = hash => knownRemote.has(hash);
  /* Boot sync must settle before any local-only UI: knownRemote is
     incomplete until persisted set loads + first pull merges, and a
     delta boot (seen=0) otherwise flashes "N on this phone" + re-add
     banner for items that are in fact shared (Andrew's 9 videos). */
  let syncSettled = false; window.__arkpileSyncSettled = false;
  const isTestName = n => /^e2e[-_]/i.test(n || "");
  /* Persist knownRemote in IndexedDB (localStorage too small at 200k
     hashes; memory-only lost upload additions across boots). */
  const knownDb = () => new Promise((res, rej) => {
    const rq = indexedDB.open("arkpile-shared", 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
  const knownReady = (async () => {
    try {
      const db = await knownDb();
      const saved = await new Promise((res, rej) => {
        const rq = db.transaction("kv").objectStore("kv").get("knownRemote");
        rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
      });
      if (Array.isArray(saved)) saved.forEach(h => knownRemote.add(h));
    } catch (e) {}
  })();
  let saveKnownTimer = null;
  const saveKnown = () => {
    clearTimeout(saveKnownTimer);
    saveKnownTimer = setTimeout(async () => {
      try {
        const db = await knownDb();
        db.transaction("kv", "readwrite").objectStore("kv")
          .put([...knownRemote], "knownRemote");
      } catch (e) {}
    }, 400);
  };

  const css = document.createElement("style");
  css.textContent = `
    /* Floating pill top-right, logo left (Andrew): smaller font so both
       fit one row; max-width reserves the lockup, status ellipsises. */
    #shared-bar{min-width:0;justify-content:center;animation:sharedFade .45s ease both;position:fixed;top:calc(env(safe-area-inset-top,0px) + 10px);right:16px;z-index:9000;cursor:pointer;
      display:flex;gap:5px;align-items:center;background:var(--surface,#fffdf6);border:1px solid var(--line,#e2d5b8);
      border-radius:999px;padding:6px 10px;min-height:34px;box-sizing:border-box;font-weight:600;font-size:11px;line-height:1.2;font-family:inherit;max-width:min(44vw,196px);color:#3d3627;white-space:nowrap;
      box-shadow:0 4px 18px rgba(61,54,39,.16);backdrop-filter:blur(6px);color:var(--ink,#3d3627)}
    #shared-bar button{border:0;border-radius:999px;background:#3e7c59;color:#fff;font:700 12px inherit;
      padding:6px 10px;cursor:pointer}
    #shared-bar button.ghost{background:transparent;color:#3e7c59}
    #shared-bar:not(.open) button{display:none}
    #shared-bar.open{flex-direction:column;align-items:stretch;border-radius:20px;padding:14px;min-width:220px;max-width:calc(100vw - 32px);
      transform-origin:top right;animation:sharedMenuIn 160ms cubic-bezier(0.23,1,0.32,1) both}
    @keyframes sharedMenuIn{from{opacity:0;transform:scale(.95) translateY(-4px)}to{opacity:1;transform:none}}
    #shared-bar.open button{display:block;width:100%;padding:12px 14px;font-size:15px;text-align:left}
    #shared-bar.open #sh-refs{background:#3e7c59;color:#fff}
    #shared-status{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #shared-bar .dot{width:7px;height:7px;border-radius:50%;background:#3e7c59;flex:none}
    #shared-bar .dot.busy{background:#d99a3d;animation:sharedPulse 1.2s ease-in-out infinite}
    @keyframes sharedFade{from{opacity:0}to{opacity:1}}
    @keyframes sharedPulse{0%,100%{opacity:1}50%{opacity:.35}}
    #shared-overlay{position:fixed;inset:0;z-index:10000;background:#f7f2e7;display:flex;
      align-items:center;justify-content:center;padding:20px;font-family:inherit}
    #shared-overlay .card{background:#fffdf6;border:1px solid #e2d5b8;border-radius:20px;max-width:380px;
      width:100%;padding:28px 24px;box-shadow:0 12px 40px rgba(61,54,39,.14);text-align:center}
    #shared-overlay h1{font-size:24px;margin:0 0 4px;color:#3d3627}
    #shared-overlay p{color:#6b6250;font-size:15px;line-height:1.45}
    #shared-overlay button{width:100%;border:0;border-radius:12px;background:#3e7c59;color:#fff;
      font:700 16px system-ui;padding:14px;cursor:pointer;margin-top:10px}
    #shared-overlay button.secondary{background:#efe6cf;color:#3d3627}
    #shared-overlay input{width:100%;box-sizing:border-box;border:1.5px solid #d8c9a3;border-radius:12px;
      padding:13px;font-size:15px;text-align:center;letter-spacing:2px;text-transform:uppercase;margin-top:14px}
    #shared-overlay .err{color:#b5452f;min-height:20px;font-size:13px}
    #shared-banner{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 150px);
      z-index:9000;background:#3d3627;color:#fff8e8;border-radius:12px;padding:10px 16px;
      font:600 13.5px system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);max-width:92vw;text-align:center;
      animation:sharedToastIn 400ms ease both}
    @keyframes sharedToastIn{from{opacity:0;transform:translate(-50%,150%)}to{opacity:1;transform:translate(-50%,0)}}
    #shared-statusbar{position:fixed;left:50%;transform:translateX(-50%);
      bottom:calc(env(safe-area-inset-bottom,0px) + 96px);z-index:8999;width:min(92vw,520px);box-sizing:border-box;
      background:var(--surface,#fffdf6);border:1px solid var(--line,#e2d5b8);border-radius:999px;
      padding:7px 14px;font:600 12.5px/1.25 system-ui,sans-serif;color:var(--ink,#3d3627);
      box-shadow:0 4px 16px rgba(61,54,39,.16);display:none;align-items:center;gap:10px;
      overflow:hidden;pointer-events:none}
    #shared-statusbar.show{display:flex}
    #shared-statusbar .fill{position:absolute;inset:0;width:0;background:rgba(62,124,89,.16);
      transition:width .35s linear}
    #shared-statusbar.failed .fill{background:rgba(181,69,47,.14);width:100%}
    #shared-statusbar .label{position:relative;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #shared-statusbar button{position:relative;pointer-events:auto;border:0;border-radius:999px;
      background:#b5452f;color:#fff;font:700 12px inherit;padding:5px 11px;cursor:pointer;flex:none}
    #shared-statusbar button.dismiss{background:transparent;color:#6b6250;font-size:15px;
      line-height:1;width:44px;height:44px;min-width:44px;min-height:44px;padding:0;margin:-8px -10px -8px -6px;
      display:grid;place-items:center;border-radius:50%}
    .mock-pill{visibility:hidden}
    .shared-phone-only{position:absolute;left:6px;bottom:6px;z-index:3;background:rgba(61,54,39,.88);
      color:#fff8e8;border-radius:999px;padding:3px 8px;font:700 12px inherit;pointer-events:none}
    .tile-media{position:relative}
    #viewer-sync-state{font:600 13px inherit;color:#3e7c59;margin-top:2px}
    #viewer-sync-state.local-only{color:#b5452f}
    @media (max-width:380px){#shared-bar{font-size:10.5px;right:12px;max-width:42vw}#sh-version{display:none}}
    @media (prefers-reduced-motion:reduce){#shared-bar{animation:none}
      #shared-bar.open{animation:sharedFade 160ms ease both}
      #shared-bar .dot.busy{animation:none}
      #shared-banner{animation:sharedFade 240ms ease both}
      #shared-statusbar .fill{transition:none}}`;
  document.head.appendChild(css);
  try { if (localStorage.getItem("arkpile_session_known")) document.documentElement.classList.add("arkpile-shared-known"); } catch (e) {}
  const fixCopy = () => { document.querySelectorAll("p,div,span").forEach(el => {
    if (el.children.length) return;
    if (el.textContent.includes("Everything happens on this device")) el.textContent = el.textContent.replace("Everything happens on this device.", "Face detection stays on this device; photos go to your shared family pile.");
    if (el.textContent.trim() === "ON THIS DEVICE") { if (el.style.display !== "none") el.style.display = "none"; return; }
    if (el.textContent.includes("Stored only on this device")) el.textContent = el.textContent.replace("Stored only on this device.", "Shared with your family pile.");
  }); };
  /* Coalesced: fixCopy scans the DOM, so never run it per-mutation —
     an unthrottled observer can peg the main thread and freeze paint
     (stuck PWA splash). At most one scan per 400ms. */
  let fixCopyTimer = null;
  new MutationObserver(() => {
    scheduleDecorate();
    if (fixCopyTimer) return;
    fixCopyTimer = setTimeout(() => { fixCopyTimer = null; try { fixCopy(); } catch (e) {} }, 400);
  }).observe(document.documentElement, {childList:true, subtree:true});

  function banner(msg, ms) {
    let el = $s("#shared-banner");
    if (!el) { el = document.createElement("div"); el.id = "shared-banner"; document.body.appendChild(el); }
    el.textContent = msg; el.style.display = "block";
    clearTimeout(el._t);
    if (ms) el._t = setTimeout(() => { el.style.display = "none"; }, ms);
  }

  /* Error boundary: never crash silently. Surface once per message. */
  const seenErrors = new Set();
  function reportError(label, err) {
    const msg = String((err && err.message) || err || "unknown").slice(0, 120);
    if (seenErrors.has(msg)) return; seenErrors.add(msg);
    /* Spurious passkey prompt errors with a valid session are not user
       errors: never toast them when signed in / session known. */
    if (/NotAllowed|passkey|credentials/i.test(msg) &&
        (me || localStorage.getItem("arkpile_session_known"))) return;
    /* Single error surface: banner only, no duplicate Retry status bar. */
    try { beacon("client-error", label + ": " + msg); } catch (e) {}
    /* Face-learning on a tainted canvas fails soft by design (tag still
       saves); never alarm with the snag banner for it. */
    if (/texSubImage2D|Tainted canvas/i.test(msg)) return;
    try { banner("ArkPile hit a snag — photos are safe; refresh to retry", 9000); } catch (e) {}
  }
  window.addEventListener("error", e => reportError("error", e.error || e.message));
  window.addEventListener("unhandledrejection", e => reportError("rejection", e.reason));

  /* ---------- persistent status bar ----------
     One slim bar for background shared work (upload, previews, faces,
     sync, recovery). Transient banners keep completion/failure
     summaries; this shows live progress and a tappable retry. */
  const bgTasks = new Map();  // id -> {label, pct|null, failed, retry, signature, ts}
  /* Dismissed failure/re-add prompts stay dismissed for this browser
     session (sessionStorage: survives reload, gone next app open) and
     reappear if the signature changes (e.g. local-only count moves). */
  const dismissedTasks = new Map(Object.entries(
    JSON.parse(sessionStorage.getItem("arkpile_dismissed_tasks") || "{}")));
  const saveDismissed = () => { try {
    sessionStorage.setItem("arkpile_dismissed_tasks",
      JSON.stringify(Object.fromEntries(dismissedTasks)));
  } catch (e) {} };
  const taskSignature = t => String(t.signature != null ? t.signature : t.label);
  const isDismissed = t => t.failed && dismissedTasks.get(t.id) === taskSignature(t);
  /* The re-add prompt is redundant while a batch is being added or an
     upload is running — it is already being addressed. */
  let addBatchProcessing = false;
  function addFlowBusy() {
    if (addBatchProcessing || uploading) return true;
    const proc = $s("#add-processing");
    return !!(proc && !proc.hidden && proc.offsetParent !== null);
  }
  let statusShownAt = 0, statusLabel = "", statusTimer = null;
  function renderStatusBar() {
    let el = $s("#shared-statusbar");
    if (!el) {
      el = document.createElement("div"); el.id = "shared-statusbar";
      el.setAttribute("role", "status"); el.setAttribute("aria-live", "polite");
      el.innerHTML = '<div class="fill"></div><span class="label"></span>' +
        '<button class="action" style="display:none"></button>' +
        '<button class="dismiss" aria-label="Dismiss" title="Dismiss" style="display:none">\u2715</button>';
      document.body.appendChild(el);
    }
    const busy = addFlowBusy();
    /* Duplicate Preparing text: while the Add processing screen is
       visible it already shows title/%/stages, so the floating
       upload pill repeats it — hide non-failed upload/preview
       tasks then; they return when the user leaves Add. */
    const procEl = $s("#add-processing");
    const surfaceVisible = !!document.querySelector(
      "#add-processing:not([hidden]) .batch-surface," +
      "#add-done:not([hidden]) .batch-surface," +
      "#panel-piles:not(.hidden) .batch-surface");
    const procVisible = surfaceVisible || !!(procEl && !procEl.hidden &&
      procEl.offsetParent !== null);
    const priority = { upload: 0, previews: 1, faces: 2, recovery: 3, sync: 4, localonly: 5 };
    const tasks = [...bgTasks.values()]
      .filter(t => !isDismissed(t) && !(busy && t.id === "localonly") &&
        !(procVisible && !t.failed &&
          (t.id === "upload" || t.id === "previews" || t.id === "faces")))
      .sort((a, b) => (a.failed - b.failed) ||
        ((priority[a.id] ?? 9) - (priority[b.id] ?? 9)) || (a.ts - b.ts));
    const active = tasks.find(t => !t.failed);
    const shown = active || tasks[0];
    if (!shown) {
      const wait = 800 - (Date.now() - statusShownAt);
      if (statusShownAt && wait > 0) { clearTimeout(statusTimer);
        statusTimer = setTimeout(renderStatusBar, wait); return; }
      statusShownAt = 0; statusLabel = "";
      el.className = ""; el.style.display = "none"; return; }
    const nextLabel = shown.label;
    if (statusLabel && nextLabel !== statusLabel && !shown.failed &&
        shown.pct == null && Date.now() - statusShownAt < 800) {
      clearTimeout(statusTimer);
      statusTimer = setTimeout(renderStatusBar, 800 - (Date.now() - statusShownAt));
      return; // single stable label, min 800ms display
    }
    if (nextLabel !== statusLabel) { statusLabel = nextLabel; statusShownAt = Date.now(); }
    el.className = "show" + (shown.failed ? " failed" : "");
    el.style.display = "flex";
    const extra = tasks.length > 1 ? " · +" + (tasks.length - 1) + " more" : "";
    el.querySelector(".label").textContent = shown.label + extra;
    el.querySelector(".fill").style.width =
      shown.failed ? "100%" : (shown.pct == null ? "35%" : Math.min(100, shown.pct) + "%");
    const btn = el.querySelector("button.action");
    if (shown.failed && shown.retry) {
      btn.style.display = "";
      btn.textContent = shown.actionLabel || "Retry";
      btn.onclick = () => { const r = shown.retry; clearTask(shown.id); r(); };
    } else btn.style.display = "none";
    const dismiss = el.querySelector("button.dismiss");
    if (shown.failed) {
      dismiss.style.display = "";
      dismiss.onclick = () => {
        dismissedTasks.set(shown.id, taskSignature(shown));
        saveDismissed();
        renderStatusBar();
      };
    } else dismiss.style.display = "none";
  }
  function setTask(id, label, pct) {
    if (dismissedTasks.delete(id)) saveDismissed();
    const prev = bgTasks.get(id);
    // Stable identity + monotonic progress: no flicker between states.
    const nextPct = pct == null ? null
      : (prev && !prev.failed && prev.pct != null ? Math.max(prev.pct, pct) : pct);
    bgTasks.set(id, { id, label, pct: nextPct, failed: false,
      ts: prev && !prev.failed ? prev.ts : Date.now() });
    renderStatusBar();
  }
  function clearTask(id) {
    if (dismissedTasks.delete(id)) saveDismissed();
    if (bgTasks.delete(id)) renderStatusBar();
  }
  function failTask(id, label, retry, actionLabel, signature) {
    bgTasks.set(id, { id, label, pct: 100, failed: true, retry, actionLabel, signature, ts: Date.now() });
    renderStatusBar();
  }
  function setStatus(text, busy) {
    const el = $s("#shared-status");
    if (el) el.textContent = busy ? "Syncing\u2026" : syncCountLabel();
    const dot = $s("#shared-dot"); if (dot) dot.className = "dot" + (busy ? " busy" : "");
  }
  /* ---------- local-vs-shared visibility ----------
     Library All counts the local catalog union; the shared pile may
     hold fewer (interrupted upload, lost file handles). Every count
     must explain itself: chip + Library line + tile badge + viewer. */
  let serverTotal = Number(localStorage.getItem("arkpile_server_total") || NaN);
  if (!Number.isFinite(serverTotal)) serverTotal = null;
  function syncCounts() {
    let shared = 0; const localOnly = [];
    try {
      for (const [hash, entry] of state.catalog) {
        if (isTestName(entry && entry.name)) continue; // e2e never counts
        if (knownRemote.has(hash)) shared++;
        else localOnly.push(hash);
      }
    } catch (e) {}
    const fileHashes = new Set(state.items.filter(x => x.file).map(x => x.hash));
    const withFile = localOnly.filter(h => fileHashes.has(h));
    /* Authoritative: shared = server total (bootstrap/page), not stale
       localStorage knownRemote intersection. Local-only = distinct
       catalog hashes the server does not know. */
    const sharedAuth = serverTotal != null ? serverTotal : shared;
    return { shared: sharedAuth, localOnly, withFile,
      total: sharedAuth + localOnly.length };
  }
  function syncCountLabel() {
    if (!syncSettled)  // never show an unsettled count
      return "Syncing\u2026";
    const bs = window.__arkpileBatchUploadState;
    if (bs && bs.total && (addBatchProcessing || uploading))
      return bs.added < bs.total ? "Adding\u2026" : bs.shared + " shared";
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
    if (decorating || !me || !syncSettled) return;
    decorating = true;
    try {
      const c = syncCounts();
      const localSet = new Set(c.localOnly);
      const status = $s("#shared-status");
      if (status && !/Uploading|Syncing|Loading|Adding|Checking|Learning/.test(status.textContent))
        status.textContent = syncCountLabel();
      /* No duplicate shared-count line under the Library header:
         the header pill already says it (v1.46.24). */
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

  /* ---------- persistent upload queue + invariants ----------
     Structural guard for Andrew's 30 Dec stranded batch: originals
     awaiting upload persist as blobs in IDB (deleted on server
     confirm), restore as file handles on reopen, and auto-retry with
     persisted backoff. A local-only item must always be either
     uploading, queued with its blob, or visibly flagged for re-add —
     never silently stranded. */
  const uploadQueueRecords = new Map();
  let uploadRetryTimer = null, uploadQueueRestored = false, lastInvariantSig = "";
  /* Local clear in progress: uploads/retries/restores/pushes pause so
     a ground-zero clear cannot be undone by its own queue. */
  let localClearing = false;
  const uploadQueueApi = () => window.__arkpileUploadQueue || null;
  // __arkpileUploadGuardStart
  /* Restore guard (upload5): visibility/pageshow/online/handleLocalOnly
     can fire while Add is persist-first streaming + wave-finalizing.
     Restoring then reads pendingAdd temp records, hashes/converts/
     deletes them under Add, clears the queue map mid-wave and pushes
     duplicate state items. Defer restore until Add finishes, and
     single-flight it so overlapping triggers share one pass. */
  window.__arkpileRestoreDecision = stateIn => {
    const st = stateIn || {};
    if (st.localClearing) return "skip-clearing";
    if (st.addBatchProcessing) return "defer-add";
    if (st.uploading) return "defer-upload";
    if (st.restoreInFlight) return "join-inflight";
    return "run";
  };
  /* handleLocalOnly guard: pull/poll during an upload used to
     restore + enqueue + audit mid-batch and scheduleUploadRetry
     then queued a second upload ("Upload queued — finishing
     current batch" while 95/100 shared, hero stuck uploading).
     Local-only work is deferred until upload-done, and overlapping
     triggers join one pass. */
  window.__arkpileLocalOnlyDecision = stateIn => {
    const st = stateIn || {};
    if (!st.me || !st.syncSettled) return "skip-unsynced";
    if (st.localClearing) return "skip-clearing";
    if (st.addBatchProcessing) return "defer-add";
    if (st.uploading) return "defer-upload";
    if (st.handleInFlight) return "join-inflight";
    return "run";
  };
  /* Preview attach lanes: originals done releases face checking;
     preview PUT/POST drains behind it in bounded lanes instead of
     holding __arkpileUploading (and the whole face queue) hostage
     to 100 preview attaches at 2 lanes. */
  window.__arkpilePreviewAttachPlan = (jobs, concurrency) => ({
    lanes: Math.max(0, Math.min(4, Number(concurrency) || 3,
      Number(jobs) || 0)),
    releaseFaceBeforeAttach: true,
  });
  /* Backfill single-flight: overlapping pull/poll/upload-done
     triggers merge candidates by hash into one queued set; a
     second trigger never overwrites the first trigger's items
     and never starts a parallel drain. */
  window.__arkpileMergeBackfill = (existing, incoming) => {
    const byHash = new Map();
    for (const item of [...(existing || []), ...(incoming || [])])
      if (item && item.hash) byHash.set(item.hash, item);
    return [...byHash.values()];
  };
  window.__arkpileBackfillDecision = stateIn => {
    const st = stateIn || {};
    if (st.localClearing) return "skip-clearing";
    if (st.backfillInFlight) return "join-inflight";
    if (st.uploading) return "defer-upload";
    if (!st.queued) return "idle";
    return "run";
  };
  /* Chunk items/check: D1 bound-parameter limits make one IN (...)
     for a whole batch fragile (and the server silently sliced at
     500). 50 hashes per request, merged client-side. */
  window.__arkpileChunkHashes = (hashes, size) => {
    const unique = [...new Set((hashes || []).filter(Boolean))];
    const n = Math.max(1, Math.min(50, Number(size) || 50));
    const chunks = [];
    for (let i = 0; i < unique.length; i += n)
      chunks.push(unique.slice(i, i + n));
    return chunks;
  };
  /* Dedupe upload jobs by hash: restored/duplicate state items for
     one hash must become one presign/PUT/create job. Prefer the
     non-duplicate-extra entry, then the first with a file. */
  window.__arkpileDedupeUploadItems = items => {
    const byHash = new Map();
    for (const item of items || []) {
      if (!item || !item.hash || !item.file) continue;
      const prev = byHash.get(item.hash);
      if (!prev || (prev.isDupExtra && !item.isDupExtra))
        byHash.set(item.hash, item);
    }
    return [...byHash.values()];
  };
  /* D1 rows-written diet (30 Dec: 86,902 rows written, 87% of free
     daily; CanLinkMeh same day 1,067): routine diag is only worth
     storing inside a labelled test. Errors/invariants/fails and
     test timelines always log; routine poll/boot/per-file stages
     outside a test are dropped client+server. */
  window.__arkpileDiagDecision = (stage, activityId) => {
    const st = String(stage || "");
    if (/error|invariant|fail|rejection|watchdog|test-start/.test(st))
      return "log";
    if (/^test-/.test(String(activityId || ""))) return "log";
    if (/^(heartbeat|merge-done|render-done|backfill-check|backfill-candidates|tag-preview|sync-bootstrap|preview-attached|upload-presign|upload-multipart-part|boot-painted|boot-shell|boot-sync-done|boot-heartbeat)$/
        .test(st)) return "drop-routine";
    return "log";
  };
  /* Preview attach first-pass (upload6: 13/100 failed first flush,
     backfill recovered): no-blob is usually a video poster / HEIC
     preview still being made, so requeue twice with delay instead
     of failing to backfill; PUT/POST already retry inside. */
  window.__arkpilePreviewRetryDecision = (reason, attempt) => {
    if (reason === "no-blob" && (attempt || 0) < 2) return "retry-delay";
    if ((reason === "put" || reason === "post") && (attempt || 0) < 1)
      return "retry-delay";
    return "backfill";
  };
  window.__arkpileRepickPlan = (refusedMeta, files) => {
    const key = f => [f.name || "", f.size || 0,
      f.lastModified || 0, f.type || ""].join("|");
    const counts = new Map();
    for (const m of refusedMeta || [])
      counts.set(key(m), (counts.get(key(m)) || 0) + 1);
    const matched = [], unmatched = [];
    (files || []).forEach((f, i) => {
      const k = key(f), n = counts.get(k) || 0;
      if (n > 0) { counts.set(k, n - 1); matched.push(i); }
      else unmatched.push(i);
    });
    return { matched, unmatched, overlap: matched.length,
      isRepick: matched.length > 0 &&
        matched.length >= Math.ceil((files || []).length / 2) };
  };
  // __arkpileUploadGuardEnd
  let restoreInFlight = null, restoreDeferredReason = "";
  /* Picker File handles can die under us (Andrew 30 Dec 17:04 SGT:
     4 JPGs hashed/previewed fine, then IDB queue-put threw
     InvalidBlob and every XHR PUT failed at loaded=0, while 3
     batch-mates landed — the temp backing file was gone). Bytes
     read into an in-memory Blob cannot die that way, so materialize
     photo-sized files at selection time, before hashing the batch,
     and again as an enqueue/upload fallback. */
  const materializedFiles = new WeakSet();
  const queueRefusedAt = new Map(); // hash -> ts (unreadable original)
  async function materializeFile(file) {
    if (!file || materializedFiles.has(file)) return file;
    const buf = await file.arrayBuffer();
    if (buf.byteLength !== file.size)
      throw new Error("short read " + buf.byteLength + "/" + file.size);
    const copy = new File([buf], file.name || "file",
      { type: file.type || "", lastModified: file.lastModified || Date.now() });
    materializedFiles.add(copy);
    return copy;
  }
  async function materializePickerFiles(fileList) {
    const files = Array.from(fileList || []);
    let budget = 256 * 1024 * 1024, n = 0, mb = 0, fail = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f || f.size > 32 * 1024 * 1024 || f.size > budget) continue;
      try {
        files[i] = await materializeFile(f);
        budget -= f.size; n++; mb += f.size;
      } catch (e) { fail++; }
    }
    if (n || fail) beacon("add-materialized",
      "n=" + n + " mb=" + Math.round(mb / 1048576) + " fail=" + fail, true);
    return files;
  }
  /* Add in waves (Andrew upload1, 100 files): materializing the
     whole batch first (256MB budget) meant later picker handles
     died while early files hashed/previewed, and in-memory copies
     piled up. Waves of <=8 files / <=64MB: materialize -> hash ->
     preview -> queue-persist (IDB) -> release the in-memory copy
     (swap in the IDB-backed blob) before touching the next wave. */
  window.__arkpilePlanAddWaves = (files, maxFiles, maxBytes) => {
    const waves = []; let wave = [], bytes = 0;
    for (const f of files || []) {
      const size = (f && f.size) || 0;
      if (wave.length && (wave.length >= (maxFiles || 8) ||
          bytes + size > (maxBytes || 64 * 1024 * 1024))) {
        waves.push(wave); wave = []; bytes = 0;
      }
      wave.push(f); bytes += size;
    }
    if (wave.length) waves.push(wave);
    return waves;
  };
  /* Persist-first Add stream (Andrew upload2, 100 files stuck
     47/48): waves still hashed/previewed between materializing
     waves, so later picker handles died during preview waits, and
     known-remote items dropped their file before any server check.
     Now stream ALL files first: picker File -> IDB put under a
     temp key directly (3 lanes, no JS materialize read; Google
     Photos provider files failed 78/100 under 8-lane arrayBuffer
     reads in upload4), transient failures retrying sequentially
     with backoff. Only when every original
     is durable do hash/preview waves run, reading IDB-backed blobs
     that cannot die. Temp records convert to hash-keyed queue
     records per wave; a crash mid-Add leaves pendingAdd records
     that restoreUploadQueue hashes and requeues on reopen. */
  // __arkpilePersistFirstStart
  /* Count invariant (upload3: 7 shared / 64 phone / 81 added /
     100 preparing / 27 uploading — no two numbers reconciled).
     Every selected file is exactly one of persisted / refused /
     cancelled; every unique batch hash is exactly one of shared /
     queued / stranded (persist-refused count as stranded, never
     enter catalog or piles). Checked + beaconed after persist
     and after waves; a mismatch is an invariant-alert, not copy. */
  window.__arkpileCountInvariant = c => {
    c = c || {};
    const n = k => Number(c[k] || 0);
    const checks = {
      selected: n("selected") ===
        n("persisted") + n("refused") + n("cancelled"),
      batch: c.batchTotal == null || n("shared") + n("queued") +
        n("stranded") === n("batchTotal"),
      unique: c.unique == null || n("unique") <= n("persisted"),
    };
    return { ok: Object.values(checks).every(Boolean), checks,
      selected: n("selected"), persisted: n("persisted"),
      refused: n("refused"), cancelled: n("cancelled"),
      unique: n("unique"), shared: n("shared"), queued: n("queued"),
      stranded: n("stranded"), batchTotal: n("batchTotal") };
  };
  function beaconCountInvariant(stage, counts) {
    const inv = window.__arkpileCountInvariant(counts);
    const detail = "stage=" + stage + " ok=" + (inv.ok ? 1 : 0) +
      " selected=" + inv.selected + " persisted=" + inv.persisted +
      " refused=" + inv.refused + " cancelled=" + inv.cancelled +
      " unique=" + inv.unique + " shared=" + inv.shared +
      " queued=" + inv.queued + " stranded=" + inv.stranded;
    beacon(inv.ok ? "add-count-invariant" : "invariant-alert",
      inv.ok ? detail : "count-invariant " + detail, true);
    return inv;
  }
  async function persistPickerFilesFirst(all) {
    /* Immediate preparing screen, same tick as selection (Andrew:
       ~10s delay after choosing 100 before any hashing screen).
       Render spinner + counts and paint a frame before the first
       heavy read; counts distinguish checked / saved / waiting to
       retry, so the copy never claims failed files were saved.
       Google Photos provider files (upload4: 22 saved, 78 failed)
       do not tolerate 8 concurrent JS arrayBuffer() materialize
       reads. Put each picker File directly into IDB instead — the
       browser copies the Blob without a JS read — in only 3 lanes.
       Transient failures then retry strictly one-by-one with
       backoff between rounds, after provider contention settles.
       Refused files are excluded entirely — no catalog entry, no
       pile/preparing count, no dead-handle fallback — only the
       refused count + re-add prompt. */
    let saved = 0, checked = 0, waiting = 0, refused = 0;
    let cancelled = 0, bytes = 0, reserved = 0, phase = "saving";
    const showPreparing = () => {
      const total = all.length;
      const mb = bytes ? " (" + Math.round(bytes / 1048576) + " MB)" : "";
      const label = phase === "retrying"
        ? "Preparing " + total + " photos — retrying " + waiting +
          " one by one · saved " + saved + " of " + total +
          " on this device" + mb + "…"
        : phase === "done"
          ? "Saved " + saved + " of " + total + " on this device" +
            (refused ? " — " + refused + " couldn't be saved; " +
              "select the same photos again to retry the missing ones." : ".")
          : "Preparing " + total + " photos — saved " + saved +
            " of " + total + " on this device · checked " + checked +
            (waiting ? " · " + waiting + " waiting to retry" : "") +
            mb + "…";
      const pct = total
        ? Math.round((phase === "saving" ? checked
            : saved + refused + cancelled) / total * 100) : 0;
      setTask("upload", label, pct);
      try {
        const el = document.querySelector("#add-status");
        if (el && typeof statusLine === "function")
          el.innerHTML = statusLine(label, pct);
      } catch (e) {}
    };
    showPreparing();
    if (typeof setAddBusy === "function") { try { setAddBusy(true, "Preparing…"); } catch (e) {} }
    if (typeof nextFrame === "function") { try { await nextFrame(); } catch (e) {} }
    const apiQ = uploadQueueApi();
    if (!apiQ) return null;
    const batchId = Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 8);
    const entries = all.map((file, i) => ({ index: i, tempKey: "",
      name: file.name || "", size: file.size || 0,
      type: file.type || "", lastModified: file.lastModified || 0,
      file: null, refused: false, cancelled: false,
      attempts: 0, recovered: false }));
    const retryQueue = [];
    /* Attempt order is selection order, exactly as v1.46.13
       (upload5) and v1.46.20 (upload7), both 100/100. Reverse
       order (v1.46.32) saved 98 in upload10 but only the tail
       31 in upload11 (idx 99-69, then idx 68-0 all unreadable),
       so it is not a reliable fix and is reverted. The readable
       subset varies by picker grant; guided re-selection rounds
       below are the recovery, not order tricks. */
    let nextIndex = 0, inFlight = 0, maxConcurrent = 0;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const tryPersist = async (entry, attempt) => {
      entry.attempts = attempt;
      const tempKey = "pending:" + batchId + ":" + entry.index;
      /* Direct File -> IDB for every size. No arrayBuffer(), no
         in-memory materialized copy for the provider to choke on. */
      await apiQ.put({ hash: tempKey, pendingAdd: true,
        blob: all[entry.index], name: entry.name, type: entry.type,
        size: entry.size, lastModified: entry.lastModified,
        queuedAt: Date.now() });
      entry.tempKey = tempKey; saved++; bytes += entry.size;
    };
    /* Materialize fallback, final round only, sequentialized:
       JS arrayBuffer reads are what broke the Google Photos
       provider in upload4 (78/100), so they must never run while
       direct-put retries can still recover (golden G16: JS reads
       = 0). Upload9's materialize failure was silent; now every
       outcome is beaconed with idx/sizeMB/type. */
    let materializeChain = Promise.resolve();
    const tryMaterializePersist = (entry, when) => {
      const run = async () => {
        const meta = "idx=" + entry.index + " when=" + when +
          " sizeMB=" + Math.round(entry.size / 1048576 * 10) / 10 +
          " type=" + (entry.type || "?");
        if (entry.size > 64 * 1024 * 1024) {
          beacon("add-persist-materialize-fail", meta + " capped", true);
          return false;
        }
        try {
          const copy = await materializeFile(all[entry.index]);
          const tempKey = "pending:" + batchId + ":" + entry.index;
          await apiQ.put({ hash: tempKey, pendingAdd: true,
            blob: copy, name: entry.name, type: entry.type,
            size: entry.size, lastModified: entry.lastModified,
            queuedAt: Date.now() });
          entry.tempKey = tempKey; saved++; bytes += entry.size;
          beacon("add-persist-materialized", meta +
            " attempts=" + entry.attempts, true);
          return true;
        } catch (e2) {
          beacon("add-persist-materialize-fail", meta + " " +
            friendly(e2), true);
          return false;
        }
      };
      const p = materializeChain.then(run, run);
      materializeChain = p.catch(() => {});
      return p;
    };
    const t0 = Date.now();
    const lane = async () => {
      for (;;) {
        const i = nextIndex++;
        if (i >= all.length) return;
        const entry = entries[i];
        if (typeof state !== "undefined" && state.addCancel) {
          entry.cancelled = true; cancelled++; checked++;
          showPreparing(); continue;
        }
        /* Reserve queue-cap bytes synchronously: parallel lanes
           must not each pass the cap check against the same total.
           The reservation is held across retries and released only
           on final refusal/cancel. */
        if (reserved + entry.size > 1536 * 1024 * 1024) {
          entry.refused = true; refused++; checked++;
          beacon("add-persist-fail", "idx=" + entry.index +
            " attempts=0 queue-cap", true);
          showPreparing(); continue;
        }
        reserved += entry.size;
        inFlight++; maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          await tryPersist(entry, 1);
        } catch (e) {
          beacon("add-persist-retry-needed", "idx=" + entry.index +
            " attempt=1 sizeMB=" +
            Math.round(entry.size / 1048576 * 10) / 10 +
            " type=" + (entry.type || "?") + " " + friendly(e), true);
          waiting++; retryQueue.push(entry);
        } finally { inFlight--; }
        checked++; showPreparing();
        if (checked % 8 === 0 && typeof nextFrame === "function") {
          try { await nextFrame(); } catch (e) {} /* counts paint */
        }
      }
    };
    const lanes = Math.min(3, all.length);
    await Promise.all(Array.from({ length: lanes }, () => lane()));

    /* Sequential retry with backoff between rounds. One provider
       read at a time is the point: upload4's failures were
       contention, and hammering retries in parallel would repeat
       the original mistake. */
    const retryDelays = [400, 1200, 3000];
    let retryAttempts = 0, recovered = 0;
    for (let round = 0; round < retryDelays.length && retryQueue.length;
        round++) {
      if (typeof state !== "undefined" && state.addCancel) break;
      phase = "retrying"; waiting = retryQueue.length; showPreparing();
      beacon("add-persist-retry", "round=" + (round + 1) +
        " n=" + retryQueue.length + " lanes=1 delayMs=" +
        retryDelays[round], true);
      await sleep(retryDelays[round]);
      const roundQueue = retryQueue.splice(0);
      waiting = roundQueue.length; showPreparing();
      for (const entry of roundQueue) {
        if (typeof state !== "undefined" && state.addCancel) {
          entry.cancelled = true; cancelled++; waiting--;
          reserved -= entry.size; showPreparing(); continue;
        }
        retryAttempts++;
        inFlight = 1; maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          await tryPersist(entry, round + 2);
          entry.recovered = true; recovered++; waiting--;
          beacon("add-persist-retry-ok", "idx=" + entry.index +
            " attempts=" + entry.attempts, true);
        } catch (e) {
          if (round === retryDelays.length - 1) {
            const savedCopy =
              await tryMaterializePersist(entry, "final");
            if (savedCopy) { entry.recovered = true; recovered++; waiting--; }
            if (!savedCopy) {
              entry.refused = true; refused++; waiting--;
              reserved -= entry.size;
              beacon("add-persist-fail", "idx=" + entry.index +
                " attempts=" + entry.attempts + " sizeMB=" +
                Math.round(entry.size / 1048576 * 10) / 10 +
                " type=" + (entry.type || "?") + " " + friendly(e), true);
            }
          } else {
            retryQueue.push(entry);
            beacon("add-persist-retry-fail", "idx=" + entry.index +
              " attempt=" + entry.attempts + " " + friendly(e), true);
          }
        } finally { inFlight = 0; }
        showPreparing();
        if (typeof nextFrame === "function") {
          try { await nextFrame(); } catch (e) {} /* counts paint */
        }
      }
      waiting = retryQueue.length; showPreparing();
    }
    /* Cancelled with retries still queued: count them honestly as
       cancelled, never as saved or refused. */
    for (const entry of retryQueue.splice(0)) {
      entry.cancelled = true; cancelled++; reserved -= entry.size;
    }
    waiting = 0; phase = "done"; showPreparing();
    beacon("add-persist-first", "n=" + saved +
      " refused=" + refused + " cancelled=" + cancelled +
      " total=" + all.length + " lanes=" + lanes +
      " maxConcurrent=" + maxConcurrent + " direct=1 order=forward" +
      " retryAttempts=" + retryAttempts + " recovered=" +
      entries.filter(e => e.recovered).length +
      " mb=" + Math.round(bytes / 1048576) +
      " ms=" + (Date.now() - t0), true);
    beaconCountInvariant("persist", { selected: all.length,
      persisted: saved, refused, cancelled });
    return entries;
  }
  async function loadPersistedWave(entries) {
    const apiQ = uploadQueueApi();
    const files = [];
    for (const entry of entries || []) {
      /* Refused/cancelled never enter catalog or piles. */
      if (entry.refused || entry.cancelled || !entry.tempKey) continue;
      const rec = apiQ && apiQ.get ? await apiQ.get(entry.tempKey) : null;
      if (!rec || !rec.blob) {
        beacon("invariant-alert", "add-persist-missing idx=" +
          entry.index, true);
        continue;
      }
      const file = rec.blob instanceof File ? rec.blob
        : new File([rec.blob], entry.name || rec.name || "file",
            { type: entry.type || rec.type || rec.blob.type || "",
              lastModified: entry.lastModified || rec.lastModified || Date.now() });
      materializedFiles.add(file); /* IDB-backed: cannot die */
      /* Deterministic temp->item link: the item keeps this exact
         file object, so finalize matches by entry index, never by
         ambiguous name+size (duplicate names/sizes orphaned or
         deleted the wrong temp record). */
      try { Object.defineProperty(file, "__arkpileEntryIndex",
        { value: entry.index, configurable: true }); } catch (e) {}
      files.push(file);
    }
    return files;
  }
  async function finalizePersistedWave(items, entries) {
    const apiQ = uploadQueueApi();
    const queued = await enqueueUploadItems(
      (items || []).filter(x => x.file), "add-wave");
    /* Temp record -> hash record conversion done by enqueue; delete
       temps matched to an item. Matching is deterministic: exact
       entry index first, then one-to-one name+size+lastModified
       consumption in entry order. Unmatched temps (hash failed)
       stay for boot recovery hashing, never silently dropped,
       and the orphan count is exact. */
    const unmatched = (items || []).slice();
    const matchedIdx = new Set();
    for (const item of items || []) {
      const idx = item.file && item.file.__arkpileEntryIndex;
      if (typeof idx === "number" &&
          (entries || []).some(e => e.index === idx)) {
        matchedIdx.add(idx);
        unmatched.splice(unmatched.indexOf(item), 1);
      }
    }
    let orphans = 0; const orphanIdx = [];
    for (const entry of entries || []) {
      if (!entry.tempKey) continue;
      let matched = matchedIdx.has(entry.index);
      if (!matched) {
        const at = unmatched.findIndex(x => x.name === entry.name &&
          (x.size || 0) === entry.size &&
          (!entry.lastModified || !x.file ||
            (x.file.lastModified || 0) === entry.lastModified));
        if (at >= 0) { matched = true; unmatched.splice(at, 1); }
      }
      if (matched) {
        if (apiQ) { try { await apiQ.delete(entry.tempKey); } catch (e) {} }
      } else { orphans++; orphanIdx.push(entry.index); }
    }
    if (orphans) beacon("add-persist-orphan",
      "n=" + orphans + " idx=" + orphanIdx.join(","), true);
    return queued;
  }
  // __arkpilePersistFirstEnd
  async function releaseWaveItems(items) {
    const apiQ = uploadQueueApi();
    let released = 0;
    for (const item of items || []) {
      if (!item || !item.file) continue;
      const queued = uploadQueueRecords.has(item.hash);
      if (!queued) continue; /* refused/unverified: keep bytes, visibly stranded — even if knownRemote, the server may no longer have it */
      const wasMaterialized = materializedFiles.has(item.file);
      let replacement = null;
      if (queued && apiQ && apiQ.get) {
        try {
          const rec = await apiQ.get(item.hash);
          if (rec && rec.blob) {
            replacement = rec.blob instanceof File ? rec.blob
              : new File([rec.blob], item.name || rec.name || item.hash,
                  { type: item.type || rec.type || rec.blob.type || "" });
            materializedFiles.add(replacement); /* IDB bytes cannot die; upload must not re-materialize */
            const held = uploadQueueRecords.get(item.hash);
            if (held) held.blob = replacement; /* IDB-backed handle, not RAM */
          }
        } catch (e) {}
      }
      if (queued && !replacement) continue; /* persist unverified: keep copy */
      const oldUrl = item.url || "";
      item.file = replacement; /* null for already-shared duplicates */
      if (item.isVideo) {
        const stored = (typeof state !== "undefined" && state.videos)
          ? state.videos.get(item.hash) : "";
        if (stored) item.url = stored;
        else if (replacement) { try { item.url = URL.createObjectURL(replacement); } catch (e) {} }
      } else {
        const preview = (typeof previewFor === "function")
          ? previewFor(item.hash) : "";
        if (preview) item.url = preview;
        else if (replacement) { try { item.url = URL.createObjectURL(replacement); } catch (e) {} }
        else item.url = "";
      }
      if (oldUrl && oldUrl.startsWith("blob:") && oldUrl !== item.url) {
        try { URL.revokeObjectURL(oldUrl); } catch (e) {}
      }
      if (wasMaterialized) released++;
    }
    return released;
  }
  const uploadBackoffMs = attempts =>
    [30000, 120000, 600000, 1800000][Math.min(3, Math.max(0, attempts - 1))];
  async function enqueueUploadItems(items, reason) {
    if (localClearing) return { queued: 0, refused: (items || []).length };
    const apiQ = uploadQueueApi();
    /* Known-remote is a local claim, not proof: after a server wipe
       it stranded items with no file and no queue (upload2). Queue
       known items too; uploadBatch's server check dequeues them
       when existing+staging confirm, uploads when missing. */
    const todo = window.__arkpileDedupeUploadItems(items);
    if (!todo.length) return { queued: 0, refused: 0 };
    if (!apiQ) {
      beacon("invariant-alert", "upload-queue-unavailable n=" + todo.length, true);
      return { queued: 0, refused: todo.length };
    }
    let queued = 0, refused = 0;
    let total = [...uploadQueueRecords.values()].reduce((a, r) => a + (r.size || 0), 0);
    for (const item of todo) {
      const prev = uploadQueueRecords.get(item.hash);
      const size = item.file.size || item.size || 0;
      let room = total + size <= 1536 * 1024 * 1024;
      if (room && navigator.storage && navigator.storage.estimate) {
        try { const est = await navigator.storage.estimate();
          if (est && est.quota && est.usage != null && !prev &&
              est.usage + size > est.quota * 0.85) room = false;
        } catch (e) {}
      }
      if (!room && !prev) { refused++; continue; }
      const rec = { hash: item.hash, blob: item.file, name: item.name || "",
        type: item.type || item.file.type || "", size,
        isVideo: !!item.isVideo, isHeic: !!item.isHeic,
        entry: (typeof catalogEntryFor === "function" ? catalogEntryFor(item)
          : state.catalog.get(item.hash) || null),
        attempts: prev ? prev.attempts || 0 : 0,
        nextRetryAt: prev ? prev.nextRetryAt || 0 : 0,
        lastError: prev ? prev.lastError || "" : "",
        queuedAt: prev ? prev.queuedAt || Date.now() : Date.now() };
      try { await apiQ.put(rec); uploadQueueRecords.set(item.hash, rec);
        if (!prev) total += size; queued++; queueRefusedAt.delete(item.hash);
      } catch (e) {
        /* InvalidBlob: the picker backing file is gone. If the bytes
           are still readable, an in-memory copy queues + uploads. */
        let recovered = false;
        try {
          const copy = await materializeFile(item.file);
          item.file = copy; rec.blob = copy;
          try { item.url = URL.createObjectURL(copy); } catch (e2) {}
          await apiQ.put(rec); uploadQueueRecords.set(item.hash, rec);
          if (!prev) total += size; queued++; recovered = true;
          queueRefusedAt.delete(item.hash);
          beacon("upload-queue-materialized",
            String(item.name || "").slice(0, 40), true);
        } catch (e2) {}
        if (!recovered) { refused++;
          const last = queueRefusedAt.get(item.hash) || 0;
          queueRefusedAt.set(item.hash, Date.now());
          if (Date.now() - last > 10 * 60 * 1000)
            beacon("invariant-alert", "upload-queue-put-fail " +
              String(item.name || "").slice(0, 40) + " " + friendly(e), true);
        } }
    }
    if (queued) beacon("upload-queue-enqueue",
      "n=" + queued + " refused=" + refused + " reason=" + (reason || ""), true);
    if (refused) failTask("localonly",
      refused + " item" + (refused === 1 ? "" : "s") +
        " couldn't be kept for auto-upload (storage full) — keep ArkPile open or re-add",
      openAdd, "Re-add", "queue-refused:" + refused);
    return { queued, refused };
  }
  async function dequeueUpload(hash) {
    uploadQueueRecords.delete(hash);
    const apiQ = uploadQueueApi();
    if (apiQ) { try { await apiQ.delete(hash); } catch (e) {} }
    try { const q = JSON.parse(localStorage.getItem("arkpile_upload_queue") || "[]")
      .filter(h => h !== hash);
      if (q.length) localStorage.setItem("arkpile_upload_queue", JSON.stringify(q));
      else localStorage.removeItem("arkpile_upload_queue");
    } catch (e) {}
  }
  function scheduleUploadRetry() {
    clearTimeout(uploadRetryTimer);
    if (localClearing || uploading) return; /* upload-done reschedules */
    const waiting = [...uploadQueueRecords.values()];
    if (!waiting.length) return;
    const due = waiting.filter(r => (r.nextRetryAt || 0) <= Date.now());
    if (due.length) {
      if (pageVisible() && navigator.onLine !== false && me && syncSettled)
        uploadNewItems().catch(() => {});
      return;
    }
    const nextAt = Math.min(...waiting.map(r => r.nextRetryAt || Date.now()));
    uploadRetryTimer = setTimeout(() => {
      beacon("upload-queue-retry-due", "n=" + waiting.length, true);
      scheduleUploadRetry();
    }, Math.max(1000, Math.min(nextAt - Date.now(), 2147483647)));
  }
  async function restoreUploadQueue(reason) {
    const decision = window.__arkpileRestoreDecision({
      localClearing, addBatchProcessing, uploading,
      restoreInFlight: !!restoreInFlight });
    if (decision === "skip-clearing") return 0;
    if (decision === "defer-add" || decision === "defer-upload") {
      restoreDeferredReason = reason || "deferred";
      beacon("upload-queue-restore-deferred",
        "reason=" + restoreDeferredReason + " " + decision, true);
      return 0;
    }
    if (decision === "join-inflight") return restoreInFlight;
    restoreInFlight = restoreUploadQueueInner(reason);
    try { return await restoreInFlight; }
    finally {
      restoreInFlight = null;
      if (restoreDeferredReason && !addBatchProcessing && !localClearing &&
          !uploading) {
        const deferred = restoreDeferredReason;
        restoreDeferredReason = "";
        restoreUploadQueue(deferred).catch(() => {});
      }
    }
  }
  async function restoreUploadQueueInner(reason) {
    if (localClearing || addBatchProcessing || uploading) return 0;
    const apiQ = uploadQueueApi();
    if (!apiQ) { beacon("invariant-alert", "upload-queue-unavailable restore", true); return 0; }
    let records = [];
    try { records = await apiQ.getAll(); }
    catch (e) { beacon("invariant-alert", "upload-queue-read-fail " + friendly(e), true); return 0; }
    uploadQueueRecords.clear();
    let restored = 0, due = 0, bytes = 0;
    for (const rawRec of records || []) {
      let rec = rawRec;
      if (!rec || !rec.hash) continue;
      if (rec.pendingAdd) {
        /* Crash/reload mid-Add: bytes are durable under a temp key.
           Hash from IDB and convert to a normal queue record. */
        try {
          const blob = rec.blob;
          if (!blob) throw new Error("pending blob missing");
          const hash = await sha256Streaming(blob);
          const converted = { hash, blob, name: rec.name || "",
            type: rec.type || blob.type || "", size: rec.size || blob.size,
            isVideo: /\.(mov|mp4|m4v|webm|3gp)$/i.test(rec.name || "") ||
              String(rec.type || "").startsWith("video/"),
            isHeic: /\.(heic|heif|heics|hif)$/i.test(rec.name || ""),
            entry: null, attempts: 0, nextRetryAt: 0, lastError: "",
            queuedAt: rec.queuedAt || Date.now() };
          await apiQ.put(converted);
          await apiQ.delete(rec.hash);
          beacon("add-persist-recovered", hash.slice(0, 8), true);
          rec = converted;
        } catch (e) {
          beacon("invariant-alert", "add-persist-orphan-fail " + friendly(e), true);
          continue;
        }
      }
      /* Known-remote records stay queued until the server check in
         uploadBatch confirms existing+staging (known-but-missing
         requeue); deleting here stranded wiped-server items. */
      uploadQueueRecords.set(rec.hash, rec); bytes += rec.size || 0;
      if ((rec.nextRetryAt || 0) <= Date.now()) due++;
      if (!rec.blob) continue;
      const file = rec.blob instanceof File ? rec.blob
        : new File([rec.blob], rec.name || rec.hash, { type: rec.type || rec.blob.type || "" });
      let item = state.items.find(x => x.hash === rec.hash && !x.isDupExtra);
      if (!item) {
        const entry = state.catalog.get(rec.hash) || rec.entry;
        if (entry && !state.catalog.has(rec.hash)) state.catalog.set(rec.hash, entry);
        item = (typeof catalogItemFromRow === "function" && entry)
          ? catalogItemFromRow(entry)
          : { id: "queue-" + rec.hash, hash: rec.hash, name: rec.name || "",
              size: rec.size || file.size, type: rec.type || file.type,
              isVideo: !!rec.isVideo, isHeic: !!rec.isHeic, date: new Date(),
              people: [], autoPeople: [], fav: false, del: false, keeper: 0, notes: "" };
        state.items.push(item);
      }
      materializedFiles.add(file); /* IDB-backed: safe, no re-materialize at upload */
      if (!item.file) { item.file = file; item.resumed = false; restored++; }
      if (!item.url) { try { item.url = URL.createObjectURL(file); } catch (e) {} }
    }
    uploadQueueRestored = true;
    if (records && records.length) beacon("upload-queue-restore",
      "n=" + uploadQueueRecords.size + " restored=" + restored + " due=" + due +
      " mb=" + Math.round(bytes / 1048576) + " reason=" + (reason || ""), true);
    scheduleUploadRetry();
    return restored;
  }
  async function markUploadFailed(hashes, error) {
    const apiQ = uploadQueueApi(); let nextAt = 0, recorded = 0;
    for (const hash of hashes || []) {
      const rec = uploadQueueRecords.get(hash); if (!rec) continue;
      recorded++;
      rec.attempts = (rec.attempts || 0) + 1;
      rec.nextRetryAt = Date.now() + uploadBackoffMs(rec.attempts);
      rec.lastError = String(error || "").slice(0, 120);
      nextAt = Math.max(nextAt, rec.nextRetryAt);
      if (apiQ) { try { await apiQ.put(rec); } catch (e) {} }
    }
    if (hashes && hashes.length) beacon("upload-queue-retry",
      "n=" + recorded + "/" + hashes.length +
      " nextRetryInMs=" + Math.max(0, nextAt - Date.now()), true);
    scheduleUploadRetry();
  }
  async function auditUploadInvariants(reason) {
    if (!me || !syncSettled || addBatchProcessing || uploading) return null;
    if (!uploadQueueRestored) await restoreUploadQueue("audit");
    const c = syncCounts();
    const fileHashes = new Set(state.items.filter(x => x.file).map(x => x.hash));
    const stranded = c.localOnly.filter(h =>
      !uploadQueueRecords.has(h) &&
      (!fileHashes.has(h) || queueRefusedAt.has(h)));
    const missingBlob = [...uploadQueueRecords.values()]
      .filter(r => !r.blob).map(r => r.hash);
    const localFirst = (typeof window.__arkpileAuditLocalFirst === "function")
      ? window.__arkpileAuditLocalFirst() : [];
    const summary = { localOnly: c.localOnly.length,
      queued: uploadQueueRecords.size, stranded: stranded.length,
      missingBlob: missingBlob.length, localFirst: localFirst.length,
      known: knownRemote.size, total: serverTotal };
    const sig = [summary.localOnly, summary.queued, summary.stranded,
      summary.missingBlob, summary.localFirst].join("/");
    if ((stranded.length || missingBlob.length || localFirst.length) &&
        sig !== lastInvariantSig) {
      lastInvariantSig = sig;
      beacon("invariant-alert", "reason=" + (reason || "") +
        " localOnly=" + summary.localOnly + " queued=" + summary.queued +
        " stranded=" + summary.stranded + " missingBlob=" + summary.missingBlob +
        " localFirst=" + localFirst.slice(0, 3).join(",") +
        " known=" + summary.known + " total=" + summary.total, true);
    }
    updateBatchUploadState();
    if (stranded.length) failTask("localonly",
      stranded.length + " on this phone \u2014 re-add to share when ready",
      openAdd, "Re-add", "localonly:" + stranded.length);
    return summary;
  }
  /* Batch hero state: green tick only when shared. Uploading while
     any batch hash is queued/unconfirmed; stranded when a hash is
     neither known-remote nor queued (refused/unreadable). */
  let lastBatchHashes = [], lastBatchRefused = 0;
  /* Guided re-selection rounds (upload11): the Android picker
     sometimes grants readable backing for only a subset of a
     100 selection (31/100; retries + materialize recovered 0).
     No web API can re-acquire those handles — only a fresh
     user picker selection can. Remember the refused files'
     metadata; when Andrew selects the same photos again, keep
     only the still-missing ones, merge into the same batch
     totals, and repeat until none are missing. */
  let pendingRepick = null;
  try { pendingRepick = JSON.parse(
    localStorage.getItem("arkpile_pending_repick") || "null"); }
  catch (e) { pendingRepick = null; }
  if (!pendingRepick || !Array.isArray(pendingRepick.refusedMeta) ||
      !pendingRepick.refusedMeta.length) pendingRepick = null;
  const repickKey = f => [f.name || "", f.size || 0,
    f.lastModified || 0, f.type || ""].join("|");
  let batchStateUpdating = false;
  function updateBatchUploadState(extra) {
    /* Reentrancy guard: the progress model refreshes batch state
       before reading it (upload9: checked stuck at 16 while
       auto-tagging rose to 39 — nothing refreshed checked after
       upload finished), and refreshAddSummary re-enters the model. */
    if (batchStateUpdating)
      return window.__arkpileBatchUploadState || null;
    batchStateUpdating = true;
    try { return updateBatchUploadStateInner(extra); }
    finally { batchStateUpdating = false; }
  }
  function updateBatchUploadStateInner(extra) {
    const prev = window.__arkpileBatchUploadState || {};
    if (!lastBatchHashes.length && !lastBatchRefused && !prev.total) return null;
    let shared = 0, queued = 0, stranded = lastBatchRefused, checked = 0;
    for (const hash of lastBatchHashes) {
      if (uploadQueueRecords.has(hash)) queued++;
      else if (knownRemote.has(hash)) shared++;
      else stranded++;
      const item = (state.items || []).find(x => x.hash === hash) ||
        (state.catalog && state.catalog.get(hash));
      if (item && window.__arkpilePileGate && window.__arkpilePileGate(item))
        checked++;
    }
    /* NOT named `state`: that shadowed the app-global state and
       the loop above reading state.items hit the TDZ, aborting
       Add after wave 1 (upload8, 31 Dec). */
    const batchState = stranded ? "stranded"
      : queued ? "uploading" : "shared";
    const prevShared = prev.shared, prevChecked = prev.checked,
      prevQueued = prev.queued, prevStranded = prev.stranded;
    const total = (extra && extra.selected) || prev.total ||
      lastBatchHashes.length + lastBatchRefused;
    const added = extra && extra.added != null ? extra.added
      : prev.added != null ? Math.max(prev.added, lastBatchHashes.length)
      : lastBatchHashes.length;
    window.__arkpileBatchUploadState = { state: batchState, shared, queued,
      stranded, refused: lastBatchRefused, added, checked, total };
    if (prevShared !== shared || prevChecked !== checked ||
        prevQueued !== queued || prevStranded !== stranded) {
      try { if (typeof renderPiles === "function") renderPiles(); } catch (e) {}
      try { if (typeof updateSteps === "function") updateSteps(); } catch (e) {}
      if (typeof window.__arkpileRefreshAddSummary === "function") {
        try { window.__arkpileRefreshAddSummary(); } catch (e) {}
      }
    }
    return window.__arkpileBatchUploadState;
  }
  window.__arkpileUpdateBatchUploadState = updateBatchUploadState;
  /* Pile gate: an item enters piles only when shared-confirmed
     (known-remote, not queued) AND face-processed (detection done:
     checked, boxes found, or settled no-people). Before that it is
     "preparing" — piles must not populate 100 Needs before upload
     or face processing has run. */
  window.__arkpilePileGate = item => {
    if (!item || !item.hash) return false;
    if (queueRefusedAt.has(item.hash)) return false; /* refused: never piles */
    if (item.status === "archived") return true; /* promoted: done */
    if (!me || !syncSettled) return false;
    if (!knownRemote.has(item.hash)) return false;
    if (uploadQueueRecords.has(item.hash)) return false;
    if (typeof faceNeedsDetection === "function") {
      try { return !faceNeedsDetection(item); } catch (e) { return !!item.faceChecked; }
    }
    return !!item.faceChecked;
  };
  window.__arkpileUploadQueueState = () => ({
    queued: uploadQueueRecords.size,
    due: [...uploadQueueRecords.values()].filter(r => (r.nextRetryAt || 0) <= Date.now()).length,
    audit: auditUploadInvariants });
  /* Local-only items: queued originals auto-upload (restored after
     reopen); only truly stranded items ask for re-add. */
  let handleLocalOnlyInFlight = null;
  function handleLocalOnly() {
    const decision = window.__arkpileLocalOnlyDecision({
      me: !!me, syncSettled, localClearing, addBatchProcessing,
      uploading, handleInFlight: !!handleLocalOnlyInFlight });
    if (decision !== "run") return handleLocalOnlyInFlight;
    decorateSyncUI();
    handleLocalOnlyInFlight = (async () => {
      await restoreUploadQueue("localonly");
      if (uploading || localClearing || addBatchProcessing) return;
      const c = syncCounts();
      if (!c.localOnly.length) {
        clearTask("localonly");
        if (uploadQueueRecords.size) scheduleUploadRetry();
        return;
      }
      if (uploading || localClearing || addBatchProcessing) return;
      const retryable = c.withFile.filter(h => {
        const at = queueRefusedAt.get(h) || 0;
        return Date.now() - at > 10 * 60 * 1000;
      });
      if (retryable.length) {
        await enqueueUploadItems(
          state.items.filter(x => x.file && retryable.includes(x.hash)), "localonly");
        if (!c.localOnly.some(h => queueRefusedAt.has(h) &&
            !uploadQueueRecords.has(h))) clearTask("localonly");
        scheduleUploadRetry();
        if (retryable.length === c.withFile.length) return;
      }
      const summary = await auditUploadInvariants("localonly");
      if (summary && !summary.stranded && uploadQueueRecords.size) {
        const waiting = [...uploadQueueRecords.values()];
        const nextAt = waiting.length
          ? Math.min(...waiting.map(r => r.nextRetryAt || 0)) : 0;
        failTask("localonly",
          waiting.length + " queued to upload" +
            (nextAt > Date.now() ? " \u2014 retrying automatically" : ""),
          () => { waiting.forEach(r => { r.nextRetryAt = 0; });
            scheduleUploadRetry(); },
          "Retry now", "queued:" + waiting.length + ":" + nextAt);
      }
    })().catch(e => beacon("invariant-alert", "localonly " + friendly(e), true))
      .finally(() => { handleLocalOnlyInFlight = null; });
    return handleLocalOnlyInFlight;
  }
  async function api(path, opts) {
    opts = opts || {};
    const activityId = opts.activityId ||
      (window.__arkpileActiveTestActivity && window.__arkpileActiveTestActivity()) ||
      window.__arkpileCurrentActivity;
    if (!opts.signal && typeof AbortSignal !== "undefined" && AbortSignal.timeout)
      opts = { ...opts, signal: AbortSignal.timeout(20000) };
    const { activityId: _aid, ...fetchOpts } = opts;
    let r;
    try {
      r = await fetch(path, { credentials: "same-origin", ...fetchOpts,
        headers: { "Content-Type": "application/json",
          "X-ArkPile-Session": window.__arkpileSessionId,
          "X-ArkPile-Activity": activityId,
          ...(opts && opts.headers || {}) } });
    } catch (e) {
      try { beacon("api-error", path.split("?")[0] + " " + friendly(e), true, activityId); } catch (_) {}
      throw e;
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      try { beacon("api-error", path.split("?")[0] + " HTTP " + r.status +
        " " + String(data.error || "").slice(0, 80), true, activityId); } catch (_) {}
      const e = new Error(data.error || ("HTTP " + r.status));
      e.status = r.status; e.data = data; throw e;
    }
    return data;
  }
  /* Viewer Download original: fresh presigned GET (archive after
     Promote, else staging) with attachment disposition. */
  /* Fresh presigned original for face learning fallback: delta boot
     does not repopulate original URLs for unchanged rows. */
  window.__arkpileOriginalUrl = async (hash, force) => {
    /* Cached presigned originals expire after 1h; force bypasses the
       cache (stage-image fallback after an expired link failed). */
    const cached = !force && window.__arkpileSharedOriginals &&
      window.__arkpileSharedOriginals.get(hash);
    if (cached) return cached;
    const out = await api("/api/items/" + hash + "/download");
    if (out.url) {
      if (!window.__arkpileSharedOriginals) window.__arkpileSharedOriginals = new Map();
      window.__arkpileSharedOriginals.set(hash, out.url);
    }
    return out.url || null;
  };
  /* Same-origin item bytes (preview/original) as a Blob, for face
     detection on an origin-clean canvas — no CORS, no taint. */
  /* Same-origin stream URL for a shared original (staging/archive):
     Tag/Viewer play clips with Range requests, no re-add needed. */
  window.__arkpileStreamUrl = hash =>
    (me && knownRemote.has(hash)) ? "/api/items/" + hash + "/bytes?kind=original" : "";
  window.__arkpileItemBytes = async (hash, kind) => {
    const r = await fetch("/api/items/" + hash + "/bytes?kind=" +
      encodeURIComponent(kind || "preview"),
      { credentials: "same-origin",
        signal: (typeof AbortSignal !== "undefined" && AbortSignal.timeout)
          ? AbortSignal.timeout(15000) : undefined });
    if (!r.ok) throw new Error("bytes HTTP " + r.status);
    return r.blob();
  };
  window.__arkpileDownloadOriginal = async hash => {
    const out = await api("/api/items/" + hash + "/download");
    const a = document.createElement("a");
    a.href = out.url; a.download = out.filename || ""; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    return out;
  };
  /* Viewer Unpromote: server flips status to unpromoted (archive
     original kept); merge the returned item and re-render every
     promoted-only surface so it leaves Library/Memories/Search. */
  window.__arkpileUnpromote = async hash => {
    const aid = window.__arkpileNewActivity("promote");
    beacon("promote-start", "unpromote", true, aid);
    const out = await api("/api/items/" + hash + "/unpromote", { method: "POST", body: "{}", activityId: aid });
    beacon("promote-done", "unpromote", true, aid);
    if (out.item) mergeItems([out.item]);
    try {
      if (typeof renderLibrary === "function") renderLibrary(true);
      if (typeof renderMemoriesShelf === "function") renderMemoriesShelf();
      if (window.__arkpileRenderSearchResults) window.__arkpileRenderSearchResults();
      if (typeof renderPiles === "function") renderPiles();
      if (typeof updateSteps === "function") updateSteps();
    } catch (e) {}
    return out;
  };
  /* Client diagnostic beacon: upload stage reached, visible server-side
     in upload_log (kind=diag) so a hang is diagnosable without the phone.
     Fire-and-forget, throttled, never blocks or throws. */
  const beaconSeen = new Map();
  const beaconQueue = []; let beaconTimer = null;
  function flushBeacons() {
    clearTimeout(beaconTimer); beaconTimer = null;
    if (!beaconQueue.length) return;
    const allRows = beaconQueue.splice(0, beaconQueue.length);
    for (let i = 0; i < allRows.length; i += 25) {
      const batch = allRows.slice(i, i + 25);
      fetch("/api/diag", { method: "POST", credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json",
          "X-ArkPile-Session": window.__arkpileSessionId,
          "X-ArkPile-Activity": batch[0].activity_id },
        body: JSON.stringify({ batch, version: window.__arkpileVersion || "",
          build: window.__arkpileBuild || "",
          session_id: window.__arkpileSessionId }) }).catch(() => {});
    }
  }
  window.__arkpileFlushBeacons = flushBeacons;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushBeacons(); });
  /* Routine poll noise: the 30s sync poll re-emits merge/render/
     backfill/heartbeat rows every cycle, which buried the real
     story in labelled-test timelines while Andrew was face-picking
     (enrollment4: 168 rows, most of them poll repeats). Routine
     stages now emit their first occurrence per labelled test (per
     5 min outside a test) and repeats are counted, not logged; one
     poll-noise-suppressed summary per 5 min proves polling stayed
     alive. Meaningful routine rows (changed>0, backfill candidates
     >0, missing previews >0) and every error/invariant/fail stage
     always pass — suppression must never hide a real event. */
  const ROUTINE_POLL_STAGES = new Set(["merge-done", "render-done",
    "backfill-check", "backfill-candidates", "heartbeat", "tag-preview"]);
  const routineSeen = new Map();
  let routineSuppressed = 0, routineSummaryAt = 0;
  const routineMeaningful = (stage, detail) => {
    const d = String(detail || "");
    if (stage === "merge-done") return /changed=[1-9]/.test(d);
    if (stage === "backfill-candidates") return /^[1-9]/.test(d);
    if (stage === "tag-preview") return /missing=[1-9]/.test(d);
    return false;
  };
  function beacon(stage, detail, force, activityId) {
    try {
      const now = Date.now();
      const aid = activityId ||
        (window.__arkpileActiveTestActivity && window.__arkpileActiveTestActivity()) ||
        window.__arkpileCurrentActivity || window.__arkpileSessionId;
      if (ROUTINE_POLL_STAGES.has(stage) &&
          !routineMeaningful(stage, detail)) {
        const testAid = /^test-/.test(aid) ? aid :
          (window.__arkpileActiveTestActivity
            ? window.__arkpileActiveTestActivity() : "");
        const rKey = stage + "|" + (testAid || aid);
        const windowMs = testAid ? Infinity : 300000;
        if (routineSeen.has(rKey) &&
            now - routineSeen.get(rKey) < windowMs) {
          routineSuppressed++;
          if (testAid && routineSuppressed >= 10 &&
              now - routineSummaryAt >= 300000) {
            routineSummaryAt = now;
            const n = routineSuppressed; routineSuppressed = 0;
            beacon("poll-noise-suppressed",
              "n=" + n + " routine poll rows suppressed", true, testAid);
          }
          return;
        }
        routineSeen.set(rKey, now);
      }
      if (window.__arkpileDiagDecision(stage, aid) === "drop-routine" &&
          !routineMeaningful(stage, detail)) return;
      const key = stage + "|" + aid;
      if (!force && now - (beaconSeen.get(key) || 0) < 10000) return;
      beaconSeen.set(key, now);
      window.__arkpileBeaconSeq = (window.__arkpileBeaconSeq || 0) + 1;
      /* Batch beacons (flush 2s / 25) and coalesce repeats of the
         same stage+activity inside the window into one row with a
         count — one D1 batch insert instead of a request per row. */
      const entry = { stage, detail: String(detail || "").slice(0, 260),
        activity_id: aid, seq: window.__arkpileBeaconSeq,
        elapsed_ms: window.__arkpileBootAt ? now - window.__arkpileBootAt : 0,
        hidden: !!document.hidden, vis: document.visibilityState || "" };
      const dup = routineMeaningful(stage, detail) ? null :
        beaconQueue.find(e => e.stage === stage &&
        e.activity_id === aid &&
        !/error|invariant|fail/.test(stage));
      if (dup) { dup.detail = entry.detail; dup.seq = entry.seq;
        dup.n = (dup.n || 1) + 1; }
      else beaconQueue.push(entry);
      if (beaconQueue.length >= 25) flushBeacons();
      else if (!beaconTimer)
        beaconTimer = setTimeout(flushBeacons, 2000);
    } catch (e) {}
  }
  window.__arkpileBeacon = beacon;
  let winErrN = 0;
  window.addEventListener("error", e => {
    if (winErrN++ > 4) return;
    beacon("window-error", "stage=" + (window.__arkpileBootStage || "?") + " " +
      String((e && e.message) || "script error").slice(0, 90) + " " +
      String((e && e.error && e.error.stack) || "").replace(/\s+/g, " ").slice(0, 120), true);
  });
  window.addEventListener("unhandledrejection", e => {
    if (winErrN++ > 4) return;
    const r = e && e.reason;
    beacon("window-rejection", "stage=" + (window.__arkpileBootStage || "?") + " " +
      String((r && r.message) || r || "").slice(0, 90) + " " +
      String((r && r.stack) || "").replace(/\s+/g, " ").slice(0, 120), true);
  });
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
    window.__arkpileUiReady = true;
    const ov = document.createElement("div");
    ov.id = "shared-overlay";
    ov.innerHTML = `<div class="card">
      <h1>ArkPile</h1><p>Preserving what matters — together.<br>Sign in with your passkey.</p>
      <button id="sh-login">Sign in with passkey</button>
      <input id="sh-invite" placeholder="Invite code" autocomplete="one-time-code">
      <button id="sh-register" class="secondary">First time? Use invite code</button>
      <p class="err" id="sh-err"></p>
      <p style="font-size:13px">Shared pile: originals, previews and tags sync to your private bucket.
      Face data stays on this device.</p></div>`;
    document.body.appendChild(ov);
    const errEl = ov.querySelector("#sh-err");
    ov.querySelector("#sh-login").onclick = async ev => {
      ev.target.disabled = true; errEl.textContent = "";
      const aid = window.__arkpileNewActivity("auth");
      beacon("auth-start", "login", true, aid);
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
        me = out.user; beacon("auth-done", "login", true, aid);
        ov.remove(); startShared();
      } catch (e) { beacon("auth-fail", "login " + friendly(e), true, aid);
        errEl.textContent = friendly(e); ev.target.disabled = false; }
    };
    ov.querySelector("#sh-register").onclick = async ev => {
      const invite = ov.querySelector("#sh-invite").value.trim();
      if (!invite) { errEl.textContent = "Enter your invite code first."; return; }
      ev.target.disabled = true; errEl.textContent = "";
      const aid = window.__arkpileNewActivity("auth");
      beacon("auth-start", "register", true, aid);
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
        me = out.user; beacon("auth-done", "register", true, aid);
        ov.remove(); banner("Welcome, " + me.name + " ✓", 3000); startShared();
      } catch (e) { beacon("auth-fail", "register " + friendly(e), true, aid);
        errEl.textContent = friendly(e); ev.target.disabled = false; }
    };
  }
  function friendly(e) {
    const m = String(e && e.message || e);
    if (/handle_cross_request|promise was created by a request|NetworkError|Failed to fetch|Load failed/i.test(m))
      return "Connection hiccup — tap Retry, your photos are safe.";
    if (/NotAllowed|not allowed|timed out|cancel/i.test(m)) return "Passkey prompt didn't complete. First time here? Tap \u201cFirst time? Use invite code\u201d and approve with Face ID / fingerprint. Make sure you're in Safari/Chrome, not an in-app browser.";
    if (/invite/i.test(m)) return "That invite code isn't valid (used or expired).";
    if (/unknown passkey/i.test(m)) return "No ArkPile passkey on this device yet — use an invite code.";
    return m;
  }

  /* ---------- shared bar ---------- */
  /* iOS Home Screen apps have no browser refresh button and resume
     the suspended page, so updates need an in-app path. Refresh
     clears only Cache Storage + stale SW registrations — never
     localStorage/IndexedDB (catalog, refs, queues) or the session
     cookie — then cache-bust navigates. */
  let updateCheckAt = 0, updateReloading = false;
  function appBusyForUpdate() {
    try {
      if (addFlowBusy()) return "upload";
      if (typeof state !== "undefined" && (state.faceBusy || state.enrolBusy)) return "faces";
      if (typeof promoteBusy !== "undefined" && promoteBusy) return "promote";
      if (document.querySelector(".viewer:not(.hidden), #shared-overlay")) return "modal";
    } catch (e) {}
    return "";
  }
  async function refreshApp(manual) {
    if (updateReloading) return false;
    const busy = appBusyForUpdate();
    if (busy) {
      banner("ArkPile is busy (" + busy + ") — refresh when it finishes. Your photos are safe.", 6000);
      beacon("app-refresh-deferred", busy, true);
      return false;
    }
    updateReloading = true;
    banner("Refreshing ArkPile…", 4000);
    beacon("app-refresh", manual ? "manual" : "auto-update", true);
    const jobs = [];
    try { if (window.caches) jobs.push(caches.keys().then(ks =>
      Promise.all(ks.map(k => caches.delete(k))))); } catch (e) {}
    try { if (navigator.serviceWorker) jobs.push(
      navigator.serviceWorker.getRegistrations().then(rs =>
        Promise.all(rs.map(r => r.unregister())))); } catch (e) {}
    await Promise.race([Promise.allSettled(jobs),
      new Promise(r => setTimeout(r, 2500))]);
    location.replace("/?r=" + Date.now());
    return true;
  }
  async function checkForUpdate(reason) {
    if (updateReloading || document.hidden) return false;
    const now = Date.now();
    if (reason !== "boot" && now - updateCheckAt < 60000) return false;
    updateCheckAt = now;
    try {
      const h = await fetch("/health?u=" + now, { cache: "no-store" })
        .then(r => r.json());
      const current = (window.__arkpileVersion || "") + "+" + (window.__arkpileBuild || "");
      const latest = (h.version || "") + "+" + (h.build || "");
      if (!h.version || latest === current) return false;
      const label = h.version_label || ("v" + h.version);
      const btn = $s("#sh-refresh");
      if (btn) btn.textContent = "Update to " + label;
      const busy = appBusyForUpdate();
      const guard = "arkpile_auto_update_" + latest;
      let tried = false;
      try { tried = !!sessionStorage.getItem(guard); } catch (e) {}
      beacon("app-update-available", label + " reason=" + reason +
        " busy=" + (busy || "none"), true);
      if (!busy && !tried) {
        try { sessionStorage.setItem(guard, "1"); } catch (e) {}
        banner("ArkPile " + label + " is ready — refreshing…", 4000);
        return refreshApp(false);
      }
      banner("ArkPile " + label + " is ready — tap the shared pill, then Update.", 8000);
      return false;
    } catch (e) { return false; }
  }
  let updateChecksInstalled = false;
  function installUpdateChecks() {
    if (updateChecksInstalled) return;
    updateChecksInstalled = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) checkForUpdate("foreground"); });
    window.addEventListener("pageshow", () => checkForUpdate("pageshow"));
    window.addEventListener("focus", () => checkForUpdate("focus"));
  }
  window.__arkpileRefreshApp = refreshApp;
  window.__arkpileCheckForUpdate = checkForUpdate;
  window.__arkpileAppBusyForUpdate = appBusyForUpdate;

  function showBar() {
    if ($s("#shared-bar")) return;
    const bar = document.createElement("div");
    bar.id = "shared-bar";
    bar.innerHTML = `<span class="dot" id="shared-dot"></span><span id="shared-status">${syncCountLabel()}</span>
      <span id="sh-version" style="opacity:.65;font-size:10px;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></span>
      <button id="sh-refresh" class="ghost" title="Reload ArkPile — photos, tags and sign-in stay">Refresh app</button>
      <button id="sh-activity" class="ghost">Activity</button><button id="sh-refs" title="Sync face reference photos">Faces — enrol &amp; sync</button>
      ${me.is_admin ? '<button id="sh-invite-btn" class="ghost">Invite</button>' : ""}
      <button id="sh-out" class="ghost">Sign out</button>`;
    document.body.appendChild(bar);
    bar.setAttribute("role","button"); bar.setAttribute("aria-haspopup","true"); bar.setAttribute("aria-expanded","false"); bar.title="Refresh app, Activity, Faces, Invite, Sign out";
    bar.onclick = e => { if (e.target.closest("button")) return; const open = bar.classList.toggle("open"); bar.setAttribute("aria-expanded", String(open)); };
    bar.querySelector("#sh-refs").onclick = syncRefs;
    bar.querySelector("#sh-activity").onclick = async () => {
      let panel = $s("#sh-activity-panel");
      if (!panel) { panel = document.createElement("div"); panel.id = "sh-activity-panel";
        panel.setAttribute("role","dialog"); panel.setAttribute("aria-label","Activity and sync");
        panel.style.cssText = "position:fixed;left:12px;right:12px;top:64px;z-index:9001;background:#fffdf7;color:#2b2620;border:1px solid #e2d5b8;border-radius:16px;padding:16px;box-shadow:0 12px 32px rgba(61,54,39,.22);max-height:60vh;overflow:auto;overscroll-behavior:contain;font:15px inherit";
        document.body.appendChild(panel); }
      panel.style.display = "block";
      panel.innerHTML = "<strong>Activity</strong><p>" + syncCountLabel() + "</p><p>Faces: " + (localStorage.getItem("arkpile_faces_synced_at") ? "last synced " + new Date(localStorage.getItem("arkpile_faces_synced_at")).toLocaleString() : "not synced yet on this device") + "</p>" +
        "<p style=\"font-size:12px;opacity:.75\">Session " + window.__arkpileSessionId +
        "<br>Activity " + window.__arkpileCurrentActivity + "</p>" +
        '<button id="sh-mark-test" class="cancel-btn" style="margin:4px 0">Mark test start</button>' +
        '<div id="sh-trace-summary"></div><p>Loading…</p>';
      const markBtn = panel.querySelector("#sh-mark-test");
      if (markBtn) markBtn.onclick = () => {
        const label = prompt("Test label (e.g. upload-5-photos)", "test");
        if (label == null) return;
        const aid = window.__arkpileMarkTest(label);
        banner("Test marked — " + aid, 5000);
        panel.querySelector("#sh-trace-summary").innerHTML =
          "<p style=\"font-size:12px\">Test activity <b>" + aid +
          "</b> — do the test now, then ask Luna to debug your recent test.</p>";
      };
      try {
        const out = await api("/api/bootstrap?lite=1");
        const rows = (out.activity || []).slice(0, 30).map(a =>
          "<div style=\"padding:8px 0;border-top:1px solid #eee3cb\">" +
          (a.actor || "Someone") + " · " + (a.action || "") +
          "<div style=\"opacity:.65;font-size:12px\">" + (a.created_at || "") + "</div></div>").join("");
        const traceHtml = "<p style=\"font-size:12px;opacity:.75\">Session " +
          window.__arkpileSessionId + "<br>Activity " +
          window.__arkpileCurrentActivity + "</p>" +
          '<button id="sh-mark-test" class="cancel-btn" style="margin:4px 0">Mark test start</button>' +
          '<div id="sh-trace-summary"></div>';
        panel.innerHTML = "<strong>Activity</strong><p>" + syncCountLabel() + "</p><p>Faces: " + (localStorage.getItem("arkpile_faces_synced_at") ? "last synced " + new Date(localStorage.getItem("arkpile_faces_synced_at")).toLocaleString() : "not synced yet on this device") + "</p>" +
          traceHtml + (rows || "<p>No activity yet.</p>") +
          '<button id="sh-activity-close" class="cancel-btn" style="margin-top:12px">Close</button>';
        const mb = panel.querySelector("#sh-mark-test");
        if (mb) mb.onclick = () => {
          const label = prompt("Test label (e.g. upload-5-photos)", "test");
          if (label == null) return;
          const aid = window.__arkpileMarkTest(label);
          banner("Test marked — " + aid, 5000);
          panel.querySelector("#sh-trace-summary").innerHTML =
            "<p style=\"font-size:12px\">Test activity <b>" + aid +
            "</b> — do the test now, then ask Luna to debug your recent test.</p>";
        };
        if (me && me.is_admin) {
          api("/api/admin/timeline/recent-test?limit=200").then(t => {
            const el = panel.querySelector("#sh-trace-summary");
            if (!el || !t || !t.summary) return;
            const a = (t.summary.activities || [])[0];
            el.innerHTML = a ? "<p style=\"font-size:12px\">Recent test <b>" +
              (a.label || a.activity_id) + "</b>: " + a.count + " events, " +
              a.errors + " errors<br>" + a.first + " → " + a.last + "</p>"
              : "<p style=\"font-size:12px\">No marked test yet.</p>";
          }).catch(() => {});
        }
      } catch (e) { panel.innerHTML = "<strong>Activity</strong><p>Couldn't load activity.</p>"; }
      const c = panel.querySelector("#sh-activity-close");
      if (c) c.onclick = () => { panel.style.display = "none"; };
    };
    const vEl = bar.querySelector("#sh-version");
    if (vEl) vEl.textContent = window.__arkpileVersionLabel || (window.__arkpileVersion ? "v" + window.__arkpileVersion : "");
    bar.querySelector("#sh-refresh").onclick = () => refreshApp(true);
    installUpdateChecks();
    checkForUpdate("boot");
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

  /* ---------- Memories outbox (review Increment 2) ----------
     Shared Memory writes are durable + visible: queued in
     localStorage, retried on pull, never silently dropped. */
  let memoryOutbox = {};
  try { memoryOutbox = JSON.parse(localStorage.getItem("arkpile_memory_outbox") || "{}") || {}; } catch (e) {}
  const saveMemoryOutbox = () => { try {
    localStorage.setItem("arkpile_memory_outbox", JSON.stringify(memoryOutbox));
  } catch (e) {} };
  function queueMemoryOp(op) {
    memoryOutbox[op.id] = { ...op, at: Date.now() };
    saveMemoryOutbox();
    flushMemoryOutbox().catch(() => {});
  }
  let memoryFlushBusy = false;
  async function flushMemoryOutbox() {
    if (memoryFlushBusy || !me) return;
    memoryFlushBusy = true;
    try {
      for (const op of Object.values(memoryOutbox)) {
        try {
          if (op.kind === "put") {
            const out = await api("/api/memories/" + op.id, { method: "PUT",
              body: JSON.stringify({ memory: op.memory,
                baseVersion: op.memory && op.memory._version }) });
            const local = state.memories.get(op.id);
            if (local) { local._version = out.version; local._synced = true;
              local.updated = out.updated || local.updated;
              const wasApplying = applyingRemote; applyingRemote = true;
              try { await memoryPut(local); } finally { applyingRemote = wasApplying; } }
          } else {
            await api("/api/memories/" + op.id, { method: "DELETE" });
          }
          delete memoryOutbox[op.id]; saveMemoryOutbox();
        } catch (e) {
          if (e && e.status === 409 && e.data && e.data.deleted) {
            delete memoryOutbox[op.id]; saveMemoryOutbox();
            const wasApplying = applyingRemote; applyingRemote = true;
            try { await memoryDeletePersist(op.id); } finally { applyingRemote = wasApplying; }
            banner("That Memory was deleted on another device.", 5000);
          } else if (e && (e.status === 409 || e.status === 413)) {
            delete memoryOutbox[op.id]; saveMemoryOutbox();
            banner("Memory sync needs attention: " + friendly(e), 7000);
            beacon("memory-sync-conflict", "status=" + e.status, true);
          } else {
            setStatus("Memory sync pending — will retry", false);
            beacon("memory-sync-pending", friendly(e), true);
            break;
          }
        }
      }
    } finally { memoryFlushBusy = false; }
  }
  window.__arkpileFlushMemoryOutbox = flushMemoryOutbox;
  async function reconcileMemories(serverMemories, deletedIds) {
    const serverIds = new Set();
    const deleted = new Set(deletedIds || []);
    for (const m of serverMemories || []) {
      serverIds.add(m.id);
      if (memoryOutbox[m.id]) continue; // pending local edit wins until acked
      const clean = { ...m, _version: m.version != null ? m.version : m._version,
        _synced: true };
      const prev = state.memories.get(m.id);
      state.memories.set(m.id, clean);
      if (!prev || prev.updated !== clean.updated || prev._version !== clean._version) {
        const wasApplying = applyingRemote; applyingRemote = true;
        try { await memoryPut(clean); } finally { applyingRemote = wasApplying; }
      }
    }
    for (const [id, local] of [...state.memories]) {
      if (serverIds.has(id) || memoryOutbox[id]) continue;
      if (deleted.has(id) || local._synced) {
        const wasApplying = applyingRemote; applyingRemote = true;
        try { await memoryDeletePersist(id); } finally { applyingRemote = wasApplying; }
      } else {
        queueMemoryOp({ kind: "put", id, memory: local }); // adopt local-only
      }
    }
  }

  /* ---------- pull / merge (scale: paginated first pull, delta poll) ---------- */
  const storedWatermark = localStorage.getItem("arkpile_sync_watermark") || "";
  /* Legacy timestamp watermarks can skip tied rows: force one full
     pull, then checkpoint on the server change sequence. */
  let syncWatermark = /^seq:\d+$/.test(storedWatermark) ? storedWatermark : "";
  /* Counts reconcile (2 Jan): conditional edits never advanced
     entry.updated, and mergeItems keyed persist/changed on updated
     alone — the other phone's 15 reviewed items merged in memory, never
     persisted, and the delta watermark moved past them, so the first
     phone kept showing 82 auto-tags vs the server's 67 after every
     reload. Merge now diffs by signature (below); this one-time
     full pull heals devices whose watermark already stranded rows. */
  const COUNTS_RECONCILE_KEY = "arkpile_counts_reconcile_v2";
  let countsReconcilePending = false;
  try { countsReconcilePending =
    localStorage.getItem(COUNTS_RECONCILE_KEY) !== "1" && !!syncWatermark;
  } catch (e) {}
  if (countsReconcilePending) syncWatermark = "";
  async function mergeItems(items) {
    let changed = 0;
    const toPersist = [];
    for (const item of items) {
      knownRemote.add(item.hash);
      const clean = sanitizeCatalogEntry(item);
      if (!clean) continue;
      const serverClean = { ...clean };
      /* Outbox merge (2 Jan, Review 69 vs server 68): a stale outbox
         entry merge-skipped its row forever. One phone held 5
         outbox entries; one was a burst item the other phone had since
         reviewed, so the full pull changed 14 of 15 reviews
         (+1 repaired video = changed 15) and local Review stayed
         69 / overlap 54 while the server was 68 / 53, badge 95
         either way because the extra item is already in Bursts.
         An outbox entry with no diff vs its base is not a pending
         edit at all — drop it and merge. With a real diff, merge
         field-by-field: server wins every field this device did
         not change, local pending fields stay on top until ack. */
      const ob = pushOutbox[item.hash];
      if (ob && ob.entry &&
          pushSignature(ob.entry) === pushSignature(clean)) {
        delete pushOutbox[item.hash]; savePushOutbox();
      } else if (ob && ob.entry) {
        const changedFields = outboxChangedFields(ob);
        if (!changedFields.length) {
          delete pushOutbox[item.hash]; savePushOutbox();
          beacon("push-outbox-stale-cleared",
            "hash=" + item.hash.slice(0, 8), true);
        } else {
          for (const f of changedFields) clean[f] = ob.entry[f];
        }
      }
      if (pendingPush.has(item.hash)) continue;
      const prev = state.catalog.get(item.hash);
      /* Diff by content signature, never entry.updated alone:
         conditional edits kept the old updated timestamp, so a
         reviewed-on-another-phone item looked unchanged, was not
         persisted, and reverted on reload (82 vs 67, 2 Jan). */
      const differs = !prev || pushSignature(prev) !== pushSignature(clean) ||
        prev.status !== clean.status || prev.archiveKey !== clean.archiveKey ||
        prev.rejectKey !== clean.rejectKey;
      if (differs) changed++;
      /* Persist merged remote entries: a pull-only device otherwise
         holds the shared catalog in memory only, loses it on reload,
         and its delta watermark then blocks re-pull forever (observed:
         catalog=6 vs total=100, checks 6 vs 133). */
      if (differs) toPersist.push(clean);
      state.catalog.set(item.hash, clean);
      ackedPushSig.set(item.hash, pushSignature(serverClean));
      ackedPushEntry.set(item.hash, serverClean);
      if (item.preview_url) {
        if (!window.__arkpileSharedPreviews) window.__arkpileSharedPreviews = new Map();
        window.__arkpileSharedPreviews.set(item.hash, item.preview_url);
        const cur = state.previews.get(item.hash);
        if (!cur || !cur.startsWith("blob:")) {
          if (window.__arkpileSetPreviewURL) window.__arkpileSetPreviewURL(item.hash, item.preview_url);
          else state.previews.set(item.hash, item.preview_url);
        }
      }
      /* Signed original URLs are strings only — keep out of state.videos
         (boot diag/memory) until the viewer actually plays one. */
      if (item.original_url) {
        if (!window.__arkpileSharedOriginals) window.__arkpileSharedOriginals = new Map();
        window.__arkpileSharedOriginals.set(item.hash, item.original_url);
      }
      const local = state.items.find(x => x.hash === item.hash && !x.file);
      if (local) Object.assign(local, {
        people: clean.people, noPeople: clean.noPeople, fav: clean.fav, del: clean.del,
        burstKeeper: clean.burstKeeper, burstGroup: clean.burstGroup, burstReviewed: clean.burstReviewed,
        keeper: clean.keeper, notes: clean.notes, peopleSource: clean.peopleSource,
        autoPeople: clean.autoPeople, faceChecked: clean.faceChecked,
        autoReviewed: clean.autoReviewed, reviewRequested: clean.reviewRequested,
        status: clean.status, archiveKey: clean.archiveKey, promotedAt: clean.promotedAt,
        rejectKey: clean.rejectKey, rejectedAt: clean.rejectedAt,
        url: item.original_url || item.preview_url || local.url,
      });
    }
    if (toPersist.length) {
      /* Checkpoint rule: the delta watermark is saved only after
         this page commits to IndexedDB. A failed/closed-tab write
         leaves the old watermark, so the page re-pulls. */
      try {
        if (window.ArkPileCatalogPutMany) await window.ArkPileCatalogPutMany(toPersist);
        else await Promise.all(toPersist.map(e => catalogPut(e)));
      } catch (e) {
        beacon("catalog-persist-fail", friendly(e), true);
        throw e;
      }
    }
    return changed;
  }
  /* Boot latency: lite bootstrap + first items page are prefetched in
     parallel with /api/me (see boot below), and a returning device
     delta-syncs from its watermark instead of re-pulling every page.
     First paint never waits on sync. */
  let bootPrefetch = null;
  function firstPagePath() {
    return syncWatermark
      ? "/api/items/page?limit=500&since=" + encodeURIComponent(syncWatermark)
      : "/api/items/page?limit=500";
  }
  let previewUrlsAt = 0;
  const previewMissingAt = new Map();
  /* Force-refresh one hash's presigned preview (stage img error:
     expired 1h link or missing object). Returns fresh URL or null
     when the server has no preview for it. */
  window.__arkpileRefreshPreview = async hash => {
    if (!hash) return null;
    const out = await api("/api/previews/urls", { method: "POST",
      body: JSON.stringify({ hashes: [hash] }) });
    const url = out.urls && out.urls[hash];
    if (!url) return null;
    if (!window.__arkpileSharedPreviews) window.__arkpileSharedPreviews = new Map();
    window.__arkpileSharedPreviews.set(hash, url);
    if (window.__arkpileSetPreviewURL) window.__arkpileSetPreviewURL(hash, url);
    else state.previews.set(hash, url);
    return url;
  };
  /* Manual face check reconciliation: fetch the server's unchecked
     rows and merge them authoritatively (mergeItems still skips
     pending/outbox hashes, so un-acked local edits win). Repairs
     local/server faceChecked divergence that delta sync cannot see. */
  window.__arkpileReconcileServerUnchecked = async () => {
    const out = await api("/api/items/unchecked");
    const items = out.items || [];
    const changed = items.length ? await mergeItems(items) : 0;
    beacon("server-unchecked-reconcile",
      "n=" + items.length + " changed=" + changed +
      " catalog=" + state.catalog.size, true);
    return items.map(i => i.hash);
  };
  window.__arkpileResolvePreviews = () => resolveMissingPreviews(false);
  async function resolveMissingPreviews(first) {
    if (!window.__arkpileSharedPreviews) window.__arkpileSharedPreviews = new Map();
    const stale = Date.now() - previewUrlsAt > 50 * 60e3;
    /* Presigned preview URLs expire after 1h. The old filter required
       NO local preview, so a hash holding an expired URL was never
       refreshed — black Tag stage after the app sat open. When stale,
       refresh every expiring http preview (blob/data locals never
       expire); otherwise resolve only hashes with no URL at all. */
    /* Every catalog hash needs a shared URL, even one currently
       showing a local blob preview: state.previews is LRU-capped
       (60), so that blob can be evicted mid-session, and without a
       shared fallback the stage dead-ends at "No preview stored"
       (Andrew 16419 storage28: resolved=97 of catalog=98). Hashes
       the server has no preview for are retried at most every
       10 min (backfill uploads one meanwhile). */
    const want = [...state.catalog.keys()].filter(h => {
      const cur = state.previews.get(h);
      const shared = window.__arkpileSharedPreviews.get(h);
      if (stale) return /^https?:/.test(cur || "") || /^https?:/.test(shared || "") || !shared;
      if (shared) return false;
      const missAt = previewMissingAt.get(h);
      return !missAt || Date.now() - missAt > 10 * 60e3;
    });
    if (!want.length) { previewUrlsAt = Date.now();
      if (first) beacon("tag-preview", "resolved=0 missing=0 catalog=" + state.catalog.size, true); return; }
    let resolved = 0, missing = 0;
    /* Chunk at 50: one 500-hash IN (...) exceeded D1 bound-parameter
       limits and previews/urls 500ed for the whole catalog. */
    const previewChunks = window.__arkpileChunkHashes(want, 50);
    if (previewChunks.length > 1) beacon("preview-urls-chunks",
      "chunks=" + previewChunks.length + " hashes=" + want.length, true);
    for (const chunk of previewChunks) {
      const out = await api("/api/previews/urls", { method: "POST",
        body: JSON.stringify({ hashes: chunk }) });
      for (const [h, url] of Object.entries(out.urls || {})) {
        window.__arkpileSharedPreviews.set(h, url); resolved++;
        if (window.__arkpileSetPreviewURL) window.__arkpileSetPreviewURL(h, url);
      }
      for (const h of out.missing || []) previewMissingAt.set(h, Date.now());
      missing += (out.missing || []).length;
    }
    previewUrlsAt = Date.now();
    beacon("tag-preview", "resolved=" + resolved + " missing=" + missing +
      " want=" + want.length + " catalog=" + state.catalog.size, true);
    if (resolved) {
      try { renderLibrary(true);
        if (window.__arkpileSwapTilePreviews) window.__arkpileSwapTilePreviews();
        if (typeof renderExport === "function" && typeof state !== "undefined" && state.step === "export") renderExport();
        if (!(typeof state!=="undefined"&&state.missedDraw) && typeof renderTag === "function" && typeof currentItem === "function" && currentItem()) renderTag();
        if (typeof renderViewer === "function" && state.viewerIdx >= 0) renderViewer();
      } catch (e) { beacon("tag-preview-render-fail", friendly(e), true); }
    }
  }
  /* Hard-deleted rejects converge: tombstone hashes from bootstrap
     purge this device's catalog/preview/batch copies, so a delete on
     one phone disappears on the other device's next sync instead of
     lingering (or re-uploading) from her stale catalog. */
  function applyDeletedHashes(hashes) {
    const dead = (hashes || []).filter(h => state.catalog.has(h) ||
      knownRemote.has(h) || state.items.some(x => x.hash === h));
    if (!dead.length) return 0;
    const deadSet = new Set(dead);
    dead.forEach(h => { knownRemote.delete(h); pendingPush.delete(h);
      if (window.__arkpileSharedPreviews) window.__arkpileSharedPreviews.delete(h);
      if (window.__arkpileSharedOriginals) window.__arkpileSharedOriginals.delete(h); });
    state.items = state.items.filter(x => !deadSet.has(x.hash));
    if (window.ArkPilePurgeEntries)
      window.ArkPilePurgeEntries(dead).catch(() => {});
    else dead.forEach(h => { state.catalog.delete(h); state.previews.delete(h); });
    beacon("purge-deleted", dead.length + " hard-deleted entries", true);
    return dead.length;
  }
  let lastSyncToken = null, lastFullPullAt = 0;
  async function pull(first, forceFull) {
    /* Idle poll: one indexed change token; unchanged = no bootstrap,
       no page total aggregate, no preview-missing scan, no heavy work.
       Full sweep every 10 min (and on visibility return) for recovery:
       ref URL renewal, preview repair, local-only handling. */
    if (!first && !forceFull && syncSettled &&
        Date.now() - lastFullPullAt < 600000) {
      try {
        const tok = await api("/api/sync-token");
        if (tok && tok.token && tok.token === lastSyncToken) {
          beacon("sync-idle", "token unchanged", false);
          return null;
        }
        if (tok && tok.token) lastSyncToken = tok.token;
      } catch (e) { /* fall through to full pull */ }
    }
    if (first) { setTask("sync", "Loading shared pile…"); await knownReady; }
    const pre = first ? bootPrefetch : null;
    if (first) bootPrefetch = null;
    const bootstrapP = pre ? pre.bootstrap : api("/api/bootstrap?lite=1");
    const firstPageP = pre ? pre.page : api(firstPagePath());
    /* Avoid unhandled rejections if bootstrap fails first. */
    firstPageP.catch(() => {});
    let data, firstPage;
    try {
      [data, firstPage] = await Promise.all([bootstrapP, firstPageP]);
      if (data.total != null) { serverTotal = data.total; try{localStorage.setItem("arkpile_server_total",String(serverTotal));}catch(e){} }
    } catch (e) { if (first) { syncSettled = true; window.__arkpileSyncSettled = true;
        failTask("sync", "Couldn't load shared pile (" + friendly(e).slice(0, 90) + ")",
        () => pull(true).catch(() => {})); } throw e; }
    /* Delta boot assumes the local catalog survived. If it was cleared
       (empty catalog, shared items exist), fall back to a full pull.
       Partial loss is caught after the delta merge below. */
    if (first && syncWatermark && ((state.catalog.size === 0 && data.total > 0) ||
        [...state.catalog.values()].some(e => e && /^e2e[-_]/i.test(e.name || "")))) {
      syncWatermark = "";
      firstPage = await api("/api/items/page?limit=500");
    }
    await flushMemoryOutbox().catch(() => {});
    applyingRemote = true;
    try {
      const names = data.people.map(p => p.name).filter(n => !["too-close","unmatched","not-family","family","unknown"].includes(String(n).toLowerCase()));
      if (names.length && JSON.stringify(names) !== JSON.stringify(PEOPLE)) setPeople(names);
      data.people.forEach(p => { if (p.birthdate) state.birthdates[p.name] = p.birthdate; });
      await reconcileMemories(data.memories, data.deleted_memory_ids);
      let changed = 0; const seenItems = []; let wasFullPull = !syncWatermark;
      if (!syncWatermark) {
        knownRemote.clear();   // full paginated pull is authoritative
        let page = firstPage, loaded = 0;
        const fullSnapshot = page.snapshot || page.watermark || "";
        for (;;) {
          changed += await mergeItems(page.items);
          seenItems.push(...page.items);
          loaded += page.items.length;
          if (page.total > 500) setTask("sync", "Loading shared pile… " + loaded + " of " + page.total);
          if (page.total != null) serverTotal = page.total;
          if (!page.next_cursor) { if (fullSnapshot) syncWatermark = fullSnapshot; break; }
          page = await api("/api/items/page?limit=500&cursor=" +
            encodeURIComponent(page.next_cursor));
        }
      } else {
        // Delta sync (boot + poll): only rows changed since watermark.
        let page = firstPage;
        const deltaSnapshot = page.snapshot || page.watermark || "";
        for (;;) {
          changed += await mergeItems(page.items);
          seenItems.push(...page.items);
          if (!page.next_cursor) { if (page.total != null) serverTotal = page.total;
          if (deltaSnapshot) syncWatermark = deltaSnapshot; break; }
          page = await api("/api/items/page?limit=500&since=" +
            encodeURIComponent(page.next_cursor) + "&until=" +
            encodeURIComponent(deltaSnapshot));
        }
        /* Convergence: delta assumes the local catalog survived intact.
           It may not have — merged entries were once memory-only (a
           pull-only device kept only items it had touched: catalog=6
           vs total=100, checks 6 vs 133), and iOS can evict IndexedDB.
           Normal growth is already filled by the delta above; if the
           catalog still provably holds fewer shared entries than the
           server total, delta can never converge, so full-pull once.
           Runs on poll too: a diverged device heals without a reload. */
        const sharedHeld = [...knownRemote].filter(h => state.catalog.has(h)).length;
        if (serverTotal > 0 && sharedHeld < serverTotal) {
          beacon("sync-converge-full-pull",
            "catalog=" + state.catalog.size + " sharedHeld=" + sharedHeld +
            " known=" + knownRemote.size + " total=" + serverTotal, true);
          let page = await api("/api/items/page?limit=500");
          const convergeSnapshot = page.snapshot || page.watermark || "";
          for (;;) {
            changed += await mergeItems(page.items);
            seenItems.push(...page.items);
            if (page.total != null) serverTotal = page.total;
            if (!page.next_cursor && convergeSnapshot) syncWatermark = convergeSnapshot;
            if (!page.next_cursor) break;
            page = await api("/api/items/page?limit=500&cursor=" +
              encodeURIComponent(page.next_cursor));
          }
          wasFullPull = true;
        }
      }
      // Purge local entries the server no longer has (full pull only):
      // previously-shared hashes absent from the authoritative list, and
      // any e2e test fixtures that leaked into a phone catalog.
      if (true) { // purge e2e every pull, persist to IDB
        const seenHashes = new Set(seenItems.map(i => i.hash));
        let purged = 0;
        for (const [hash, entry] of [...state.catalog]) {
          const isTest = entry && /^e2e[-_]/i.test(entry.name || "");
          if (isTest || (first && wasFullPull && knownRemote.has(hash) && !seenHashes.has(hash))) {
            state.catalog.delete(hash); state.previews.delete(hash); purged++; (window.__arkpilePurgeHashes=window.__arkpilePurgeHashes||[]).push(hash);
          }
        }
        if (purged) { beacon("purge-stale", purged + " local entries", true); changed += purged;
          const dead=[...state.catalog.keys()]; // hashes already removed above; persist via purge list
          if (window.ArkPilePurgeEntries && window.__arkpilePurgeHashes) window.ArkPilePurgeEntries(window.__arkpilePurgeHashes).catch(()=>{});
        }
      }
      changed += applyDeletedHashes(data.deleted_hashes);
      if (countsReconcilePending && wasFullPull) {
        countsReconcilePending = false;
        try { localStorage.setItem(COUNTS_RECONCILE_KEY, "1"); } catch (e) {}
        beacon("counts-reconcile-full-pull",
          "changed=" + changed + " seen=" + seenItems.length, true);
      }
      try { localStorage.setItem("arkpile_sync_watermark", syncWatermark); } catch (e) {}
      saveKnown();
      lastFullPullAt = Date.now();
      if (data.sync_token) lastSyncToken = data.sync_token;
      if (first) { clearTask("sync"); syncSettled = true; window.__arkpileSyncSettled = true;
        beacon("sync-settled", "known=" + knownRemote.size + " total=" + serverTotal, true);
        /* Replay durable pushes that never acked (reload/hidden
           error): restore their diff base first so conditional
           merge still protects a genuine cross-device edit. */
        const replay = Object.values(pushOutbox);
        if (replay.length) {
          beacon("push-outbox-replay", "n=" + replay.length + " hashes=" +
            replay.map(o => o && o.entry ? o.entry.hash.slice(0, 8) : "?")
              .join(","), true);
          for (const ob of replay) {
            if (!ob || !ob.entry || !ob.entry.hash) continue;
            if (!outboxChangedFields(ob).length) {
              delete pushOutbox[ob.entry.hash]; savePushOutbox();
              beacon("push-outbox-stale-cleared",
                "hash=" + ob.entry.hash.slice(0, 8) + " at=replay", true);
              continue;
            }
            /* Diff against the merged server copy when we have it
               (mergeItems acked it): only this device's fields push.
               Resetting acked to the old base re-pushed the other
               phone's edits as our own. Base is fallback only when
               the row was not in this pull. */
            if (ob.baseEntry && !ackedPushEntry.has(ob.entry.hash)) {
              ackedPushEntry.set(ob.entry.hash, ob.baseEntry);
              ackedPushSig.set(ob.entry.hash, pushSignature(ob.baseEntry)); }
            /* Apply only the fields this device actually changed
               (vs its diff base) onto the merged server entry —
               overwriting the whole entry reverted the other
               phone's edits. Replay must bypass applyingRemote:
               queuePush's guard made every boot replay a no-op and
               the outbox (and its merge-skip) never cleared. */
            const cur = state.catalog.get(ob.entry.hash);
            if (!cur) state.catalog.set(ob.entry.hash, ob.entry);
            else {
              for (const f of outboxChangedFields(ob)) cur[f] = ob.entry[f];
            }
            /* Push the merged catalog entry, not the stale snapshot:
               pushing ob.entry diffed against its old base and, on
               conflict, adopted server fields into an object the
               catalog/piles never read. */
            queuePush(state.catalog.get(ob.entry.hash) || ob.entry, true);
          }
        } }
      window.__arkpileBootStage = "merge-done";
      beacon("merge-done", "changed=" + changed + " seen=" + seenItems.length +
        " catalog=" + state.catalog.size + " previews=" + state.previews.size +
        " videos=" + state.videos.size, !!first);
      if (changed || first) {
        window.__arkpileBootStage = "render";
        try { window.dispatchEvent(new CustomEvent("arkpile:shared-pulled")); } catch (e) {}
        try { renderLibrary(true); renderPiles(); updateSteps(); if (typeof renderExport === "function" && state.step === "export") renderExport(); if (!(typeof state!=='undefined'&&state.missedDraw) && typeof renderTag === 'function' && typeof currentItem === 'function' && currentItem()) renderTag(); if (!(typeof state!=='undefined'&&state.missedDraw) && typeof renderViewer === 'function' && state.viewerIdx >= 0) renderViewer(); if (typeof renderMemoriesShelf === 'function') renderMemoriesShelf();
          beacon("render-done", "tiles=" + document.querySelectorAll(".lib-grid .tile").length, !!first);
        } catch (e) { beacon("render-fail", friendly(e), true); }
        window.__arkpileBootStage = "render-done";
      }
      /* Delta boot returns 0 rows, so shared preview URLs never
         populate and Tag items beyond the local preview cap show
         placeholders. Resolve URLs for catalog hashes with no local
         or shared preview, then re-render. */
      resolveMissingPreviews(first).catch(() => {});
      setStatus(me.name + " · shared ✓", false);
      /* Heavy post-sync work (preview decode/backfill, black-poster
         repair, auto-upload) must not pile onto the first render —
         defer to idle so boot paints and settles first. */
      const heavy = () => {
        window.__arkpileBootStage = "post-sync-heavy";
        beacon("backfill-check", "seen=" + seenItems.length, !!first);
        api("/api/previews/missing?limit=200").then(out => {
          const missing = out.items || [];
          beacon("backfill-candidates", missing.length + "/" + (out.total_missing ?? missing.length), true);
          if (missing.length) backfillPreviews(missing).catch(() => {});
          repairBlackVideoPreviews(seenItems).catch(() => {});
        }).catch(e => beacon("backfill-check-fail", friendly(e), true));
        handleLocalOnly();
      };
      /* Heavy only on change/first/forced sweep; idle token polls
         returned above, unchanged full pulls skip preview scan. */
      if (first || forceFull || changed) {
        if (window.requestIdleCallback) requestIdleCallback(heavy, { timeout: 4000 });
        else setTimeout(heavy, 1500);
      }
      return data;
    } finally { applyingRemote = false; }
  }

  /* ---------- push item edits ---------- */
  /* Push dedupe (pile1: 110 update pushes for 20 items): remember
     the signature the server last acked (or merged from server)
     and skip re-pushes whose content is identical. `updated` and
     `_version` churn on every save, so they are excluded. */
  function pushSignature(entry) {
    if (!entry) return "";
    const copy = {};
    for (const k of Object.keys(entry).sort()) {
      if (k === "updated" || k === "_version") continue;
      copy[k] = entry[k];
    }
    try { return JSON.stringify(copy); } catch (e) { return ""; }
  }
  window.__arkpilePushSignature = pushSignature;
  /* Fields a durable outbox entry actually changed vs its diff base.
     Empty = stale snapshot, not a pending edit (see mergeItems). */
  function outboxChangedFields(ob) {
    if (!ob || !ob.entry) return [];
    const base = ob.baseEntry || {};
    const fields = new Set([...Object.keys(base), ...Object.keys(ob.entry)]);
    return [...fields].filter(f => !SERVER_OWNED_FIELDS.has(f) &&
      JSON.stringify(base[f] ?? null) !==
        JSON.stringify(ob.entry[f] ?? null));
  }
  window.__arkpileOutboxChangedFields = outboxChangedFields;
  function clearOutboxIfMatches(hash, sig) {
    if (pushOutbox[hash] && pushOutbox[hash].entry &&
        pushSignature(pushOutbox[hash].entry) === sig) {
      delete pushOutbox[hash]; savePushOutbox(); return true;
    }
    return false;
  }
  const SERVER_OWNED_FIELDS = new Set(["hash", "_version", "version", "updated",
    "status", "archiveKey", "archive_key", "promotedAt", "promoted_at",
    "rejectKey", "reject_key", "rejectedAt", "rejected_at", "change_seq",
    "added_by", "staging_key", "preview_key", "preview_url", "original_url"]);
  function pushDiff(entry) {
    const baseEntry = ackedPushEntry.get(entry.hash) || null;
    const changes = {}, base = {};
    const fields = new Set([...Object.keys(baseEntry || {}), ...Object.keys(entry)]);
    for (const f of fields) {
      if (SERVER_OWNED_FIELDS.has(f)) continue;
      const before = baseEntry ? baseEntry[f] : undefined;
      if (JSON.stringify(before ?? null) !== JSON.stringify(entry[f] ?? null)) {
        changes[f] = entry[f]; base[f] = before ?? null;
      }
    }
    return { changes, base,
      baseVersion: baseEntry && baseEntry._version != null ? baseEntry._version
        : (entry._version != null ? entry._version : null) };
  }
  window.__arkpilePushDiff = pushDiff;
  function queuePush(entry, force) {
    if (!me || (applyingRemote && !force) || localClearing || !entry || !entry.hash) return;
    const sig = pushSignature(entry);
    if (sig && ackedPushSig.get(entry.hash) === sig && !pendingPush.has(entry.hash)) {
      clearOutboxIfMatches(entry.hash, sig);
      return; // server already has exactly this
    }
    const prev = pendingPush.get(entry.hash);
    if (prev && prev.sig === sig) return; // identical push already queued
    if (prev) clearTimeout(prev.timer);
    const ob = pushOutbox[entry.hash];
    pushOutbox[entry.hash] = { entry: { ...entry },
      baseEntry: ob && ob.baseEntry ? ob.baseEntry
        : (ackedPushEntry.get(entry.hash) || null), ts: Date.now() };
    savePushOutbox();
    const runOnce = async () => {
      pendingPush.delete(entry.hash);
      if (!knownRemote.has(entry.hash)) return; // upload flow creates it first
      const sentSig = pushSignature(entry);
      if (sentSig && ackedPushSig.get(entry.hash) === sentSig) {
        clearOutboxIfMatches(entry.hash, sentSig); return true;
      }
      try {
        setStatus("Syncing…", true);
        const diff = pushDiff(entry);
        if (!Object.keys(diff.changes).length) {
          /* No-op push must still clear its outbox entry, or the
             entry merge-skips the row on every future pull. */
          clearOutboxIfMatches(entry.hash, sentSig);
          if (sentSig) ackedPushSig.set(entry.hash, sentSig);
          return true;
        }
        const out = await api("/api/items/" + entry.hash, { method: "PUT",
          body: JSON.stringify({ entry, version: diff.baseVersion,
            baseVersion: diff.baseVersion, changes: diff.changes, base: diff.base }) });
        if (out.item) {
          entry._version = out.item.version;
          const clean = sanitizeCatalogEntry(out.item);
          if (clean) { ackedPushEntry.set(entry.hash, clean);
            ackedPushSig.set(entry.hash, pushSignature(clean)); }
          if (pushOutbox[entry.hash] &&
              pushSignature(pushOutbox[entry.hash].entry) === sentSig) {
            delete pushOutbox[entry.hash]; savePushOutbox();
          }
          if (out.conflicts && out.conflicts.length && clean) {
            /* Adopt only the conflicted fields — a whole-entry assign
               reverted unrelated local detection boxes/flags. */
            for (const f of out.conflicts)
              if (f in clean) entry[f] = clean[f];
            entry._version = clean._version;
            /* Adopt into the objects piles actually read — entry may
               be a replayed snapshot the catalog never references,
               so counts kept the stale local value all session. */
            const cat = state.catalog.get(entry.hash);
            if (cat && cat !== entry) {
              for (const f of out.conflicts)
                if (f in clean) cat[f] = clean[f];
              cat._version = clean._version;
            }
            const localItem = state.items.find(x => x.hash === entry.hash && !x.file);
            if (localItem) for (const f of out.conflicts)
              if (f in clean) localItem[f] = clean[f];
            try { await catalogPut(cat || entry); } catch (_) {}
            try { renderPiles(); updateSteps(); } catch (_) {}
            banner("Changed on another device (" + out.conflicts.join(", ") +
              ") — kept theirs.", 6000);
            beacon("push-conflict", out.conflicts.join(","), true);
          }
        } else if (sentSig) { ackedPushSig.set(entry.hash, sentSig);
          if (pushOutbox[entry.hash] &&
              pushSignature(pushOutbox[entry.hash].entry) === sentSig) {
            delete pushOutbox[entry.hash]; savePushOutbox(); } }
        setStatus(me.name + " · shared ✓", false);
        return true;
      } catch (e) {
        if (e && e.status === 409 && e.data && e.data.item) {
          const clean = sanitizeCatalogEntry(e.data.item);
          if (clean) { ackedPushEntry.set(entry.hash, clean);
            ackedPushSig.set(entry.hash, pushSignature(clean));
            entry._version = clean._version; }
          beacon("push-rebase", "version conflict", true);
          setTimeout(() => queuePush(entry), 300);
          return false;
        }
        setStatus("Sync failed — will retry", false);
        setTimeout(() => queuePush(entry), 15000); return false;
      }
    };
    /* Serialize pushes per item (1 Jan review session: 23 self-
       conflicts). Two overlapping runs diffed against the same base;
       the second then "conflicted" with the first's own write and
       Object.assign(entry, clean) could revert the newer edit.
       Chaining means each diff is computed after the previous ack,
       so base is current and only true cross-device edits conflict. */
    const run = () => {
      const prior = pushInFlight.get(entry.hash) || Promise.resolve();
      const task = prior.catch(() => {}).then(runOnce);
      pushInFlight.set(entry.hash, task);
      task.finally(() => {
        if (pushInFlight.get(entry.hash) === task)
          pushInFlight.delete(entry.hash);
      }).catch(() => {});
      return task;
    };
    const timer = setTimeout(run, 800);
    pendingPush.set(entry.hash, { entry, timer, run, sig });
  }
  /* Face-run end flush: faceChecked/auto-tags must reach the server
     before the run reports done (upload6 server flag lagged local
     75/100 until reboot reconciled). Bounded lanes, never blocks
     forever: failures keep their 15s retry. */
  window.__arkpileFlushPushes = async () => {
    const pending = [...pendingPush.values()];
    const inFlight = [...pushInFlight.values()];
    if (!pending.length && !inFlight.length) return 0;
    pending.forEach(p => clearTimeout(p.timer));
    let done = 0;
    await window.__arkpileRunLanes(pending, 4, async p => {
      if (await p.run().catch(() => false)) done++;
    });
    await Promise.allSettled(inFlight);
    beacon("push-flush", "n=" + pending.length + " done=" + done, true);
    return done;
  };

  /* ---------- upload ---------- */
  /* Backgrounding pauses uploads gracefully: in-flight PUTs abort,
     lanes wait for visibility, then resume with fresh presigned URLs.
     A pause is never a failure and never toasts. */
  const activeUploadXhrs = new Set();
  let visibleWaiters = [];
  const pausedError = () => { const e = new Error("paused"); e.paused = true; return e; };
  const pageVisible = () => !document.hidden || document.visibilityState === "visible";
  function waitUntilVisible() {
    if (pageVisible()) return Promise.resolve();
    // Poll as well as listen: a spurious hidden event with no matching
    // visible event must never deadlock lanes while the app is open.
    return new Promise(r => {
      visibleWaiters.push(r);
      const iv = setInterval(() => {
        if (pageVisible()) { clearInterval(iv); resumeUploads(); }
      }, 500);
      setTimeout(() => clearInterval(iv), 10 * 60 * 1000);
    });
  }
  function pauseInFlightUploads() {
    if (!uploading || pageVisible()) return; // never pause while visible
    beacon("visibility-pause", "hidden=" + document.hidden);
    for (const xhr of [...activeUploadXhrs]) { try { xhr.abort(); } catch (e) {} }
    const t = bgTasks.get("upload");
    if (t && !t.failed) setTask("upload", "Paused \u2014 return to resume, nothing lost", t.pct);
  }
  function resumeUploads() {
    const waiters = visibleWaiters; visibleWaiters = [];
    // Small backoff so a quick app-switch doesn't thrash connections.
    setTimeout(() => waiters.forEach(r => r()), 600);
  }
  let lastUploadProgressAt = 0;
  /* Adaptive concurrent S3 PUT cap: start steady at 3 (6 fixed lanes
     saturated the uplink on 30 Dec while face-check/previews also ran;
     those are now paused/deferred). Ramp to 6 only while measured
     throughput is healthy and no retries occur; back off on error. */
  let putActive = 0, putCap = 3; const putWaiters = [];
  function setPutCap(n, why) {
    n = Math.max(1, Math.min(6, n));
    if (n === putCap) return;
    putCap = n;
    beacon("fg-adaptive", "cap=" + n + " " + (why || ""));
    while (putActive < putCap && putWaiters.length) putWaiters.shift()();
  }
  async function putWithProgress(url, blob, onPct) {
    if (!pageVisible()) throw pausedError();
    while (putActive >= putCap) await new Promise(r => putWaiters.push(r));
    putActive++;
    try { return await putWithProgressInner(url, blob, onPct); }
    finally { putActive--; while (putActive < putCap && putWaiters.length) putWaiters.shift()(); }
  }
  function putWithProgressInner(url, blob, onPct) {
    return new Promise((resolve, reject) => {
      if (!pageVisible()) { reject(pausedError()); return; }
      const xhr = new XMLHttpRequest();
      activeUploadXhrs.add(xhr);
      let settled = false, stalled = false;
      const done = fn => v => {
        if (settled) return; settled = true;
        clearInterval(stallTimer);
        activeUploadXhrs.delete(xhr); fn(v);
      };
      // Stall watchdog: an XHR with no progress for 25s while visible
      // is dead (stalled connection), not paused — abort so the lane
      // retries with a fresh presign instead of hanging at 0% forever.
      let lastLoaded = 0, lastProgressAt = Date.now();
      const stallTimer = setInterval(() => {
        if (pageVisible() && Date.now() - lastProgressAt > 45000) {
          stalled = true;
          beacon("fg-stall", "loaded=" + lastLoaded + "/" + (blob.size || 0));
          try { xhr.abort(); } catch (e) {}
          done(reject)(new Error("upload stalled — retrying"));
        }
      }, 2000);
      xhr.open("PUT", url);
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          if (e.loaded > lastLoaded) { lastLoaded = e.loaded; lastProgressAt = Date.now(); lastUploadProgressAt = Date.now(); }
          onPct(e.loaded, e.total);
        }
      };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
        ? done(resolve)(xhr.getResponseHeader("ETag") || "")
        : done(reject)(new Error("upload HTTP " + xhr.status + " " +
            String(xhr.responseText || "").slice(0, 80)));
      xhr.onerror = () => done(reject)(!pageVisible() ? pausedError() : new Error("upload failed"));
      xhr.ontimeout = () => done(reject)(new Error("upload timed out — retrying"));
      xhr.onabort = () => done(reject)(stalled ? new Error("upload stalled — retrying") : pausedError());
      xhr.send(blob);
    });
  }
  async function presign(method, key, activityId) {
    const out = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method, key }), activityId });
    return out.url;
  }
  async function presignBatch(requests, expires) {
    const urls = [];
    for (let i = 0; i < requests.length; i += 150) {
      const out = await api("/api/presign/batch", { method: "POST",
        body: JSON.stringify({ requests: requests.slice(i, i + 150), expires }) });
      urls.push(...out.urls);
    }
    return urls;
  }
  /* ---------- background upload REVERTED (28 Dec 2026, Andrew) ----------
     Foreground-only upload. Background Fetch + service worker caused
     splash hangs / update reloads and never proved itself on device.
     Worker upload-proxy + token endpoints stay dormant (no client
     calls). Parked; revisit only with on-device testing. One-time
     cleanup: abort stale Background Fetch registrations and
     unregister the old SW. No reload, ever: updates apply on next
     cold start. PWA installability needs manifest + icons only. */
  const bgTimeout = (promise, ms) => Promise.race([promise,
    new Promise(r => setTimeout(() => r(null), ms))]);
  async function cleanupBackgroundUploadOnce() {
    try { if (localStorage.getItem("arkpile_bg_reverted_v1")) return; } catch (e) {}
    try {
      if ("serviceWorker" in navigator) {
        const regs = await bgTimeout(
          navigator.serviceWorker.getRegistrations().catch(() => []), 3000) || [];
        for (const reg of regs) {
          try {
            const bf = reg.backgroundFetch;
            if (bf) for (const id of await bgTimeout(bf.getIds().catch(() => []), 2000) || []) {
              if (!String(id).startsWith("arkpile-")) continue;
              const r = await bgTimeout(bf.get(id).catch(() => null), 2000);
              if (r && r.result !== "success") await bgTimeout(r.abort().catch(() => {}), 2000);
            }
          } catch (e) {}
          try { await bgTimeout(reg.unregister().catch(() => {}), 3000); } catch (e) {}
        }
        if (regs.length) beacon("bg-reverted-cleanup", regs.length + " SW unregistered", true);
      }
    } catch (e) {}
    try { localStorage.setItem("arkpile_bg_reverted_v1", "1"); } catch (e) {}
    handleLocalOnly();
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function withRetry(fn, tries = 3) {
    let last;
    for (let i = 0; i < tries; i++) {
      try { return await fn(); } catch (e) {
        if (e && e.paused) throw e;
        last = e; await sleep(800 * (i + 1));
      }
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
    knownRemote.add(hash); saveKnown(); forgetPending(hash); dequeueUpload(hash);
    ackedPushSig.set(hash, pushSignature(entry));
    ackedPushEntry.set(hash, { ...entry,
      _version: out && out.item ? out.item.version : entry._version });
    if (out && out.item) entry._version = out.item.version;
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
  const previewDone = new Set(JSON.parse(localStorage.getItem("arkpile_preview_done")||"[]"));
  const savePreviewDone=()=>{try{localStorage.setItem("arkpile_preview_done",JSON.stringify([...previewDone].slice(-5000)));}catch(e){}};
  const deferredPreviews = new Map();
  let previewFlushInFlight = null;
  /* Single-flight lane drain. attachPreview only enqueues; lanes
     (<=4) own every PUT/POST, including calls that arrive while a
     drain is running. The drain loops until the map is empty, so
     late arrivals are never stranded behind a finished flush. */
  function flushDeferredPreviews() {
    if (previewFlushInFlight) return previewFlushInFlight;
    if (!deferredPreviews.size || uploading || localClearing)
      return Promise.resolve(false);
    previewFlushInFlight = (async () => {
      let total = 0, done = 0, failed = 0, retried = 0;
      const failReasons = {};
      const startedAt = Date.now();
      try {
        while (deferredPreviews.size && !uploading && !localClearing) {
          const jobs = [...deferredPreviews.values()];
          deferredPreviews.clear();
          total += jobs.length;
          const lanes = window.__arkpilePreviewAttachPlan(
            jobs.length, uploadConcurrency()).lanes;
          setTask("previews", "Adding previews\u2026",
            total ? done / total * 100 : 100);
          let next = 0;
          await Promise.all(Array.from({ length: lanes }, async () => {
            while (next < jobs.length) {
              const j = jobs[next++];
              const res = await attachPreviewNow(j.item, j.previewUrl)
                .catch(e => ({ ok: false, reason: "error" }));
              const ok = res === true || (res && res.ok);
              if (ok) done++;
              else {
                const reason = (res && res.reason) || "unknown";
                const attempt = j.attempt || 0;
                if (window.__arkpilePreviewRetryDecision(reason, attempt) ===
                    "retry-delay" && !localClearing) {
                  retried++;
                  const delay = reason === "no-blob" ? 8000 * (attempt + 1) : 3000;
                  setTimeout(() => {
                    if (localClearing || previewDone.has(j.item.hash)) return;
                    deferredPreviews.set(j.item.hash,
                      { item: j.item, previewUrl: j.previewUrl, attempt: attempt + 1 });
                    if (!uploading) flushDeferredPreviews().catch(() => {});
                  }, delay);
                } else {
                  failed++;
                  failReasons[reason] = (failReasons[reason] || 0) + 1;
                }
              }
              setTask("previews", "Adding previews\u2026",
                total ? (done + failed) / total * 100 : 100);
            }
          }));
        }
        if (total) beacon("preview-attach-flush",
          "n=" + total + " done=" + done + " failed=" + failed +
          " retried=" + retried +
          (Object.keys(failReasons).length
            ? " reasons=" + Object.entries(failReasons)
                .map(([k, v]) => k + ":" + v).join(",") : "") +
          " lanes=" + window.__arkpilePreviewAttachPlan(total,
            uploadConcurrency()).lanes +
          " ms=" + (Date.now() - startedAt), true);
        return done > 0;
      } finally {
        previewFlushInFlight = null;
        if (!deferredPreviews.size) clearTask("previews");
        /* Backfill candidates blocked only by previewInFlight get
           their turn now that attach lanes have drained. */
        if (typeof resumeBackfillPreviews === "function")
          resumeBackfillPreviews();
      }
    })();
    return previewFlushInFlight;
  }
  function attachPreview(item, previewUrl) {
    if (!item || !item.hash || previewDone.has(item.hash))
      return Promise.resolve(false);
    deferredPreviews.set(item.hash, { item, previewUrl });
    /* During original upload: defer (uplink/CPU). After upload:
       start/join the lane drain without blocking the caller —
       face checking was already released by upload-done. */
    if (!uploading) return flushDeferredPreviews();
    return Promise.resolve(false);
  }
  async function attachPreviewNow(item, previewUrl) {
    if (localClearing || previewInFlight.has(item.hash) ||
        previewDone.has(item.hash)) return { ok: false, reason: "skip" };
    previewInFlight.add(item.hash);
    let stage = "no-blob";
    try {
      let blob = await localPreviewBlob(state.previews.get(item.hash));
      /* Stored IDB preview may not be hydrated into state.previews
         (LRU evicted / fresh boot): hydrate before declaring no-blob. */
      if (!blob && typeof hydratePreview === "function" &&
          await hydratePreview(item.hash).catch(() => false))
        blob = await localPreviewBlob(state.previews.get(item.hash));
      /* Make from the local file immediately instead of occupying
         a lane for up to 30s waiting for a preview that may never
         be generated; only poll when there is no file to make from. */
      if (!blob && typeof makePreviewBlob === "function" && item.file)
        blob = await makePreviewBlob(item).catch(() => null);
      for (let i = 0; i < 10 && !blob && !localClearing; i++) {
        await sleep(500);
        blob = await localPreviewBlob(state.previews.get(item.hash));
      }
      if (!blob) return { ok: false, reason: "no-blob" };
      stage = "put";
      let url = previewUrl;
      try {
        await withRetry(() => putWithProgress(url, blob, () => {}), 2);
      } catch (e) {
        /* Deferred presigns can expire; one fresh URL, then give up
           to backfill rather than retrying a dead URL forever. */
        url = await presign("PUT", "previews/" + item.hash + ".jpg");
        await putWithProgress(url, blob, () => {});
      }
      stage = "post";
      await withRetry(() => api("/api/items/" + item.hash + "/preview", { method: "POST",
        body: JSON.stringify({ preview_key: "previews/" + item.hash + ".jpg" }) }), 2);
      previewDone.add(item.hash); savePreviewDone();
      return { ok: true };
    } catch (e) {
      beacon("preview-attach-fail", "reason=" + stage + " " + friendly(e), true);
      return { ok: false, reason: stage };
    }
    finally { previewInFlight.delete(item.hash); }
  }
  /* ---------- preview backfill ----------
     Recovered orphans and items whose preview was not ready at upload
     time used to keep preview_key empty forever, so other devices saw
     placeholders. On every pull, shared items with an original in
     staging but no preview get one: local preview/file first, else
     decode the staging original on this device (HEIC included). */
  let backfillInFlight = null;
  const backfillQueuedByHash = new Map();
  const previewAttempted = new Map();  // hash -> last failed attempt ts
  const previewFailCount = new Map();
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
            else if (window.__arkpileSetPreviewURL) window.__arkpileSetPreviewURL(item.hash, URL.createObjectURL(poster));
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
  /* Single-flight entry point: every trigger merges into the
     queued-by-hash set and joins/starts the one drain. Queued
     candidates survive upload + preview-attach drains and are
     resumed by upload-done / preview-flush completion. */
  function backfillPreviews(items) {
    if (!me || !Array.isArray(items)) return Promise.resolve(false);
    for (const item of window.__arkpileMergeBackfill(
        [...backfillQueuedByHash.values()], items))
      backfillQueuedByHash.set(item.hash, item);
    return resumeBackfillPreviews();
  }
  function resumeBackfillPreviews() {
    const decision = window.__arkpileBackfillDecision({
      localClearing, uploading,
      backfillInFlight: !!backfillInFlight,
      queued: backfillQueuedByHash.size });
    if (decision === "join-inflight") return backfillInFlight;
    if (decision !== "run") return Promise.resolve(false);
    backfillInFlight = (async () => {
      try {
        while (backfillQueuedByHash.size && !uploading && !localClearing) {
          const items = [...backfillQueuedByHash.values()];
          backfillQueuedByHash.clear();
          const out = await backfillPreviewsInner(items);
          const blocked = (out && out.blocked) || [];
          if (blocked.length) {
            /* Only preview-attach lanes block these; requeue and
               wait for flush completion instead of busy-looping. */
            for (const item of blocked)
              backfillQueuedByHash.set(item.hash, item);
            break;
          }
        }
        return true;
      } finally { backfillInFlight = null; }
    })();
    return backfillInFlight;
  }
  async function backfillPreviewsInner(items) {
    const now = Date.now();
    const blocked = items.filter(it => it && it.hash && it.staging_key &&
      !it.preview_key && !previewDone.has(it.hash) &&
      previewInFlight.has(it.hash));
    const candidates = items.filter(it => it && it.hash && it.staging_key && !it.preview_key &&
      !previewDone.has(it.hash) && !previewInFlight.has(it.hash) &&
      (previewFailCount.get(it.hash)||0) < 3 &&
      now - (previewAttempted.get(it.hash) || 0) > 10 * 60e3);
    if (!candidates.length) return { blocked };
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
        return { blocked };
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
        setStatus("Adding previews\u2026", true);
        setTask("previews", "Adding previews\u2026",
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
            previewDone.add(item.hash); savePreviewDone();
            previewAttempted.delete(item.hash);
            if (typeof storePreview === "function") storePreview(item.hash, blob).catch(() => {});
            else if (window.__arkpileSetPreviewURL) window.__arkpileSetPreviewURL(item.hash, URL.createObjectURL(blob));
            done++;
          } catch (e) {
            if (document.hidden || /paused/i.test(String(e && e.message || e))) {
              beacon("preview-paused", item.hash.slice(0, 8), true);
              continue;
            }
            failed++;
            if (!firstError) firstError = friendly(e).slice(0, 90);
            beacon("preview-fail", item.hash.slice(0, 8) + " " +
              String(e && e.message || e).slice(0, 120), true);
            previewAttempted.set(item.hash, Date.now());
            const fails = (previewFailCount.get(item.hash) || 0) + 1;
            previewFailCount.set(item.hash, fails);
            /* retry after attempted-gate; never permanently give up */
          } finally {
            previewInFlight.delete(item.hash);
            settled++;
            progress();
          }
        }
      }));
      setStatus(me.name + " · shared ✓", false);
      if (done && window.__arkpileSwapTilePreviews) window.__arkpileSwapTilePreviews();
      if (failed) failTask("previews",
        "Previews: " + done + " added, " + failed + " failed" +
          (firstError ? " (" + firstError + ")" : ""),
        () => { pull(false).catch(() => {}); });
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
      return { blocked };
    }
  }
  /* Resumable multipart: upload id + completed part ETags persist in
     localStorage, so backgrounding/reload loses at most the in-flight
     part. Presigned part URLs are refreshed on every attempt. */
  const mpStateKey = hash => "arkpile_mp_" + hash;
  function loadMpState(hash) {
    try { return JSON.parse(localStorage.getItem(mpStateKey(hash)) || "null"); }
    catch (e) { return null; }
  }
  function saveMpState(hash, st) {
    try {
      if (st) localStorage.setItem(mpStateKey(hash), JSON.stringify(st));
      else localStorage.removeItem(mpStateKey(hash));
    } catch (e) {}
  }
  async function uploadMultipart(item, stagingKey, onLoaded) {
    const partSize = (item.file.size > 100*1024*1024 ? 16 : item.file.size > 25*1024*1024 ? 8 : 5) * 1024 * 1024;
    const parts = Math.ceil(item.file.size / partSize);
    let st = loadMpState(item.hash);
    if (!st || st.stagingKey !== stagingKey || st.size !== item.file.size ||
        st.partSize !== partSize || !st.uploadId)
      st = { stagingKey, size: item.file.size, partSize, uploadId: "", etags: {} };
    const mpUrl = (action, extra) => api("/api/presign/multipart", { method: "POST",
      body: JSON.stringify({ action, key: stagingKey, upload_id: st.uploadId, ...extra }) })
      .then(o => o.url);
    /* Stall guard: create/complete are bare fetches — a hung
       complete left upload2 at 47/48 forever with no retry. Bound
       them; on stall keep mp state so the caller retry resumes
       with etags intact and re-completes. */
    const fetchMp = async (url, opts, label) => {
      const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), 30000) : null;
      try {
        return await fetch(url, { ...(opts || {}),
          ...(ctl ? { signal: ctl.signal } : {}) });
      } catch (e) {
        beacon("mp-stall", label + " " + friendly(e), true);
        throw new Error("multipart-" + label + " stalled — retrying");
      } finally { if (timer) clearTimeout(timer); }
    };
    if (!st.uploadId) {
      await waitUntilVisible();
      const createRes = await fetchMp(await mpUrl("create"), { method: "POST" }, "create");
      if (!createRes.ok) throw new Error("multipart-create HTTP " + createRes.status);
      const m = (await createRes.text()).match(/<UploadId>([^<]+)<\/UploadId>/);
      if (!m) throw new Error("multipart start: no upload id");
      st.uploadId = m[1]; saveMpState(item.hash, st);
    }
    const loaded = new Array(parts).fill(0);
    for (let i = 0; i < parts; i++)
      if (st.etags[i + 1]) loaded[i] =
        Math.min(partSize, item.file.size - i * partSize);
    const report = () => onLoaded(loaded.reduce((a, b) => a + b, 0));
    report();
    const partUrls = await Promise.all(Array.from({length:parts},(_,i)=>st.etags[i+1]?null:mpUrl("part",{part_number:i+1}).catch(()=>null)));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, parts) }, async () => {
      while (next < parts) {
        const i = next++;
        if (st.etags[i + 1]) continue;
        const slice = item.file.slice(i * partSize,
          Math.min(item.file.size, (i + 1) * partSize));
        let attempts = 0;
        for (;;) {
          await waitUntilVisible();
          try {
            const url = (attempts===0 && partUrls[i]) || await mpUrl("part", { part_number: i + 1 });
            st.etags[i + 1] = await putWithProgress(url, slice,
              l => { loaded[i] = Math.max(loaded[i], l); report(); });
            break;
          } catch (e) {
            if (localClearing) throw new Error("upload cancelled — clearing this device");
            if (e && e.paused) continue;              // resume on visible
            if (++attempts >= 6) throw e;
            await sleep(Math.min(15000, 1000 * 2 ** (attempts - 1)) +
              Math.random() * 750);                  // jittered backoff
          }
        }
        loaded[i] = slice.size; report();
        saveMpState(item.hash, st);                   // part is durable now
      }
    }));
    await waitUntilVisible();
    const xml = "<CompleteMultipartUpload>" +
      Array.from({ length: parts }, (_, i) =>
        `<Part><PartNumber>${i + 1}</PartNumber><ETag>${st.etags[i + 1]}</ETag></Part>`).join("") +
      "</CompleteMultipartUpload>";
    const completeRes = await fetchMp(await mpUrl("complete"),
      { method: "POST", body: xml, headers: { "Content-Type": "application/xml" } }, "complete");
    const text = await completeRes.text();
    if (!completeRes.ok || /<Error>/.test(text)) {
      if (completeRes.status >= 500) {
        beacon("mp-stall", "complete HTTP " + completeRes.status, true);
        throw new Error("multipart-complete HTTP " + completeRes.status + " — retrying");
      }
      // Stale upload id (expired/aborted server-side): forget and let
      // the caller retry the whole file once with a fresh upload.
      saveMpState(item.hash, null);
      throw new Error("multipart-complete HTTP " + completeRes.status + " " + text.slice(0,80));
    }
    saveMpState(item.hash, null);
  }
  function uploadConcurrency() {
    const c = navigator.connection || {};
    if (c.saveData) return 2;
    if (/slow-2g|2g/.test(c.effectiveType || "")) return 2;
    if ((c.effectiveType || "") === "3g" || (c.downlink && c.downlink < 2)) return 2;
    if (c.downlink && c.downlink >= 10) return 4;
    return 3;
  }
  let uploading = false, uploadAgain = false, uploadStartedAt = 0;
  async function uploadNewItems() {
    if (localClearing) return;
    if (uploading) {
      uploadAgain = true;
      // Stale single-flight lock: running >90s with no byte progress
      // while visible means lanes are wedged — abort in-flight XHRs so
      // they retry/fail visibly instead of queueing forever.
      if (pageVisible() && Date.now() - uploadStartedAt > 180000 &&
          Date.now() - lastUploadProgressAt > 180000) {
        beacon("upload-lock-stale", "aborting " + activeUploadXhrs.size + " xhrs");
        for (const xhr of [...activeUploadXhrs]) { try { xhr.abort(); } catch (e) {} }
        resumeUploads();
      }
      setTask("upload", "Upload queued — finishing current batch…"); return;
    }
    uploading = true; window.__arkpileUploading = true;
    uploadStartedAt = Date.now(); lastUploadProgressAt = Date.now();
    const prevActivity = window.__arkpileCurrentActivity;
    const uploadAid = window.__arkpileNewActivity("upload");
    beacon("upload-start", "", true, uploadAid);
    setTask("upload", "Preparing upload…");
    try {
      do { uploadAgain = false; await uploadBatch(); } while (uploadAgain);
    } catch (e) {
      failTask("upload", "Upload couldn't start (" + friendly(e).slice(0, 80) + ") — tap Retry",
        () => uploadNewItems().catch(() => {}), "Retry", "upload-start:" + friendly(e));
      banner("Upload couldn't start — " + friendly(e), 6000);
    } finally {
      beacon("upload-activity-done", "", true, uploadAid);
      if (window.__arkpileCurrentActivity === uploadAid)
        window.__arkpileCurrentActivity = prevActivity;
      uploading = false; window.__arkpileUploading = false;
      /* Belt-and-braces: a finished upload never leaves its
         "Checking N items to upload…" pill behind. Failed tasks
         keep their Retry pill. */
      const upTask = bgTasks.get("upload");
      if (upTask && !upTask.failed &&
          /^Checking \d+ items? to upload/.test(upTask.label))
        clearTask("upload");
      /* Face first: dispatch before preview attach/backfill/local-only
         work so Preparing drains into piles immediately. */
      window.dispatchEvent(new Event("arkpile:upload-done"));
      renderStatusBar();
      flushDeferredPreviews().catch(() => {});
      resumeBackfillPreviews();
      if (restoreDeferredReason) {
        const deferred = restoreDeferredReason;
        restoreDeferredReason = "";
        restoreUploadQueue(deferred)
          .then(() => handleLocalOnly()).catch(() => {});
      } else handleLocalOnly();
      scheduleUploadRetry();
    }
  }

  /* ---------- clear this device (shared-mode half) ----------
     Andrew 30 Dec: 0 shared, 49 on this phone, 51 previews + 7 video
     copies stored — every Clear button greyed out, because enablement
     only counted promoted rows + the in-memory LRU. App core now
     enables on any local data and clears IDB catalog/previews/videos/
     memories/uploads; these hooks stop and then drop the shared-mode
     state that would resurrect it: upload queue records, stranded/
     refused marks, pending pushes/creates, multipart state, batch
     state and stale known-remote. Enrolments, people, sign-in and
     the server pile are untouched; shared items sync back on pull. */
  function localClearInfo() {
    const c = syncCounts();
    const fileHashes = new Set(state.items.filter(x => x.file).map(x => x.hash));
    const stranded = c.localOnly.filter(h =>
      !uploadQueueRecords.has(h) &&
      (!fileHashes.has(h) || queueRefusedAt.has(h)));
    return { queued: uploadQueueRecords.size,
      localOnly: c.localOnly.length, stranded: stranded.length,
      shared: c.shared, uploading: !!uploading };
  }
  window.__arkpileLocalClearInfo = localClearInfo;
  window.__arkpileBeginClearLocal = () => {
    const info = localClearInfo();
    localClearing = true;
    uploadAgain = false;
    clearTimeout(uploadRetryTimer);
    for (const p of pendingPush.values()) clearTimeout(p.timer);
    /* Abort in-flight PUTs; lanes see localClearing and stop instead
       of retrying a batch the user is clearing. */
    for (const xhr of [...activeUploadXhrs]) { try { xhr.abort(); } catch (e) {} }
    resumeUploads();
    beacon("clear-local-begin", "queued=" + info.queued +
      " localOnly=" + info.localOnly + " stranded=" + info.stranded +
      " shared=" + info.shared, true);
    return info;
  };
  window.__arkpileAbortClearLocal = () => {
    localClearing = false;
    beacon("clear-local-abort", "", true);
    restoreUploadQueue("clear-abort").then(() => handleLocalOnly()).catch(() => {});
  };
  window.__arkpileFinishClearLocal = async (info) => {
    const queued = uploadQueueRecords.size;
    const pending = pendingCreates.size;
    uploadQueueRecords.clear();
    queueRefusedAt.clear();
    for (const p of pendingPush.values()) clearTimeout(p.timer);
    pendingPush.clear();
    pendingCreates.clear(); savePending();
    lastBatchHashes = []; lastBatchRefused = 0;
    window.__arkpileBatchUploadState = null;
    deferredPreviews.clear();
    backfillQueuedByHash.clear();
    previewDone.clear(); savePreviewDone();
    previewMissingAt.clear();
    if (window.__arkpileSharedPreviews) window.__arkpileSharedPreviews.clear();
    if (window.__arkpileSharedOriginals) window.__arkpileSharedOriginals.clear();
    /* Stale known-remote (e.g. 51 hashes after a server wipe) made
       chip counts lie and pile-gate wrongly; a full pull rebuilds it
       from the server, so shared items sync back, local-only don't. */
    knownRemote.clear(); saveKnown();
    syncWatermark = "";
    try {
      localStorage.removeItem("arkpile_shared_known");
      localStorage.removeItem("arkpile_upload_queue");
      localStorage.removeItem("arkpile_sync_watermark");
      const mpKeys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("arkpile_mp_")) mpKeys.push(k);
      }
      mpKeys.forEach(k => localStorage.removeItem(k));
    } catch (e) {}
    clearTask("upload"); clearTask("localonly");
    localClearing = false;
    decorateSyncUI();
    setStatus(me ? me.name + " \u00b7 shared \u2713" : "shared \u2713", false);
    beacon("clear-local-done", "queued=" + queued + " pending=" + pending +
      " localOnly=" + ((info && info.localOnly) || 0) +
      " stranded=" + ((info && info.stranded) || 0), true);
    /* Resync shared pile (no-op when server is empty). */
    pull(false).catch(() => {});
    return { queued, pending };
  };

  /* Incremental SHA-256 (pure JS, chunked): the app hashFile() loads
     the whole file into memory and falls back to "fallback-name-size"
     on large videos — invalid for token/presign/item-create, which
     silently failed whole batches. Repair such hashes by streaming. */
  const SHA256_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  async function sha256Streaming(file) {
    let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    let buf = new Uint8Array(0), total = 0;
    const block = (b, off) => {
      for (let i = 0; i < 16; i++)
        w[i] = (b[off+i*4]<<24) | (b[off+i*4+1]<<16) | (b[off+i*4+2]<<8) | b[off+i*4+3];
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15]>>>3);
        const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2]>>>10);
        w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0;
      }
      let [a,b2,c,d,e,f,g,hh] = h;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
        const maj = (a & b2) ^ (a & c) ^ (b2 & c);
        const t2 = (S0 + maj) | 0;
        hh=g; g=f; f=e; e=(d+t1)|0; d=c; c=b2; b2=a; a=(t1+t2)|0;
      }
      h = [(h[0]+a)|0,(h[1]+b2)|0,(h[2]+c)|0,(h[3]+d)|0,
           (h[4]+e)|0,(h[5]+f)|0,(h[6]+g)|0,(h[7]+hh)|0];
    };
    const feed = chunk => {
      total += chunk.length;
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf); merged.set(chunk, buf.length);
      let off = 0;
      while (merged.length - off >= 64) { block(merged, off); off += 64; }
      buf = merged.slice(off);
    };
    const CH = 4 * 1024 * 1024;
    for (let off = 0; off < file.size; off += CH)
      feed(new Uint8Array(await file.slice(off, Math.min(file.size, off + CH)).arrayBuffer()));
    const bitLenHi = Math.floor(total / 0x20000000), bitLenLo = (total << 3) >>> 0;
    const padLen = ((56 - (total + 1) % 64) + 64) % 64;
    const tail = new Uint8Array(1 + padLen + 8);
    tail[0] = 0x80;
    const dv = new DataView(tail.buffer);
    dv.setUint32(tail.length - 8, bitLenHi >>> 0);
    dv.setUint32(tail.length - 4, bitLenLo);
    const savedTotal = total; feed(tail); total = savedTotal;
    return h.map(x => (x >>> 0).toString(16).padStart(8, "0")).join("");
  }
  const HASH_OK = /^[a-f0-9]{64}$/;
  async function repairHashes(items) {
    for (const item of items) {
      if (HASH_OK.test(String(item.hash || "").toLowerCase())) {
        item.hash = String(item.hash).toLowerCase(); continue;
      }
      try {
        setTask("upload", "Fingerprinting " + (item.name || "large file") + "…");
        const oldHash = item.hash, newHash = await sha256Streaming(item.file);
        item.hash = newHash;
        if (state.catalog && state.catalog.has(oldHash)) {
          const entry = state.catalog.get(oldHash);
          state.catalog.delete(oldHash); entry.hash = newHash;
          state.catalog.set(newHash, entry);
        }
        for (const m of [state.previews, state.videos])
          if (m && m.has && m.has(oldHash)) { m.set(newHash, m.get(oldHash)); m.delete(oldHash); }
        beacon("hash-repaired", String(item.name || "").slice(0, 60), true);
      } catch (e) {
        beacon("hash-repair-fail", String(item.name || "") + " " + friendly(e), true);
      }
    }
  }
  async function checkItemsChunked(hashes, checkStaging) {
    const chunks = window.__arkpileChunkHashes(hashes, 50);
    const existing = [], staging = {}, missing_staging = [];
    for (const chunk of chunks) {
      const out = await api("/api/items/check", { method: "POST",
        body: JSON.stringify({ hashes: chunk,
          check_staging: !!checkStaging }) });
      for (const h of out.existing || [])
        if (!existing.includes(h)) existing.push(h);
      Object.assign(staging, out.staging || {});
      for (const h of out.missing_staging || [])
        if (!missing_staging.includes(h)) missing_staging.push(h);
    }
    if (chunks.length > 1) beacon("upload-check-chunks",
      "chunks=" + chunks.length + " hashes=" +
      chunks.reduce((a, c) => a + c.length, 0) +
      " existing=" + existing.length, true);
    return { existing, staging, missing_staging };
  }
  async function uploadBatch() {
    await repairHashes(window.__arkpileDedupeUploadItems(state.items));
    const mine = window.__arkpileDedupeUploadItems(state.items); // one job per hash; server check: skip only rows WITH staging
    if (!mine.length) { clearTask("upload"); handleLocalOnly(); return; }
    beacon("upload-check", mine.length + " items");
    setTask("upload", "Checking " + mine.length + " item" + (mine.length === 1 ? "" : "s") + " to upload…");
    let existing = [], staging = {};
    try {
      const out = await checkItemsChunked(mine.map(x => x.hash), true);
      existing = out.existing || []; staging = out.staging || {};
    } catch (e) { /* offline: try uploads anyway */ }
    let todo = [];
    let recovered = 0;
    for (const item of mine) {
      if (existing.includes(item.hash)) { knownRemote.add(item.hash); forgetPending(item.hash); dequeueUpload(item.hash); continue; }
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
      /* All already shared (stale queue re-check): clear the
         "Checking 100 items to upload…" pill — it used to stick
         for the whole face-checking session (30 Dec video). */
      clearTask("upload");
      /* recovered: surface/sync label carries it, no toast */
      pull(false).catch(() => {});
      return;
    }
    /* Upload from in-memory bytes, never a dying picker handle.
       Unreadable originals are stranded visibly (re-add), not retried
       6x at loaded=0 on every poll. */
    const readable = [];
    for (const item of todo) {
      if (item.file.size <= 32 * 1024 * 1024 &&
          !materializedFiles.has(item.file)) {
        try { item.file = await materializeFile(item.file); }
        catch (e) {
          queueRefusedAt.set(item.hash, Date.now());
          beacon("fg-materialize-fail", String(item.name || "").slice(0, 40) +
            " " + friendly(e), true);
          continue;
        }
      }
      readable.push(item);
    }
    todo = readable;
    if (!todo.length) { clearTask("upload"); handleLocalOnly(); return; }
    await enqueueUploadItems(todo, "batch");
    try { localStorage.setItem("arkpile_upload_queue",
      JSON.stringify(todo.map(x => x.hash))); } catch (e) {}
    /* Smallest first: photos land quickly, the big video gets the
       uplink to itself at the tail instead of starving beside them. */
    todo = window.__arkpileDedupeUploadItems(todo);
    todo.sort((a, b) => (a.file.size || 0) - (b.file.size || 0));
    const jobs = todo.map(item => {
      const safeName = item.name.replace(/[^\w.\-]+/g, "_").slice(-80);
      return { item, stagingKey: "staging/" + item.hash + "/" + safeName,
        previewKey: "previews/" + item.hash + ".jpg", loaded: 0 };
    });
    // Foreground only: parallel lanes, honest keep-open status.
    await uploadJobsForeground(jobs, recovered);
  }
  async function uploadJobsForeground(jobs, recovered) {
    let urls = null;
    try {
      urls = await presignBatch(jobs.flatMap(j => [
        { method: "PUT", key: j.stagingKey }, { method: "PUT", key: j.previewKey }]));
    } catch (e) {
      beacon("fg-presign-fail", friendly(e));
      failTask("upload", "Upload couldn't start (" + friendly(e).slice(0, 90) + ")",
        () => uploadNewItems().catch(() => {}));
      banner("Couldn't start upload — " + friendly(e), 5000);
      return;
    }
    if (urls) jobs.forEach((j, i) => {
      j.stagingUrl = urls[i * 2]; j.previewUrl = urls[i * 2 + 1];
      if (!j.stagingUrl) beacon("fg-presign-item-fail", String(j.item.name || ""), true);
    });
    const conn = navigator.connection || {};
    beacon("fg-start", jobs.length + " jobs lanes=" +
      Math.min(uploadConcurrency(), jobs.length) + " totalMB=" +
      Math.round(jobs.reduce((a, j) => a + (j.item.file.size || 0), 0) / 1048576) +
      " largestMB=" + Math.round(Math.max(...jobs.map(j => j.item.file.size || 0)) / 1048576) +
      " net=" + (conn.effectiveType || "?") + " down=" + (conn.downlink || "?") +
      " rtt=" + (conn.rtt || "?") + " saveData=" + !!conn.saveData +
      " online=" + navigator.onLine);
    const totalBytes = jobs.reduce((a, j) => a + (j.item.file.size || 0), 0) || 1;
    let done = 0, failed = 0, retries = 0, lastBanner = 0, peakPct = 0;
    const failedNames = [], failedHashes = [];
    setPutCap(uploadConcurrency(),"start"); const fgStartedAt = Date.now(); let lastRampAt=Date.now(), retriesAtRamp=0; let speedBps = 0, lastLoaded = 0, lastSpeedAt = Date.now();
    const progress = () => {
      const now = Date.now();
      if (now - lastBanner < 300 && done < jobs.length) return;
      lastBanner = now;
      const loaded = jobs.reduce((a, j) => a + j.loaded, 0);
      peakPct = Math.max(peakPct,
        Math.min(100, Math.round(loaded / totalBytes * 100)));
      if (loaded < lastLoaded) lastLoaded = loaded;
      if (now - lastSpeedAt >= 1000 && loaded > lastLoaded) {
        const inst = (loaded - lastLoaded) / ((now - lastSpeedAt) / 1000);
        speedBps = speedBps ? speedBps * 0.6 + inst * 0.4 : inst;
        if (now-lastRampAt>=4000) { if (speedBps>3*1048576 && retries===retriesAtRamp) setPutCap(putCap+1,"healthy "+(speedBps/1048576).toFixed(1)+"MBps"); lastRampAt=now; retriesAtRamp=retries; }
        lastLoaded = loaded; lastSpeedAt = now;
      }
      if (document.hidden) return;   // paused label already set; no flicker
      const eta = speedBps > 0 ? Math.ceil((totalBytes - loaded) / speedBps) : 0;
      const speedTxt = speedBps > 0
        ? " · " + (speedBps / 1048576).toFixed(1) + " MB/s" +
          (eta > 5 ? " · ~" + (eta >= 60 ? Math.ceil(eta / 60) + " min" : eta + "s") + " left" : "")
        : "";
      updateBatchUploadState();
      window.__arkpileUploadProgress = { done, total: jobs.length,
        pct: peakPct, speedBps, etaSec: eta, updatedAt: now };
      setStatus("Uploading " + jobs.length + "…", true);
      setTask("upload", "Uploading " + done + "/" + jobs.length + " done · " +
        peakPct + "%" + speedTxt + " — keep ArkPile open", peakPct);
    };
    progress();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        const { item } = job;
        const entry = catalogEntryFor(item);
        rememberPending(item.hash, job.stagingKey, entry);
        let attempts = 0;
        for (;;) {
          await waitUntilVisible();
          try {
            if (item.file.size > 10 * 1024 * 1024)
              await uploadMultipart(item, job.stagingKey,
                l => { job.loaded = Math.max(job.loaded, l); progress(); });
            else {
              // Fresh presign every attempt (URLs may expire while paused).
              const url = attempts === 0 && job.stagingUrl ? job.stagingUrl
                : await presign("PUT", job.stagingKey);
              await putWithProgress(url, item.file,
                l => { job.loaded = Math.max(job.loaded, l); progress(); });
            }
            job.loaded = item.file.size;
            // Row first, preview after — no orphan originals.
            await createItem(item.hash, entry, job.stagingKey);
            if (job.previewUrl) attachPreview(item, job.previewUrl);
            else presign("PUT", job.previewKey).then(u => attachPreview(item, u)).catch(() => {});
            done++;
            break;
          } catch (e) {
            if (localClearing) { failed++; failedHashes.push(item.hash); break; }
            if (e && e.paused) continue;       // backgrounded: resume, no toast
            retries++; setPutCap(Math.max(2,putCap-1),"retry backoff");
            if (++attempts >= 6) {
              failed++; failedNames.push(item.name); failedHashes.push(item.hash);
              beacon("fg-file-fail", String(item.name || "").slice(0, 50) +
                " size=" + item.file.size + " loaded=" + job.loaded +
                " err=" + String(e&&e.message||e).slice(0,120), true);
              break;                            // summary toast only, below
            }
            beacon("fg-file-retry", String(item.name || "").slice(0, 50) +
              " attempt=" + attempts + " loaded=" + job.loaded +
              " err=" + String(e&&e.message||e).slice(0,120), true);
            if (item.file.size <= 10 * 1024 * 1024) job.loaded = 0; // honest ETA
            await sleep(Math.min(15000, 1000 * 2 ** (attempts - 1)) +
              Math.random() * 750);             // jittered backoff
          }
        }
        progress();
      }
    }));
    /* Preview attach deliberately NOT awaited here: originals are
       shared, so uploadNewItems releases __arkpileUploading and
       face checking starts; preview lanes drain behind it. */
    if (deferredPreviews.size)
      setTask("previews", "Adding previews\u2026");
    beacon(failed ? "fg-fail" : "fg-done", "done=" + done + " failed=" + failed +
      " retries=" + retries + " elapsedMs=" + (Date.now() - fgStartedAt) +
      " avgMBps=" + ((totalBytes / 1048576) /
        Math.max(1, (Date.now() - fgStartedAt) / 1000)).toFixed(2));
    setStatus(me.name + " · shared ✓", false);
    try {
      const remaining = failedHashes;
      if (remaining.length) localStorage.setItem("arkpile_upload_queue",
        JSON.stringify(remaining));
      else localStorage.removeItem("arkpile_upload_queue");
    } catch (e) {}
    if (failed) await markUploadFailed(failedHashes, failedNames.join(","));
    if (failed) failTask("upload",
      failed + " item" + (failed === 1 ? "" : "s") + " couldn't upload: " +
        failedNames.slice(0, 3).join(", ") + (failedNames.length > 3 ? " +" + (failedNames.length - 3) + " more" : ""),
      () => uploadNewItems().catch(() => {}), "Retry these " + failed,
      "upload-failed:" + failedNames.slice().sort().join(","));
    else clearTask("upload");
    // Exactly one summary toast per batch, never per-file spam.
    if (failed) banner(failed + " item" + (failed === 1 ? "" : "s") +
      " couldn't upload (" + failedNames.slice(0, 3).join(", ") +
      ") \u2014 tap Retry these " + failed + " in the status bar", 8000);
    /* Success: no toast — the one progress surface says it. */
    updateBatchUploadState();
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
      const hashes = [...candidates.keys()];
      if (!hashes.length) return;
      setTask("recovery", "Checking for uploaded photos to recover…");
      const out = await checkItemsChunked(hashes, true);
      const existing = new Set(out.existing || []), staging = out.staging || {};
      let recovered = 0;
      for (const hash of hashes) {
        if (existing.has(hash)) { knownRemote.add(hash); forgetPending(hash); dequeueUpload(hash); continue; }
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

  /* Reference-delete propagation: clearing refs here deletes the S3
     crops + tombstones them; other devices drop them on next sync. */
  window.__arkpileDeleteRefs = async ids => {
    for (const id of ids || []) {
      try { await api("/api/refs/" + encodeURIComponent(id), { method: "DELETE" }); } catch (e) {}
    }
    if (ids && ids.length) banner("Face references deleted from shared pile ✓", 3500);
  };

  /* ---------- Phase 2: Promote to Glacier + rejects ---------- */
  let promoteBusy = false;
  async function renderSharedPromote() {
    const host = document.querySelector("#shared-promote");
    if (!host || !me) return;
    let preview = null, rejects = [];
    try { preview = await api("/api/promote/preview"); } catch (e) {}
    try { rejects = (await api("/api/rejects")).rejects || []; } catch (e) {}
    try { if (typeof prepareFaceQueue === "function") prepareFaceQueue(); } catch (e) {}
    const c = (typeof pileCounts === "function") ? pileCounts() : { ready: [], autoreview: [], del: [] };
    const uncheckedExplain = (c.unchecked && c.unchecked.length &&
      typeof faceQueueExplain === "function") ? faceQueueExplain(c.unchecked) : "";
    const eligible = preview ? preview.eligible : c.ready.length;
    const unreviewed = preview ? preview.unreviewed_auto : c.autoreview.length;
    const unchecked = preview ? (preview.unchecked_faces || 0)
      : (c.unchecked ? c.unchecked.length : 0);
    const promoted = preview ? preview.promoted : 0;
    host.innerHTML =
      '<div class="shared-promote-card" id="shared-promote-card">' +
      '<h3>Promote to Glacier archive</h3>' +
      '<p class="small muted shared-promote-counts">' + eligible + ' ready · ' +
      unreviewed + ' unreviewed · ' +
      (unchecked ? unchecked + ' need check · ' : '') +
      promoted + ' promoted&nbsp;✓</p>' +
      '<details class="small muted"><summary>How Promote works</summary>' +
      '<p class="details-body">Reviewed &amp; settled only. Originals move to the Glacier ' +
      'archive (Year/Year-Month); previews stay Standard. Library, Memories ' +
      'and Search show promoted only.' +
      (uncheckedExplain ? ' Unchecked: ' + uncheckedExplain + '.' : '') +
      '</p></details>' +
      '<div class="promote-actions">' +
      '<button class="btn primary" id="btn-shared-promote"' + (eligible && !promoteBusy ? "" : " disabled") + '>' +
      (promoteBusy ? "Promoting…" : "Promote " + eligible + " ready item" + (eligible === 1 ? "" : "s")) + '</button>' +
      '<button class="btn" id="btn-shared-manifest">Write manifest</button>' +
      (c.del && c.del.length
        ? '<button class="btn" id="btn-shared-rejects-move">Move ' + c.del.length +
          ' delete-marked to rejects (90 days)</button>' : "") +
      '</div><div id="shared-promote-status" aria-live="polite" style="margin-top:8px"></div>' +
      (rejects.length
        ? '<h4 style="margin:14px 0 4px">Rejects — rescue within 90 days</h4>' +
          '<button class="btn danger" id="btn-shared-rejects-delete-all" style="margin:6px 0">Delete all ' +
          rejects.length + ' rejects permanently</button>' +
          rejects.map(r => {
            const days = r.expires_at
              ? Math.max(0, Math.ceil((new Date(r.expires_at) - Date.now()) / 864e5)) : 90;
            return '<div class="reject-row">' +
              (r.preview_url ? '<img src="' + r.preview_url + '" alt="">' : "") +
              '<span style="flex:1"><b>' + String(r.name || r.filename || "photo").replace(/</g, "&lt;") + '</b>' +
              '<br><span class="small muted">expires in ' + days + ' days</span></span>' +
              '<button class="btn small-btn" data-rescue="' + r.hash + '">Rescue</button></div>';
          }).join("")
        : '<p class="small muted" style="margin-top:10px">No rejects waiting.</p>') +
      '</div>';
    const status = host.querySelector("#shared-promote-status");
    const promoteBtn = host.querySelector("#btn-shared-promote");
    if (promoteBtn) promoteBtn.onclick = async () => {
      promoteBusy = true;
      document.documentElement.classList.add("ark-promoting"); /* presentation only */
      renderSharedPromote();
      const aid = window.__arkpileNewActivity("promote");
      beacon("promote-start", "eligible=" + eligible, true, aid);
      try {
        const out = await api("/api/promote", { method: "POST", body: "{}", activityId: aid });
        beacon("promote-done", "promoted=" + out.promoted + " skipped=" + out.skipped, true, aid);
        document.documentElement.classList.remove("ark-promoting");
        document.documentElement.classList.add("ark-promote-complete");
        setTimeout(() => document.documentElement.classList.remove("ark-promote-complete"), 700);
        banner("Promoted " + out.promoted + " to Glacier ✓" +
          (out.unreviewed_auto ? " · " + out.unreviewed_auto + " unreviewed auto-tags excluded" : "") +
          (out.unchecked_faces ? " · " + out.unchecked_faces + " not face-checked yet, excluded" : ""), 6000);
        await pull(false).catch(() => {});
      } catch (e) { beacon("promote-fail", friendly(e), true, aid);
        document.documentElement.classList.remove("ark-promoting");
        banner("Promote failed — " + friendly(e), 6000); }
      promoteBusy = false; renderSharedPromote();
      try { renderLibrary(true); renderPiles(); } catch (e) {}
    };
    const manBtn = host.querySelector("#btn-shared-manifest");
    if (manBtn) manBtn.onclick = async () => {
      manBtn.disabled = true; if (status) status.textContent = "Writing manifest…";
      try {
        const out = await api("/api/manifest", { method: "POST", body: "{}" });
        if (status) status.textContent = "Manifest written ✓ " + out.count +
          " items (" + out.promoted + " promoted) — manifest/catalog.json + .csv";
      } catch (e) { if (status) status.textContent = "Manifest failed — " + friendly(e); }
      manBtn.disabled = false;
    };
    const moveBtn = host.querySelector("#btn-shared-rejects-move");
    if (moveBtn) moveBtn.onclick = async () => {
      moveBtn.disabled = true;
      try {
        const out = await api("/api/rejects/move", { method: "POST", body: "{}" });
        banner("Moved " + out.moved + " to rejects — rescue within 90 days", 5000);
        await pull(false).catch(() => {});
      } catch (e) { banner("Rejects move failed — " + friendly(e), 5000); }
      renderSharedPromote();
    };
    const delAllBtn = host.querySelector("#btn-shared-rejects-delete-all");
    if (delAllBtn) delAllBtn.onclick = async () => {
      if (!delAllBtn.dataset.armed) {
        delAllBtn.dataset.armed = "1";
        delAllBtn.textContent = "Tap again — permanently delete " + rejects.length +
          " reject" + (rejects.length === 1 ? "" : "s") + " (archive never touched)";
        return;
      }
      delAllBtn.disabled = true;
      try { await window.__arkpileDeleteAllRejects(rejects.map(r => r.hash)); }
      catch (e) { banner("Delete all failed — " + friendly(e), 6000); renderSharedPromote(); }
    };
    host.querySelectorAll("[data-rescue]").forEach(b => b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/api/items/" + b.dataset.rescue + "/rescue", { method: "POST", body: "{}" });
        banner("Rescued back to Sort ✓", 4000);
        await pull(false).catch(() => {});
      } catch (e) { banner("Rescue failed — " + friendly(e), 5000); }
      renderSharedPromote();
    });
  }
  window.__arkpileRenderSharedPromote = renderSharedPromote;
  /* Delete all Rejects (shared): server hard-deletes staging/rejects/
     preview originals for exactly the confirmed hashes; promoted/
     archive items are refused server-side. Local copies purge here,
     other devices converge via tombstones on next sync. */
  window.__arkpileDeleteAllRejects = async hashes => {
    const list = [...new Set(hashes || [])];
    if (!list.length) return { deleted: 0, skipped: 0 };
    const out = await api("/api/rejects/delete-all", { method: "POST",
      body: JSON.stringify({ hashes: list, confirm: list.length }) });
    applyDeletedHashes(out.deleted_hashes || []);
    const kept = (out.results || []).filter(r => r.ok && r.archive_kept).length;
    const skipWhy = [...new Set((out.results || []).filter(r => !r.ok)
      .flatMap(r => r.reasons || []))].join(", ");
    banner("Deleted " + out.deleted + " reject" + (out.deleted === 1 ? "" : "s") +
      " permanently" + (kept ? " · " + kept + " archive original kept in Glacier" : "") +
      (out.skipped ? " · " + out.skipped + " skipped (" + skipWhy + ")" : ""), 6000);
    await pull(false).catch(() => {});
    renderSharedPromote();
    try { renderLibrary(true); renderPiles(); } catch (e) {}
    return out;
  };

  /* ---------- face reference sync (D2) ---------- */
  let syncRefsInFlight = false, syncRefsQueued = false;
  async function syncRefs() {
    /* Learned refs now auto-sync after tagging; never overlap two
       syncs (duplicate uploads / racing banners) — queue one rerun. */
    if (syncRefsInFlight) { syncRefsQueued = true; return; }
    syncRefsInFlight = true;
    try { await syncRefsOnce(); }
    finally {
      syncRefsInFlight = false;
      if (syncRefsQueued) { syncRefsQueued = false;
        setTimeout(() => { syncRefs().catch(() => {}); }, 400); }
    }
  }
  async function syncRefsOnce() {
    /* Keep a labelled test activity through ref sync: enrolment ->
       sync is one end-to-end trace. Only mint a face- activity when
       no test is active, and restore the previous activity after. */
    const prevActivity = window.__arkpileCurrentActivity;
    const testAid = window.__arkpileActiveTestActivity();
    const aid = testAid || window.__arkpileNewActivity("face");
    if (testAid) window.__arkpileCurrentActivity = testAid;
    beacon("face-refs-start", testAid ? "test=1" : "", true, aid);
    try {
      setStatus("Syncing faces…", true);
      setTask("faces", "Syncing face references…");
      const data = await api("/api/bootstrap", { activityId: aid });
      const serverIds = new Set(data.refs.map(r => r.id));
      /* A phone-only learned ref Andrew removed locally must not
         resurrect from a shared copy or be adopted onto another
         local descriptor. Server/shared refs themselves untouched. */
      const removedLocalIds = window.__arkpileRemovedLocalRefIds
        ? window.__arkpileRemovedLocalRefIds() : new Set();
      let refs = loadRefs();
      const deletedIds = new Set(data.deleted_ref_ids || []);
      if (deletedIds.size) {
        let dropped = 0;
        for (const person of Object.keys(refs)) {
          const before = (refs[person] || []).length;
          refs[person] = (refs[person] || []).filter(r => !r.id || !deletedIds.has(r.id));
          dropped += before - refs[person].length;
        }
        if (dropped) { saveRefs(refs); try { renderFaceRefs(); } catch (e) {}
          banner(dropped + " deleted face reference" + (dropped === 1 ? "" : "s") + " removed ✓", 3500); }
      }
      let uploaded = 0, downloaded = 0, failed = 0, repaired = 0;
      /* Exact crop recovery first: catalog learnedId + preview (the
         app exposes this; sync used to skip it and fall back to a
         filename match that learned refs could never pass). */
      try {
        if (window.ArkPileFaceRefs?.regenerateMissingRefThumbs) {
          const regen = await window.ArkPileFaceRefs.regenerateMissingRefThumbs();
          if (regen?.fixed) { repaired += regen.fixed; refs = loadRefs(); }
        }
      } catch (e) { /* repair is best-effort; upload still proceeds */ }
      let uploadMs = 0, uploadLanes = 0;
      const skippedNoThumb = {};   // person -> count, reported, never silent
      // A thumb-less reference (e.g. thumbs stripped by an old storage-quota
      // fallback) can sometimes be repaired: if its source photo is in the
      // catalog with a preview, re-detect faces there and crop the one whose
      // descriptor matches this reference.
      async function repairThumb(person, ref) {
        try {
          if (!ref.name || !ref.d || !ref.d.length) return false;
          /* Learned refs are named "file.jpg (tagged by you)" etc;
             the catalog entry is just "file.jpg" — strip the suffix
             or this fallback can never match (31 Dec device-only ref). */
          const baseName = String(ref.name).replace(
            / \((tagged by you|missed face tagged by you|auto-tag confirmed by you)\)$/, "");
          let previewUrl = "";
          for (const [hash, entry] of state.catalog) {
            if (entry && entry.name === baseName && state.previews.get(hash)) {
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
      // Upload local crops the server doesn't have. Prep (thumb repair
      // is detector work) stays sequential; the network part —
      // presign -> PUT -> POST per crop, ~1.8s each sequentially,
      // 37s for 20 (enrollment3, 30 Dec) — runs in bounded lanes.
      // Crops are tiny and latency-bound; 4 lanes overlap round
      // trips while putWithProgress's global semaphore still caps
      // concurrent S3 PUTs, and every call keeps the test activity.
      const uploadJobs = [];
      for (const person of PEOPLE) {
        for (const ref of refs[person] || []) {
          if (!ref.id) ref.id = "ref-" + Math.random().toString(36).slice(2, 10);
          if (serverIds.has(ref.id)) continue;
          if (!ref.thumb) {
            if (await repairThumb(person, ref)) repaired++;
            else { const k = skippedNoThumb[person] ||
              (skippedNoThumb[person] = { learned: 0, enrolled: 0 });
              k[ref.src === "learned" ? "learned" : "enrolled"]++; continue; }
          }
          const blob = dataURLToBlob(ref.thumb);
          if (!blob) { const k = skippedNoThumb[person] ||
              (skippedNoThumb[person] = { learned: 0, enrolled: 0 });
              k[ref.src === "learned" ? "learned" : "enrolled"]++; continue; }
          uploadJobs.push({ person, ref, blob,
            key: "face-references/" + person + "/" + ref.id + ".jpg" });
        }
      }
      if (uploadJobs.length) {
        uploadLanes = Math.min(4, uploadJobs.length);
        const uploadT0 = Date.now();
        let uploadDone = 0;
        beacon("face-refs-up-start", "n=" + uploadJobs.length +
          " lanes=" + uploadLanes + (testAid ? " test=1" : ""), true, aid);
        setTask("faces", "Syncing face references 0/" + uploadJobs.length + "…", 0);
        await window.__arkpileRunLanes(uploadJobs, uploadLanes, async job => {
          try {
            /* Idempotent (same key, ON CONFLICT id): one retry with a
               fresh presign absorbs a transient lane failure. */
            await withRetry(async () => {
              await putWithProgress(await presign("PUT", job.key, aid), job.blob, () => {});
              await api("/api/refs", { method: "POST", activityId: aid,
                body: JSON.stringify({ id: job.ref.id, person: job.person,
                  src: job.ref.src, key: job.key }) });
            }, 2);
            uploaded++;
          } catch (e) { failed++; }
          uploadDone++;
          setTask("faces", "Syncing face references " + uploadDone + "/" +
            uploadJobs.length + "…",
            Math.round(uploadDone / uploadJobs.length * 100));
        });
        uploadMs = Date.now() - uploadT0;
      }
      if (uploaded || repaired) saveRefs(refs);
      // download crops this device lacks; descriptors generated locally
      const localIds = new Set();
      PEOPLE.forEach(p => (refs[p] || []).forEach(r => { if (r.id) localIds.add(r.id); }));
      // Skip already-learned refs: a local descriptor-bearing ref without
      // a server id (pre-sync enrolment) adopts the server id instead of
      // relearning the same crop.
      let adopted = 0;
      for (const r of data.refs) {
        if (localIds.has(r.id) || removedLocalIds.has(r.id) ||
            !PEOPLE.includes(r.person)) continue;
        const local = (refs[r.person] || []).find(x => !x.id && x.d && x.d.length);
        if (local) { local.id = r.id; localIds.add(r.id); adopted++; }
      }
      if (adopted) { saveRefs(refs); beacon("faces-adopted", adopted + " already-learned", true, aid); }
      const noFaceIds = new Set(JSON.parse(localStorage.getItem("arkpile_ref_noface") || "[]"));
      const missing = data.refs.filter(r => !localIds.has(r.id) &&
        !removedLocalIds.has(r.id) && !noFaceIds.has(r.id) && PEOPLE.includes(r.person));
      const skippedNoFace = data.refs.filter(r => noFaceIds.has(r.id)).length;
      if (missing.length) {
        const withTimeout = (promise, ms, label) => Promise.race([promise,
          new Promise((_, rej) => setTimeout(() =>
            rej(new Error(label + " timed out")), ms))]);
        beacon("faces-learn-start", missing.length + " refs", true, aid);
        setTask("faces", "Loading face model… then learning " + missing.length + " references", 0);
        banner("Learning " + missing.length + " shared face references on this device…");
        let faceapi;
        try {
          beacon("faces-model-start", "", true, aid);
          faceapi = await withTimeout(loadFaceLib(), 90000, "face model load");
          beacon("faces-model-ready", "", true, aid);
          setTask("faces", "Learning face references 0/" + missing.length + "…", 0);
        } catch (e) {
          beacon("faces-model-fail", friendly(e), true, aid);
          throw new Error("face model couldn't load (" + friendly(e) + ")");
        }
        let learnedCount = 0;
        const learnT0 = Date.now();
        let cursor = 0;
        async function learnLane() {
         while (cursor < missing.length) {
          const r = missing[cursor++];
          const refT0 = Date.now();
          try {
            const blob = await withTimeout(
              fetch(r.url).then(x => { if (!x.ok) throw new Error("download " + x.status); return x.blob(); }),
              20000, "reference download");
            // Canvas decode (not createImageBitmap, which can hang on iOS).
            const canvas = await withTimeout(imageToCanvas(blob, 512), 15000, "reference decode");
            let det = await withTimeout(
              faceapi.detectSingleFace(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.2 }))
                .withFaceLandmarks().withFaceDescriptor(),
              30000, "descriptor generation");
            if (!det && faceapi.TinyFaceDetectorOptions) {
              det = await withTimeout(
                faceapi.detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.2 }))
                  .withFaceLandmarks().withFaceDescriptor(),
                30000, "descriptor generation (tiny)").catch(() => null);
            }
            if (!det) { failed++;
              noFaceIds.add(r.id);
              try { localStorage.setItem("arkpile_ref_noface", JSON.stringify([...noFaceIds])); } catch (e) {}
              beacon("faces-ref-noface", r.person + " " + r.id, true, aid); }
            else {
              const thumb = await withTimeout(new Promise(res => {
                const fr = new FileReader(); fr.onload = () => res(fr.result);
                fr.onerror = () => res(""); fr.readAsDataURL(blob);
              }), 10000, "thumb read").catch(() => "");
              refs[r.person].push({ d: Array.from(det.descriptor), name: "", thumb,
                src: r.src === "learned" ? "learned" : "enrolled", id: r.id, ts: Date.now() });
              downloaded++;
            }
          } catch (e) {
            failed++;
            beacon("faces-ref-fail", r.person + " " + friendly(e), true, aid);
          }
          learnedCount++;
          const avgMs = Math.round((Date.now() - learnT0) / learnedCount);
          setTask("faces", "Learning face references " + learnedCount + "/" +
            missing.length + "…", Math.round(learnedCount / missing.length * 100));
          if (learnedCount % 10 === 0)
            beacon("faces-timing", "avgMs=" + avgMs + " lastMs=" + (Date.now() - refT0), true, aid);
          // Cards update as each person learns; progress survives a hang.
          if (downloaded && (learnedCount % 5 === 0 || learnedCount === missing.length)) {
            saveRefs(refs); renderFaceRefs();
          }
          if (learnedCount % 10 === 0)
            beacon("faces-progress", learnedCount + "/" + missing.length, true, aid);
          await new Promise(res => setTimeout(res, 0)); // never block UI
         }
        }
        await Promise.all([learnLane(), learnLane()]); // 2 lanes, iOS-safe
        if (downloaded) { saveRefs(refs); renderFaceRefs(); }
        beacon("faces-learn-done", "learned=" + downloaded + " failed=" + failed, true, aid);
      }
      setStatus(me.name + " · shared ✓", false);
      if (failed && downloaded === 0 && missing.length && failed === missing.length)
        failTask("faces", "Face sync: " + failed + " references had no detectable face — skipped next time", () => syncRefs());
      else if (failed) banner("Face sync: " + downloaded + " learned, " + failed + " skipped (no face found)", 6000), clearTask("faces");
      else clearTask("faces");
      const phoneOnlyLearned = Object.values(skippedNoThumb)
        .reduce((n, k) => n + (k.learned || 0), 0);
      const phoneOnlyEnrolled = Object.values(skippedNoThumb)
        .reduce((n, k) => n + (k.enrolled || 0), 0);
      const skipNote = [
        phoneOnlyLearned ? phoneOnlyLearned + " learned reference" +
          (phoneOnlyLearned === 1 ? " stays" : "s stay") +
          " on this phone." : "",
        phoneOnlyEnrolled ? phoneOnlyEnrolled + " enrolled reference" +
          (phoneOnlyEnrolled === 1 ? " stays" : "s stay") +
          " on this phone." : "",
      ].filter(Boolean).join(" ");
      try { localStorage.setItem("arkpile_faces_synced_at", new Date().toISOString()); } catch (e) {}
      if (window.__arkpileEnsureFaceEnabledAuto)
        window.__arkpileEnsureFaceEnabledAuto("ref-sync");
      beacon("face-refs-done", "up=" + uploaded + " learned=" + downloaded +
        " failed=" + failed + " lanes=" + uploadLanes + " upMs=" + uploadMs +
        (testAid ? " test=1" : ""), true, aid);
      banner("Face references synced: " + uploaded + " up, " + downloaded + " learned here" +
        (repaired ? ", " + repaired + " repaired" : "") +
        (failed ? ", " + failed + " failed" : "") +
        (skipNote ? ". " + skipNote : " ✓"), 5000);
      if (typeof maybeAutoAnalyseFaces === "function")
        maybeAutoAnalyseFaces({ reason: "ref-sync" });
    } catch (e) {
      beacon("face-refs-fail", friendly(e), true, aid);
      setStatus("Face sync failed", false);
      failTask("faces", "Face sync failed (" + friendly(e).slice(0, 90) + ")", () => syncRefs());
      banner("Face sync failed — " + friendly(e), 5000);
    }
    if (!testAid && window.__arkpileCurrentActivity === aid)
      window.__arkpileCurrentActivity = prevActivity;
  }

  /* ---------- hooks into the app ---------- */
  let facesAutoTimer = null;
  window.addEventListener("arkpile:enrolled", () => {
    if (!me) return;
    clearTimeout(facesAutoTimer);
    facesAutoTimer = setTimeout(() => { syncRefs().catch(() => {}); }, 1200);
  });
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
      if (addBatchProcessing) {
        banner("Still reading a batch — one moment.", 4000);
        return;
      }
      addBatchProcessing = true; window.__arkpileAddBusy = true;
      renderStatusBar();
      try {
        /* Persist-first stream, then waves: stream ALL picker files
           directly to IDB (3 lanes + sequential retry) before any
           hash/preview work, so no picker handle has to survive
           preview waits. Hash/preview waves then read IDB-backed
           blobs; per wave finalize temp->hash queue + release. */
        const selectedAll = Array.from(fileList || []);
        const repickPlan = pendingRepick
          ? window.__arkpileRepickPlan(pendingRepick.refusedMeta, selectedAll)
          : null;
        const isRepick = !!(repickPlan && repickPlan.isRepick);
        const all = isRepick
          ? repickPlan.matched.map(i => selectedAll[i]) : selectedAll;
        const batchTotal = isRepick ? pendingRepick.total : selectedAll.length;
        const priorHashes = isRepick ? pendingRepick.hashes.slice() : [];
        const priorRefusedMeta = isRepick
          ? pendingRepick.refusedMeta.slice() : [];
        if (isRepick) beacon("add-repick-round",
          "round=" + (pendingRepick.round + 1) + " selected=" +
          selectedAll.length + " matched=" + all.length +
          " missingBefore=" + priorRefusedMeta.length +
          " total=" + batchTotal, true);
        beacon("add-selection", "source=" +
          String(sourceLabel || "?").replace(/[^a-z0-9 _-]/gi, "").slice(0, 40) +
          " n=" + selectedAll.length + " persistN=" + all.length +
          " mb=" + Math.round(all.reduce((a, f) => a + (f.size || 0), 0) / 1048576) +
          " repick=" + (isRepick ? 1 : 0) +
          ((performance && performance.memory)
            ? " heapMB=" + Math.round(performance.memory.usedJSHeapSize / 1048576)
            : ""), true);
        if (navigator.storage && navigator.storage.estimate)
          navigator.storage.estimate().then(est => beacon("add-storage",
            "usageMB=" + Math.round((est.usage || 0) / 1048576) +
            " quotaMB=" + Math.round((est.quota || 0) / 1048576), true))
            .catch(() => {});
        const persisted = await persistPickerFilesFirst(all);
        const entries = persisted || all.map((file, i) => ({ index: i,
          tempKey: "", name: file.name || "", size: file.size || 0,
          type: file.type || "", lastModified: file.lastModified || 0,
          file, refused: false, cancelled: false }));
        /* Refused/cancelled are excluded from catalog + piles:
           only persisted originals go through hash/preview waves.
           Refused still count in the summary + batch stranded
           total, so selected = persisted + refused + cancelled
           and shared + queued + stranded = unique + refused. */
        const refusedEntries = entries.filter(e => e.refused);
        const cancelledEntries = entries.filter(e => e.cancelled);
        const liveEntries = entries.filter(e => !e.refused && !e.cancelled);
        /* Remaining missing after this round: prior refused minus
           the ones just saved (initial round: this round's refused). */
        const remainingMeta = priorRefusedMeta.slice();
        for (const e of liveEntries) {
          const k = repickKey(e);
          const ix = remainingMeta.findIndex(m => repickKey(m) === k);
          if (ix >= 0) remainingMeta.splice(ix, 1);
        }
        if (!isRepick) remainingMeta.push(...refusedEntries.map(e => ({
          name: e.name, size: e.size, type: e.type,
          lastModified: e.lastModified })));
        lastBatchRefused = remainingMeta.length;
        const savePendingRepick = hashes => {
          pendingRepick = remainingMeta.length ? {
            refusedMeta: remainingMeta, total: batchTotal,
            hashes: hashes.slice(),
            round: (isRepick ? pendingRepick.round + 1 : 1) } : null;
          try {
            if (pendingRepick) localStorage.setItem(
              "arkpile_pending_repick", JSON.stringify(pendingRepick));
            else localStorage.removeItem("arkpile_pending_repick");
          } catch (e) {}
          if (remainingMeta.length) beacon("add-repick-pending",
            "missing=" + remainingMeta.length + " total=" + batchTotal +
            " round=" + pendingRepick.round, true);
        };
        if (persisted) {
          /* Provisional state before hash/preview waves render the
             summary: never a green "Batch added" while the batch
             is still preparing or some files couldn't be saved. */
          lastBatchHashes = priorHashes.slice();
          window.__arkpileBatchUploadState = {
            state: remainingMeta.length ? "stranded" : "preparing",
            shared: 0, queued: liveEntries.length,
            added: priorHashes.length, checked: 0,
            saved: priorHashes.length + liveEntries.length,
            stranded: remainingMeta.length,
            refused: remainingMeta.length,
            total: batchTotal };
          if (typeof window.__arkpileRefreshAddSummary === "function") {
            try { window.__arkpileRefreshAddSummary(); } catch (e) {}
          }
        }
        if (persisted && !liveEntries.length) {
          lastBatchHashes = priorHashes.slice();
          savePendingRepick(priorHashes);
          const batchState = updateBatchUploadState();
          beaconCountInvariant("waves", { selected: batchTotal,
            persisted: priorHashes.length, refused: remainingMeta.length,
            cancelled: cancelledEntries.length, unique: 0,
            shared: batchState.shared, queued: batchState.queued,
            stranded: batchState.stranded,
            batchTotal: batchState.total });
          try {
            state.lastAddSummary = { added: 0, already: 0,
              skipped: cancelledEntries.length,
              failed: remainingMeta.length,
              failedNames: remainingMeta.map(e => e.name),
              skippedNames: remainingMeta.map(e => e.name),
              total: batchTotal };
            if (typeof renderBatchSummary === "function") renderBatchSummary();
            if (typeof updateSteps === "function") updateSteps();
          } catch (e) {}
          if (remainingMeta.length) failTask("localonly",
            remainingMeta.length + " item" +
              (remainingMeta.length === 1 ? "" : "s") +
              " couldn't be saved — select the same photos again and ArkPile keeps only the missing ones",
            openAdd, "Select again", "persist-refused:" + remainingMeta.length);
          return { added: 0, failed: remainingMeta.length,
            alreadyKnown: 0, skipped: cancelledEntries.length,
            failedNames: remainingMeta.map(e => e.name), items: [],
            total: batchTotal };
        }
        const waves = window.__arkpilePlanAddWaves(liveEntries, 8, 64 * 1024 * 1024);
        let prior = { added: priorHashes.length,
          failed: remainingMeta.length,
          alreadyKnown: 0, skipped: cancelledEntries.length,
          failedNames: remainingMeta.map(e => e.name) };
        let offset = Math.max(0, batchTotal - liveEntries.length);
        let result = null;
        const batchHashes = priorHashes.slice();
        for (let wi = 0; wi < waves.length; wi++) {
          const waveEntries = waves[wi];
          const cancelled = typeof state !== "undefined" && state.addCancel;
          const final = wi === waves.length - 1 || cancelled;
          const t0 = Date.now();
          const files = persisted
            ? await loadPersistedWave(waveEntries)
            : await materializePickerFiles(waveEntries.map(e => e.file));
          result = await origAddFiles(files, sourceLabel,
            { offset, total: batchTotal, final, prior });
          const items = (result && result.items) || [];
          for (const x of items) if (x.hash && !batchHashes.includes(x.hash)) batchHashes.push(x.hash);
          if (result) {
            prior = { added: prior.added + (result.added || 0),
              failed: prior.failed + (result.failed || 0),
              alreadyKnown: prior.alreadyKnown + (result.alreadyKnown || 0),
              skipped: prior.skipped + (result.skipped || 0),
              failedNames: prior.failedNames.concat(result.failedNames || []) };
          }
          let previewOk = true;
          if (window.__arkpileWaitPreviewsFor && items.length)
            previewOk = await window.__arkpileWaitPreviewsFor(
              items.map(x => x.hash), 120000);
          if (!previewOk) beacon("add-wave-preview-timeout",
            "wave=" + (wi + 1) + "/" + waves.length, true);
          const queued = persisted
            ? await finalizePersistedWave(items, waveEntries)
            : await enqueueUploadItems(items.filter(x => x.file), "add-wave");
          const released = await releaseWaveItems(items);
          beacon("add-wave", "wave=" + (wi + 1) + "/" + waves.length +
            " files=" + waveEntries.length + " mb=" + Math.round(
              waveEntries.reduce((a, f) => a + (f.size || 0), 0) / 1048576) +
            " added=" + ((result && result.added) || 0) +
            " queued=" + queued.queued + " refused=" + queued.refused +
            " released=" + released + " ms=" + (Date.now() - t0), true);
          offset += waveEntries.length;
          lastBatchHashes = batchHashes.slice();
          /* Summary state must never abort Add (upload8 TDZ did). */
          try { updateBatchUploadState({ added: batchHashes.length,
            selected: batchTotal }); }
          catch (e) { beacon("invariant-alert",
            "batch-state " + friendly(e), true); }
          if (cancelled) break;
        }
        lastBatchHashes = batchHashes;
        let batchState = null;
        try { batchState = updateBatchUploadState(); }
        catch (e) { beacon("invariant-alert",
          "batch-state " + friendly(e), true); }
        savePendingRepick(batchHashes);
        if (batchState) beaconCountInvariant("waves", {
          selected: batchTotal,
          persisted: priorHashes.length + liveEntries.length,
          refused: remainingMeta.length,
          cancelled: cancelledEntries.length,
          unique: batchHashes.length, shared: batchState.shared,
          queued: batchState.queued, stranded: batchState.stranded,
          batchTotal: batchState.total });
        if (remainingMeta.length) failTask("localonly",
          remainingMeta.length + " item" +
            (remainingMeta.length === 1 ? "" : "s") +
            " couldn't be saved — select the same photos again and ArkPile keeps only the missing ones",
          openAdd, "Select again", "persist-refused:" + remainingMeta.length);
        setTask("upload", "Preparing upload…");
        uploadNewItems().catch(e => reportError("upload", e));
        return result;
      } finally {
        addBatchProcessing = false; window.__arkpileAddBusy = false;
        renderStatusBar();
        if (restoreDeferredReason) {
          const deferred = restoreDeferredReason;
          restoreDeferredReason = "";
          restoreUploadQueue(deferred).catch(() => {});
        }
      }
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
      if (me && !applyingRemote) queueMemoryOp({ kind: "put", id: mem.id, memory: { ...mem } });
      return r;
    };
    const origMemoryDelete = memoryDeletePersist;
    memoryDeletePersist = async function (id) {
      const r = await origMemoryDelete(id);
      if (me && !applyingRemote) queueMemoryOp({ kind: "delete", id });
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
    try { localStorage.setItem("arkpile_session_known", "1"); } catch (e) {}
    fixCopy();
    try { if (typeof renderPiles === "function") renderPiles();
      if (typeof renderExport === "function") renderExport(); } catch (e) {}
    window.__arkpileUiReady = true;
    showBar();
    installHooks();
    cleanupBackgroundUploadOnce().catch(() => {});
    setStatus("Loading shared pile…", true);
    window.__arkpileBootStage = "sync";
    /* Boot sync must not clobber a restored labelled-test activity. */
    if (!/^test-/.test(window.__arkpileCurrentActivity || ""))
      window.__arkpileNewActivity("sync");
    beacon("boot-sync-start", "catalog=" + state.catalog.size, true);
    /* Let the shell paint (dismissing the PWA splash) before sync/merge/
       render can block the main thread. */
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    beacon("boot-painted", "", true);
    try { await pull(true); beacon("boot-sync-done", "", true);
      window.__arkpileBootStage = "post-sync";
      const rec = () => { beacon("reconcile-start", "", true);
        restoreUploadQueue("boot").then(() => auditUploadInvariants("boot")).catch(() => {});
        reconcileOrphans(); };
      if (window.requestIdleCallback) requestIdleCallback(rec, { timeout: 6000 });
      else setTimeout(rec, 2500);
    }
    catch (e) { beacon("boot-sync-fail", friendly(e), true); banner("Couldn't load shared pile — " + friendly(e), 5000); }
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (!document.hidden) {
      try { updateBatchUploadState(); } catch (e) {}
      if (!addBatchProcessing) pull(false).catch(() => {}); } }, 30000);
    if (!window.__arkpileHeartbeat) {
      window.__arkpileHeartbeat = setInterval(() => {
        const m = performance && performance.memory;
        beacon("heartbeat", "catalog=" + state.catalog.size +
          " previews=" + state.previews.size + " videos=" + state.videos.size +
          " tiles=" + document.querySelectorAll(".lib-grid .tile").length +
          (m ? " heapMB=" + Math.round(m.usedJSHeapSize / 1048576) +
               "/" + Math.round(m.jsHeapSizeLimit / 1048576) : " heap=n/a"), true);
      }, 60000);
    }
    document.addEventListener("visibilitychange", () => {
      if (!pageVisible()) pauseInFlightUploads();
      else { resumeUploads(); restoreUploadQueue("visible").catch(() => {});
        pull(false, true).catch(() => {}); }
    });
    window.addEventListener("focus", () => { resumeUploads(); scheduleUploadRetry(); });
    window.addEventListener("pageshow", () => { resumeUploads();
      restoreUploadQueue("pageshow").catch(() => {}); });
    window.addEventListener("online", () => { resumeUploads();
      restoreUploadQueue("online").then(() => scheduleUploadRetry()).catch(() => {}); });
  }

  // boot: who am I?
  window.__arkpileBootStage = "shared";
  beacon("boot-shared", "", true);
  /* Prefetch lite bootstrap + first page alongside /api/me so boot
     sync is one round-trip deep, not three. If signed out these 401
     harmlessly and the sign-in overlay shows. */
  bootPrefetch = {
    bootstrap: api("/api/bootstrap?lite=1"),
    page: api(firstPagePath()),
  };
  bootPrefetch.bootstrap.catch(() => {});
  bootPrefetch.page.catch(() => {});
  api("/api/me").then(out => { me = out.user; beacon("boot-me", "", true); startShared(); })
    .catch(e => { bootPrefetch = null; syncSettled = true; window.__arkpileSyncSettled = true; beacon("boot-me-fail", friendly(e), true); showOverlay(); });
})();
