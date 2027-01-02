// ArkPile Phase 1 — shared pile MVP.
// One origin: this Worker serves the ArkPile app (proxied from the
// published GitHub Pages build, CSP widened only for S3 + model host,
// shared-mode script injected), the JSON API, passkey auth, and
// presigned S3 URLs. Photo bytes go phone <-> S3 directly,
// foreground only (background upload reverted 28 Dec 2026 at
// Andrew's direction). /api/upload proxy + upload-token endpoints
// remain dormant: no client calls them. /sw.js is a kill switch
// that unregisters old service workers; client never registers.
// Face descriptors never reach this Worker: only tags, box
// coordinates/labels, and reference-photo keys sync.
const BUCKET = "arkpile-family-archive";
const REGION = "ap-southeast-1";
const S3_HOST = `${BUCKET}.s3.${REGION}.amazonaws.com`;
const APP_SOURCE = "https://andrewlimcj.github.io/arkpile/index.html";
/* Semantic versioning: APP_VERSION is MAJOR.MINOR.PATCH.
   Bump PATCH for fixes/polish, MINOR for user-visible features or
   behaviour changes (reset PATCH), MAJOR for breaking changes to
   data format, auth, storage layout, or sync protocol.
   APP_BUILD is semver build metadata for traceability/cache-busting;
   v1.41.0 maps the former 2026-12-30-storage41 build. */
const APP_VERSION = "1.46.47";
const APP_VERSION_LABEL = "v" + APP_VERSION;
const APP_BUILD = "20270102.animation-polish";
const APP_FULL_VERSION = APP_VERSION + "+" + APP_BUILD;
const MODEL_BASE = "https://andrewlimcj.github.io/arkpile/assets/face-model";
const SHARED_JS = __SHARED_JS__;
const SW_JS = __SW_JS__;
const ICON_192_B64 = __ICON_192_B64__;
const ICON_512_B64 = __ICON_512_B64__;
const APPLE_ICON_B64 = __APPLE_ICON_B64__;
const MANIFEST = {
  name: "ArkPile", short_name: "ArkPile",
  description: "Sort family photos into piles, tag people, preserve what matters.",
  start_url: "/", scope: "/", display: "standalone",
  background_color: "#f7f2e7", theme_color: "#f7f2e7",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
};
function pngResponse(b64) {
  return new Response(unb64url(b64.replace(/\+/g, "-").replace(/\//g, "_")),
    { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
}
const SESSION_DAYS = 30;

/* ---------- small helpers ---------- */
const enc = new TextEncoder(), dec = new TextDecoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
async function sha256(data) {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}
async function sha256hex(s) { return hex(await sha256(s)); }
async function hmac(key, msg) {
  const k = typeof key === "string" ? enc.encode(key) : key;
  const ck = await crypto.subtle.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", ck, enc.encode(msg)));
}
function b64url(bytes) {
  let s = ""; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const rand = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
const nowISO = () => new Date().toISOString();
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const err = (msg, status = 400) => json({ error: msg }, status);

/* ---------- S3 presign (SigV4) ---------- */
async function signingKey(env, date) {
  let k = await hmac("AWS4" + env.AWS_SECRET_ACCESS_KEY, date);
  k = await hmac(k, REGION); k = await hmac(k, "s3"); k = await hmac(k, "aws4_request");
  return k;
}
async function presign(env, method, key, expires = 900, extra = {}) {
  const now = new Date(), amz = now.toISOString().replace(/[:-]|\.\d{3}/g, ""), date = amz.slice(0, 8);
  const scope = `${date}/${REGION}/s3/aws4_request`;
  const params = {
    ...extra,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${env.AWS_ACCESS_KEY_ID}/${scope}`,
    "X-Amz-Date": amz, "X-Amz-Expires": String(expires), "X-Amz-SignedHeaders": "host",
  };
  // Canonical query: sorted by name, RFC3986-encoded (URLSearchParams
  // encodes space as +, which S3 canonicalisation does not accept).
  const qs = Object.keys(params).sort()
    .map(n => `${encodeURIComponent(n)}=${encodeURIComponent(params[n])}`).join("&");
  const canonPath = "/" + key.split("/").map(encodeURIComponent).join("/");
  const canon = `${method}\n${canonPath}\n${qs}\nhost:${S3_HOST}\n\nhost\nUNSIGNED-PAYLOAD`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${await sha256hex(canon)}`;
  const sig = hex(await hmac(await signingKey(env, date), sts));
  return `https://${S3_HOST}${canonPath}?${qs}&X-Amz-Signature=${sig}`;
}
/* Signed S3 request from the Worker itself (list/head only — photo
   bytes still travel phone <-> S3 directly). */
async function s3SignedFetch(env, method, key, query = {}, opts = {}) {
  const now = new Date(), amz = now.toISOString().replace(/[:-]|\.\d{3}/g, ""), date = amz.slice(0, 8);
  const scope = `${date}/${REGION}/s3/aws4_request`;
  const qs = Object.keys(query).sort()
    .map(n => `${encodeURIComponent(n)}=${encodeURIComponent(query[n])}`).join("&");
  const canonPath = key ? "/" + key.split("/").map(encodeURIComponent).join("/") : "/";
  const body = opts.body || "";
  const payloadHash = await sha256hex(body);
  const extra = {};
  for (const [k, v] of Object.entries(opts.headers || {})) extra[k.toLowerCase()] = String(v).trim();
  const headers = { host: S3_HOST, "x-amz-content-sha256": payloadHash, "x-amz-date": amz, ...extra };
  const names = Object.keys(headers).sort();
  const canon = `${method}\n${canonPath}\n${qs}\n` +
    names.map(n => `${n}:${headers[n]}\n`).join("") + `\n${names.join(";")}\n${payloadHash}`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${await sha256hex(canon)}`;
  const sig = hex(await hmac(await signingKey(env, date), sts));
  const { host, ...sendHeaders } = headers;
  return fetch(`https://${S3_HOST}${canonPath}${qs ? "?" + qs : ""}`, {
    method, ...(body ? { body } : {}),
    headers: { ...sendHeaders,
      Authorization: `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}` },
  });
}
const s3Head = (env, key) => s3SignedFetch(env, "HEAD", key);
const s3Delete = (env, key) => s3SignedFetch(env, "DELETE", key);
async function s3Copy(env, srcKey, dstKey, storageClass) {
  const headers = {
    "x-amz-copy-source": `/${BUCKET}/` + srcKey.split("/").map(encodeURIComponent).join("/"),
    "x-amz-metadata-directive": "COPY",
  };
  if (storageClass) headers["x-amz-storage-class"] = storageClass;
  const r = await s3SignedFetch(env, "PUT", dstKey, {}, { headers });
  const text = await r.text().catch(() => "");
  if (!r.ok || /<Error>/.test(text)) throw new Error("s3 copy " + r.status + " " + text.slice(0, 160));
  return r;
}
async function s3PutText(env, key, text, contentType) {
  const r = await s3SignedFetch(env, "PUT", key, {}, { body: text,
    headers: { "content-type": contentType } });
  if (!r.ok) throw new Error("s3 put " + key + " " + r.status);
  return r;
}
/* First staging object key for a hash, or "" — lets the client recover
   originals that landed before their catalog row was created. */
async function stagingKeyFor(env, hash) {
  try {
    const r = await s3SignedFetch(env, "GET", "", {
      "list-type": "2", prefix: `staging/${hash}/`, "max-keys": "1",
    });
    if (!r.ok) return "";
    const xml = await r.text();
    const m = xml.match(/<Key>([^<]+)<\/Key>/);
    return m ? m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : "";
  } catch (e) { return ""; }
}

/* Same-origin upload proxy: streams body to S3, UNSIGNED-PAYLOAD,
   no whole-file buffering. Cloudflare request-body cap is 100MB on
   Free/Pro, so proxy cap 95MB; larger uses foreground multipart. */
/* ---------- end-to-end trace (v1.46.0) ----------
   Every page load gets a session id (sid, minted in the boot script
   before any other JS) and every user activity (upload batch, face
   run, Promote, auth attempt, sync) an activity id (aid). Client
   beacons carry both; api() sends both as headers on every request;
   server routes log their side under the same ids, so one timeline
   query reconstructs client + server activity in order. IDs are
   random, carry no personal data, and are sanitised server-side. */
const TRACE_ID_RE = /^[A-Za-z][A-Za-z0-9-]{7,63}$/;
const sanitizeTraceId = v => TRACE_ID_RE.test(String(v || "")) ? String(v) : "";
function newTraceId(prefix) {
  return prefix + "-" + Date.now().toString(36) + "-" + rand(9).replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toLowerCase();
}
function traceFrom(req, body) {
  const b = body || {};
  const session = sanitizeTraceId(req.headers.get("x-arkpile-session") || b.session_id || b.sid) || newTraceId("s");
  const activity = sanitizeTraceId(req.headers.get("x-arkpile-activity") || b.activity_id || b.aid) || session;
  return { session, activity };
}
const traceHeaders = t => t ? { "X-ArkPile-Session": t.session, "X-ArkPile-Activity": t.activity } : {};
/* Privacy: diag detail is counts/timings/stages only. Strip filenames
   and emails server-side even if a client beacon includes them, so
   retention never accumulates personal identifiers. Hash prefixes
   (already in hash_prefix) are enough to correlate an item. */
function redactDetail(detail) {
  return String(detail || "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b(name|file|filename)=[^\s]+/gi, "$1=[file]")
    .replace(/\b[^\s/]+\.(?:jpe?g|png|gif|webp|heic|heif|avif|mp4|mov|m4v|webm|3gp)\b/gi, "[file]")
    .slice(0, 300);
}
let traceSchemaAt = 0;
async function ensureTraceSchema(env) {
  if (Date.now() - traceSchemaAt < 3600e3) return;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS upload_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, hash_prefix TEXT,
      status INTEGER, reason TEXT, content_type TEXT,
      content_length INTEGER, auth TEXT, kind TEXT)`).run();
    for (const table of ["upload_log", "events"]) {
      const cols = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
      const have = new Set((cols.results || []).map(c => c.name));
      for (const [name, type] of [["session_id","TEXT"],["activity_id","TEXT"],
          ["stage","TEXT"],["source","TEXT"]])
        if (!have.has(name))
          await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
    }
    await env.DB.batch([
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_upload_log_session ON upload_log(session_id,id)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_upload_log_activity ON upload_log(activity_id,id)"),
      /* D1 rows-written diet: ts/stage indexes cost 2 extra row
         writes per diag insert/delete (30 Dec: 86,902 written).
         Timeline reads use session/activity indexes; nightly
         prune scans a few thousand rows. Drop them. */
      env.DB.prepare("DROP INDEX IF EXISTS idx_upload_log_ts"),
      env.DB.prepare("DROP INDEX IF EXISTS idx_upload_log_stage"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id,id)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_events_activity ON events(activity_id,id)"),
    ]);
    traceSchemaAt = Date.now();
  } catch (e) { /* tracing must never break the action */ }
}
const ROUTINE_LOG_STAGES = new Set(["sync-bootstrap", "preview-attached",
  "upload-presign", "upload-multipart-part", "heartbeat"]);
async function logTrace(env, req, o) {
  /* Per-file/per-poll server rows only inside a labelled test;
     errors and lifecycle stages always log. */
  if (ROUTINE_LOG_STAGES.has(o.stage) &&
      !/^test-/.test((o.trace && o.trace.activity) || "")) return;
  try {
    await ensureTraceSchema(env);
    const t = o.trace || {};
    await env.DB.prepare(`INSERT INTO upload_log
      (ts,hash_prefix,status,reason,content_type,content_length,auth,kind,session_id,activity_id,stage,source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(nowISO(), String(o.hash || "").slice(0, 12), o.status || 0,
        redactDetail(o.detail),
        req ? (req.headers.get("Content-Type") || "").slice(0, 80) : "",
        req ? Number(req.headers.get("Content-Length") ||
          new URL(req.url).searchParams.get("size") || 0) : 0,
        o.auth || "", o.kind || "diag",
        t.session || "", t.activity || "",
        String(o.stage || "").replace(/[^a-z0-9-]/gi, "").slice(0, 48),
        o.source || "server").run();
  } catch (e) { /* tracing must never break the action */ }
}
async function logUpload(env, req, hash, status, reason, auth, trace) {
  const isDiag = String(auth || "").startsWith("diag:");
  await logTrace(env, req, { hash, status, detail: reason, auth, trace,
    kind: isDiag ? "diag" : (new URL(req.url).searchParams.get("kind") || "original"),
    stage: isDiag ? String(reason || "").split(":")[0] : "upload-proxy",
    source: isDiag ? "client" : "server" });
}
/* Retention: heartbeat/boot/diag rows are operational, not history.
   Nightly cron prunes diag 30d, other upload_log 90d, invariant /
   error stages 180d. Family activity events are kept (they are the
   pile's history) with trace ids for correlation. */
async function pruneDiag(env) {
  await ensureTraceSchema(env);
  const cut = days => new Date(Date.now() - days * 864e5).toISOString();
  const runs = [
    ["diag30", "DELETE FROM upload_log WHERE kind='diag' AND stage NOT LIKE '%invariant%' AND stage NOT LIKE '%error%' AND stage NOT LIKE '%fail%' AND ts<?", cut(30)],
    ["log90", "DELETE FROM upload_log WHERE kind<>'diag' AND ts<?", cut(90)],
    ["alert180", "DELETE FROM upload_log WHERE kind='diag' AND (stage LIKE '%invariant%' OR stage LIKE '%error%' OR stage LIKE '%fail%') AND ts<?", cut(180)],
  ];
  const out = {};
  for (const [name, sql, when] of runs) {
    const r = await env.DB.prepare(sql).bind(when).run().catch(() => null);
    out[name] = r && r.meta ? (r.meta.changes || 0) : 0;
  }
  return out;
}
/* Boot-diag is unauthenticated by necessity (pre-login crash
   capture): allowlisted stages only + per-IP-hash rate cap held in
   isolate memory (IP itself is never stored). */
const BOOT_STAGE_RE = /^(shell|painted|error|rejection|watchdog-[a-z-]+|catalog-[a-z-]+|boot-[a-z-]+|sync[a-z-]*|merge-[a-z-]+|render[a-z-]*|post-sync|heartbeat|e2e)$/;
const diagRate = new Map();
async function diagRateOk(req, bucket, limit) {
  try {
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const key = bucket + ":" + (await sha256hex(ip)).slice(0, 16);
    const now = Date.now(), win = diagRate.get(key);
    if (!win || now - win.at > 60e3) { diagRate.set(key, { at: now, n: 1 }); return true; }
    if (++win.n > limit) return false;
    if (diagRate.size > 5000) diagRate.clear();
    return true;
  } catch (e) { return true; }
}
/* Admin timeline: one merged, filterable, ordered view of client
   beacons (upload_log) + server/family events under the same
   session/activity ids. Filters: session, activity, stage, kind,
   hash (prefix), since, until, limit (<=1000), order asc|desc. */
async function adminTimeline(env, u) {
  await ensureTraceSchema(env);
  const q = n => String(u.searchParams.get(n) || "").slice(0, 80);
  /* Recent labelled test: resolve the latest test-start marker (or a
     label match) to its activity id, then return that activity's
     whole client+server timeline. This is the "debug my recent
     test" query: no timestamp archaeology. */
  let testMarker = null;
  if (u.searchParams.get("recent_test") || q("label") ||
      u.pathname.endsWith("/recent-test")) {
    const label = q("label").replace(/\s+/g, "-");
    testMarker = label
      ? await env.DB.prepare(`SELECT * FROM upload_log WHERE stage='test-start'
          AND reason LIKE ? ORDER BY id DESC LIMIT 1`)
          .bind("%label=" + label + "%").first()
      : await env.DB.prepare(`SELECT * FROM upload_log WHERE stage='test-start'
          ORDER BY id DESC LIMIT 1`).first();
    if (!testMarker)
      return { ok: true, count: 0, test: null, summary: { activities: [] },
        timeline: [], log: [] };
  }
  const limit = Math.min(1000, Math.max(1, Number(u.searchParams.get("limit")) || 200));
  const asc = u.searchParams.get("order") !== "desc";
  const where = [], binds = [], ewhere = [], ebinds = [];
  const add = (sql, esql, v) => { where.push(sql); binds.push(v); if (esql) { ewhere.push(esql); ebinds.push(v); } };
  if (q("session")) add("session_id=?", "session_id=?", q("session"));
  const activityFilter = q("activity") ||
    (testMarker ? testMarker.activity_id : "");
  if (activityFilter) add("activity_id=?", "activity_id=?", activityFilter);
  if (q("stage")) add("(stage=? OR stage LIKE ?)", "action=?", q("stage"));
  if (q("stage")) { binds.push(q("stage") + "%"); }
  if (q("kind")) { where.push("kind=?"); binds.push(q("kind")); }
  if (q("hash")) add("hash_prefix LIKE ?", "hash LIKE ?", q("hash").slice(0, 12) + "%");
  if (q("since")) add("ts>=?", "created_at>=?", q("since"));
  if (q("until")) add("ts<=?", "created_at<=?", q("until"));
  const dir = asc ? "ASC" : "DESC";
  const logSql = "SELECT * FROM upload_log" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    ` ORDER BY id ${dir} LIMIT ?`;
  const logRows = (await env.DB.prepare(logSql).bind(...binds, limit).all()).results || [];
  let eventRows = [];
  if (!q("kind") || q("kind") === "event") {
    const evSql = "SELECT * FROM events" +
      (ewhere.length ? " WHERE " + ewhere.join(" AND ") : "") +
      ` ORDER BY id ${dir} LIMIT ?`;
    eventRows = (await env.DB.prepare(evSql).bind(...ebinds, limit).all()).results || [];
  }
  const timeline = [
    ...logRows.map(r => ({ ts: r.ts, source: r.source || (r.kind === "diag" ? "client" : "server"),
      stage: r.stage || "", kind: r.kind || "", session_id: r.session_id || "",
      activity_id: r.activity_id || "", hash_prefix: r.hash_prefix || "",
      status: r.status, actor: r.auth || "", detail: r.reason || "" })),
    ...eventRows.map(r => ({ ts: r.created_at, source: "server", stage: r.action || "",
      kind: "event", session_id: r.session_id || "", activity_id: r.activity_id || "",
      hash_prefix: String(r.hash || "").slice(0, 12), status: 0,
      actor: r.actor || "", detail: redactDetail(r.detail || "") })),
  ].sort((a, b) => asc ? String(a.ts).localeCompare(String(b.ts))
                       : String(b.ts).localeCompare(String(a.ts)));
  const sliced = timeline.slice(0, limit);
  /* Summary grouped by activity: label (from test-start), span,
     event/error counts, stage list — the at-a-glance debug read. */
  const byActivity = new Map();
  for (const r of sliced) {
    const key = r.activity_id || r.session_id || "(none)";
    if (!byActivity.has(key)) byActivity.set(key, {
      activity_id: r.activity_id, session_id: r.session_id, label: "",
      first: r.ts, last: r.ts, count: 0, errors: 0, stages: [] });
    const a = byActivity.get(key);
    a.count++; a.last = r.ts;
    if (r.stage && !a.stages.includes(r.stage)) a.stages.push(r.stage);
    if (/error|fail|invariant/.test(r.stage) || r.status >= 400) a.errors++;
    const lm = String(r.detail || "").match(/label=([A-Za-z0-9_-]+)/);
    if (r.stage === "test-start" && lm) a.label = lm[1];
  }
  return { ok: true, count: sliced.length,
    test: testMarker ? { activity_id: testMarker.activity_id,
      session_id: testMarker.session_id, started_at: testMarker.ts,
      detail: testMarker.reason } : null,
    summary: { activities: [...byActivity.values()] },
    filters: { session: q("session"), activity: activityFilter, stage: q("stage"),
      kind: q("kind"), hash: q("hash"), label: q("label"),
      recent_test: !!testMarker, since: q("since"), until: q("until"),
      limit, order: asc ? "asc" : "desc" },
    timeline: sliced, log: logRows };
}
async function uploadToken(env, hash, name, exp) {
  const secret = env.TEST_TOKEN || env.AWS_SECRET_ACCESS_KEY || "arkpile";
  return exp + "." + hex(await hmac(secret, `upload:${hash}:${name}:${exp}`));
}
async function validUploadToken(env, hash, name, token) {
  const m = String(token||"").match(/^(\d+)\.([a-f0-9]{64})$/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return (await uploadToken(env, hash, name, m[1])) === token;
}
const UPLOAD_EXTS = new Set(["jpg","jpeg","png","gif","webp","heic","heif","avif","mp4","mov","m4v","webm","3gp"]);
const UPLOAD_MAX = 95 * 1024 * 1024;
async function proxyUploadInner(env, req, hash, url) {
  const kind = url.searchParams.get("kind") || "original";
  const len = Math.max(Number(req.headers.get("Content-Length") || 0), Number(url.searchParams.get("size") || 0));
  const ctype = (req.headers.get("Content-Type") || "application/octet-stream").split(";")[0].trim();
  if (!/^(image|video)\//.test(ctype) && ctype !== "application/octet-stream")
    return err("bad content type", 415);
  let key, cap = UPLOAD_MAX;
  if (kind === "preview") { key = `previews/${hash}.jpg`; cap = 5 * 1024 * 1024; }
  else if (kind === "original") {
    const name = String(url.searchParams.get("name") || (hash + ".jpg"))
      .replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (!UPLOAD_EXTS.has(ext)) return err("bad file type", 415);
    key = `staging/${hash}/${name}`;
  } else return err("bad kind");
  if (len > cap) return err("too large for proxy", 413);
  if (!req.body) return err("no body");
  /* Legacy Background Fetch requests may arrive chunked with neither
     Content-Length nor ?size=. Buffer with a hard cap so S3 gets a
     known length instead of a 413 loop; declared-size requests keep
     streaming untouched. */
  let body = req.body, bodyLen = len;
  if (!bodyLen) {
    const chunks = []; let total = 0;
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) { try { await reader.cancel(); } catch(e) {}
        return err("too large for proxy", 413); }
      chunks.push(value);
    }
    if (!total) return err("empty body", 413);
    body = new Blob(chunks); bodyLen = total;
  }
  const now = new Date(), amz = now.toISOString().replace(/[:-]|\.\d{3}/g, ""), date = amz.slice(0, 8);
  const scope = `${date}/${REGION}/s3/aws4_request`;
  const canonPath = "/" + key.split("/").map(encodeURIComponent).join("/");
  const canon = `PUT\n${canonPath}\n\nhost:${S3_HOST}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${amz}\n\nhost;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${await sha256hex(canon)}`;
  const sig = hex(await hmac(await signingKey(env, date), sts));
  const r = await fetch(`https://${S3_HOST}${canonPath}`, {
    method: "PUT", body,
    headers: {
      "Content-Type": ctype, "Content-Length": String(bodyLen),
      "x-amz-date": amz, "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      Authorization: `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${sig}`,
    },
  });
  if (!r.ok) return err("s3 upload " + r.status, 502);
  return json({ ok: true, key, size: bodyLen });
}
async function proxyUpload(env, req, hash, url, auth, trace) {
  const res = await proxyUploadInner(env, req, hash, url);
  let reason = "ok";
  if (!res.ok) { try { reason = (await res.clone().json()).error || res.status; } catch(e) { reason = res.status; } }
  await logUpload(env, req, hash, res.status, reason, auth, trace);
  return res;
}
const KEY_RE = /^(staging|previews|face-references|rejects|manifest|archive)\/[A-Za-z0-9._\-/]+$/;
const HASH_RE = /^[a-f0-9]{64}$/;

/* ---------- minimal CBOR decoder (WebAuthn attestation) ---------- */
function cborDecode(bytes, offset = 0) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = offset;
  function readArg(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return dv.getUint8(pos++);
    if (ai === 25) { const v = dv.getUint16(pos); pos += 2; return v; }
    if (ai === 26) { const v = dv.getUint32(pos); pos += 4; return v; }
    if (ai === 27) { const v = Number(dv.getBigUint64(pos)); pos += 8; return v; }
    throw new Error("cbor arg");
  }
  function decode() {
    const ib = dv.getUint8(pos++), major = ib >> 5, ai = ib & 31;
    if (major === 7) {
      if (ai === 20) return false; if (ai === 21) return true; if (ai === 22) return null;
      if (ai === 25) { pos += 2; return 0; }
      if (ai === 26) { const v = dv.getFloat32(pos); pos += 4; return v; }
      if (ai === 27) { const v = dv.getFloat64(pos); pos += 8; return v; }
      throw new Error("cbor simple");
    }
    const arg = readArg(ai);
    switch (major) {
      case 0: return arg;
      case 1: return -1 - arg;
      case 2: { const v = bytes.slice(pos, pos + arg); pos += arg; return v; }
      case 3: { const v = dec.decode(bytes.slice(pos, pos + arg)); pos += arg; return v; }
      case 4: { const a = []; for (let i = 0; i < arg; i++) a.push(decode()); return a; }
      case 5: { const m = new Map(); for (let i = 0; i < arg; i++) { const k = decode(); m.set(k, decode()); } return m; }
      case 6: return decode();
      default: throw new Error("cbor major");
    }
  }
  const value = decode();
  return { value, bytesRead: pos - offset };
}

/* ---------- WebAuthn ---------- */
function parseAuthData(buf) {
  const rpIdHash = buf.slice(0, 32);
  const flags = buf[32];
  const counter = new DataView(buf.buffer, buf.byteOffset).getUint32(33);
  let credId = null, coseKey = null;
  if (flags & 0x40) { // attested credential data present
    const credIdLen = new DataView(buf.buffer, buf.byteOffset).getUint16(53);
    credId = buf.slice(55, 55 + credIdLen);
    coseKey = cborDecode(buf, 55 + credIdLen).value;
  }
  return { rpIdHash, flags, counter, credId, coseKey };
}
function coseToJwk(cose) {
  const kty = cose.get(1), alg = cose.get(3);
  if (kty === 2 && alg === -7) { // EC2 P-256 ES256
    return { kty: "EC", crv: "P-256", x: b64url(cose.get(-2)), y: b64url(cose.get(-3)), alg: "ES256" };
  }
  if (kty === 3 && alg === -257) { // RSA RS256
    return { kty: "RSA", n: b64url(cose.get(-1)), e: b64url(cose.get(-2)), alg: "RS256" };
  }
  throw new Error("unsupported passkey algorithm");
}
async function verifyAssertion(jwk, authData, clientDataJSON, signature) {
  const hash = await sha256(clientDataJSON);
  const signed = new Uint8Array(authData.length + hash.length);
  signed.set(authData); signed.set(hash, authData.length);
  let key, algo, sig = signature;
  if (jwk.alg === "ES256") {
    key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    algo = { name: "ECDSA", hash: "SHA-256" };
    // WebAuthn ES256 signatures are ASN.1 DER; WebCrypto wants raw r||s.
    sig = derToRaw(signature);
  } else {
    key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    algo = { name: "RSASSA-PKCS1-v1_5" };
  }
  return crypto.subtle.verify(algo, key, sig, signed);
}
function derToRaw(der) {
  let pos = 0;
  if (der[pos++] !== 0x30) throw new Error("bad sig");
  pos++; // sequence length (short form for P-256)
  const readInt = () => {
    if (der[pos++] !== 0x02) throw new Error("bad sig");
    const len = der[pos++];
    let v = der.slice(pos, pos + len); pos += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v, 32 - v.length);
    return out;
  };
  const r = readInt(), s = readInt();
  const raw = new Uint8Array(64); raw.set(r); raw.set(s, 32);
  return raw;
}
async function checkClientData(clientDataJSON, expectedType, expectedChallenge, origin) {
  const cd = JSON.parse(dec.decode(clientDataJSON));
  if (cd.type !== expectedType) throw new Error("clientData type");
  if (cd.challenge !== expectedChallenge) throw new Error("challenge mismatch");
  if (cd.origin !== origin) throw new Error("origin mismatch");
  return cd;
}

/* ---------- sessions / users ---------- */
async function sessionUser(env, req) {
  const cookie = req.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)arkpile_session=([^;]+)/);
  if (!m) return null;
  const tokenHash = await sha256hex(m[1]);
  const row = await env.DB.prepare(
    "SELECT s.expires_at, u.id, u.name, u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?")
    .bind(tokenHash).first();
  if (!row || new Date(row.expires_at) < new Date()) return null;
  return { id: row.id, name: row.name, is_admin: !!row.is_admin };
}
async function createSession(env, userId, label) {
  const token = rand(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at,label) VALUES (?,?,?,?,?)")
    .bind(await sha256hex(token), userId, expires, nowISO(), label || "").run();
  return `arkpile_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}
async function event(env, hash, actor, action, detail, trace) {
  try {
    await ensureTraceSchema(env);
    const d = (detail && typeof detail === "object") ? { ...detail } : detail;
    if (d && typeof d === "object" && trace) { d.session_id = trace.session; d.activity_id = trace.activity; }
    await env.DB.prepare(`INSERT INTO events
      (hash,actor,action,detail,created_at,session_id,activity_id,stage,source)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(hash || "", actor || "", action,
        redactDetail(typeof d === "string" ? d : JSON.stringify(d || {})),
        nowISO(), trace ? trace.session : "", trace ? trace.activity : "",
        action, "server").run();
  } catch (e) { /* activity log must never break the action */ }
}

/* Scale indexes (200k+ items): created once per isolate, IF NOT EXISTS. */
/* No cross-request promise caching: Workers forbids resolving a
   promise created by an ended request (handle_cross_request...).
   Cache only a resolved boolean+timestamp; DDL is IF NOT EXISTS. */
let indexesReadyAt=0;
async function ensureIndexes(env){
  if(Date.now()-indexesReadyAt<3600e3)return;
  try {
    const cols = await env.DB.prepare("PRAGMA table_info(items)").all();
    const have = new Set((cols.results || []).map(c => c.name));
    for (const [name, type] of [["archive_key","TEXT"],["promoted_at","TEXT"],
        ["reject_key","TEXT"],["rejected_at","TEXT"],["entry_json","TEXT"],
        ["staging_key","TEXT"],["preview_key","TEXT"],["added_by","TEXT"],["added_at","TEXT"],
        ["change_seq","INTEGER DEFAULT 0"]])
      if (!have.has(name)) await env.DB.prepare(`ALTER TABLE items ADD COLUMN ${name} ${type}`).run();
    /* Memories migration (review Increment 2): fresh installs from
       schema.sql lacked member_hashes/cover_focal/created/updated/
       updated_by, so every shared Memory write failed silently. */
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, name TEXT, date TEXT, cover_hash TEXT,
      focal_x REAL, focal_y REAL, member_hashes TEXT DEFAULT '[]',
      cover_focal TEXT, created TEXT, updated TEXT, updated_by TEXT,
      deleted_at TEXT, version INTEGER DEFAULT 1)`).run();
    const mcols = await env.DB.prepare("PRAGMA table_info(memories)").all();
    const mhave = new Set((mcols.results || []).map(c => c.name));
    for (const [name, type] of [["member_hashes","TEXT DEFAULT '[]'"],
        ["cover_focal","TEXT"],["created","TEXT"],["updated","TEXT"],
        ["updated_by","TEXT"],["deleted_at","TEXT"],
        ["version","INTEGER DEFAULT 1"]])
      if (!mhave.has(name)) await env.DB.prepare(`ALTER TABLE memories ADD COLUMN ${name} ${type}`).run();
  } catch (e) {}
  await env.DB.batch([
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_items_captured ON items(captured_at,hash)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_items_change_seq ON items(change_seq,hash)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_item_people_person ON item_people(person)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS deleted_items (hash TEXT PRIMARY KEY, deleted_at TEXT, deleted_by TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS deleted_memories (id TEXT PRIMARY KEY, deleted_at TEXT, deleted_by TEXT, version INTEGER DEFAULT 1)"),
  ]).catch(()=>{});
  indexesReadyAt=Date.now();
}
/* ---------- items ---------- */
function entryFromRow(row) {
  let entry = {};
  try { entry = JSON.parse(row.entry_json || "{}"); } catch (e) {}
  /* updated is server-owned: conditional edits preserved the old
     entry.updated, so clients keying change detection on it never
     persisted cross-device reviews (82 vs 67 auto-tags, 2 Jan). */
  return { ...entry, updated: row.updated_at || entry.updated || "",
    hash: row.hash, version: row.version, change_seq: row.change_seq || 0, added_by: row.added_by || "",
    staging_key: row.staging_key || "", preview_key: row.preview_key || "",
    archive_key: row.archive_key || "", status: row.status || "staging",
    promoted_at: row.promoted_at || "", reject_key: row.reject_key || "",
    rejected_at: row.rejected_at || "" };
}
function normalizeFaceBoxes(boxes) {
  const key = f => [f.x, f.y, f.w, f.h, f.t ?? ""]
    .map(v => typeof v === "number" ? Math.round(v * 1000) : v).join("|");
  const rank = f => f.manual ? 3 :
    (f.label && f.label !== "too-close" && f.label !== "unmatched" ? 2 : 1);
  const byKey = new Map();
  for (const f of Array.isArray(boxes) ? boxes : []) {
    if (!f || typeof f !== "object") continue;
    const k = key(f), old = byKey.get(k);
    if (!old || rank(f) >= rank(old)) byKey.set(k, f);
  }
  return [...byKey.values()];
}
async function itemPayload(env, row) {
  const e = entryFromRow(row);
  if (Array.isArray(e.faceBoxes)) e.faceBoxes = normalizeFaceBoxes(e.faceBoxes);
  if (row.preview_key) e.preview_url = await presign(env, "GET", row.preview_key, 3600);
  const isVideo = /^video\//.test(row.media_type || "") || /\.(mov|mp4|m4v|webm|3gp)$/i.test(row.filename || "");
  const originalKey = row.archive_key || row.staging_key || row.reject_key;
  if (originalKey) e.original_url = await presign(env, "GET", originalKey, 3600);
  return e;
}

/* Conditional edit merge (review Increment 2): client sends only
   changed fields + their base values. Non-overlapping edits from
   two devices both survive; same-field conflicts keep the server
   value and are reported, never silently overwritten. People are
   add/remove operations against the base, so a deliberate removal
   is not resurrected by union. */
function mergeItemEdit(prev, incoming, body) {
  const changes = body && body.changes;
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    return { entry: incoming, conflicts: [] };
  const base = (body.base && typeof body.base === "object") ? body.base : {};
  const entry = { ...prev };
  const conflicts = [];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const prevPeople = Array.isArray(prev.people) ? prev.people : [];
  const basePeople = Array.isArray(base.people) ? base.people : prevPeople;
  const incomingPeople = Array.isArray(incoming.people) ? incoming.people : prevPeople;
  const peopleChanged = Object.prototype.hasOwnProperty.call(changes, "people");
  const concurrentPeople = !same(prevPeople, basePeople);
  if (peopleChanged) {
    const incomingAuto = incoming.peopleSource === "auto";
    const existingManual = prev.peopleSource === "manual" || prev.peopleSource === "mixed";
    if (incomingAuto && existingManual && concurrentPeople) {
      conflicts.push("people");
    } else if (!concurrentPeople) {
      entry.people = incomingPeople.slice(0, 8);
    } else {
      const added = incomingPeople.filter(p => !basePeople.includes(p));
      const removed = basePeople.filter(p => !incomingPeople.includes(p));
      entry.people = [...new Set([...prevPeople.filter(p => !removed.includes(p)), ...added])].slice(0, 8);
    }
  }
  for (const field of Object.keys(changes)) {
    if (field === "people" || field === "hash" || field === "_version" ||
        field === "version" || field === "updated") continue;
    const value = changes[field];
    if (field === "peopleSource" || field === "autoPeople" ||
        field === "noPeople" || field === "who") {
      if (peopleChanged && conflicts.includes("people")) continue;
      /* Provenance follows an accepted people change (2 Jan video):
         the other phone's face check auto-tagged a person, but autoPeople/
         peopleSource/who conflict-lost to the server's empty copy,
         so the video skipped Review auto-tags and sat silently
         Ready — one phone saw the photo but not the video. */
      if (peopleChanged && field !== "peopleSource") {
        entry[field] = value; continue;
      }
      if (peopleChanged && !concurrentPeople && field === "peopleSource") {
        entry.peopleSource = incoming.peopleSource || ""; continue;
      }
      if (peopleChanged && concurrentPeople && field === "peopleSource") {
        entry.peopleSource = (prev.peopleSource === "manual" || incoming.peopleSource === "manual")
          ? "manual" : (incoming.peopleSource || prev.peopleSource || "");
        continue;
      }
    }
    if (same(prev[field], base[field]) || same(prev[field], value)) entry[field] = value;
    else if (field === "faceBoxes") {
      /* Detection boxes must never lose to an empty/stale server copy
         (1 Jan: added video detected 4 faces, self-conflict kept the
         server's [] and the item sat unchecked with nothing to
         resolve in Tag). Union by geometry+frame, manual/named
         labels supersede uncertain duplicates; dismissed boxes stay filtered client-side via
         dismissedFaces, which syncs as its own field. */
      entry.faceBoxes = normalizeFaceBoxes([
        ...(Array.isArray(prev.faceBoxes) ? prev.faceBoxes : []),
        ...(Array.isArray(value) ? value : [])]);
    }
    else if (field === "faceChecked" && value === true &&
        (Array.isArray(entry.faceBoxes) && entry.faceBoxes.length ||
         !(Array.isArray(prev.faceBoxes) && prev.faceBoxes.length)))
      entry.faceChecked = true; // checked-with-boxes beats stale false
    else conflicts.push(field);
  }
  if (peopleChanged && !conflicts.includes("people") &&
      !Object.prototype.hasOwnProperty.call(changes, "noPeople"))
    entry.noPeople = !!entry.noPeople && !(entry.people || []).length;
  return { entry, conflicts };
}
async function upsertItem(env, user, body, isCreate, trace) {
  let entry = body.entry || {};
  const hash = String(body.hash || entry.hash || "");
  if (!HASH_RE.test(hash)) return err("bad hash");
  // Never store descriptors, even if a client sends them.
  delete entry.desc; delete entry.descriptor; delete entry.descriptors;
  if (Array.isArray(entry.faceBoxes)) entry.faceBoxes = entry.faceBoxes.map(f => {
    const { desc, descriptor, ...rest } = f || {}; return rest;
  });
  const existing = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(hash).first();
  if (!existing && !isCreate) return err("item not found", 404); // edits never create rows
  if (isCreate && (!existing || (!existing.staging_key && !existing.archive_key))) {
    // Row creation requires a verified original in staging.
    const sk = String(body.staging_key || "");
    if (!sk || !KEY_RE.test(sk) || !sk.startsWith(`staging/${hash}/`))
      return err("staging_key required", 400);
    let found = "";
    for (let i = 0; i < 4 && found !== sk; i++) {
      found = await stagingKeyFor(env, hash);
      if (found !== sk) await new Promise(r => setTimeout(r, 400 * (i + 1)));
    }
    if (found !== sk) return err("original not in staging", 409);
  }
  if (existing && isCreate && (existing.staging_key || existing.archive_key)) {
    await event(env, hash, user.name, "also_added", {}, trace);
    return json({ ok: true, deduped: true, item: await itemPayload(env, existing) });
  }
  if (isCreate && !existing) {
    // Intentional re-add of a hard-deleted photo clears its tombstone.
    await ensureIndexes(env);
    await env.DB.prepare("DELETE FROM deleted_items WHERE hash=?").bind(hash).run().catch(()=>{});
  }
  let conflicts = [];
  if (existing && !isCreate) {
    let prev = {}; try { prev = JSON.parse(existing.entry_json || "{}"); } catch (e) {}
    if (body.changes && typeof body.changes === "object") {
      const merged = mergeItemEdit(prev, entry, body);
      entry = merged.entry; conflicts = merged.conflicts;
    } else if (body.version != null && Number(body.version) !== existing.version) {
      /* Legacy whole-entry edit from a stale base: refuse rather
         than overwrite fields it never saw. Client re-bases. */
      return json({ ok: false, error: "version conflict", conflicts: ["*"],
        item: await itemPayload(env, existing) }, 409, traceHeaders(trace));
    } else if (entry.peopleSource === "auto" &&
        (prev.peopleSource === "manual" || prev.peopleSource === "mixed")) {
      entry = { ...entry, people: prev.people || [],
        peopleSource: prev.peopleSource, autoPeople: prev.autoPeople || [] };
    }
    delete entry.desc; delete entry.descriptor; delete entry.descriptors;
    if (Array.isArray(entry.faceBoxes)) entry.faceBoxes = entry.faceBoxes.map(f => {
      const { desc, descriptor, ...rest } = f || {}; return rest;
    });
  }
  let people = Array.isArray(entry.people) ? entry.people.slice(0, 8) : [];
  entry.people = people;
  entry.updated = nowISO();
  const version = existing ? existing.version + 1 : 1;
  const stagingKey = body.staging_key || (existing && existing.staging_key) || "";
  const previewKey = body.preview_key || (existing && existing.preview_key) || "";
  if (stagingKey && (!KEY_RE.test(stagingKey) || !stagingKey.startsWith(`staging/${hash}/`)))
    return err("bad staging key");
  if (previewKey && previewKey !== `previews/${hash}.jpg`) return err("bad preview key");
  const cols = [String(entry.name || ""), String(entry.type || ""), entry.date || null,
    String(entry.dateSource || ""), Number(entry.size) || 0,
    entry.duration != null ? Number(entry.duration) : null,
    JSON.stringify(people), entry.fav ? 1 : 0, entry.del ? 1 : 0,
    String(entry.burstGroup || ""), entry.burstReviewed === true ? "reviewed" : entry.burstReviewed === false ? "unreviewed" : "",
    String(entry.notes || ""), Number(entry.keeper) || 0,
    JSON.stringify(entry.faceBoxes || [])];
  let write;
  if (existing) {
    /* Conditional write: version check is part of the UPDATE, so a
       race between our read/merge and this write cannot clobber. */
    write = await env.DB.prepare(`UPDATE items SET filename=?,media_type=?,captured_at=?,
        date_source=?,size_bytes=?,duration_s=?,people=?,favourite=?,delete_marked=?,
        burst_group=?,burst_status=?,caption=?,keeper_score=?,face_boxes=?,
        version=version+1,updated_by=?,updated_at=?,entry_json=?,staging_key=?,preview_key=?,
        change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items)
        WHERE hash=? AND version=?`)
      .bind(...cols, user.name, nowISO(), JSON.stringify(entry), stagingKey, previewKey,
        hash, existing.version).run();
    if (!write.meta || !write.meta.changes) {
      const fresh = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(hash).first();
      return json({ ok: false, error: "version conflict", conflicts: ["*"],
        item: fresh ? await itemPayload(env, fresh) : null }, 409, traceHeaders(trace));
    }
  } else {
    write = await env.DB.prepare(`INSERT INTO items (hash,filename,media_type,captured_at,date_source,size_bytes,duration_s,
        people,favourite,delete_marked,burst_group,burst_status,caption,keeper_score,face_boxes,status,version,
        updated_by,updated_at,entry_json,staging_key,preview_key,added_by,added_at,change_seq)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,
        (SELECT COALESCE(MAX(change_seq),0)+1 FROM items))
      ON CONFLICT(hash) DO NOTHING`)
      .bind(hash, ...cols, "staging", version, user.name, nowISO(),
        JSON.stringify(entry), stagingKey, previewKey, user.name, nowISO()).run();
    if (!write.meta || !write.meta.changes) {
      const fresh = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(hash).first();
      return json({ ok: true, deduped: true,
        item: fresh ? await itemPayload(env, fresh) : null });
    }
  }
  // item_people with provenance
  const source = entry.peopleSource === "auto" ? "auto" : "manual";
  for (const person of people) {
    await env.DB.prepare(`INSERT INTO item_people (hash,person,source,added_by,added_at) VALUES (?,?,?,?,?)
      ON CONFLICT(hash,person) DO UPDATE SET removed_by=NULL,removed_at=NULL,
        source=CASE WHEN item_people.source='manual' THEN 'manual' ELSE excluded.source END`)
      .bind(hash, person, source, user.name, nowISO()).run();
  }
  const removed = await env.DB.prepare(
    "SELECT person FROM item_people WHERE hash=? AND removed_at IS NULL").bind(hash).all();
  for (const r of removed.results || []) {
    if (!people.includes(r.person) && source === "manual") {
      await env.DB.prepare("UPDATE item_people SET removed_by=?,removed_at=? WHERE hash=? AND person=?")
        .bind(user.name, nowISO(), hash, r.person).run();
    }
  }
  await event(env, hash, user.name, isCreate ? "added" : "updated", { people }, trace);
  const row = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(hash).first();
  return json({ ok: true, deduped: false, conflicts, item: await itemPayload(env, row) });
}


/* ---------- Phase 2: promote / manifest / rejects ---------- */
function burstGroupReviewedMap(rows) {
  const groups = new Map();
  for (const r of rows || []) {
    let e = {}; try { e = JSON.parse(r.entry_json || "{}"); } catch (_) {}
    if (!e.burstGroup) continue;
    const prev = groups.has(e.burstGroup) ? groups.get(e.burstGroup) : true;
    groups.set(e.burstGroup, prev && e.burstReviewed === true);
  }
  return groups;
}
function promoteEligibility(row, groupReviewed) {
  let e = {}; try { e = JSON.parse(row.entry_json || "{}"); } catch (_) {}
  const people = Array.isArray(e.people) ? e.people : [];
  const autoPeople = (Array.isArray(e.autoPeople) ? e.autoPeople : []).filter(x => people.includes(x));
  const unreviewedAuto = autoPeople.length > 0 && ((e.peopleSource === "auto" && !e.autoReviewed) || e.reviewRequested);
  const uncertain = Array.isArray(e.faceBoxes) && e.faceBoxes.some(f =>
    f && (f.label === "too-close" || f.label === "unmatched")) && !e.faceChecked;
  /* Completion gate: never-checked faces must not archive on hand
     tags alone. noPeople is a human decision and settles it. */
  const uncheckedFaces = !e.faceChecked && !e.noPeople;
  /* Keeper is its own flag, never favourite (review Increment 1):
     explicit burstKeeper wins; legacy rows without the flag fall
     back to the old starred-keeper meaning. */
  const burstKeeper = e.burstKeeper === true ||
    (e.burstKeeper == null && !!e.fav);
  /* A burst reject exists only once the WHOLE group is reviewed —
     matching the client. One legacy item with burstReviewed=true
     among unreviewed mates made server ready=34 vs client 35. */
  const wholeGroupReviewed = groupReviewed != null ? groupReviewed
    : e.burstReviewed === true;
  const burstReject = !!(e.burstGroup && wholeGroupReviewed && !burstKeeper);
  const settled = people.length > 0 || !!e.noPeople;
  const reasons = [];
  if (row.status === "archived" && row.archive_key) reasons.push("already promoted");
  if (row.status === "rejected") reasons.push("in rejects");
  if (!row.staging_key && !row.archive_key) reasons.push("no staging original");
  if (!settled) reasons.push("needs people");
  if (unreviewedAuto) reasons.push("auto-tags not reviewed");
  if (e.reviewRequested && !autoPeople.length) reasons.push("sent back to review");
  if (uncertain) reasons.push("uncertain face to check");
  else if (uncheckedFaces) reasons.push("faces not checked yet");
  if (e.del || row.delete_marked) reasons.push("delete-marked");
  if (burstReject) reasons.push("burst reject");
  return { eligible: reasons.length === 0, reasons, unreviewedAuto, uncheckedFaces };
}
function archiveKeyFor(row) {
  const d = new Date(row.captured_at || row.added_at || Date.now());
  const yyyy = isNaN(d) ? "undated" : String(d.getUTCFullYear());
  const mm = isNaN(d) ? "00" : String(d.getUTCMonth() + 1).padStart(2, "0");
  const name = String(row.filename || (row.hash + ".jpg")).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
  return `archive/${yyyy}/${yyyy}-${mm}/${row.hash.slice(0, 12)}-${name}`;
}
async function promoteOne(env, user, row, trace) {
  if (row.status === "archived" && row.archive_key) {
    const head = await s3Head(env, row.archive_key);
    if (head.ok) return { hash: row.hash, ok: true, already: true, archive_key: row.archive_key,
      storage_class: head.headers.get("x-amz-storage-class") || "STANDARD" };
  }
  let groupReviewed = null;
  try {
    const e0 = JSON.parse(row.entry_json || "{}");
    if (e0.burstGroup) {
      const mates = (await env.DB.prepare(
        "SELECT entry_json FROM items WHERE burst_group=?")
        .bind(e0.burstGroup).all()).results || [];
      groupReviewed = mates.length > 1 &&
        burstGroupReviewedMap(mates).get(e0.burstGroup) === true;
    }
  } catch (_) {}
  const elig = promoteEligibility(row, groupReviewed);
  if (!elig.eligible) return { hash: row.hash, ok: false, reasons: elig.reasons };
  const dst = row.archive_key || archiveKeyFor(row);
  const existingHead = await s3Head(env, dst);
  /* Re-promote after Unpromote: archive original already in Glacier,
     flip status back only — no copy, no delete, idempotent. */
  if (!existingHead.ok && !row.staging_key)
    throw new Error("archive original missing — cannot re-promote");
  if (!existingHead.ok) await s3Copy(env, row.staging_key, dst, "GLACIER_IR");
  const head = await s3Head(env, dst);
  if (!head.ok) throw new Error("archive verify failed " + head.status);
  const storageClass = head.headers.get("x-amz-storage-class") || "";
  if (storageClass !== "GLACIER_IR") throw new Error("archive storage class " + (storageClass || "STANDARD"));
  const now = nowISO();
  await env.DB.prepare(`UPDATE items SET status='archived',archive_key=?,promoted_at=?,
      staging_key='',version=version+1,updated_by=?,updated_at=?,change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items) WHERE hash=?`)
    .bind(dst, now, user ? user.name : "manifest-cron", now, row.hash).run();
  if (row.staging_key) await s3Delete(env, row.staging_key).catch(() => {});
  await event(env, row.hash, user ? user.name : "system", "promoted", { archive_key: dst }, trace);
  return { hash: row.hash, ok: true, already: false, archive_key: dst, storage_class: storageClass };
}
/* Unpromote: hide from Library/Memories/Search, back to Sort.
   Archive original is kept untouched (Worker has no archive delete);
   re-Promote flips status back with no copy. */
async function unpromoteOne(env, user, row, trace) {
  if (row.status === "unpromoted" && row.archive_key)
    return { hash: row.hash, ok: true, already: true, archive_key: row.archive_key,
      item: await itemPayload(env, row) };
  if (row.status !== "archived" || !row.archive_key)
    return { hash: row.hash, ok: false, reasons: ["not promoted"] };
  const now = nowISO();
  await env.DB.prepare(`UPDATE items SET status='unpromoted',version=version+1,
      updated_by=?,updated_at=?,change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items) WHERE hash=?`)
    .bind(user.name, now, row.hash).run();
  await event(env, row.hash, user.name, "unpromoted", { archive_key: row.archive_key }, trace);
  const fresh = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(row.hash).first();
  return { hash: row.hash, ok: true, already: false, archive_key: row.archive_key,
    item: await itemPayload(env, fresh) };
}
async function buildManifest(env, actor, trace) {
  await ensureIndexes(env);
  const rows = (await env.DB.prepare("SELECT * FROM items ORDER BY captured_at,hash").all()).results || [];
  const items = rows.map(r => {
    let e = {}; try { e = JSON.parse(r.entry_json || "{}"); } catch (_) {}
    return { hash: r.hash, filename: r.filename || "", media_type: r.media_type || "",
      captured_at: r.captured_at || "", size_bytes: r.size_bytes || 0,
      people: Array.isArray(e.people) ? e.people : [], no_people: !!e.noPeople,
      favourite: !!r.favourite, delete_marked: !!r.delete_marked,
      caption: r.caption || "", status: r.status || "staging",
      staging_key: r.staging_key || "", archive_key: r.archive_key || "",
      preview_key: r.preview_key || "", reject_key: r.reject_key || "",
      promoted_at: r.promoted_at || "", rejected_at: r.rejected_at || "",
      added_by: r.added_by || "", version: r.version };
  });
  const generated = nowISO();
  const doc = { app: "ArkPile", generated_at: generated, count: items.length,
    promoted: items.filter(i => i.status === "archived").length, items };
  const cell = v => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const head = ["hash","filename","captured_at","people","status","archive_key","preview_key","size_bytes","favourite","caption"];
  const csv = [head.join(",")].concat(items.map(i => [i.hash, i.filename, i.captured_at,
    i.people.join("; "), i.status, i.archive_key, i.preview_key, i.size_bytes,
    i.favourite ? "yes" : "no", i.caption].map(cell).join(","))).join("\r\n") + "\r\n";
  await s3PutText(env, "manifest/catalog.json", JSON.stringify(doc, null, 2), "application/json");
  await s3PutText(env, "manifest/catalog.csv", csv, "text/csv");
  await event(env, "", actor || "system", "manifest_written", { count: items.length }, trace);
  return { ok: true, generated_at: generated, count: items.length, promoted: doc.promoted,
    keys: ["manifest/catalog.json", "manifest/catalog.csv"] };
}
async function moveToRejects(env, user, row, trace) {
  if (row.status === "rejected" && row.reject_key)
    return { hash: row.hash, ok: true, already: true, reject_key: row.reject_key, rejected_at: row.rejected_at };
  if (row.status === "archived" || (row.status === "unpromoted" && row.archive_key)) return { hash: row.hash, ok: false, reasons: ["already promoted — archive is never deleted"] };
  if (!row.staging_key) return { hash: row.hash, ok: false, reasons: ["no staging original"] };
  const name = String(row.filename || (row.hash + ".jpg")).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
  const dst = `rejects/${row.hash}/${name}`;
  const head = await s3Head(env, dst);
  if (!head.ok) await s3Copy(env, row.staging_key, dst, null);
  const now = nowISO();
  let e = {}; try { e = JSON.parse(row.entry_json || "{}"); } catch (_) {}
  e.del = true;
  await env.DB.prepare(`UPDATE items SET status='rejected',reject_key=?,rejected_at=?,
      staging_key='',delete_marked=1,entry_json=?,version=version+1,updated_by=?,updated_at=?,change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items) WHERE hash=?`)
    .bind(dst, now, JSON.stringify(e), user.name, now, row.hash).run();
  await s3Delete(env, row.staging_key).catch(() => {});
  await event(env, row.hash, user.name, "rejected", { reject_key: dst }, trace);
  return { hash: row.hash, ok: true, reject_key: dst, rejected_at: now,
    expires_at: new Date(Date.now() + 90 * 864e5).toISOString() };
}
async function rescueReject(env, user, row, trace) {
  if (row.status !== "rejected" || !row.reject_key)
    return { hash: row.hash, ok: false, reasons: ["not in rejects"] };
  const name = String(row.filename || (row.hash + ".jpg")).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
  const dst = `staging/${row.hash}/${name}`;
  const head = await s3Head(env, dst);
  if (!head.ok) await s3Copy(env, row.reject_key, dst, null);
  let e = {}; try { e = JSON.parse(row.entry_json || "{}"); } catch (_) {}
  e.del = false;
  const now = nowISO();
  await env.DB.prepare(`UPDATE items SET status='staging',staging_key=?,reject_key='',
      rejected_at=NULL,delete_marked=0,entry_json=?,version=version+1,updated_by=?,updated_at=?,change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items) WHERE hash=?`)
    .bind(dst, JSON.stringify(e), user.name, now, row.hash).run();
  await s3Delete(env, row.reject_key).catch(() => {});
  await event(env, row.hash, user.name, "rescued", {}, trace);
  return { hash: row.hash, ok: true, staging_key: dst };
}

/* Delete all Rejects: hard delete, staging-only keys. Only
   delete-marked rows are eligible; keys are deleted only under
   staging/, rejects/ and previews/ (IAM grants DeleteObject there and
   deliberately NOT on archive/). A promoted/unpromoted reject has no
   staging original left — its catalog row + preview are deleted and
   the Glacier archive original is KEPT untouched (event log records
   the archive key), so Delete all still empties the pile without
   ever deleting archive bytes. A tombstone row makes every other
   device purge its local catalog copy on next sync, so the pile
   converges instead of resurrecting from a stale catalog. */
async function s3ListKeys(env, prefix) {
  const r = await s3SignedFetch(env, "GET", "", {
    "list-type": "2", prefix, "max-keys": "1000" });
  if (!r.ok) throw new Error("s3 list " + prefix + " " + r.status);
  const xml = await r.text();
  return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m =>
    m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
}
async function hardDeleteReject(env, user, row, trace) {
  let e = {}; try { e = JSON.parse(row.entry_json || "{}"); } catch (_) {}
  if (!row.delete_marked && !e.del)
    return { hash: row.hash, ok: false, reasons: ["not delete-marked"] };
  if (row.status && !["staging", "rejected", "archived", "unpromoted"].includes(row.status))
    return { hash: row.hash, ok: false, reasons: ["status " + row.status] };
  const keys = new Set();
  for (const k of [row.staging_key, row.reject_key, row.preview_key,
      `previews/${row.hash}.jpg`]) if (k) keys.add(k);
  for (const prefix of [`staging/${row.hash}/`, `rejects/${row.hash}/`])
    for (const k of await s3ListKeys(env, prefix)) keys.add(k);
  for (const k of keys)
    if (!/^(staging|rejects|previews)\//.test(k) || !k.includes(row.hash))
      return { hash: row.hash, ok: false, reasons: ["refusing key outside staging/rejects/previews: " + k] };
  const deletedKeys = [];
  for (const k of keys) {
    const r = await s3Delete(env, k);
    if (!r.ok && r.status !== 404)
      return { hash: row.hash, ok: false, reasons: ["s3 delete " + k + " " + r.status], deleted_keys: deletedKeys };
    deletedKeys.push(k);
  }
  const now = nowISO();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM item_people WHERE hash=?").bind(row.hash),
    env.DB.prepare("DELETE FROM items WHERE hash=?").bind(row.hash),
    env.DB.prepare("INSERT INTO deleted_items (hash,deleted_at,deleted_by) VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET deleted_at=excluded.deleted_at,deleted_by=excluded.deleted_by")
      .bind(row.hash, now, user.name),
  ]);
  await event(env, row.hash, user.name, "hard_deleted",
    { keys: deletedKeys, archive_key_kept: row.archive_key || "" }, trace);
  return { hash: row.hash, ok: true, deleted_keys: deletedKeys,
    archive_kept: !!row.archive_key };
}

/* ---------- app serving ---------- */
async function serveApp(req, env, ctx) {
  const _t0 = Date.now();
  const cache = caches.default;
  const cacheKey = new Request("https://arkpile-app-cache/index-" + APP_FULL_VERSION);
  let html = null;
  const sourceBuildOk = h => !!h &&
    h.includes('name="arkpile-source-build" content="' + APP_BUILD + '"');
  const hit = await cache.match(cacheKey);
  if (hit) { const cached = await hit.text(); if (sourceBuildOk(cached)) html = cached; }
  if (!html) {
    /* Worker deploys before the Pages bundle push: caching the old
       index under the new version key poisoned v1.46.38 for 24h
       (chip said .38, manual-check hook absent, targets=0). Only
       cache source whose embedded build marker matches this Worker;
       mismatched source is served uncached until Pages catches up. */
    const r = await fetch(APP_SOURCE + "?v=" + APP_FULL_VERSION, { cf: { cacheTtl: 0, cacheEverything: false }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!r) return new Response("ArkPile is taking a while to load — check connection and reopen.", { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    if (!r.ok) return new Response("ArkPile app source unavailable", { status: 502 });
    html = await r.text();
    if (sourceBuildOk(html))
      ctx.waitUntil(cache.put(cacheKey, new Response(html, { headers: { "Cache-Control": "max-age=86400" } })));
  }
  const csp = [
    "default-src 'self'",
    "script-src 'self' data: 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' blob: data: https://${S3_HOST}`,
    `media-src 'self' blob: https://${S3_HOST}`,
    "font-src 'self' data:",
    `connect-src 'self' blob: data: https://${S3_HOST} https://andrewlimcj.github.io`,
    "worker-src 'self' blob:",
    "object-src 'none'", "base-uri 'none'", "form-action 'none'", "manifest-src 'self' data:",
  ].join("; ");
  /* Branded boot loading screen, cold boot only: shown from first
     paint with a minimum 2600ms visible display (900ms reduced-motion), every cold load + BFCache restore, no repeat suppression (Andrew 30 Dec: splash only, always see it) + fade-out, so boot feels
     calm instead of flickery (Andrew). Reset/hint appear only after
     a 4s stall. Reduced-motion gets a static version. */
  const BOOT_WATCHDOG = "<script>(function(){window.__arkpileBootAt=Date.now();window.__arkpileBootStage=window.__arkpileBootStage||'shell';"
    + "window.__arkpileSessionId=window.__arkpileSessionId||('s-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12));window.__arkpileCurrentActivity=window.__arkpileCurrentActivity||window.__arkpileSessionId;window.__arkpileBeaconSeq=0;"
    + "window.__arkpileActiveTestActivity=function(){if(/^test-/.test(window.__arkpileCurrentActivity||''))return window.__arkpileCurrentActivity;try{var sv=JSON.parse(localStorage.getItem('arkpile_test_activity')||'null');if(sv&&/^test-[A-Za-z0-9-]{7,63}$/.test(sv.aid||'')&&Date.now()-(sv.at||0)<7200000)return sv.aid;}catch(e){}return '';};"
    + "window.__arkpileNewActivity=function(kind){if(kind!=='test'){var t=window.__arkpileActiveTestActivity();if(t){window.__arkpileCurrentActivity=t;return t;}}var id=String(kind||'act').replace(/[^a-z0-9-]/gi,'').slice(0,16)+'-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12);window.__arkpileCurrentActivity=id;return id;};"
    + "window.__arkpileBeacon=function(stage,detail,force,activityId){try{fetch('/api/boot-diag',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json','X-ArkPile-Session':window.__arkpileSessionId,'X-ArkPile-Activity':activityId||window.__arkpileCurrentActivity||window.__arkpileSessionId},body:JSON.stringify({stage:String(stage||'').slice(0,40),detail:String(detail||'').slice(0,260),session_id:window.__arkpileSessionId,activity_id:activityId||window.__arkpileCurrentActivity||window.__arkpileSessionId,seq:++window.__arkpileBeaconSeq,elapsed_ms:Date.now()-window.__arkpileBootAt})}).catch(function(){})}catch(e){}};"
    + "window.__arkpileBeacon('shell',location.pathname);"
    + "requestAnimationFrame(function(){requestAnimationFrame(function(){window.__arkpilePainted=true;window.__arkpileBeacon('painted','stage='+(window.__arkpileBootStage||'?'))})});"
    + "var errN=0;function errBeacon(kind,msg,stack){if(errN++>4)return;window.__arkpileBeacon('error',kind+' stage='+(window.__arkpileBootStage||'?')+' '+String(msg||'').slice(0,90)+' '+String(stack||'').replace(/\s+/g,' ').slice(0,120));}"
    + "window.addEventListener('error',function(e){errBeacon('error',(e&&e.message)||'script error',e&&e.error&&e.error.stack)});"
    + "window.addEventListener('unhandledrejection',function(e){var r=e&&e.reason;errBeacon('rejection',(r&&r.message)||r,r&&r.stack)});"
    + "function uiReady(){if(!window.__arkpileUiReady||!window.__arkpilePainted)return false;var sk=false;try{sk=!!localStorage.getItem('arkpile_session_known')}catch(e){}if(sk&&!window.__arkpileSyncSettled&&Date.now()-window.__arkpileBootAt<6000)return false;return true;}"
    + "var STAGES={shell:'Opening your pile\\u2026',shared:'Opening your pile\\u2026',sync:'Loading shared pile\\u2026','merge-done':'Almost there\\u2026',render:'Almost there\\u2026','render-done':'Almost there\\u2026','post-sync':'Almost there\\u2026'};"
    + "var shown=false,shownAt=0,MIN_MS=(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)?900:2600;"
    + "try{if(localStorage.getItem('arkpile_session_known'))document.documentElement.classList.add('arkpile-shared-known')}catch(e){}"
    + "function showLoading(){if(shown)return;shown=true;shownAt=Date.now();var old=document.getElementById('arkpile-boot-watchdog');if(old)old.remove();var os=document.getElementById('arkpile-boot-style');if(os)os.remove();"
    + "window.__arkpileBeacon('watchdog-shown','stage='+(window.__arkpileBootStage||'?')+' after='+Math.round(Date.now()-window.__arkpileBootAt));"
    + "var st=document.createElement('style');st.id='arkpile-boot-style';st.textContent="
    + "'#arkpile-boot-watchdog{position:fixed;inset:0;z-index:2147483647;background:#f7f2e7;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;font-family:\"Public Sans\",system-ui,sans-serif;color:#3d3627;opacity:1;transition:opacity .45s ease}'"
    + "+'#arkpile-boot-watchdog.on{opacity:1}'"
    + "+'#arkpile-boot-watchdog .mark{animation:arkSettlesMark 2.4s cubic-bezier(.34,1.2,.4,1) both;transform-origin:50% 70%}'"
    + "+'@keyframes arkBob{0%,100%{transform:translateY(0) rotate(-.6deg)}50%{transform:translateY(-5px) rotate(.6deg)}}'"
    + "+'#arkpile-boot-watchdog .waves{animation:arkSettlesWave 2.4s ease-in-out both;transform-box:fill-box;transform-origin:center}'"
    + "+'@keyframes arkSettlesMark{0%,18%{transform:translateY(-3px) rotate(-4deg)}38%{transform:translateY(1px) rotate(2.6deg)}58%{transform:translateY(-1px) rotate(-1.2deg)}78%{transform:translateY(0) rotate(.4deg)}100%{transform:translateY(0) rotate(0)}}'"
    + "+'@keyframes arkSettlesWave{0%,20%{transform:translateY(-9px) scaleX(.85);opacity:.95}55%{transform:translateY(-4px) scaleX(.95)}82%,100%{transform:translateY(0) scaleX(1)}}'"
    + "+'#arkpile-boot-watchdog .bar1{animation:arkSettlesBar1 2.4s cubic-bezier(.34,1.3,.4,1) both;transform-box:fill-box;transform-origin:center}'"
    + "+'@keyframes arkSettlesBar1{0%,22%{transform:translate(-5px,-3px) rotate(-10deg)}62%{transform:translate(1px,1px) rotate(2deg)}100%{transform:translate(0,0) rotate(0)}}'"
    + "+'#arkpile-boot-watchdog .bar2{animation:arkSettlesBar2 2.4s cubic-bezier(.34,1.3,.4,1) both;transform-box:fill-box;transform-origin:center}'"
    + "+'@keyframes arkSettlesBar2{0%,22%{transform:translate(6px,3px) rotate(9deg)}62%{transform:translate(-1px,-1px) rotate(-2deg)}100%{transform:translate(0,0) rotate(0)}}'"
    + "+'#arkpile-boot-watchdog .w-ark{display:inline-block;animation:arkSettlesArk 2.4s cubic-bezier(.3,1.1,.4,1) both}'"
    + "+'@keyframes arkSettlesArk{0%,30%{transform:translateX(-8px)}78%,100%{transform:translateX(0)}}'"
    + "+'#arkpile-boot-watchdog .word em{display:inline-block;animation:arkSettlesPile 2.4s cubic-bezier(.3,1.1,.4,1) both}'"
    + "+'@keyframes arkSettlesPile{0%,30%{transform:translateX(9px)}78%,100%{transform:translateX(0)}}'"
    + "+'#arkpile-boot-watchdog .tag{animation:arkSettlesTag 2.4s ease both}'"
    + "+'@keyframes arkSettlesTag{0%,62%{opacity:0;transform:translateY(4px)}88%,100%{opacity:1;transform:translateY(0)}}'"
    + "+'@keyframes arkWave{from{transform:translateX(-3px)}to{transform:translateX(3px)}}'"
    + "+'#arkpile-boot-watchdog .word{font-family:Newsreader,Georgia,serif;font-size:34px;font-weight:600;letter-spacing:.2px;line-height:1}'"
    + "+'#arkpile-boot-watchdog .word em{font-style:normal;color:#c96f4a}'"
    + "+'#arkpile-boot-watchdog .tag{font-family:Newsreader,Georgia,serif;font-style:italic;font-size:15px;color:#8a7c5f;margin-top:-4px}'"
    + "+'#arkpile-boot-watchdog .bar{width:184px;height:5px;border-radius:999px;background:#e9dec6;overflow:hidden;margin-top:14px}'"
    + "+'#arkpile-boot-watchdog .bar i{display:block;height:100%;width:42%;border-radius:999px;background:linear-gradient(90deg,#3e7c59,#d9a441,#3e7c59);animation:arkShimmer 1.4s ease-in-out infinite alternate}'"
    + "+'@keyframes arkShimmer{0%{transform:translateX(-15%)}100%{transform:translateX(155%)}}'"
    + "+'#arkpile-boot-watchdog .stage{font-size:14.5px;font-weight:600;color:#6b6250}'"
    + "+'#arkpile-boot-watchdog .hint{font-size:13px;color:#8a7c5f;max-width:300px;line-height:1.45;opacity:0;transition:opacity .4s ease}'"
    + "+'#arkpile-boot-watchdog.stalled .hint{opacity:1}'"
    + "+'.arkpile-shared-known .mock-pill{visibility:hidden}'"
    + "+'#arkpile-boot-watchdog button{border:1px solid #d8c9a3;border-radius:999px;background:#fffdf6;color:#3e7c59;font:700 14px \"Public Sans\",system-ui,sans-serif;padding:11px 22px;margin-top:8px;cursor:pointer;opacity:0;pointer-events:none;transition:opacity .4s ease}'"
    + "+'#arkpile-boot-watchdog.stalled button{opacity:1;pointer-events:auto}'"
    + "+'@media (prefers-reduced-motion:reduce){#arkpile-boot-watchdog{transition:none}#arkpile-boot-watchdog .mark,#arkpile-boot-watchdog .waves,#arkpile-boot-watchdog .bar1,#arkpile-boot-watchdog .bar2,#arkpile-boot-watchdog .w-ark,#arkpile-boot-watchdog .word em,#arkpile-boot-watchdog .tag,#arkpile-boot-watchdog .bar i{animation:none}}';"
    + "document.head.appendChild(st);"
    + "var d=document.createElement('div');d.id='arkpile-boot-watchdog';d.setAttribute('role','status');d.setAttribute('aria-live','polite');"
    + "d.innerHTML='<svg class=\"mark\" width=\"92\" height=\"92\" viewBox=\"0 0 48 48\" aria-hidden=\"true\">'"
    + "+'<path d=\"M24 6 38 18H10Z\" fill=\"#c96f4a\"/>'"
    + "+'<circle cx=\"24\" cy=\"15.4\" r=\"2\" fill=\"#f7f2e7\"/>'"
    + "+'<rect class=\"bar1\" x=\"14.5\" y=\"19.5\" width=\"19\" height=\"4\" rx=\"1.8\" fill=\"#3e7c59\"/>'"
    + "+'<rect class=\"bar2\" x=\"12.5\" y=\"24.5\" width=\"23\" height=\"4.4\" rx=\"2\" fill=\"#d9a441\"/>'"
    + "+'<path d=\"M9 29.5h30l-3.6 5H12.6Z\" fill=\"#a85b38\"/>'"
    + "+'<g class=\"waves\" fill=\"none\" stroke=\"#2f6f6a\" stroke-width=\"2\" stroke-linecap=\"round\">'"
    + "+'<path d=\"M6 39.5q4.5-3 9 0t9 0 9 0 9 0\"/><path d=\"M10 44q4.5-3 9 0t9 0 9 0\" opacity=\".55\"/></g></svg>'"
    + "+'<div class=\"word\"><span class=\"w-ark\">Ark</span><em>Pile</em></div>'"
    + "+'<div class=\"tag\">Preserving what matters</div>'"
    + "+'<div class=\"bar\"><i></i></div>'"
    + "+'<div class=\"stage\" id=\"arkpile-boot-stage\">Opening your pile\\u2026</div>'"
    + "+'<div class=\"hint\">Taking a while \\u2014 your photos are safe.</div>'"
    + "+'<button id=\"arkpile-boot-reset\">Reset app cache &amp; reload</button>';"
    + "(document.body||document.documentElement).appendChild(d);"
    + "d.classList.add('on');"
    + "document.getElementById('arkpile-boot-reset').onclick=function(){var done=function(){location.replace('/?r='+Date.now())};var jobs=[];try{if(window.caches)jobs.push(caches.keys().then(function(ks){return Promise.all(ks.map(function(k){return caches.delete(k)}))}))}catch(e){}try{if(navigator.serviceWorker)jobs.push(navigator.serviceWorker.getRegistrations().then(function(rs){return Promise.all(rs.map(function(r){return r.unregister()}))}))}catch(e){}Promise.all(jobs).then(done,done);setTimeout(done,3000);};}"
    + "showLoading();"
    + "window.addEventListener('pageshow',function(e){if(e.persisted){shown=false;window.__arkpileBootAt=Date.now();window.__arkpileBeacon('watchdog-bfcache-restore','');showLoading();startIv();}});"
    + "var iv=null;function startIv(){if(iv)return;iv=setInterval(function(){"
    + "if(uiReady()&&Date.now()-shownAt>=MIN_MS){clearInterval(iv);iv=null;window.__arkpileBeacon('watchdog-hidden','shownMs='+(Date.now()-shownAt));var o=document.getElementById('arkpile-boot-watchdog');"
    + "if(o){o.classList.remove('on');setTimeout(function(){o.remove();var st=document.getElementById('arkpile-boot-style');if(st)st.remove();},480);}return;}"
    + "var el=document.getElementById('arkpile-boot-stage');"
    + "if(el){var t=STAGES[window.__arkpileBootStage]||'Opening your pile\\u2026';if(el.textContent!==t)el.textContent=t;}"
    + "if(Date.now()-window.__arkpileBootAt>=4000){var o2=document.getElementById('arkpile-boot-watchdog');if(o2&&!o2.classList.contains('stalled')){o2.classList.add('stalled');window.__arkpileBeacon('watchdog-stalled','stage='+(window.__arkpileBootStage||'?'));}}"
    + "},250);}startIv();})();</" + "script>";
  html = html
    .replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
      `<meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('const FACE_MODEL_URL="assets/face-model";', `const FACE_MODEL_URL="${MODEL_BASE}";`)
    .replace('const FACE_LIB_URL="assets/face/face-api.js";', 'const FACE_LIB_URL="/assets/face/face-api.js";')
    .replace(/<link rel="manifest" href="[^"]*">/, '<link rel="manifest" href="/manifest.webmanifest">')
    .replace(/<link rel="apple-touch-icon" href="[^"]*">/, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">')
    .replace("<head>", `<head><meta name="arkpile-version" content="${APP_VERSION}"><meta name="arkpile-build" content="${APP_BUILD}"><script>window.__arkpileVersion="${APP_VERSION}";window.__arkpileVersionLabel="${APP_VERSION_LABEL}";window.__arkpileBuild="${APP_BUILD}";</` + "script>" + BOOT_WATCHDOG)
    .replace("</body>", '<script src="/shared.js?v=' + APP_FULL_VERSION + '"></script></body>');
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Server-Timing": "app;dur=" + (Date.now() - _t0), "X-ArkPile-Version": APP_VERSION, "X-ArkPile-Build": APP_BUILD } });
}

/* Cheap idle-poll change token: indexed MAX(change_seq) plus small
   table fingerprints (people/memories/refs/tombstones). Unchanged
   token = client skips bootstrap/page-total/preview-missing scans. */
async function syncToken(env) {
  await ensureIndexes(env);
  const [items, memories, deletedMemories, people, refs, deletedItems] =
    await Promise.all([
      env.DB.prepare("SELECT COALESCE(MAX(change_seq),0) AS mx FROM items").first(),
      env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(version),0) AS v, COALESCE(MAX(updated),'') AS u FROM memories").first().catch(() => ({ n: 0, v: 0, u: "" })),
      env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(deleted_at),'') AS u FROM deleted_memories").first().catch(() => ({ n: 0, u: "" })),
      env.DB.prepare("SELECT name,birthdate,sort_order FROM people ORDER BY sort_order").all().catch(() => ({ results: [] })),
      env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS live, COALESCE(MAX(created_at),'') AS u, COALESCE(MAX(deleted_at),'') AS d FROM face_refs").first().catch(() => ({ n: 0, live: 0, u: "", d: "" })),
      env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(deleted_at),'') AS u FROM deleted_items").first().catch(() => ({ n: 0, u: "" })),
    ]);
  const peopleSig = (people.results || [])
    .map(p => p.name + "|" + (p.birthdate || "") + "|" + p.sort_order).join(";");
  return ["seq:" + (items ? items.mx : 0),
    "mem:" + memories.n + "/" + memories.v + "/" + memories.u,
    "dmem:" + deletedMemories.n + "/" + deletedMemories.u,
    "people:" + peopleSig,
    "refs:" + refs.n + "/" + refs.live + "/" + refs.u + "/" + refs.d,
    "del:" + deletedItems.n + "/" + deletedItems.u].join("~");
}

/* ---------- router ---------- */
export default {
  async scheduled(event, env, ctx) {
    const trace = { session: newTraceId("cron"), activity: newTraceId("nightly") };
    ctx.waitUntil((async () => {
      await buildManifest(env, "nightly-cron", trace).catch(() => {});
      const pruned = await pruneDiag(env).catch(() => ({}));
      await logTrace(env, null, { trace, stage: "diag-prune", kind: "diag",
        source: "server", auth: "cron",
        detail: "pruned " + JSON.stringify(pruned) });
    })());
  },
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    const path = u.pathname;
    let trace = traceFrom(req, {});
    const slog = (stage, detail, o) => logTrace(env, req,
      { trace, stage, detail, kind: "server", source: "server", ...(o || {}) });
    try {
      if (path === "/" || path === "/index.html") return serveApp(req, env, ctx);
      if (path === "/manifest.webmanifest") return new Response(JSON.stringify(MANIFEST),
        { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" } });
      if (path === "/icon-192.png") return pngResponse(ICON_192_B64);
      if (path === "/icon-512.png") return pngResponse(ICON_512_B64);
      if (path === "/apple-touch-icon.png") return pngResponse(APPLE_ICON_B64);
      if (path === "/assets/face/face-api.js") {
        const r = await fetch("https://andrewlimcj.github.io/arkpile/assets/face/face-api.js",
          { cf: { cacheTtl: 86400, cacheEverything: true } });
        if (!r.ok) return err("face library unavailable", 502);
        return new Response(r.body, { headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400" } });
      }
      if (path === "/assets/heic/libheif-bundle.js") {
        const r = await fetch("https://andrewlimcj.github.io/arkpile/assets/heic/libheif-bundle.js",
          { cf: { cacheTtl: 86400, cacheEverything: true } });
        if (!r.ok) return err("heic decoder unavailable", 502);
        return new Response(r.body, { headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400" } });
      }
      if (path === "/sw.js") return new Response(SW_JS,
        { headers: { "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store", "Service-Worker-Allowed": "/" } });
      if (path === "/shared.js") return new Response(SHARED_JS,
        { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" } });
      if (path === "/health") {
        const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%'").first();
        const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
        const promoted = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE status='archived' AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%'").first().catch(() => ({ n: 0 }));
        return json({ ok: true, service: "arkpile-api", phase: 2, items: r.n, promoted: promoted.n, users: users.n,
          aws_secrets_set: !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY), version: APP_VERSION,
          version_label: APP_VERSION_LABEL, build: APP_BUILD, full_version: APP_FULL_VERSION });
      }
      if (!path.startsWith("/api/")) return err("not found", 404);

      const origin = u.origin, rpId = u.hostname;
      const isUpload = /^\/api\/upload\/[a-f0-9]{64}$/.test(path) && req.method === "PUT";
      const body = !isUpload && (req.method === "POST" || req.method === "PUT")
        ? await req.json().catch(() => ({})) : {};
      trace = traceFrom(req, body);

      /* ----- auth: register (invite or signed-in add-device) ----- */
      if (path === "/api/auth/register/options" && req.method === "POST") {
        const user = await sessionUser(env, req);
        let invite = null, name = "", existingUserId = null, isAdmin = 0;
        if (user) { name = user.name; existingUserId = user.id; }
        else {
          const codeHash = await sha256hex(String(body.invite || "").trim().toUpperCase());
          invite = await env.DB.prepare("SELECT * FROM invites WHERE code_hash=?").bind(codeHash).first();
          if (!invite || invite.used_at || new Date(invite.expires_at) < new Date()) {
            await slog("auth-register-fail", "invite invalid/used/expired", { status: 401, auth: "auth" });
            return err("invite code not valid", 401);
          }
          name = invite.name; existingUserId = invite.existing_user_id; isAdmin = invite.is_admin;
          invite._hash = codeHash;
        }
        const challenge = rand(32), cid = rand(16);
        const userId = existingUserId || ("u-" + rand(12));
        await env.DB.prepare("INSERT INTO challenges (id,kind,user_id,invite_hash,challenge,expires_at) VALUES (?,?,?,?,?,?)")
          .bind(cid, "register", userId, invite ? invite._hash : "", challenge,
            new Date(Date.now() + 5 * 60e3).toISOString()).run();
        const existing = await env.DB.prepare("SELECT id FROM credentials WHERE user_id=?").bind(userId).all();
        await slog("auth-register-options", "addDevice=" + !!user, { auth: "auth" });
        return json({
          challenge_id: cid, name,
          options: {
            challenge, rp: { id: rpId, name: "ArkPile" },
            user: { id: b64url(enc.encode(userId)), name, displayName: name },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
            authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
            attestation: "none", timeout: 120000,
            excludeCredentials: (existing.results || []).map(c => ({ type: "public-key", id: c.id })),
          },
          _is_admin: isAdmin,
        });
      }
      if (path === "/api/auth/register/verify" && req.method === "POST") {
        const ch = await env.DB.prepare("SELECT * FROM challenges WHERE id=? AND kind='register'")
          .bind(String(body.challenge_id || "")).first();
        if (!ch || new Date(ch.expires_at) < new Date()) return err("challenge expired", 401);
        await env.DB.prepare("DELETE FROM challenges WHERE id=?").bind(ch.id).run();
        const clientDataJSON = unb64url(body.clientDataJSON);
        await checkClientData(clientDataJSON, "webauthn.create", ch.challenge, origin);
        const att = cborDecode(unb64url(body.attestationObject)).value;
        const authData = att.get("authData");
        const parsed = parseAuthData(authData);
        const rpHash = await sha256(rpId);
        if (hex(parsed.rpIdHash) !== hex(rpHash)) return err("rp mismatch", 401);
        if (!(parsed.flags & 0x01)) return err("user presence missing", 401);
        const credId = b64url(parsed.credId);
        const jwk = coseToJwk(parsed.coseKey);
        let user = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(ch.user_id).first();
        if (!user) {
          let name = "Member", isAdmin = 0;
          if (ch.invite_hash) {
            const invite = await env.DB.prepare("SELECT * FROM invites WHERE code_hash=?").bind(ch.invite_hash).first();
            if (!invite || invite.used_at) return err("invite already used", 401);
            name = invite.name; isAdmin = invite.is_admin;
          } else return err("no invite", 401);
          await env.DB.prepare("INSERT INTO users (id,name,is_admin,created_at) VALUES (?,?,?,?)")
            .bind(ch.user_id, name, isAdmin, nowISO()).run();
          user = { id: ch.user_id, name, is_admin: isAdmin };
        }
        await env.DB.prepare(`INSERT INTO credentials (id,user_id,public_key,counter,transports,created_at)
          VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
          .bind(credId, user.id, JSON.stringify(jwk), parsed.counter,
            JSON.stringify(body.transports || []), nowISO()).run();
        if (ch.invite_hash)
          await env.DB.prepare("UPDATE invites SET used_by=?,used_at=? WHERE code_hash=?")
            .bind(user.id, nowISO(), ch.invite_hash).run();
        await event(env, "", user.name, "passkey_registered", {}, trace);
        await slog("auth-register-done", "user=u-" + String(user.id).slice(0, 8), { auth: "auth" });
        const cookie = await createSession(env, user.id, "passkey");
        return json({ ok: true, user: { id: user.id, name: user.name, is_admin: !!user.is_admin } },
          200, { "Set-Cookie": cookie });
      }
      /* ----- auth: login ----- */
      if (path === "/api/auth/login/options" && req.method === "POST") {
        const challenge = rand(32), cid = rand(16);
        await env.DB.prepare("INSERT INTO challenges (id,kind,user_id,invite_hash,challenge,expires_at) VALUES (?,?,?,?,?,?)")
          .bind(cid, "login", "", "", challenge, new Date(Date.now() + 5 * 60e3).toISOString()).run();
        return json({ challenge_id: cid, options: {
          challenge, rpId, timeout: 120000, userVerification: "preferred", allowCredentials: [],
        }});
      }
      if (path === "/api/auth/login/verify" && req.method === "POST") {
        const ch = await env.DB.prepare("SELECT * FROM challenges WHERE id=? AND kind='login'")
          .bind(String(body.challenge_id || "")).first();
        if (!ch || new Date(ch.expires_at) < new Date()) return err("challenge expired", 401);
        await env.DB.prepare("DELETE FROM challenges WHERE id=?").bind(ch.id).run();
        const cred = await env.DB.prepare(
          "SELECT c.*, u.name, u.is_admin FROM credentials c JOIN users u ON u.id=c.user_id WHERE c.id=?")
          .bind(String(body.id || "")).first();
        if (!cred) { await slog("auth-login-fail", "unknown passkey", { status: 401, auth: "auth" });
          return err("unknown passkey", 401); }
        const clientDataJSON = unb64url(body.clientDataJSON);
        await checkClientData(clientDataJSON, "webauthn.get", ch.challenge, origin);
        const authData = unb64url(body.authenticatorData);
        const parsed = parseAuthData(authData);
        const rpHash = await sha256(rpId);
        if (hex(parsed.rpIdHash) !== hex(rpHash)) return err("rp mismatch", 401);
        if (!(parsed.flags & 0x01)) return err("user presence missing", 401);
        const ok = await verifyAssertion(JSON.parse(cred.public_key), authData, clientDataJSON,
          unb64url(body.signature));
        if (!ok) { await slog("auth-login-fail", "signature invalid", { status: 401, auth: "auth" });
          return err("signature invalid", 401); }
        if (parsed.counter > 0 && cred.counter > 0 && parsed.counter <= cred.counter)
          return err("counter replay", 401);
        await env.DB.prepare("UPDATE credentials SET counter=?,last_used_at=? WHERE id=?")
          .bind(parsed.counter, nowISO(), cred.id).run();
        const cookie = await createSession(env, cred.user_id, "passkey");
        await slog("auth-login-done", "user=u-" + String(cred.user_id).slice(0, 8), { auth: "auth" });
        return json({ ok: true, user: { id: cred.user_id, name: cred.name, is_admin: !!cred.is_admin },
            trace: { session_id: trace.session, activity_id: trace.activity } },
          200, { "Set-Cookie": cookie, ...traceHeaders(trace) });
      }
      if (path === "/api/auth/logout" && req.method === "POST") {
        const cookie = req.headers.get("Cookie") || "";
        const m = cookie.match(/(?:^|;\s*)arkpile_session=([^;]+)/);
        if (m) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?")
          .bind(await sha256hex(m[1])).run();
        await slog("auth-logout", "", { auth: "auth" });
        return json({ ok: true }, 200,
          { "Set-Cookie": "arkpile_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
      }
      /* ----- invites (admin session or bootstrap test token) ----- */
      if (path === "/api/admin/invites" && req.method === "POST") {
        const user = await sessionUser(env, req);
        const testOk = env.TEST_TOKEN && req.headers.get("x-arkpile-test") === env.TEST_TOKEN;
        if (!testOk && !(user && user.is_admin)) return err("unauthorized", 401);
        const name = String(body.name || "").trim().slice(0, 40);
        if (!name) return err("name required");
        let existingUserId = body.existing_user_id || null;
        if (!existingUserId && body.for_existing_name) {
          const u2 = await env.DB.prepare("SELECT id FROM users WHERE name=?").bind(name).first();
          if (u2) existingUserId = u2.id;
        }
        const code = (rand(9).replace(/[^A-Za-z0-9]/g, "X").toUpperCase().slice(0, 12));
        const pretty = code.slice(0, 4) + "-" + code.slice(4, 8) + "-" + code.slice(8, 12);
        await env.DB.prepare(`INSERT INTO invites (code_hash,name,is_admin,existing_user_id,expires_at,created_at)
          VALUES (?,?,?,?,?,?)`)
          .bind(await sha256hex(pretty), name, body.is_admin ? 1 : 0, existingUserId,
            new Date(Date.now() + 7 * 864e5).toISOString(), nowISO()).run();
        return json({ ok: true, invite: pretty, name, expires_days: 7 });
      }

      /* ----- upload: signed token (Background Fetch may not send
         the session cookie) or session ----- */
      const uploadMatch = path.match(/^\/api\/upload\/([a-f0-9]{64})$/);
      if (uploadMatch && req.method === "PUT") {
        const name = String(u.searchParams.get("name") || (uploadMatch[1] + ".jpg"))
          .replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
        if (await validUploadToken(env, uploadMatch[1], name, u.searchParams.get("t")))
          return proxyUpload(env, req, uploadMatch[1], u, "token", trace);
        const su = await sessionUser(env, req);
        if (su) return proxyUpload(env, req, uploadMatch[1], u, "session", trace);
        await logUpload(env, req, uploadMatch[1], 401, "unauthorized",
          req.headers.get("Cookie") ? "cookie-invalid" : "no-cookie", trace);
        return err("unauthorized", 401);
      }
      if ((path === "/api/admin/upload-log" || path === "/api/admin/timeline" ||
          path === "/api/admin/timeline/recent-test") &&
          req.method === "GET" &&
          env.TEST_TOKEN && req.headers.get("x-arkpile-test") === env.TEST_TOKEN) {
        return json(await adminTimeline(env, u), 200, traceHeaders(trace));
      }
      if (path === "/api/admin/diag/prune" && req.method === "POST" &&
          env.TEST_TOKEN && req.headers.get("x-arkpile-test") === env.TEST_TOKEN) {
        return json({ ok: true, pruned: await pruneDiag(env) }, 200, traceHeaders(trace));
      }
      if (path === "/api/boot-diag" && req.method === "POST") {
        const stage = String(body.stage || "").replace(/[^a-z0-9-]/gi, "").slice(0, 40);
        if (!BOOT_STAGE_RE.test(stage))
          return json({ ok: true, dropped: "stage" }, 200, traceHeaders(trace));
        if (/^(painted|shell|sync-done|heartbeat)$/.test(stage) &&
            !/^test-/.test(trace.activity))
          return json({ ok: true, dropped: "routine" }, 200, traceHeaders(trace));
        if (!(await diagRateOk(req, "boot", 120)))
          return json({ ok: true, dropped: "rate" }, 429, traceHeaders(trace));
        await logTrace(env, req, { trace, stage: "boot-" + stage, kind: "diag",
          source: "client", auth: "diag:boot",
          detail: "boot-" + stage + ": " + String(body.detail || "").slice(0, 200) +
            " seq=" + (Number(body.seq) || 0) +
            " elapsedMs=" + (Number(body.elapsed_ms) || 0) +
            " v=" + APP_VERSION + " build=" + APP_BUILD });
        return json({ ok: true, trace: { session_id: trace.session,
          activity_id: trace.activity } }, 200, traceHeaders(trace));
      }
      /* ----- everything below needs a session ----- */
      const user = await sessionUser(env, req);
      if (!user) {
        await slog("auth-unauthorized", req.method + " " + path, { status: 401, auth: "auth" });
        return err("unauthorized", 401);
      }

      if (path === "/api/me") return json({ user });
      if (path === "/api/sync-token" && req.method === "GET")
        return json({ token: await syncToken(env) });
      if (path === "/api/diag" && req.method === "POST") {
        // Client diagnostic beacon under session+activity ids, so a
        // hang is visible in the same timeline as server actions.
        const stage = String(body.stage || "").replace(/[^a-z0-9-]/gi, "").slice(0, 48);
        if (!stage && !Array.isArray(body.batch)) return json({ ok: true, dropped: "stage" }, 200, traceHeaders(trace));
        if (!(await diagRateOk(req, "diag-" + user.id, 600)))
          return json({ ok: true, dropped: "rate" }, 429, traceHeaders(trace));
        if (Array.isArray(body.batch)) {
          const rows = body.batch.slice(0, 50).filter(b => b && b.stage);
          await ensureTraceSchema(env);
          await env.DB.batch(rows.map(b => env.DB.prepare(
            `INSERT INTO upload_log (ts,hash_prefix,status,reason,content_type,content_length,auth,kind,session_id,activity_id,stage,source)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(nowISO(), "", 0,
            redactDetail(String(b.stage).slice(0, 48) + ": " +
              String(b.detail || "").slice(0, 200) +
              (b.n > 1 ? " x" + b.n : "") + " seq=" + (Number(b.seq) || 0) +
              " elapsedMs=" + (Number(b.elapsed_ms) || 0) +
              " hidden=" + !!b.hidden + " v=" + APP_VERSION),
            "", 0, "diag:u-" + String(user.id).slice(0, 8), "diag",
            trace.session, String(b.activity_id || trace.activity).slice(0, 80),
            String(b.stage).replace(/[^a-z0-9-]/gi, "").slice(0, 48),
            "client"))).catch(() => {});
          return json({ ok: true, logged: rows.length }, 200, traceHeaders(trace));
        }
        await logTrace(env, req, { trace, stage, kind: "diag", source: "client",
          hash: /^[a-f0-9]{64}$/.test(String(body.hash || "")) ? body.hash : "",
          auth: "diag:u-" + String(user.id).slice(0, 8),
          detail: stage + ": " + String(body.detail || "").slice(0, 200) +
            " seq=" + (Number(body.seq) || 0) +
            " elapsedMs=" + (Number(body.elapsed_ms) || 0) +
            " hidden=" + !!body.hidden + " vis=" + String(body.vis || "").slice(0, 12) +
            " v=" + APP_VERSION + " build=" + APP_BUILD });
        return json({ ok: true, trace: { session_id: trace.session,
          activity_id: trace.activity } }, 200, traceHeaders(trace));
      }
      if (path === "/api/upload-token" && req.method === "POST") {
        const hash = String(body.hash || "").toLowerCase(), name = String(body.name || "file")
          .replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "file";
        if (!/^[a-f0-9]{64}$/.test(hash)) return err("bad token request: hash");
        const exp = Date.now() + 24 * 3600e3;
        return json({ token: await uploadToken(env, hash, name, exp), expires_at: exp });
      }
      if (path === "/api/upload-token/batch" && req.method === "POST") {
        // Per-item results: one bad hash must never kill a whole batch.
        const reqs = (Array.isArray(body.requests) ? body.requests : []).slice(0, 300);
        const exp = Date.now() + 24 * 3600e3;
        const tokens = await Promise.all(reqs.map(async r => {
          const hash = String((r && r.hash) || "").toLowerCase();
          const name = String((r && r.name) || "file")
            .replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "file";
          if (!/^[a-f0-9]{64}$/.test(hash)) return { hash, error: "bad hash" };
          return { hash, name, token: await uploadToken(env, hash, name, exp) };
        }));
        return json({ tokens, expires_at: exp });
      }
      if ((path === "/api/admin/upload-log" || path === "/api/admin/timeline" ||
          path === "/api/admin/timeline/recent-test") &&
          req.method === "GET") {
        if (!user.is_admin) return err("unauthorized", 401);
        return json(await adminTimeline(env, u), 200, traceHeaders(trace));
      }
      if (path === "/api/admin/diag/prune" && req.method === "POST") {
        if (!user.is_admin) return err("unauthorized", 401);
        return json({ ok: true, pruned: await pruneDiag(env) }, 200, traceHeaders(trace));
      }
      /* ----- scale: paginated / delta / aggregates / search (200k+) ----- */
      if (path === "/api/items/page" && req.method === "GET") {
        await ensureIndexes(env);
        const limit = Math.min(1000, Math.max(1, Number(u.searchParams.get("limit")) || 500));
        const sinceRaw = u.searchParams.get("since") || "";
        const cursor = u.searchParams.get("cursor") || "";
        /* Delta cursor is a server change sequence, not a timestamp:
           tied updated_at values at a page boundary used to skip a
           row forever. `until` is the snapshot bound captured on the
           first delta page, so edits during pagination land in the
           next poll instead of being half-seen. Legacy timestamp
           watermarks fall back to a full captured-order pull. */
        const sinceSeq = /^seq:(\d+)$/.test(sinceRaw)
          ? Number(sinceRaw.slice(4)) : (/^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null);
        const untilRaw = u.searchParams.get("until") || "";
        let rows, snapshot = null;
        if (sinceSeq != null) {
          if (/^seq:\d+$/.test(untilRaw)) snapshot = Number(untilRaw.slice(4));
          else {
            const mx = await env.DB.prepare(
              "SELECT COALESCE(MAX(change_seq),0) AS mx FROM items").first();
            snapshot = mx ? mx.mx : 0;
          }
          rows = await env.DB.prepare(
            "SELECT * FROM items WHERE change_seq>? AND change_seq<=? ORDER BY change_seq,hash LIMIT ?")
            .bind(sinceSeq, snapshot, limit + 1).all();
        } else if (cursor) {
          const [cap, hash] = cursor.split("|");
          rows = await env.DB.prepare(
            "SELECT * FROM items WHERE (captured_at>? OR (captured_at=? AND hash>?)) ORDER BY captured_at,hash LIMIT ?")
            .bind(cap || "", cap || "", hash || "", limit + 1).all();
        } else {
          rows = await env.DB.prepare(
            "SELECT * FROM items ORDER BY captured_at,hash LIMIT ?").bind(limit + 1).all();
        }
        const all = rows.results || [];
        const page = all.slice(0, limit);
        const last = page[page.length - 1];
        /* Delta pages skip the full-table total aggregate (idle poll
           cost); total is returned on full pulls + bootstrap only. */
        let wm = null;
        if (sinceSeq == null)
          wm = await env.DB.prepare("SELECT COALESCE(MAX(change_seq),0) AS mx, SUM(CASE WHEN ((staging_key IS NOT NULL AND staging_key<>'') OR (archive_key IS NOT NULL AND archive_key<>'')) AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%' THEN 1 ELSE 0 END) AS n FROM items").first();
        if (snapshot == null) snapshot = wm ? wm.mx : 0;
        return json({
          items: await Promise.all(page.map(r => itemPayload(env, r))),
          next_cursor: all.length > limit && last
            ? (sinceSeq != null ? "seq:" + (last.change_seq || sinceSeq)
               : (last.captured_at || "") + "|" + last.hash) : null,
          snapshot: "seq:" + snapshot,
          watermark: "seq:" + snapshot, total: wm ? (wm.n || 0) : null,
        });
      }
      if (path === "/api/items/unchecked" && req.method === "GET") {
        /* Server-authoritative unchecked list (1 Jan: local catalog
           diverged to unchecked=0 while server held 4 unchecked;
           delta sync never re-pulls an unchanged row, so manual
           "Check faces again" targeted 0). Manual check reconciles
           against this before choosing targets. */
        await ensureIndexes(env);
        const rows = (await env.DB.prepare(
          "SELECT * FROM items WHERE status IS NULL OR status IN ('staging','unpromoted') ORDER BY captured_at,hash LIMIT 1000").all()).results || [];
        const unchecked = rows.filter(r => {
          const e = entryFromRow(r);
          return !e.faceChecked && !e.noPeople && !e.del && !r.delete_marked;
        }).slice(0, 500);
        return json({ items: await Promise.all(unchecked.map(r => itemPayload(env, r))),
          unchecked: unchecked.length });
      }
      if (path === "/api/previews/urls" && req.method === "POST") {
        /* Chunked at 50 hashes: a 500-hash IN (...) exceeded D1
           bound-parameter limits and this endpoint 500ed. */
        const hashes = [...new Set((body.hashes || []).filter(h => /^[a-f0-9]{64}$/.test(h)))].slice(0, 500);
        const urls = {}; const missing = [];
        if (hashes.length) {
          const allRows = [];
          for (let i = 0; i < hashes.length; i += 50) {
            const chunk = hashes.slice(i, i + 50);
            const ph = chunk.map(() => "?").join(",");
            const rows = await env.DB.prepare(
              "SELECT hash, preview_key FROM items WHERE hash IN (" + ph + ")").bind(...chunk).all();
            allRows.push(...(rows.results || []));
          }
          const byHash = new Map(allRows.map(r => [r.hash, r.preview_key]));
          await Promise.all(hashes.map(async h => {
            const k = byHash.get(h);
            if (k) urls[h] = await presign(env, "GET", k, 3600);
            else missing.push(h);
          }));
        }
        return json({ urls, missing });
      }
      if (path === "/api/previews/missing" && req.method === "GET") {
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit")) || 200));
        const rows = await env.DB.prepare("SELECT * FROM items WHERE ((staging_key IS NOT NULL AND staging_key<>'') OR (archive_key IS NOT NULL AND archive_key<>'')) AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%' AND (preview_key IS NULL OR preview_key='') ORDER BY captured_at DESC LIMIT ?").bind(limit).all();
        /* Exact missing count is a full scan; only on explicit count=1. */
        let totalMissing = null;
        if (u.searchParams.get("count") === "1") {
          const tot = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE ((staging_key IS NOT NULL AND staging_key<>'') OR (archive_key IS NOT NULL AND archive_key<>'')) AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%' AND (preview_key IS NULL OR preview_key='')").first();
          totalMissing = (tot && tot.n) || 0;
        }
        return json({ items: await Promise.all((rows.results||[]).map(r=>itemPayload(env,r))), total_missing: totalMissing });
      }
      if (path === "/api/aggregates" && req.method === "GET") {
        await ensureIndexes(env);
        const [tot, byPerson, piles] = await Promise.all([
          env.DB.prepare("SELECT SUM(CASE WHEN ((staging_key IS NOT NULL AND staging_key<>'') OR (archive_key IS NOT NULL AND archive_key<>'')) AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%' THEN 1 ELSE 0 END) AS n, SUM(favourite) AS fav, SUM(delete_marked) AS del, COALESCE(MAX(change_seq),0) AS wm FROM items WHERE filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%'").first(),
          env.DB.prepare("SELECT person, COUNT(*) AS n FROM item_people WHERE removed_at IS NULL GROUP BY person").all(),
          env.DB.prepare(`SELECT
            SUM(CASE WHEN people='[]' THEN 1 ELSE 0 END) AS no_people,
            COUNT(DISTINCT NULLIF(burst_group,'')) AS burst_groups,
            SUM(CASE WHEN burst_status='unreviewed' THEN 1 ELSE 0 END) AS burst_unreviewed
            FROM items WHERE filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%'`).first(),
        ]);
        return json({ total: tot.n || 0, favourites: tot.fav || 0, delete_marked: tot.del || 0,
          watermark: "seq:" + (tot.wm || 0), by_person: byPerson.results || [],
          no_people: (piles && piles.no_people) || 0,
          burst_groups: (piles && piles.burst_groups) || 0,
          burst_unreviewed: (piles && piles.burst_unreviewed) || 0 });
      }
      if (path === "/api/search" && req.method === "GET") {
        await ensureIndexes(env);
        const q = "%" + String(u.searchParams.get("q") || "").replace(/[%_]/g, "") + "%";
        const person = u.searchParams.get("person") || "";
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit")) || 200));
        const rows = person
          ? await env.DB.prepare(`SELECT i.* FROM items i JOIN item_people ip ON ip.hash=i.hash
              AND ip.person=? AND ip.removed_at IS NULL
              WHERE (i.filename LIKE ? OR i.caption LIKE ?) ORDER BY i.captured_at DESC LIMIT ?`)
              .bind(person, q, q, limit).all()
          : await env.DB.prepare(
              "SELECT * FROM items WHERE (filename LIKE ? OR caption LIKE ?) ORDER BY captured_at DESC LIMIT ?")
              .bind(q, q, limit).all();
        return json({ items: await Promise.all((rows.results || []).map(r => itemPayload(env, r))) });
      }
      if (path === "/api/bootstrap") {
        await ensureIndexes(env);
        const [people, items, memories, refs, deletedRefs, activity, deletedItems, deletedMemories] = await Promise.all([
          env.DB.prepare("SELECT name,birthdate FROM people ORDER BY sort_order").all(),
          u.searchParams.get("lite") ? Promise.resolve({ results: [] })
            : env.DB.prepare("SELECT * FROM items ORDER BY captured_at").all(),
          env.DB.prepare("SELECT * FROM memories WHERE deleted_at IS NULL").all(),
          env.DB.prepare("SELECT * FROM face_refs WHERE deleted_at IS NULL").all(),
          env.DB.prepare("SELECT id FROM face_refs WHERE deleted_at IS NOT NULL").all(),
          env.DB.prepare("SELECT hash,actor,action,created_at FROM events ORDER BY id DESC LIMIT 30").all(),
          env.DB.prepare("SELECT hash FROM deleted_items").all().catch(() => ({ results: [] })),
          env.DB.prepare("SELECT id FROM deleted_memories").all().catch(() => ({ results: [] })),
        ]);
        const totalRow = await env.DB.prepare("SELECT SUM(CASE WHEN ((staging_key IS NOT NULL AND staging_key<>'') OR (archive_key IS NOT NULL AND archive_key<>'')) AND filename NOT LIKE 'e2e-%' AND filename NOT LIKE 'e2e_%' THEN 1 ELSE 0 END) AS n FROM items").first();
        /* Routine poll noise (server side): the 30s poll bootstraps
           every cycle, logging an identical sync-bootstrap row under
           the labelled-test activity each time. Log the first, and
           any whose total/refs actually changed; identical repeats
           within 5 min are suppressed. */
        const bootDetail = "lite=" + !!u.searchParams.get("lite") +
          " total=" + (totalRow ? totalRow.n : 0) +
          " refs=" + (refs.results || []).length;
        const recentBoot = await env.DB.prepare(
          "SELECT id FROM upload_log WHERE activity_id=? AND stage='sync-bootstrap' AND reason=? AND ts>? LIMIT 1")
          .bind(trace.activity, bootDetail,
            new Date(Date.now() - 300000).toISOString())
          .first().catch(() => null);
        if (!recentBoot)
          await slog("sync-bootstrap", bootDetail, { auth: "server" });
        return json({
          user, total: totalRow ? totalRow.n : 0,
          people: (people.results || []).filter(p => !["too-close","unmatched","not-family","family","unknown"].includes(String(p.name).toLowerCase())).map(p => ({ name: p.name, birthdate: p.birthdate || "" })),
          items: await Promise.all((items.results || []).map(r => itemPayload(env, r))),
          memories: (memories.results || []).map(m => ({
            id: m.id, name: m.name, date: m.date || null, coverHash: m.cover_hash || "",
            coverFocal: m.cover_focal ? JSON.parse(m.cover_focal) : null,
            memberHashes: JSON.parse(m.member_hashes || "[]"),
            created: m.created || "", updated: m.updated || "",
            version: m.version || 1, _synced: true,
          })),
          deleted_memory_ids: (deletedMemories.results || []).map(r => r.id),
          refs: await Promise.all((refs.results || []).map(async r => ({
            id: r.id, person: r.person, src: r.src, added_by: r.added_by,
            url: await presign(env, "GET", r.s3_key, 3600),
          }))),
          deleted_ref_ids: (deletedRefs.results || []).map(r => r.id),
          deleted_hashes: (deletedItems.results || []).map(r => r.hash),
          activity: activity.results || [],
          sync_token: await syncToken(env),
          lite: !!u.searchParams.get("lite"),
        });
      }
      if (path === "/api/presign" && req.method === "POST") {
        const method = body.method, key = String(body.key || "");
        if (!["PUT", "GET"].includes(method) || !KEY_RE.test(key) || key.includes(".."))
          return err("bad presign request");
        const want = Math.min(604800, Math.max(900, Number(body.expires) || 900));
        const expires = method === "GET" ? 3600
          : (/^(staging|previews)\//.test(key) ? want : 900);
        await slog("upload-presign", method + " " + key.split("/")[0] + "/",
          { auth: "server", hash: (key.match(/[a-f0-9]{64}/) || [""])[0] });
        return json({ url: await presign(env, method, key, expires) },
          200, traceHeaders(trace));
      }
      if (path === "/api/presign/batch" && req.method === "POST") {
        const reqs = (Array.isArray(body.requests) ? body.requests : []).slice(0, 300);
        const urls = [];
        const errors = [];
        for (const r of reqs) {
          const method = r && r.method, key = String((r && r.key) || "");
          if (!["PUT", "GET"].includes(method) || !KEY_RE.test(key) || key.includes("..")) {
            urls.push(null); errors.push("bad key: " + key.slice(0, 80)); continue;
          }
          const want = Math.min(604800, Math.max(3600, Number(body.expires) || 3600));
          urls.push(await presign(env, method, key,
            method === "GET" ? 3600 : (/^(staging|previews)\//.test(key) ? want : 3600)));
          errors.push(null);
        }
        await slog("upload-presign-batch", "n=" + reqs.length +
          " errors=" + errors.filter(Boolean).length, { auth: "server" });
        return json({ urls, errors }, 200, traceHeaders(trace));
      }
      if (path === "/api/presign/multipart" && req.method === "POST") {
        const key = String(body.key || ""), action = String(body.action || "");
        if (!KEY_RE.test(key) || key.includes("..") || !key.startsWith("staging/"))
          return err("bad multipart request");
        await slog("upload-multipart-" + action, "staging/",
          { auth: "server", hash: (key.match(/[a-f0-9]{64}/) || [""])[0] });
        if (action === "create")
          return json({ url: await presign(env, "POST", key, 3600, { uploads: "" }) },
            200, traceHeaders(trace));
        const uploadId = String(body.upload_id || "");
        if (!/^[A-Za-z0-9._\-+/=]{8,512}$/.test(uploadId)) return err("bad upload id");
        if (action === "part") {
          const part = Number(body.part_number);
          if (!Number.isInteger(part) || part < 1 || part > 10000) return err("bad part number");
          return json({ url: await presign(env, "PUT", key, 3600,
            { partNumber: String(part), uploadId }) });
        }
        if (action === "complete")
          return json({ url: await presign(env, "POST", key, 3600, { uploadId }) });
        if (action === "abort")
          return json({ url: await presign(env, "DELETE", key, 3600, { uploadId }) });
        return err("bad multipart action");
      }
      if (path === "/api/items/check" && req.method === "POST") {
        /* Chunked check: dedupe, then D1 queries in 50-hash chunks
           (bound-parameter limits); client also chunks at 50. */
        const hashes = [...new Set((Array.isArray(body.hashes) ? body.hashes : [])
          .filter(h => HASH_RE.test(h)))].slice(0, 500);
        if (!hashes.length) return json({ existing: [], staging: {} });
        const allRows = [];
        for (let i = 0; i < hashes.length; i += 50) {
          const chunk = hashes.slice(i, i + 50);
          const ph = chunk.map(() => "?").join(",");
          const rows = await env.DB.prepare(
            `SELECT hash,staging_key,archive_key FROM items WHERE hash IN (${ph})`)
            .bind(...chunk).all();
          allRows.push(...(rows.results || []));
        }
        const existing = allRows.filter(r => r.staging_key || r.archive_key).map(r => r.hash);
        const missing_staging = allRows.filter(r => !r.staging_key && !r.archive_key).map(r => r.hash);
        // Orphan recovery: originals in staging with no catalog row yet.
        const staging = {};
        if (body.check_staging) {
          const missing = hashes.filter(h => !existing.includes(h));
          let i = 0;
          await Promise.all(Array.from({ length: Math.min(8, missing.length) }, async () => {
            while (i < missing.length) {
              const h = missing[i++];
              const k = await stagingKeyFor(env, h);
              if (k) staging[h] = k;
            }
          }));
        }
        await slog("upload-check", "n=" + hashes.length + " existing=" +
          existing.length + " staging=" + Object.keys(staging).length,
          { auth: "server" });
        return json({ existing, staging, missing_staging }, 200, traceHeaders(trace));
      }
      const previewMatch = path.match(/^\/api\/items\/([a-f0-9]{64})\/preview$/);
      if (previewMatch && req.method === "POST") {
        const key = String(body.preview_key || "");
        if (key !== `previews/${previewMatch[1]}.jpg`) return err("bad preview key");
        const r = await env.DB.prepare(`UPDATE items SET preview_key=?,updated_by=?,updated_at=?,
            change_seq=(SELECT COALESCE(MAX(change_seq),0)+1 FROM items)
            WHERE hash=? AND (preview_key IS NULL OR preview_key<>?)`)
          .bind(key, user.name, nowISO(), previewMatch[1], key).run();
        if (!r.meta || !r.meta.changes) {
          const exists = await env.DB.prepare("SELECT hash FROM items WHERE hash=?")
            .bind(previewMatch[1]).first();
          if (!exists) return err("item not found", 404);
          return json({ ok: true, already: true }, 200, traceHeaders(trace));
        }
        await slog("preview-attached", "", { auth: "server", hash: previewMatch[1] });
        return json({ ok: true }, 200, traceHeaders(trace));
      }
      /* Same-origin preview/original bytes for face detection: a
         presigned cross-origin preview can taint the detection canvas
         (texSubImage2D) when the CORS fetch fails, and the detector
         then reads nothing. Streaming through the Worker (session
         auth, keys from the catalog row only) is always origin-clean.
         Preview is small; original only on explicit kind=original. */
      const bytesMatch = path.match(/^\/api\/items\/([a-f0-9]{64})\/bytes$/);
      if (bytesMatch && req.method === "GET") {
        const row = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(bytesMatch[1]).first();
        if (!row) return err("item not found", 404);
        const kind = u.searchParams.get("kind") || "preview";
        const key = kind === "original"
          ? (row.archive_key || row.staging_key || row.reject_key)
          : (row.preview_key || `previews/${row.hash}.jpg`);
        if (!key) return err("bytes not in shared pile", 404);
        /* Range passthrough so shared clips stream/seek in Tag and
           Viewer from staging/archive — no re-add, no full download. */
        const range = req.headers.get("range") || "";
        /* Signed-header Range gets rejected by S3; a presigned GET
           (host-signed only) accepts an unsigned Range header. */
        const r = range
          ? await fetch(await presign(env, "GET", key, 300), { headers: { range } })
          : await s3SignedFetch(env, "GET", key);
        if (!r.ok && r.status !== 206) return err("bytes unavailable upstream " + r.status, 502);
        const ext = String(row.filename || "").split(".").pop().toLowerCase();
        const fallbackType = kind === "original"
          ? ({ mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v",
               webm: "video/webm", heic: "image/heic", heif: "image/heif" }[ext] ||
             row.media_type || "application/octet-stream")
          : "image/jpeg";
        return new Response(r.body, { status: r.status, headers: {
          "Content-Type": r.headers.get("content-type") || fallbackType,
          "Cache-Control": "private, max-age=300",
          "Accept-Ranges": "bytes",
          ...(r.headers.get("content-length")
            ? { "Content-Length": r.headers.get("content-length") } : {}),
          ...(r.headers.get("content-range")
            ? { "Content-Range": r.headers.get("content-range") } : {}),
        } });
      }
      const downloadMatch = path.match(/^\/api\/items\/([a-f0-9]{64})\/download$/);
      if (downloadMatch && req.method === "GET") {
        const row = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(downloadMatch[1]).first();
        if (!row) return err("item not found", 404);
        const key = row.archive_key || row.staging_key || row.reject_key;
        if (!key) return err("original not in shared pile", 404);
        const filename = String(row.filename || "arkpile-original").replace(/["\r\n]/g, "_");
        const url = await presign(env, "GET", key, 3600, {
          "response-content-disposition": `attachment; filename="${filename}"` });
        return json({ ok: true, url, filename,
          storage: row.archive_key ? "archive" : row.reject_key && key === row.reject_key ? "rejects" : "staging" });
      }
      if (path === "/api/items" && req.method === "POST") return upsertItem(env, user, body, true, trace);
      const itemMatch = path.match(/^\/api\/items\/([a-f0-9]{64})$/);
      if (itemMatch && req.method === "PUT") return upsertItem(env, user, { ...body, hash: itemMatch[1] }, false, trace);

      if (path === "/api/promote" && req.method === "POST") {
        await ensureIndexes(env);
        const wanted = Array.isArray(body.hashes)
          ? body.hashes.filter(h => HASH_RE.test(h)).slice(0, 500) : null;
        let rows;
        if (wanted && wanted.length) {
          const ph = wanted.map(() => "?").join(",");
          rows = (await env.DB.prepare(`SELECT * FROM items WHERE hash IN (${ph})`).bind(...wanted).all()).results || [];
        } else {
          /* Page past ineligible rows: preview counts the whole pile,
             so Promote must reach a ready item beyond 500 older
             ineligible ones. Bounded: 500 eligible per request. */
          rows = [];
          const burstRows = (await env.DB.prepare(
            "SELECT entry_json FROM items WHERE burst_group IS NOT NULL AND burst_group<>''")
            .all()).results || [];
          const scanGroups = burstGroupReviewedMap(burstRows);
          let offset = 0, scanned = 0;
          while (rows.length < 500) {
            const page = (await env.DB.prepare(
              "SELECT * FROM items WHERE status IS NULL OR status IN ('staging','unpromoted') ORDER BY captured_at, hash LIMIT 500 OFFSET ?")
              .bind(offset).all()).results || [];
            if (!page.length) break;
            scanned += page.length; offset += page.length;
            for (const r of page) {
              let ge = {}; try { ge = JSON.parse(r.entry_json || "{}"); } catch (_) {}
              if (promoteEligibility(r, ge.burstGroup
                ? scanGroups.get(ge.burstGroup) === true : null).eligible) rows.push(r);
              if (rows.length >= 500) break;
            }
            if (page.length < 500) break;
          }
          await slog("promote-scan", "scanned=" + scanned + " eligible=" + rows.length, { auth: "server" });
        }
        await slog("promote-start", "candidates=" + rows.length, { auth: "server" });
        const results = [];
        for (const row of rows) {
          try { results.push(await promoteOne(env, user, row, trace)); }
          catch (e) { results.push({ hash: row.hash, ok: false, reasons: [String(e.message || e).slice(0, 160)] }); }
        }
        const promoted = results.filter(r => r.ok && !r.already).length;
        const already = results.filter(r => r.ok && r.already).length;
        const skipped = results.filter(r => !r.ok);
        let manifest = null;
        if (promoted) manifest = await buildManifest(env, user.name, trace).catch(e => ({ error: String(e.message || e) }));
        await slog("promote-done", "promoted=" + promoted + " already=" + already +
          " skipped=" + skipped.length, { auth: "server" });
        return json({ ok: true, promoted, already, skipped: skipped.length,
          unreviewed_auto: skipped.filter(r => (r.reasons || []).includes("auto-tags not reviewed")).length,
          unchecked_faces: skipped.filter(r => (r.reasons || []).includes("faces not checked yet")).length,
          results, manifest });
      }
      if (path === "/api/promote/preview" && req.method === "GET") {
        await ensureIndexes(env);
        const rows = (await env.DB.prepare(
          "SELECT * FROM items WHERE status IS NULL OR status IN ('staging','unpromoted')").all()).results || [];
        let eligible = 0, unreviewedAuto = 0, uncheckedFaces = 0;
        const previewGroups = burstGroupReviewedMap(rows);
        for (const r of rows) {
          let ge = {}; try { ge = JSON.parse(r.entry_json || "{}"); } catch (_) {}
          const e = promoteEligibility(r, ge.burstGroup
            ? previewGroups.get(ge.burstGroup) === true : null);
          if (e.eligible) eligible++; if (e.unreviewedAuto) unreviewedAuto++;
          if (e.uncheckedFaces && !r.delete_marked) uncheckedFaces++; }
        const arch = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE status='archived'").first();
        return json({ eligible, unreviewed_auto: unreviewedAuto,
          unchecked_faces: uncheckedFaces,
          staging: rows.length, promoted: arch ? arch.n : 0 });
      }
      const unpromoteMatch = path.match(/^\/api\/items\/([a-f0-9]{64})\/unpromote$/);
      if (unpromoteMatch && req.method === "POST") {
        await ensureIndexes(env);
        const row = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(unpromoteMatch[1]).first();
        if (!row) return err("item not found", 404);
        const out = await unpromoteOne(env, user, row, trace);
        if (!out.ok) return json(out, 409);
        if (!out.already) out.manifest = await buildManifest(env, user.name, trace)
          .catch(e => ({ error: String(e.message || e) }));
        return json(out);
      }
      if (path === "/api/manifest" && req.method === "POST") {
        return json(await buildManifest(env, user.name, trace), 200, traceHeaders(trace));
      }
      if (path === "/api/rejects" && req.method === "GET") {
        await ensureIndexes(env);
        const rows = (await env.DB.prepare(
          "SELECT * FROM items WHERE status='rejected' ORDER BY rejected_at").all()).results || [];
        return json({ rejects: await Promise.all(rows.map(async r => ({
          ...(await itemPayload(env, r)),
          expires_at: r.rejected_at
            ? new Date(new Date(r.rejected_at).getTime() + 90 * 864e5).toISOString() : "",
        }))) });
      }
      if (path === "/api/rejects/move" && req.method === "POST") {
        await ensureIndexes(env);
        const wanted = Array.isArray(body.hashes)
          ? body.hashes.filter(h => HASH_RE.test(h)).slice(0, 500) : null;
        let rows;
        if (wanted && wanted.length) {
          const ph = wanted.map(() => "?").join(",");
          rows = (await env.DB.prepare(`SELECT * FROM items WHERE hash IN (${ph})`).bind(...wanted).all()).results || [];
        } else {
          rows = (await env.DB.prepare(
            "SELECT * FROM items WHERE delete_marked=1 AND (status IS NULL OR status='staging') LIMIT 500").all()).results || [];
        }
        const results = [];
        for (const row of rows) {
          try { results.push(await moveToRejects(env, user, row, trace)); }
          catch (e) { results.push({ hash: row.hash, ok: false, reasons: [String(e.message || e).slice(0, 160)] }); }
        }
        return json({ ok: true, moved: results.filter(r => r.ok && !r.already).length, results });
      }
      if (path === "/api/rejects/delete-all" && req.method === "POST") {
        await ensureIndexes(env);
        // Hashes + confirm count are mandatory: the server never blindly
        // deletes every delete-marked row, only the pile the user saw
        // and confirmed (also keeps seeded tests off real family items).
        const hashes = [...new Set((Array.isArray(body.hashes) ? body.hashes : [])
          .filter(h => HASH_RE.test(h)))].slice(0, 500);
        if (!hashes.length) return err("hashes required", 400);
        if (Number(body.confirm) !== hashes.length)
          return err("confirm count mismatch", 400);
        const ph = hashes.map(() => "?").join(",");
        const rows = (await env.DB.prepare(
          `SELECT * FROM items WHERE hash IN (${ph})`).bind(...hashes).all()).results || [];
        const byHash = new Map(rows.map(r => [r.hash, r]));
        const results = [];
        for (const h of hashes) {
          const row = byHash.get(h);
          if (!row) { results.push({ hash: h, ok: false, reasons: ["not found"] }); continue; }
          try { results.push(await hardDeleteReject(env, user, row, trace)); }
          catch (e) { results.push({ hash: h, ok: false, reasons: [String(e.message || e).slice(0, 160)] }); }
        }
        const deleted = results.filter(r => r.ok).length;
        let manifest = null;
        if (deleted) manifest = await buildManifest(env, user.name, trace)
          .catch(e => ({ error: String(e.message || e) }));
        return json({ ok: true, deleted, skipped: results.length - deleted,
          deleted_hashes: results.filter(r => r.ok).map(r => r.hash), results, manifest });
      }
      const rescueMatch = path.match(/^\/api\/items\/([a-f0-9]{64})\/rescue$/);
      if (rescueMatch && req.method === "POST") {
        await ensureIndexes(env);
        const row = await env.DB.prepare("SELECT * FROM items WHERE hash=?").bind(rescueMatch[1]).first();
        if (!row) return err("item not found", 404);
        return json(await rescueReject(env, user, row, trace), 200, traceHeaders(trace));
      }
      if (path === "/api/people" && req.method === "PUT") {
        const people = (Array.isArray(body.people) ? body.people : []).slice(0, 8)
          .filter(p => p && typeof p.name === "string" && p.name.trim() && !["too-close","unmatched","not-family","family","unknown"].includes(p.name.trim().toLowerCase()));
        await env.DB.prepare("DELETE FROM people").run();
        for (let i = 0; i < people.length; i++)
          await env.DB.prepare("INSERT INTO people (id,name,birthdate,sort_order) VALUES (?,?,?,?)")
            .bind("p-" + i, people[i].name.trim(), people[i].birthdate || null, i).run();
        await event(env, "", user.name, "people_updated", { people: people.map(p => p.name) }, trace);
        return json({ ok: true });
      }
      const memMatch = path.match(/^\/api\/memories\/([A-Za-z0-9\-]+)$/);
      if (memMatch && req.method === "PUT") {
        await ensureIndexes(env);
        const m = body.memory || {};
        const members = Array.isArray(m.memberHashes) ? m.memberHashes : null;
        if (!members || members.some(h => typeof h !== "string"))
          return err("memberHashes must be an array of hashes");
        if (members.length > 5000)
          return err("Memory has " + members.length + " members — the shared limit is 5000. Split it before saving.", 413);
        const id = memMatch[1];
        const existing = await env.DB.prepare("SELECT * FROM memories WHERE id=?").bind(id).first();
        const tomb = await env.DB.prepare("SELECT * FROM deleted_memories WHERE id=?").bind(id).first().catch(() => null);
        const baseVersion = body.baseVersion != null ? Number(body.baseVersion)
          : (m._version != null ? Number(m._version) : null);
        if (tomb && !existing && baseVersion != null && baseVersion <= (tomb.version || 1))
          return json({ ok: false, error: "memory deleted", deleted: true }, 409, traceHeaders(trace));
        const now = nowISO();
        let write;
        if (existing) {
          if (baseVersion != null && baseVersion !== (existing.version || 1))
            return json({ ok: false, error: "version conflict",
              memory: { id, version: existing.version || 1 } }, 409, traceHeaders(trace));
          write = await env.DB.prepare(`UPDATE memories SET name=?,date=?,cover_hash=?,
              member_hashes=?,cover_focal=?,updated=?,updated_by=?,deleted_at=NULL,
              version=version+1 WHERE id=? AND version=?`)
            .bind(String(m.name || "").slice(0, 80), m.date || null, m.coverHash || "",
              JSON.stringify([...new Set(members)]),
              m.coverFocal ? JSON.stringify(m.coverFocal) : null,
              now, user.name, id, existing.version || 1).run();
          if (!write.meta || !write.meta.changes)
            return json({ ok: false, error: "version conflict" }, 409, traceHeaders(trace));
        } else {
          write = await env.DB.prepare(`INSERT INTO memories
              (id,name,date,cover_hash,member_hashes,cover_focal,created,updated,updated_by,version)
              VALUES (?,?,?,?,?,?,?,?,?,1) ON CONFLICT(id) DO NOTHING`)
            .bind(id, String(m.name || "").slice(0, 80), m.date || null, m.coverHash || "",
              JSON.stringify([...new Set(members)]),
              m.coverFocal ? JSON.stringify(m.coverFocal) : null,
              m.created || now, now, user.name).run();
          if (!write.meta || !write.meta.changes)
            return json({ ok: false, error: "version conflict" }, 409, traceHeaders(trace));
          if (tomb) await env.DB.prepare("DELETE FROM deleted_memories WHERE id=?").bind(id).run().catch(() => {});
        }
        const row = await env.DB.prepare("SELECT version,updated FROM memories WHERE id=?").bind(id).first();
        return json({ ok: true, version: row ? row.version : 1,
          updated: row ? row.updated : now }, 200, traceHeaders(trace));
      }
      if (memMatch && req.method === "DELETE") {
        await ensureIndexes(env);
        const existing = await env.DB.prepare("SELECT version FROM memories WHERE id=?")
          .bind(memMatch[1]).first();
        const now = nowISO();
        await env.DB.batch([
          env.DB.prepare("DELETE FROM memories WHERE id=?").bind(memMatch[1]),
          env.DB.prepare(`INSERT INTO deleted_memories (id,deleted_at,deleted_by,version)
            VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            deleted_at=excluded.deleted_at,deleted_by=excluded.deleted_by,
            version=excluded.version`)
            .bind(memMatch[1], now, user.name, (existing ? existing.version || 1 : 1) + 1),
        ]);
        await event(env, "", user.name, "memory_deleted", { id: memMatch[1] }, trace);
        return json({ ok: true, deleted: true }, 200, traceHeaders(trace));
      }
      if (path === "/api/refs" && req.method === "POST") {
        const { id, person, src, key } = body;
        if (!id || !person || !KEY_RE.test(String(key || "")) || !String(key).startsWith("face-references/"))
          return err("bad ref");
        await env.DB.prepare(`INSERT INTO face_refs (id,person,s3_key,src,added_by,created_at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET deleted_at=NULL`)
          .bind(String(id), String(person), String(key), src === "learned" ? "learned" : "enrolled",
            user.name, nowISO()).run();
        await slog("face-ref-added", "src=" + (src === "learned" ? "learned" : "enrolled"),
          { auth: "server" });
        await event(env, "", user.name, "ref_added", { id: String(id) }, trace);
        return json({ ok: true }, 200, traceHeaders(trace));
      }
      const refMatch = path.match(/^\/api\/refs\/([A-Za-z0-9\-]+)$/);
      if (refMatch && req.method === "DELETE") {
        const ref = await env.DB.prepare("SELECT * FROM face_refs WHERE id=?").bind(refMatch[1]).first();
        if (ref && ref.s3_key) await s3Delete(env, ref.s3_key).catch(() => {});
        await env.DB.prepare("UPDATE face_refs SET deleted_at=? WHERE id=?")
          .bind(nowISO(), refMatch[1]).run();
        await event(env, "", user.name, "ref_deleted", { id: refMatch[1] }, trace);
        await slog("face-ref-deleted", "", { auth: "server" });
        return json({ ok: true, deleted: refMatch[1] });
      }
      return err("not found", 404);
    } catch (e) {
      await slog("server-error", req.method + " " + path + " " +
        String(e && e.message || e).slice(0, 160), { status: 500, auth: "server" })
        .catch(() => {});
      return json({ error: String(e && e.message || e),
        trace: { session_id: trace.session, activity_id: trace.activity } },
        500, traceHeaders(trace));
    }
  },
};
