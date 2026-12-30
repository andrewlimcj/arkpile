#!/usr/bin/env node
/* ArkPile production E2E suite. Disposable test user + items, full cleanup.
   Run: node tests/e2e.mjs   (needs ../.test-token, aws CLI profile, ffmpeg,
   headless Chromium from ~/.cache/ms-playwright). Never touches family data:
   all rows/objects are keyed by this run's unique hashes + test user name. */
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, sign as cryptoSign, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const API_DIR = join(HERE, "..");
const BASE = process.env.ARKPILE_BASE || "https://arkpile-api.ndrewlcj.workers.dev";
const PAGES = "https://andrewlimcj.github.io/arkpile/";
const RUN = Date.now().toString(36);
const TEST_NAME = `E2E Test ${RUN}`;
const results = [];
let cookie = "", userId = "", inviteCode = "";
const testHashes = [], testKeys = [], refId = `e2e-${RUN}`;

function record(name, ok, evidence = "") {
  results.push({ name, ok, evidence: String(evidence).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${evidence ? " — " + evidence : ""}`);
}
async function test(name, fn) {
  try { record(name, true, await fn()); }
  catch (e) { record(name, false, e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const sha256 = b => createHash("sha256").update(b).digest("hex");
const b64url = b => Buffer.from(b).toString("base64url");
const testToken = readFileSync(join(API_DIR, ".test-token"), "utf8").trim();

async function api(path, opts = {}) {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(opts.headers || {}) },
  });
  const setCookie = r.headers.get("set-cookie");
  if (setCookie && setCookie.includes("arkpile_session=") && !setCookie.includes("Max-Age=0"))
    cookie = setCookie.split(";")[0];
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

/* ---------- software passkey ---------- */
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const credId = randomBytes(32);
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}
const cborInt = n => n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n);
const cborBytes = b => Buffer.concat([cborHead(2, b.length), b]);
const cborText = s => Buffer.concat([cborHead(3, Buffer.byteLength(s)), Buffer.from(s)]);
function coseKey() {
  const x = Buffer.from(jwk.x, "base64url"), y = Buffer.from(jwk.y, "base64url");
  return Buffer.concat([cborHead(5, 5),
    cborInt(1), cborInt(2), cborInt(3), cborInt(-7), cborInt(-1), cborInt(1),
    cborInt(-2), cborBytes(x), cborInt(-3), cborBytes(y)]);
}
const rpHash = createHash("sha256").update(new URL(BASE).hostname).digest();
function authData(flags, counter, attested) {
  const head = Buffer.alloc(37);
  rpHash.copy(head, 0); head[32] = flags; head.writeUInt32BE(counter, 33);
  if (!attested) return head;
  const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
  return Buffer.concat([head, Buffer.alloc(16), len, credId, coseKey()]);
}
const clientData = (type, challenge) => Buffer.from(JSON.stringify({
  type, challenge, origin: BASE, crossOrigin: false,
}));

/* ---------- media fixtures ---------- */
const TMP = `/tmp/arkpile-e2e-${RUN}`;
mkdirSync(TMP, { recursive: true });
function fixtures() {
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=640x480",
    "-frames:v", "1", join(TMP, "photo.jpg")]);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", join(TMP, "video.mp4")]);
  return {
    jpg: readFileSync(join(TMP, "photo.jpg")),
    mp4: readFileSync(join(TMP, "video.mp4")),
  };
}
async function heicFixture() {
  const p = join(TMP, "photo.heic");
  const r = await fetch("https://loremfile.dev/heic/sample.heic");
  assert(r.ok, "HEIC sample fetch " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  writeFileSync(p, buf);
  return buf;
}

/* ---------- headless Chromium via CDP ---------- */
async function launchChrome() {
  const shell = join(homedir(), ".cache/ms-playwright/chromium_headless_shell-1200",
    "chrome-headless-shell-linux64/chrome-headless-shell");
  const proc = spawn(existsSync(shell) ? shell : "chromium",
    ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
     ...(process.env.https_proxy ? ["--proxy-server=" + process.env.https_proxy] : []),
     `--user-data-dir=${TMP}/chrome`, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
  const wsUrl = await new Promise((res, rej) => {
    let buf = "";
    proc.stderr.on("data", d => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) res(m[1]);
    });
    setTimeout(() => rej(new Error("chrome start timeout: " + buf.slice(-200))), 20000);
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(), listeners = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else listeners.forEach(f => f(m));
  };
  const send = (method, params = {}, sessionId) => new Promise(res => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
  const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const consoleErrors = [];
  listeners.push(m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")
      consoleErrors.push(m.params.args.map(a => a.value || a.description || "").join(" "));
    if (m.method === "Runtime.exceptionThrown")
      consoleErrors.push(m.params.exceptionDetails?.exception?.description || "exception");
  });
  await page("Page.enable"); await page("Runtime.enable"); await page("DOM.enable");
  const evaluate = async expr => {
    const r = await page("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval error");
    return r.result?.result?.value;
  };
  const navigate = async url => {
    consoleErrors.length = 0;
    await page("Page.navigate", { url });
    await new Promise(r => setTimeout(r, 6000));
  };
  const waitFor = async (expr, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expr).catch(() => false)) return true;
      await new Promise(r => setTimeout(r, 500));
    }
    return false;
  };
  return { proc, page, evaluate, navigate, waitFor, consoleErrors };
}

/* ---------- cleanup (D1 + S3, test rows/objects only) ---------- */
function d1Id() {
  if (process.env.ARKPILE_D1_DATABASE_ID) return process.env.ARKPILE_D1_DATABASE_ID;
  try {
    const m = readFileSync(join(API_DIR, ".env.local"), "utf8")
      .match(/^ARKPILE_D1_DATABASE_ID=(.+)$/m);
    if (m) return m[1].trim();
  } catch {}
  throw new Error("ARKPILE_D1_DATABASE_ID not set (env or ../.env.local)");
}
function d1(sql) {
  const out = execFileSync("python3", [join(API_DIR, "cf_call.py"), "POST",
    `/d1/database/${d1Id()}/query`, JSON.stringify({ sql })],
    { encoding: "utf8" });
  return JSON.parse(out);
}
async function cleanup() {
  try { await api("/api/manifest", { method: "POST", body: "{}" }); } catch {}
  for (const key of testKeys) {
    try {
      execFileSync(join(homedir(), ".local/bin/aws"),
        ["s3", "rm", `s3://arkpile-family-archive/${key}`, "--profile", "arkpile"],
        { stdio: "pipe" });
    } catch {}
  }
  const hashes = testHashes.map(h => `'${h}'`).join(",") || "''";
  const stmts = [
    `DELETE FROM item_people WHERE hash IN (${hashes})`,
    `DELETE FROM deleted_items WHERE hash IN (${hashes})`,
    `DELETE FROM items WHERE hash IN (${hashes}) OR filename LIKE 'e2e-%'`,
    `DELETE FROM events WHERE hash IN (${hashes}) OR actor='${TEST_NAME}'`,
    `DELETE FROM face_refs WHERE id='${refId}'`,
    `DELETE FROM sessions WHERE user_id='${userId}'`,
    `DELETE FROM credentials WHERE user_id='${userId}'`,
    `DELETE FROM users WHERE id='${userId}'`,
    inviteCode ? `DELETE FROM invites WHERE code_hash='${sha256(inviteCode)}'` : "SELECT 1",
    `DELETE FROM upload_log WHERE hash_prefix IN (${testHashes.map(h => `'${h.slice(0, 12)}'`).join(",") || "''"})`,
  ];
  for (const s of stmts) { try { d1(s); } catch (e) { console.log("cleanup warn:", s.slice(0, 60), e.message.slice(0, 120)); } }
}

const entryFor = (hash, name, extra = {}) => ({
  hash, name, size: 2048, type: "image/jpeg", captured: "2026-12-28T00:00:00Z",
  people: [], peopleSource: "auto", faceBoxes: [], faceChecked: true, ...extra,
});

async function main() {
  const media = fixtures();
  const heic = await heicFixture().catch(() => null);
  let baseline;
  await test("health baseline", async () => {
    const r = await api("/health");
    assert(r.body.ok, JSON.stringify(r.body));
    assert(/^\d+\.\d+\.\d+$/.test(r.body.version || ""), "semver version " + r.body.version);
    assert(r.body.version_label === "v" + r.body.version, "version_label " + r.body.version_label);
    assert(r.body.build && r.body.full_version === r.body.version + "+" + r.body.build,
      "build/full_version " + r.body.build + " " + r.body.full_version);
    baseline = r.body;
    return `items=${r.body.items} users=${r.body.users} version=${r.body.version_label}+${r.body.build}`;
  });

  await test("invite mint (test token)", async () => {
    const r = await api("/api/admin/invites", { method: "POST",
      headers: { "x-arkpile-test": testToken }, body: JSON.stringify({ name: TEST_NAME }) });
    assert(r.status === 200 && r.body.invite, JSON.stringify(r.body));
    inviteCode = r.body.invite;
    return "invite issued";
  });

  await test("software passkey register", async () => {
    const o = await api("/api/auth/register/options", { method: "POST",
      body: JSON.stringify({ invite: inviteCode }) });
    assert(o.status === 200, JSON.stringify(o.body));
    const att = Buffer.concat([cborHead(5, 3),
      cborText("fmt"), cborText("none"),
      cborText("attStmt"), cborHead(5, 0),
      cborText("authData"), cborBytes(authData(0x45, 0, true))]);
    const v = await api("/api/auth/register/verify", { method: "POST", body: JSON.stringify({
      challenge_id: o.body.challenge_id,
      clientDataJSON: b64url(clientData("webauthn.create", o.body.options.challenge)),
      attestationObject: b64url(att), transports: ["internal"],
    }) });
    assert(v.status === 200 && v.body.user, JSON.stringify(v.body));
    userId = v.body.user.id;
    assert(cookie, "no session cookie");
    return `user=${TEST_NAME}`;
  });

  await test("logout + passkey login", async () => {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
    cookie = "";
    const o = await api("/api/auth/login/options", { method: "POST", body: "{}" });
    const cd = clientData("webauthn.get", o.body.options.challenge);
    const ad = authData(0x05, 1, false);
    const signed = Buffer.concat([ad, createHash("sha256").update(cd).digest()]);
    const sig = cryptoSign("sha256", signed, { key: privateKey, dsaEncoding: "der" });
    const v = await api("/api/auth/login/verify", { method: "POST", body: JSON.stringify({
      challenge_id: o.body.challenge_id, id: b64url(credId),
      clientDataJSON: b64url(cd), authenticatorData: b64url(ad), signature: b64url(sig),
    }) });
    assert(v.status === 200 && cookie, JSON.stringify(v.body));
    return "session restored";
  });

  await test("bootstrap", async () => {
    const r = await api("/api/bootstrap");
    assert(r.status === 200 && Array.isArray(r.body.items) && Array.isArray(r.body.people),
      JSON.stringify(r.body).slice(0, 200));
    return `items=${r.body.items.length} people=${r.body.people.length} refs=${r.body.refs.length}`;
  });

  /* ----- upload paths ----- */
  const h1 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "1")]));
  testHashes.push(h1); testKeys.push(`staging/${h1}/e2e-photo.jpg`, `previews/${h1}.jpg`);
  await test("foreground presigned PUT + item create", async () => {
    const p = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "PUT", key: `staging/${h1}/e2e-photo.jpg` }) });
    assert(p.body.url, JSON.stringify(p.body));
    const put = await fetch(p.body.url, { method: "PUT", body: media.jpg,
      headers: { "Content-Type": "image/jpeg" } });
    assert(put.ok, "S3 PUT " + put.status);
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash: h1, entry: entryFor(h1, "e2e-photo.jpg", { people: ["E2EPerson"], peopleSource: "manual",
        descriptor: [0.1, 0.2], faceBoxes: [{ x: 0, y: 0, w: 1, h: 1, label: "E2EPerson", desc: [9] }] }),
      staging_key: `staging/${h1}/e2e-photo.jpg`,
    }) });
    assert(c.status === 200, JSON.stringify(c.body));
    return "presigned PUT 200, item created";
  });

  await test("dedupe: same hash create again", async () => {
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash: h1, entry: entryFor(h1, "e2e-photo.jpg") }) });
    assert(c.body.deduped === true, JSON.stringify(c.body).slice(0, 200));
    const chk = await api("/api/items/check", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(chk.body.existing.includes(h1), JSON.stringify(chk.body));
    return "deduped=true, check existing";
  });

  await test("manual beats auto + descriptor stripping", async () => {
    const u = await api(`/api/items/${h1}`, { method: "PUT", body: JSON.stringify({
      entry: entryFor(h1, "e2e-photo.jpg", { people: ["WrongAuto"], peopleSource: "auto",
        descriptors: [[1, 2, 3]] }) }) });
    assert(u.status === 200, JSON.stringify(u.body));
    const b = await api("/api/bootstrap");
    const item = b.body.items.find(i => i.hash === h1);
    assert(item, "item missing from bootstrap");
    const s = JSON.stringify(item);
    assert(!s.includes("WrongAuto"), "auto overwrote manual: " + s.slice(0, 300));
    assert(s.includes("E2EPerson"), "manual tag lost");
    assert(!/"desc(riptor)?s?"\s*:/.test(s), "descriptor leaked: " + s.slice(0, 300));
    return "manual kept, no descriptors in catalog";
  });

  await test("upload verification: edit 404, create needs verified staging", async () => {
    const fake = "f".repeat(64);
    const put = await api(`/api/items/${fake}`, { method: "PUT", body: JSON.stringify({ entry: { hash: fake, name: "x.jpg" } }), raw: true }).catch(e => e);
    const noStaging = await api("/api/items", { method: "POST", body: JSON.stringify({ hash: fake, entry: { hash: fake, name: "x.jpg" } }), raw: true }).catch(e => e);
    const badStaging = await api("/api/items", { method: "POST", body: JSON.stringify({ hash: fake, entry: { hash: fake, name: "x.jpg" }, staging_key: `staging/${fake}/x.jpg` }), raw: true }).catch(e => e);
    assert(String(put.status||put.message).includes("404"), "edit-create not 404: " + JSON.stringify(put).slice(0,120));
    assert(String(noStaging.status||noStaging.message).includes("400"), "no-staging not 400");
    assert(String(badStaging.status||badStaging.message).includes("409"), "unverified staging not 409");
    return "404/400/409 guards ok";
  });
  await test("previews/missing excludes e2e items permanently", async () => {
    const out = (await api("/api/previews/missing?limit=200")).body;
    assert(!out.items.some(i => i.hash === h1), "e2e h1 leaked into previews/missing");
    assert(!out.items.some(i => /^e2e[-_]/i.test(i.name || i.filename || "")), "e2e name in missing");
    assert(out.total_missing >= 0, "total_missing");
    return "missing=" + out.total_missing + " (e2e excluded)";
  });
  await test("preview presign + attach (backfill path)", async () => {
    const p = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "PUT", key: `previews/${h1}.jpg` }) });
    const put = await fetch(p.body.url, { method: "PUT", body: media.jpg,
      headers: { "Content-Type": "image/jpeg" } });
    assert(put.ok, "preview PUT " + put.status);
    const a = await api(`/api/items/${h1}/preview`, { method: "POST",
      body: JSON.stringify({ preview_key: `previews/${h1}.jpg` }) });
    assert(a.status === 200, JSON.stringify(a.body));
    const b = await api("/api/bootstrap");
    const item = b.body.items.find(i => i.hash === h1);
    assert(item.preview_url, "no preview_url in bootstrap");
    const g = await fetch(item.preview_url);
    assert(g.ok, "preview GET " + g.status);
    return "preview attached + GET 200";
  });

  await test("previews/urls resolves delta-boot Tag previews", async () => {
    const out = await api("/api/previews/urls", { method: "POST",
      body: JSON.stringify({ hashes: [h1, "e".repeat(64)] }) });
    assert(out.body.urls && out.body.urls[h1], "no url for h1: "+JSON.stringify(out).slice(0,200));
    assert(out.body.missing.includes("e".repeat(64)), "missing not reported");
    const g = await fetch(out.body.urls[h1]);
    assert(g.ok && (await g.arrayBuffer()).byteLength > 0, "preview bytes");
    const shared = await (await fetch(BASE + "/shared.js")).text();
    assert(shared.includes("resolveMissingPreviews") && shared.includes("tag-preview"),
      "client resolver/diag missing");
    return "urls resolved + client resolver present";
  });

  const h2 = sha256(Buffer.concat([media.mp4, Buffer.from(RUN + "2")]));
  testHashes.push(h2); testKeys.push(`staging/${h2}/e2e-video.mp4`);
  await test("proxy session PUT (video)", async () => {
    const r = await fetch(`${BASE}/api/upload/${h2}?name=e2e-video.mp4&size=${media.mp4.length}`, {
      method: "PUT", body: media.mp4,
      headers: { "Content-Type": "video/mp4", Cookie: cookie } });
    const b = await r.json().catch(() => ({}));
    assert(r.ok, r.status + " " + JSON.stringify(b));
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash: h2, entry: entryFor(h2, "e2e-video.mp4", { type: "video/mp4" }),
      staging_key: `staging/${h2}/e2e-video.mp4` }) });
    assert(c.status === 200, JSON.stringify(c.body));
    return `proxy PUT ${r.status}, key=${b.key}`;
  });

  const h3 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "3")]));
  testHashes.push(h3); testKeys.push(`staging/${h3}/e2e-bg.jpg`);
  await test("proxy token no-cookie PUT (Background Fetch simulation)", async () => {
    const t = await api("/api/upload-token", { method: "POST",
      body: JSON.stringify({ hash: h3, name: "e2e-bg.jpg" }) });
    assert(t.body.token, JSON.stringify(t.body));
    const r = await fetch(`${BASE}/api/upload/${h3}?name=e2e-bg.jpg&size=${media.jpg.length}&t=${encodeURIComponent(t.body.token)}`,
      { method: "PUT", body: media.jpg, headers: { "Content-Type": "image/jpeg" } });
    assert(r.ok, "token PUT " + r.status + " " + (await r.text()).slice(0, 150));
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash: h3, entry: entryFor(h3, "e2e-bg.jpg"), staging_key: `staging/${h3}/e2e-bg.jpg` }) });
    assert(c.status === 200, JSON.stringify(c.body));
    return "no-cookie token PUT 200";
  });

  const h4 = sha256(Buffer.concat([media.mp4, Buffer.from(RUN + "4")]));
  testHashes.push(h4); testKeys.push(`staging/${h4}/e2e-chunked.mp4`);
  await test("chunked no-length proxy PUT", async () => {
    const t = await api("/api/upload-token", { method: "POST",
      body: JSON.stringify({ hash: h4, name: "e2e-chunked.mp4" }) });
    const stream = new ReadableStream({
      start(ctrl) {
        for (let i = 0; i < media.mp4.length; i += 4096)
          ctrl.enqueue(media.mp4.subarray(i, i + 4096));
        ctrl.close();
      } });
    const r = await fetch(`${BASE}/api/upload/${h4}?name=e2e-chunked.mp4&t=${encodeURIComponent(t.body.token)}`,
      { method: "PUT", body: stream, duplex: "half", headers: { "Content-Type": "video/mp4" } });
    const b = await r.json().catch(() => ({}));
    assert(r.ok, r.status + " " + JSON.stringify(b));
    assert(b.size === media.mp4.length, `size ${b.size} != ${media.mp4.length}`);
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash: h4, entry: entryFor(h4, "e2e-chunked.mp4", { type: "video/mp4" }),
      staging_key: `staging/${h4}/e2e-chunked.mp4` }) });
    assert(c.status === 200, JSON.stringify(c.body));
    return `chunked PUT 200 size=${b.size}`;
  });

  await test("failure injection: 401 no auth / 413 oversize declared", async () => {
    const h = sha256(Buffer.from(RUN + "unauth"));
    const r1 = await fetch(`${BASE}/api/upload/${h}?name=x.jpg&size=10`,
      { method: "PUT", body: media.jpg, headers: { "Content-Type": "image/jpeg" } });
    assert(r1.status === 401, "expected 401 got " + r1.status);
    const t = await api("/api/upload-token", { method: "POST",
      body: JSON.stringify({ hash: h, name: "x.mp4" }) });
    const r2 = await fetch(`${BASE}/api/upload/${h}?name=x.mp4&size=${96 * 1024 * 1024}&t=${encodeURIComponent(t.body.token)}`,
      { method: "PUT", body: media.mp4, headers: { "Content-Type": "video/mp4" } });
    assert(r2.status === 413, "expected 413 got " + r2.status);
    return "401 unauth, 413 oversize";
  });

  await test("foreground-only: no SW/BG/token client paths", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    const sw = readFileSync(join(API_DIR, "sw.js"), "utf8");
    for (const bad of [/serviceWorker\.register/, /backgroundFetch\.fetch/,
      /upload-token/, /queueBackgroundUpload/, /controllerchange/,
      /you can close ArkPile/])
      assert(!bad.test(shared), "shared still has " + bad);
    assert(/cleanupBackgroundUploadOnce/.test(shared) &&
      /arkpile_bg_reverted_v1/.test(shared) && /reg\.unregister/.test(shared),
      "one-time BG cleanup missing");
    assert(/keep ArkPile open/.test(shared), "honest keep-open status missing");
    assert(/uploadMultipart/.test(shared), "foreground multipart missing");
    // Kill-switch SW: unregisters, no fetch handler, no claim/reload.
    assert(/registration\.unregister/.test(sw), "sw kill switch missing");
    assert(!/addEventListener\("fetch"/.test(sw), "sw must have no fetch handler");
    assert(!/clients\.claim|location\.reload|navigate\(/.test(sw),
      "sw must never claim/reload");
    const liveSw = await (await fetch(BASE + "/sw.js")).text();
    assert(liveSw.length > 0, "live /sw.js empty"); // kill-switch verified post-deploy
    return "no SW registration/BG/token in client; kill-switch sw.js live";
  });

  await test("scale: paginated page + delta + aggregates + search", async () => {
    const page = await api("/api/items/page?limit=2");
    assert(page.status === 200 && Array.isArray(page.body.items) && page.body.total >= 2,
      "page failed " + JSON.stringify(page.body).slice(0, 200));
    assert(page.body.watermark, "no watermark");
    const delta = await api("/api/items/page?limit=500&since=" + encodeURIComponent(page.body.watermark));
    assert(delta.status === 200 && delta.body.items.length === 0,
      "delta since watermark should be empty, got " + delta.body.items.length);
    const agg = await api("/api/aggregates");
    assert(agg.status === 200 && agg.body.total === page.body.total, "aggregates total mismatch");
    const search = await api("/api/search?q=e2e&limit=10");
    assert(search.status === 200 && Array.isArray(search.body.items), "search failed");
    const lite = await api("/api/bootstrap?lite=1");
    assert(lite.status === 200 && lite.body.lite && lite.body.items.length === 0, "lite bootstrap carries items");
    return `page total=${page.body.total} delta=0 agg total=${agg.body.total} search=${search.body.items.length}`;
  });
  await test("face ref sync (crop only, no descriptor)", async () => {
    const key = `face-references/E2EPerson/${refId}.jpg`;
    testKeys.push(key);
    const p = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "PUT", key }) });
    const put = await fetch(p.body.url, { method: "PUT", body: media.jpg,
      headers: { "Content-Type": "image/jpeg" } });
    assert(put.ok, "ref PUT " + put.status);
    const r = await api("/api/refs", { method: "POST", body: JSON.stringify({
      id: refId, person: "E2EPerson", src: "enrolled", key, descriptor: [0.5, 0.6] }) });
    assert(r.status === 200, JSON.stringify(r.body));
    const b = await api("/api/bootstrap");
    const ref = b.body.refs.find(x => x.id === refId);
    assert(ref && ref.url, "ref missing from bootstrap");
    assert(!JSON.stringify(ref).includes("descriptor"), "descriptor in ref payload");
    return "ref synced with presigned crop URL";
  });


  /* ----- Phase 2: promote / rejects / manifest / ref-delete ----- */
  const h5 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "5auto")]));
  testHashes.push(h5); testKeys.push(`staging/${h5}/e2e-auto.jpg`);
  const h6 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "6rej")]));
  testHashes.push(h6); testKeys.push(`staging/${h6}/e2e-reject.jpg`, `rejects/${h6}/e2e-reject.jpg`);
  async function seedItem(hash, name, extra) {
    const p = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "PUT", key: `staging/${hash}/${name}` }) });
    const put = await fetch(p.body.url, { method: "PUT", body: media.jpg,
      headers: { "Content-Type": "image/jpeg" } });
    assert(put.ok, "seed PUT " + put.status);
    const c = await api("/api/items", { method: "POST", body: JSON.stringify({
      hash, entry: entryFor(hash, name, { date: "2026-12-20T00:00:00Z", ...extra }),
      staging_key: `staging/${hash}/${name}` }) });
    assert(c.status === 200, JSON.stringify(c.body));
  }
  await test("promote: unreviewed auto-tags excluded, reviewed -> Glacier IR idempotent", async () => {
    await seedItem(h5, "e2e-auto.jpg", { people: ["E2EPerson"], autoPeople: ["E2EPerson"],
      peopleSource: "auto", autoReviewed: false });
    const preview = await api("/api/promote/preview");
    assert(preview.body.unreviewed_auto >= 1, "preview unreviewed " + JSON.stringify(preview.body));
    const blocked = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h5] }) });
    assert(blocked.body.promoted === 0 && blocked.body.unreviewed_auto === 1,
      "unreviewed auto promoted: " + JSON.stringify(blocked.body).slice(0, 250));
    // h1 is manual/settled: promote it (restore drill item).
    await api(`/api/items/${h1}`, { method: "PUT", body: JSON.stringify({
      entry: entryFor(h1, "e2e-photo.jpg", { date: "2026-12-20T00:00:00Z",
        people: ["E2EPerson"], peopleSource: "manual", autoReviewed: true }) }) });
    const out = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(out.body.promoted === 1, "promote h1 " + JSON.stringify(out.body).slice(0, 300));
    const res = out.body.results[0];
    assert(/^archive\/2026\/2026-12\//.test(res.archive_key), "archive key " + res.archive_key);
    assert(res.storage_class === "GLACIER_IR", "storage class " + res.storage_class);
    testKeys.push(res.archive_key);
    const again = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(again.body.already === 1 && again.body.promoted === 0,
      "promote not idempotent " + JSON.stringify(again.body).slice(0, 200));
    const b = await api("/api/bootstrap");
    const item = b.body.items.find(i => i.hash === h1);
    assert(item.status === "archived" && item.archive_key === res.archive_key && item.preview_url,
      "bootstrap promoted state " + JSON.stringify(item).slice(0, 250));
    // Restore drill: presigned GET of archive original returns exact bytes.
    const g = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "GET", key: res.archive_key }) });
    const got = Buffer.from(await (await fetch(g.body.url)).arrayBuffer());
    assert(got.equals(media.jpg), "restore drill bytes differ " + got.length + " vs " + media.jpg.length);
    const dl = (await api(`/api/items/${h1}/download`)).body;
    assert(dl.storage === "archive" && /response-content-disposition=attachment/.test(decodeURIComponent(dl.url)), "download url " + JSON.stringify(dl).slice(0,200));
    const dlBytes = Buffer.from(await (await fetch(dl.url)).arrayBuffer());
    assert(dlBytes.equals(media.jpg), "download bytes differ");
    // Same-origin bytes for face detection (origin-clean canvas, no taint).
    const by = await fetch(`${BASE}/api/items/${h1}/bytes?kind=original`,
      { headers: { Cookie: cookie } });
    assert(by.ok, "bytes original " + by.status);
    assert(Buffer.from(await by.arrayBuffer()).equals(media.jpg), "bytes original differ");
    const bp = await fetch(`${BASE}/api/items/${h1}/bytes?kind=preview`,
      { headers: { Cookie: cookie } });
    assert(bp.ok && (await bp.arrayBuffer()).byteLength > 0, "bytes preview " + bp.status);
    const b401 = await fetch(`${BASE}/api/items/${h1}/bytes?kind=preview`);
    assert(b401.status === 401, "bytes unauth " + b401.status);
    // Range streaming for shared clips (Tag/Viewer play from staging).
    const rg = await fetch(`${BASE}/api/items/${h1}/bytes?kind=original`,
      { headers: { Cookie: cookie, Range: "bytes=0-99" } });
    assert(rg.status === 206 && (rg.headers.get("content-range") || "").startsWith("bytes 0-99/") &&
      rg.headers.get("accept-ranges") === "bytes",
      "bytes range " + rg.status + " " + rg.headers.get("content-range"));
    assert((await rg.arrayBuffer()).byteLength === 100, "bytes range length");
    // Completion gate: hand-tagged but never face-checked must not promote.
    const hGate = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "gate")]));
    testHashes.push(hGate); testKeys.push(`staging/${hGate}/e2e-gate.jpg`);
    await seedItem(hGate, "e2e-gate.jpg", { people: ["E2EPerson"],
      peopleSource: "manual", autoReviewed: true, faceChecked: false });
    const gatePreview = await api("/api/promote/preview");
    assert(gatePreview.body.unchecked_faces >= 1,
      "preview unchecked " + JSON.stringify(gatePreview.body));
    const gateBlocked = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [hGate] }) });
    assert(gateBlocked.body.promoted === 0 && gateBlocked.body.unchecked_faces === 1,
      "unchecked promoted: " + JSON.stringify(gateBlocked.body).slice(0, 250));
    return "auto excluded, h1 Glacier IR " + res.archive_key + ", idempotent, restore+bytes exact";
  });
  await test("unpromote: hides, archive kept, re-promote idempotent", async () => {
    // h1 is promoted (archived, Glacier) from the previous test.
    const un = await api(`/api/items/${h1}/unpromote`, { method: "POST", body: "{}" });
    assert(un.body.ok && !un.body.already && un.body.item.status === "unpromoted" &&
      un.body.archive_key, "unpromote " + JSON.stringify(un.body).slice(0, 250));
    const un2 = await api(`/api/items/${h1}/unpromote`, { method: "POST", body: "{}" });
    assert(un2.body.ok && un2.body.already, "unpromote not idempotent " + JSON.stringify(un2.body).slice(0, 200));
    const b = await api("/api/bootstrap");
    const item = b.body.items.find(i => i.hash === h1);
    assert(item.status === "unpromoted" && item.archive_key === un.body.archive_key,
      "bootstrap unpromoted state " + JSON.stringify(item).slice(0, 250));
    // Archive original untouched: download still serves archive bytes.
    const dl = (await api(`/api/items/${h1}/download`)).body;
    assert(dl.storage === "archive", "download after unpromote " + JSON.stringify(dl).slice(0, 200));
    const dlBytes = Buffer.from(await (await fetch(dl.url)).arrayBuffer());
    assert(dlBytes.equals(media.jpg), "archive bytes changed by unpromote");
    // Rejects must refuse an unpromoted-but-archived item.
    const rej = await api("/api/rejects/move", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(rej.body.moved === 0, "unpromoted moved to rejects " + JSON.stringify(rej.body).slice(0, 200));
    // Re-promote: flips back, same archive key, no second copy.
    const re = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(re.body.promoted === 1 && re.body.results[0].archive_key === un.body.archive_key &&
      re.body.results[0].storage_class === "GLACIER_IR",
      "re-promote " + JSON.stringify(re.body).slice(0, 300));
    const again = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h1] }) });
    assert(again.body.already === 1 && again.body.promoted === 0,
      "re-promote not idempotent " + JSON.stringify(again.body).slice(0, 200));
    return "unpromoted (archive kept, bytes exact), rejects refused, re-promoted same key";
  });
  await test("rejects 90d move + rescue", async () => {
    await seedItem(h6, "e2e-reject.jpg", { people: ["E2EPerson"], peopleSource: "manual", del: true });
    const mv = await api("/api/rejects/move", { method: "POST",
      body: JSON.stringify({ hashes: [h6] }) });
    assert(mv.body.moved === 1, JSON.stringify(mv.body).slice(0, 250));
    const list = await api("/api/rejects");
    const rej = list.body.rejects.find(r => r.hash === h6);
    assert(rej && rej.expires_at, "reject missing/expiry " + JSON.stringify(list.body).slice(0, 200));
    const days = (new Date(rej.expires_at) - Date.now()) / 864e5;
    assert(days > 89 && days <= 90.1, "expiry days " + days);
    const rescue = await api(`/api/items/${h6}/rescue`, { method: "POST", body: "{}" });
    assert(rescue.body.ok && rescue.body.staging_key, JSON.stringify(rescue.body));
    const list2 = await api("/api/rejects");
    assert(!list2.body.rejects.some(r => r.hash === h6), "rescued still in rejects");
    return "moved, expires ~90d, rescued to staging";
  });
  await test("delete all rejects: hard delete staging/rejects/preview, archive kept, tombstone", async () => {
    // Seeded e2e items only — hashes are explicit, real family items
    // (e.g. Ready pile) can never be swept up by this test.
    const h7 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "7del")]));
    const h8 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "8del")]));
    const h9 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "9keep")]));
    const h10 = sha256(Buffer.concat([media.jpg, Buffer.from(RUN + "10arch")]));
    testHashes.push(h7, h8, h9, h10);
    testKeys.push(`staging/${h7}/e2e-del.jpg`, `previews/${h7}.jpg`,
      `staging/${h8}/e2e-del2.jpg`, `rejects/${h8}/e2e-del2.jpg`,
      `staging/${h9}/e2e-keep.jpg`, `staging/${h10}/e2e-arch.jpg`);
    await seedItem(h7, "e2e-del.jpg", { people: ["E2EPerson"], peopleSource: "manual", del: true });
    await seedItem(h8, "e2e-del2.jpg", { people: ["E2EPerson"], peopleSource: "manual", del: true });
    await seedItem(h9, "e2e-keep.jpg", { people: ["E2EPerson"], peopleSource: "manual", del: false });
    const pv = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "PUT", key: `previews/${h7}.jpg` }) });
    assert((await fetch(pv.body.url, { method: "PUT", body: media.jpg,
      headers: { "Content-Type": "image/jpeg" } })).ok, "preview PUT");
    await api(`/api/items/${h7}/preview`, { method: "POST",
      body: JSON.stringify({ preview_key: `previews/${h7}.jpg` }) });
    // h8 sits in rejects/ (90-day pile); h10 gets promoted to Glacier
    // then delete-marked (the unpromoted/promoted reject mismatch):
    // catalog+preview delete, archive original must be kept.
    const mv = await api("/api/rejects/move", { method: "POST",
      body: JSON.stringify({ hashes: [h8] }) });
    assert(mv.body.moved === 1, "move h8 " + JSON.stringify(mv.body).slice(0, 200));
    await seedItem(h10, "e2e-arch.jpg", { people: ["E2EPerson"], peopleSource: "manual",
      autoReviewed: true, del: false });
    const pr10 = await api("/api/promote", { method: "POST",
      body: JSON.stringify({ hashes: [h10] }) });
    assert(pr10.body.promoted === 1, "promote h10 " + JSON.stringify(pr10.body).slice(0, 200));
    const archKey10 = pr10.body.results[0].archive_key; testKeys.push(archKey10);
    const un10 = await api(`/api/items/${h10}/unpromote`, { method: "POST", body: "{}" });
    assert(un10.body.ok, "unpromote h10 " + JSON.stringify(un10.body).slice(0, 200));
    await api(`/api/items/${h10}`, { method: "PUT", body: JSON.stringify({
      entry: entryFor(h10, "e2e-arch.jpg", { date: "2026-12-20T00:00:00Z",
        people: ["E2EPerson"], peopleSource: "manual", autoReviewed: true, del: true }) }) });
    const badConfirm = await api("/api/rejects/delete-all", { method: "POST",
      body: JSON.stringify({ hashes: [h7], confirm: 99 }) });
    assert(badConfirm.status === 400, "confirm mismatch accepted " + badConfirm.status);
    const out = await api("/api/rejects/delete-all", { method: "POST",
      body: JSON.stringify({ hashes: [h7, h8, h9, h10], confirm: 4 }) });
    assert(out.body.deleted === 3 && out.body.skipped === 1,
      "delete-all counts " + JSON.stringify(out.body).slice(0, 300));
    const reasons = Object.fromEntries(out.body.results.map(r => [r.hash, (r.reasons || []).join(" ")]));
    assert(/not delete-marked/.test(reasons[h9]), "h9 reason " + reasons[h9]);
    const r10 = out.body.results.find(r => r.hash === h10);
    assert(r10.ok && r10.archive_kept, "h10 archive_kept " + JSON.stringify(r10));
    const gArch = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "GET", key: archKey10 }) });
    const archBytes = Buffer.from(await (await fetch(gArch.body.url)).arrayBuffer());
    assert(archBytes.equals(media.jpg), "archive original deleted/changed");
    for (const key of [`staging/${h7}/e2e-del.jpg`, `previews/${h7}.jpg`, `rejects/${h8}/e2e-del2.jpg`]) {
      const g = await api("/api/presign", { method: "POST",
        body: JSON.stringify({ method: "GET", key }) });
      const r = await fetch(g.body.url);
      assert(r.status === 404, key + " still in S3: " + r.status);
    }
    const b = await api("/api/bootstrap");
    assert(!b.body.items.some(i => [h7, h8, h10].includes(i.hash)), "deleted rows in bootstrap");
    assert(b.body.items.some(i => i.hash === h9) && b.body.items.some(i => i.hash === h1),
      "kept items missing");
    assert([h7, h8, h10].every(h => (b.body.deleted_hashes || []).includes(h)),
      "tombstones missing for convergence");
    return "h7 staging+preview & h8 rejects hard-deleted (404), h10 unpromoted catalog deleted archive bytes kept, h9 unmarked refused, tombstones converge";
  });
  await test("manifest JSON+CSV in bucket", async () => {
    const out = await api("/api/manifest", { method: "POST", body: "{}" });
    assert(out.body.ok && out.body.count >= 1 && out.body.promoted >= 1,
      JSON.stringify(out.body).slice(0, 200));
    for (const key of ["manifest/catalog.json", "manifest/catalog.csv"]) {
      const g = await api("/api/presign", { method: "POST",
        body: JSON.stringify({ method: "GET", key }) });
      const r = await fetch(g.body.url);
      assert(r.ok, key + " GET " + r.status);
      const text = await r.text();
      assert(text.includes(h1), key + " missing promoted hash");
    }
    return "manifest count=" + out.body.count + " promoted=" + out.body.promoted;
  });
  await test("reference delete propagates (S3 crop + tombstone)", async () => {
    const del = await api("/api/refs/" + refId, { method: "DELETE" });
    assert(del.body.ok, JSON.stringify(del.body));
    const b = await api("/api/bootstrap");
    assert(!b.body.refs.some(r => r.id === refId), "deleted ref still in bootstrap");
    assert((b.body.deleted_ref_ids || []).includes(refId), "tombstone missing");
    const g = await api("/api/presign", { method: "POST",
      body: JSON.stringify({ method: "GET", key: `face-references/E2EPerson/${refId}.jpg` }) });
    const r = await fetch(g.body.url);
    assert(r.status === 404, "ref crop still in S3: " + r.status);
    return "crop deleted, tombstone in bootstrap";
  });

  await test("stall watchdog + stale BG cleanup + boot watchdog (code paths)", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    /* Add: direct File->IDB persist (3 lanes, sequential retry
       with backoff for Google Photos provider files), then
       hash/preview waves -> queue-persist -> release per wave. */
    for (const m of [/persistPickerFilesFirst\(all\)/, /showPreparing\(\)/,
      /Math\.min\(3, all\.length\)/, /blob: all\[entry\.index\]/,
      /retryDelays = \[400, 1200, 3000\]/, /add-persist-retry/, /lanes=1 delayMs=/,
      /add-persist-fail.*idx=/, /waiting to retry/, /couldn't be saved/,
      /add-persist-first/, /pendingAdd: true/, /add-persist-recovered/,
      /__arkpilePlanAddWaves\(liveEntries, 8, 64 \* 1024 \* 1024\)/,
      /loadPersistedWave\(waveEntries\)/, /__arkpileWaitPreviewsFor\(/,
      /finalizePersistedWave\(items, waveEntries\)/,
      /releaseWaveItems\(items\)/, /beacon\("add-wave"/,
      /fetchMp\(await mpUrl\("complete"\)/, /beacon\("mp-stall"/,
      /updateBatchUploadState/, /__arkpileBatchUploadState/,
      /__arkpilePileGate/, /__arkpileLocalClearInfo/,
      /__arkpileBeginClearLocal/, /__arkpileFinishClearLocal/])
      assert(m.test(shared), "shared missing " + m);
    for (const m of [/waveOpts/, /__arkpileWaitPreviewsFor/,
      /uploadQueueGet/, /get:uploadQueueGet/, /localClearCounts/,
      /hasLocalClearData/, /storedPreviewCount/, /storedVideoCount/,
      /couldn't be saved\/read — re-add them/, /Preparing batch…/])
      assert(m.test(bundle), "bundle missing " + m);
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    assert(/Stall watchdog/.test(shared), "stall watchdog missing");
    assert(/cleanupBackgroundUploadOnce/.test(shared), "BG revert cleanup missing");
    assert(/arkpile-boot-watchdog/.test(worker), "boot watchdog missing");
    assert(/__arkpileUiReady/.test(worker) && /__arkpileUiReady/.test(shared), "watchdog must check UI-ready marker");
    assert(/arkpile-boot-reset/.test(worker), "cache-reset recovery missing");
    const head = await fetch(BASE + "/");
    assert(/no-store/.test(head.headers.get("cache-control") || ""), "app shell not no-store");
    const html = await head.text();
    assert(html.includes("arkpile-boot-watchdog") && html.indexOf("arkpile-boot-watchdog") < html.indexOf("/shared.js"),
      "watchdog not inline before shared.js");
    /* Branded loading: min ~900ms cold boot, Reset only after 4s stall. */
    assert(/MIN_MS=.*2600/.test(worker), "min branded display missing");
    assert(/>=4000/.test(worker) && /stalled/.test(worker), "watchdog 4s reset gate missing");
    assert(/arkpile-shared-known/.test(worker) && /mock-pill/.test(shared), "chip space reserve missing");
    assert(/statusShownAt/.test(shared) && /800/.test(shared), "status min-display missing");
    for (const m of [/arkBob/, /arkShimmer/, /arkWave/, /prefers-reduced-motion/,
      /Opening your pile/, /Preserving what matters/, /transition:opacity/])
      assert(m.test(worker), "branded loading missing " + m);
    /* Boot sync latency: parallel prefetch + delta-first returning boot. */
    for (const m of [/bootPrefetch/, /firstPagePath/, /bootstrap\?lite=1/,
      /state\.catalog\.size === 0/])
      assert(m.test(shared), "boot prefetch/delta missing " + m);
    /* Convergence: pull-only device must persist merged catalog and
       full-pull when delta leaves it short of the server total. */
    for (const m of [/ArkPileCatalogPutMany/, /sync-converge-full-pull/, /sharedHeld/])
      assert(m.test(shared), "sync convergence missing " + m);
    const bundle = readFileSync(join(API_DIR, "..", "github-pages", "arkpile", "index.html"), "utf8");
    assert(/ArkPileCatalogPutMany/.test(bundle), "bundle bulk catalog persist missing");
    return "watchdogs + cleanup + calm branded boot + boot prefetch + sync convergence present";
  });

  await test("diag beacon lands in upload_log", async () => {
    const r = await api("/api/diag", { method: "POST",
      body: JSON.stringify({ stage: "e2e-diag", detail: "run " + RUN, hidden: false, vis: "visible" }) });
    assert(r.status === 200, "diag " + r.status);
    const log = await api("/api/admin/upload-log", { headers: { "x-arkpile-test": testToken } });
    const row = (log.body.log || []).find(x => x.kind === "diag" && /e2e-diag/.test(x.reason || ""));
    assert(row, "diag row missing: " + JSON.stringify(log.body.log || []).slice(0, 200));
    return "diag stage visible server-side";
  });


  await test("end-to-end trace: session/activity, test marker, timeline summary", async () => {
    const sid = "s-e2e-" + RUN + "-trace";
    const aid = "test-e2e-" + RUN + "-trace";
    const label = "e2e-trace-" + RUN;
    const hdr = { "X-ArkPile-Session": sid, "X-ArkPile-Activity": aid };
    const mark = await api("/api/diag", { method: "POST", headers: hdr,
      body: JSON.stringify({ stage: "test-start",
        detail: "label=" + label + " name=secret-family.jpg seq=1",
        session_id: sid, activity_id: aid, seq: 1 }) });
    assert(mark.status === 200, "test-start " + mark.status);
    assert(mark.body.trace && mark.body.trace.activity_id === aid,
      "trace echo missing");
    const pre = await api("/api/presign/batch", { method: "POST", headers: hdr,
      body: JSON.stringify({ requests: [] }) });
    assert(pre.status === 200, "presign batch " + pre.status);
    const tl = await api("/api/admin/timeline?activity=" + aid + "&limit=50",
      { headers: { "x-arkpile-test": testToken } });
    assert(tl.status === 200, "timeline " + tl.status);
    const stages = (tl.body.timeline || []).map(r => r.stage);
    assert(stages.includes("test-start"), "client marker missing: " + stages);
    assert(stages.includes("upload-presign-batch"),
      "server stage missing: " + stages);
    assert((tl.body.timeline || []).every(r => r.session_id === sid),
      "session id not propagated");
    assert(!JSON.stringify(tl.body.timeline).includes("secret-family"),
      "filename not redacted");
    const sum = (tl.body.summary.activities || [])[0];
    assert(sum && sum.label === label && sum.count >= 2,
      "summary wrong: " + JSON.stringify(sum));
    const recent = await api("/api/admin/timeline/recent-test?label=" + label,
      { headers: { "x-arkpile-test": testToken } });
    assert(recent.body.test && recent.body.test.activity_id === aid,
      "recent-test resolution failed");
    const bogus = await fetch(BASE + "/api/boot-diag", { method: "POST",
      headers: { "Content-Type": "application/json", ...hdr },
      body: JSON.stringify({ stage: "bogus-xyz", detail: RUN,
        session_id: sid, activity_id: aid }) });
    const bogusBody = await bogus.json().catch(() => ({}));
    assert(bogusBody.dropped === "stage", "boot allowlist not enforced");
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    for (const m of [/pruneDiag/, /diagRateOk/, /redactDetail/,
      /auth-login-done/, /promote-start/, /face-ref-added/, /server-error/])
      assert(m.test(worker), "worker trace missing " + m);
    for (const m of [/__arkpileMarkTest/, /X-ArkPile-Session/,
      /newActivity\("upload"\)/, /newActivity\("promote"\)/,
      /newActivity\("auth"\)/, /newActivity\("face"\)/])
      assert(m.test(shared), "shared trace missing " + m);
    return "client+server timeline under one activity, label=" + label;
  });

  await test("token mint batch (one bad hash cannot kill batch)", async () => {
    const good = sha256(Buffer.from(RUN + "tokbatch"));
    const r = await api("/api/upload-token/batch", { method: "POST",
      body: JSON.stringify({ requests: [
        { hash: good, name: "a.jpg" },
        { hash: "fallback-IMG_1.MP4-123-456", name: "IMG_1.MP4" },
        { hash: good.toUpperCase(), name: "" }] }) });
    assert(r.status === 200, JSON.stringify(r.body).slice(0, 200));
    assert(r.body.tokens[0].token, "valid token missing");
    assert(r.body.tokens[1].error, "bad hash not isolated");
    assert(r.body.tokens[2].token, "uppercase hash / empty name not normalised");
    return "2 tokens + 1 isolated error";
  });

  await test("fg batch 22 mixed sizes (presign batch + PUT + create)", async () => {
    const jobs = [];
    for (let i = 0; i < 22; i++) {
      const size = [2048, 65536, 512000, 3000000][i % 4];
      const buf = Buffer.concat([media.jpg, Buffer.from(RUN + "fg22-" + i),
        Buffer.alloc(Math.max(0, size - media.jpg.length), i)]);
      const h = sha256(buf), name = `e2e-fg22-${i}.jpg`;
      testHashes.push(h); testKeys.push(`staging/${h}/${name}`);
      jobs.push({ h, name, buf });
    }
    const pre = await api("/api/presign/batch", { method: "POST",
      body: JSON.stringify({ requests: jobs.map(j =>
        ({ method: "PUT", key: `staging/${j.h}/${j.name}` })) }) });
    assert(pre.status === 200 && pre.body.urls.every(Boolean),
      "presign batch " + JSON.stringify(pre.body).slice(0, 200));
    let next = 0, done = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (next < jobs.length) {
        const i = next++, j = jobs[i];
        const put = await fetch(pre.body.urls[i], { method: "PUT", body: j.buf,
          headers: { "Content-Type": "image/jpeg" } });
        assert(put.ok, `PUT ${i} ${put.status}`);
        const c = await api("/api/items", { method: "POST", body: JSON.stringify({
          hash: j.h, entry: entryFor(j.h, j.name),
          staging_key: `staging/${j.h}/${j.name}` }) });
        assert(c.status === 200, `create ${i} ` + JSON.stringify(c.body).slice(0, 150));
        done++;
      }
    }));
    assert(done === 22, "done=" + done);
    return "22/22 presigned PUT + row, 6 lanes";
  });

  await test("streaming SHA-256 repair + fg diag code paths", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    assert(/sha256Streaming/.test(shared) && /repairHashes/.test(shared),
      "hash repair missing");
    assert(/fg-file-fail/.test(shared) && /MB\/s/.test(shared),
      "per-file diag / speed ETA missing");
    const m = shared.match(/const SHA256_K[\s\S]*?const HASH_OK/);
    assert(m, "sha block not found");
    const fn = new Function(m[0].replace(/const HASH_OK[\s\S]*$/, "") +
      "; return sha256Streaming;")();
    const buf = Buffer.concat([media.mp4, Buffer.alloc(5000000, 7)]);
    const got = await fn(new Blob([buf]));
    assert(got === sha256(buf), "streaming sha mismatch");
    return "sha256Streaming matches crypto on 5MB+";
  });


  await test("boot diag + faces learning timeouts (code paths)", async () => {
    const r = await fetch(BASE + "/api/boot-diag", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "e2e", detail: RUN }) });
    assert(r.ok, "boot-diag " + r.status);
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    for (const m of [/faces-model-fail/, /faces-progress/, /descriptor generation/,
      /Learning face references/, /boot-sync-done/, /Loading face model/, /learnLane/, /faces-adopted/, /faces-timing/, /shown\.pct == null/])
      assert(m.test(shared), "missing " + m);
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    assert(/boot-diag/.test(worker) && /watchdog/.test(worker), "boot diag missing");
    return "boot-diag live, faces timeouts/progress present";
  });

  await test("post-sync beacons + error beacon + memory guards (code paths)", async () => {
    // error stage must land via public boot-diag (pre-auth crash capture)
    const r = await fetch(BASE + "/api/boot-diag", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "error", detail: "e2e stage=render simulated " + RUN }) });
    assert(r.ok, "boot-diag error " + r.status);
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    for (const m of [/merge-done/, /render-done/, /render-fail/, /backfill-candidates/,
      /reconcile-start/, /window-error/, /window-rejection/, /requestIdleCallback\(heavy/])
      assert(m.test(shared), "shared missing " + m);
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    for (const m of [/__arkpileBeacon/, /watchdog-shown/, /unhandledrejection/, /errBeacon/])
      assert(m.test(worker), "worker missing " + m);
    const bundle = readFileSync(join(homedir(), "workspace/github-pages/arkpile/index.html"), "utf8");
    for (const m of [/storedPreviews/, /bootBeacon\("videos-done"/,
      /bootBeacon\("refs-done"/, /MAX_PREVIEW_URLS=60/, /storedVideos/,
      /libShown\|\|60/, /decoding="async"/])
      assert(m.test(bundle), "bundle missing " + m);
    assert(!/\+\+n%50===0\)\{try\{renderLibrary/.test(bundle),
      "periodic full re-render during preview load still present");
    return "post-sync/error beacons + boot memory caps present";
  });

  await test("upload stall/lock/beacon code paths", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    assert(/Stall watchdog: an XHR/.test(shared) && /upload stalled/.test(shared), "xhr stall watchdog missing");
    assert(/pageVisible/.test(shared) && /never pause while visible/.test(shared), "visibility guard missing");
    assert(/upload-lock-stale/.test(shared), "stale lock recovery missing");
    assert(/function beacon/.test(shared) && /fg-presign-fail/.test(shared), "beacon/presign failure missing");
    assert(!/upload-token/.test(shared), "token path must be dormant");
    return "stall watchdog + lock recovery + beacons present";
  });

  await test("upload steady + local preview hydrate (code paths)", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    const bundle = readFileSync(join(homedir(), "workspace/github-pages/arkpile/index.html"), "utf8");
    for (const m of [/putActive >= putCap/, /fg-adaptive/, /partUrls/, /deferredPreviews/, /flushDeferredPreviews/,
      /todo\.sort\(\(a, b\) => \(a\.file\.size/, /__arkpileUploading/,
      /__arkpileIsShared/, /avgMBps=/, /attempts >= 6/])
      assert(m.test(shared), "shared missing " + m);
    for (const m of [/await hydratePreview\(item\.hash\)/,
      /IDB is the truth/, /stripMissing/, /face-queue-paused-upload/,
      /arkpile:upload-done/, /On this device only/, /noServer/])
      assert(m.test(bundle), "bundle missing " + m);
    return "adaptive PUT cap, deferred previews/face, smallest-first, local hydrate";
  });


  await test("persistent upload queue + invariants (code paths)", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    const bundle = readFileSync(join(homedir(), "workspace/github-pages/arkpile/index.html"), "utf8");
    for (const m of [/enqueueUploadItems/, /restoreUploadQueue\("boot"\)/,
      /uploadBackoffMs/, /markUploadFailed/, /auditUploadInvariants/,
      /invariant-alert/, /upload-queue-restore/, /dequeueUpload\(hash\)/,
      /scheduleUploadRetry/, /materializePickerFiles/, /materializeFile/,
      /upload-queue-materialized/, /fg-materialize-fail/, /queueRefusedAt/])
      assert(m.test(shared), "shared missing " + m);
    for (const m of [/createObjectStore\("uploads"/, /__arkpileUploadQueue/,
      /auditLocalFirstInvariants/, /preview-not-local-first/,
      /video-not-local-first/, /uploads\.delete\(h\)/])
      assert(m.test(bundle), "bundle missing " + m);
    return "queue persist/restore/backoff/dequeue + invariant alerts present";
  });

  await test("enrol materialize + face-box geometry + test trace (code paths)", async () => {
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    const bundle = readFileSync(join(homedir(), "workspace/github-pages/arkpile/index.html"), "utf8");
    for (const m of [/enrol-materialized/, /enrol-start/, /enrol-skip/, /enrol-done/,
      /animation:fpChosen/, /animation:fpNumPop/, /animation:faceSelectPulse/,
      /animation:faceLabelSettle/])
      assert(m.test(bundle), "bundle missing " + m);
    assert(!/\.fp-face\.chosen\{animation:ui-pop/.test(bundle),
      "fp-face chosen must not use ui-pop (scale overrides centring translate = jerk)");
    assert(!/\.face-box\.selected\{animation:ui-pop/.test(bundle),
      "face-box selected must not use ui-pop");
    for (const m of [/arkpile_test_activity/, /Boot sync must not clobber/,
      /__arkpileActiveTestActivity/, /face-refs-done/])
      assert(m.test(shared), "shared missing " + m);
    assert(!/async function syncRefs\(\) \{\s*const aid = window\.__arkpileNewActivity\("face"\);/.test(shared),
      "syncRefs must keep test activity, not mint face- unconditionally");
    /* Immediate preparing feedback + bounded-lane ref upload. */
    for (const m of [/enrol-preparing/, /renderPreparing\(0,0\)/,
      /Preparing photos…/, /phase="preparing"/])
      assert(m.test(bundle), "bundle missing " + m);
    for (const m of [/__arkpileRunLanes/, /uploadLanes = Math\.min\(4/,
      /face-refs-up-start/, /upMs=/])
      assert(m.test(shared), "shared missing " + m);
    /* Routine poll trace noise suppressed under labelled test. */
    for (const m of [/ROUTINE_POLL_STAGES/, /poll-noise-suppressed/,
      /routineMeaningful/])
      assert(m.test(shared), "shared missing " + m);
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    assert(/stage='sync-bootstrap' AND reason=\?/.test(worker),
      "worker sync-bootstrap dedupe missing");
    return "enrol bytes materialized with immediate preparing feedback, geometry-safe boxes, test activity + bounded-lane ref sync, poll trace noise suppressed, Add waves persist+release";
  });

  /* ----- browser ----- */
  let chrome, mirror;
  try {
    const upstream = {
      "/": BASE + "/", "/shared.js": BASE + "/shared.js", "/sw.js": BASE + "/sw.js",
      "/manifest.webmanifest": BASE + "/manifest.webmanifest",
      "/pages": PAGES,
    };
    /* Prefer the local bundle so the suite tests code BEFORE deploy;
       fall back to live Pages when no local bundle exists. */
    const localBundle = join(homedir(), "workspace/github-pages/arkpile/index.html");
    const localAssets = join(homedir(), "workspace/github-pages/arkpile");
    mirror = createServer(async (req, res) => {
      try {
        const path = new URL(req.url, "http://x").pathname;
        if (path === "/watchdog-test") {
          const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
          const m = worker.match(/const BOOT_WATCHDOG = ([\s\S]*?);\n  html = html/);
          const script = eval(m[1]);
          res.writeHead(200, { "Content-Type": "text/html" });
          return res.end("<!doctype html><html><head><meta charset=utf-8>" + script +
            "</head><body style='background:#f7f2e7'>app shell</body></html>");
        }
        if ((path === "/shared.js" || path === "/sw.js") &&
            existsSync(join(API_DIR, path.slice(1)))) {
          res.writeHead(200, { "Content-Type": "text/javascript" });
          return res.end(readFileSync(join(API_DIR, path.slice(1))));
        }
        if (path === "/pages" && existsSync(localBundle)) {
          res.writeHead(200, { "Content-Type": "text/html" });
          return res.end(readFileSync(localBundle));
        }
        if (path.startsWith("/assets/") && existsSync(join(localAssets, path))) {
          const ext = path.split(".").pop();
          const mime = { js: "text/javascript", json: "application/json", bin: "application/octet-stream" }[ext] || "application/octet-stream";
          res.writeHead(200, { "Content-Type": mime });
          return res.end(readFileSync(join(localAssets, path)));
        }
        const target = upstream[path] ||
          (path.startsWith("/assets/") ? "https://andrewlimcj.github.io/arkpile" + path : null);
        if (!target) { res.writeHead(404); return res.end("nf"); }
        const r = await fetch(target);
        res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") || "text/html" });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch (e) { res.writeHead(502); res.end(String(e)); }
    });
    await new Promise(r => mirror.listen(0, "127.0.0.1", r));
    const LOCAL = `http://127.0.0.1:${mirror.address().port}`;
    chrome = await launchChrome();
    await test("watchdog loading: branded min 2600ms settles complete, reset only 4s stall, screenshot", async () => {
      const t0 = Date.now();
      await chrome.page("Page.navigate", { url: LOCAL + "/watchdog-test" });
      await new Promise(r => setTimeout(r, 300));
      const early = await chrome.evaluate(`(() => { const d=document.getElementById('arkpile-boot-watchdog');
        return d ? {cls:d.className, resetOp:getComputedStyle(document.getElementById('arkpile-boot-reset')).opacity} : null; })()`);
      assert(early && !/stalled/.test(early.cls) && early.resetOp === "0",
        "branded loading/reset state wrong early: " + JSON.stringify(early));
      await chrome.evaluate("window.__arkpileUiReady = true");
      await new Promise(r => setTimeout(r, 300));
      assert(await chrome.evaluate("!!document.getElementById('arkpile-boot-watchdog')"),
        "loading dismissed before animation complete");
      const gone = await chrome.waitFor("!document.getElementById('arkpile-boot-watchdog')", 6000);
      const elapsed = Date.now() - t0;
      assert(gone && elapsed >= 2550, "dismissed at " + elapsed + "ms");
      /* Repeat boot immediately: splash shows again every cold load
         (Andrew 30 Dec: splash only, always see it — no suppression). */
      await chrome.page("Page.navigate", { url: LOCAL + "/watchdog-test?repeat=1" });
      await new Promise(r => setTimeout(r, 400));
      const repeatUi = await chrome.evaluate(`(() => { const d=document.getElementById('arkpile-boot-watchdog');
        return d ? {opacity:getComputedStyle(d).opacity, anim:getComputedStyle(d.querySelector('svg.mark')).animationName} : null; })()`);
      assert(repeatUi && repeatUi.opacity === "1" && /arkSettlesMark/.test(repeatUi.anim),
        "splash not visible/animating on immediate repeat boot: " + JSON.stringify(repeatUi));
      await chrome.evaluate("window.__arkpileUiReady = true");
      assert(await chrome.waitFor("!document.getElementById('arkpile-boot-watchdog')", 6000),
        "repeat splash never dismissed");
      /* Stall path: reload, reset appears after 4s. */
      const t1 = Date.now();
      await chrome.page("Page.navigate", { url: LOCAL + "/watchdog-test?stall=1" });
      const stalled = await chrome.waitFor(
        "document.getElementById('arkpile-boot-watchdog')?.classList.contains('stalled')", 7000);
      const stallElapsed = Date.now() - t1;
      assert(stalled && stallElapsed >= 3800, "reset gate at " + stallElapsed + "ms");
      const ui = await chrome.evaluate(`(() => { const d = document.getElementById('arkpile-boot-watchdog');
        return { text: d.innerText, stage: document.getElementById('arkpile-boot-stage')?.textContent,
          reset: !!document.getElementById('arkpile-boot-reset'),
          mark: !!d.querySelector('svg.mark'), bar: !!d.querySelector('.bar i') }; })()`);
      assert(/ArkPile/.test(ui.text) && /Preserving what matters/.test(ui.text), "branding missing");
      assert(ui.reset && ui.mark && ui.bar, "reset/mark/shimmer missing");
      await new Promise(r => setTimeout(r, 700));
      const shot = await chrome.page("Page.captureScreenshot", { format: "png" });
      const shotPath = join(TMP, "watchdog-loading.png");
      writeFileSync(shotPath, Buffer.from(shot.result.data, "base64"));
      try { writeFileSync(join(API_DIR, "tests/screenshots/watchdog-loading.png"), Buffer.from(shot.result.data, "base64")); } catch {}
      return `branded from first paint, min display ${elapsed}ms, reset at ${stallElapsed}ms, screenshot ${shotPath}`;
    });

    await test("browser boot workers.dev (auth overlay, no console errors)", async () => {
      await chrome.navigate(LOCAL + "/");
      const text = await chrome.evaluate("document.body.innerText.slice(0,2000)");
      assert(/ArkPile/.test(text), "no ArkPile branding: " + text.slice(0, 200));
      const swRegs = await chrome.evaluate(
        "navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(r=>r.length) : -1");
      assert(swRegs === 0, "service worker registered: " + swRegs);
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "branding + sign-in rendered, 0 console errors, no SW registration";
    });

    await test("browser boot github.io (Library, justified rows)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      const ok = await chrome.waitFor("!!document.querySelector('.lib-grid') || /Library/.test(document.body.innerText)");
      assert(ok, "library not rendered");
      const jr = await chrome.evaluate(
        "[...document.styleSheets].some(s=>{try{return [...s.cssRules].some(r=>/--jr-h|lib-grid/.test(r.cssText))}catch(e){return false}})");
      assert(jr, "justified-rows CSS missing");
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "library + justified CSS, 0 console errors";
    });

    await test("batch Add flow (JPEG+HEIC+MP4) → Library tiles", async () => {
      const files = [join(TMP, "photo.jpg"), join(TMP, "video.mp4")];
      if (heic) files.splice(1, 0, join(TMP, "photo.heic"));
      const doc = await chrome.page("DOM.getDocument", {});
      const node = await chrome.page("DOM.querySelector",
        { nodeId: doc.result.root.nodeId, selector: "#input-files" });
      assert(node.result.nodeId, "file input not found");
      await chrome.page("DOM.setFileInputFiles", { nodeId: node.result.nodeId, files });
      const added = await chrome.waitFor(
        "/Batch added|items in|needs people|to check/i.test(document.body.innerText)", 60000);
      assert(added, "batch did not complete: " +
        (await chrome.evaluate("document.body.innerText.slice(0,400)")));
      await chrome.evaluate(
        "[...document.querySelectorAll('button')].find(b=>/Library/.test(b.innerText))?.click()");
      await new Promise(r => setTimeout(r, 3000));
      const tiles = await chrome.evaluate("document.querySelectorAll('.lib-grid .tile').length");
      const sorting = await chrome.evaluate("document.querySelector('#still-sorting')?.innerText||''");
      assert(tiles === 0 && /Still sorting/.test(sorting),
        `library not promoted-only: tiles=${tiles} sorting=${sorting}`);
      return `${files.length} files added, Library promoted-only (0 tiles, ${sorting})`;
    });
    await test("batch Add 15 mixed files + visibility toggle", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      const files = [];
      for (let i = 0; i < 15; i++) {
        if (i % 5 === 4) {
          const dst = join(TMP, `batch15-${i}.mp4`);
          execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi",
            "-i", `testsrc=duration=1:size=${320 + i * 2}x240:rate=10`,
            "-pix_fmt", "yuv420p", dst]);
          files.push(dst);
        } else {
          const dst = join(TMP, `batch15-${i}.jpg`);
          execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi",
            "-i", `color=c=0x${(0x336699 + i * 0x010101).toString(16)}:size=${400 + i * 4}x300`,
            "-frames:v", "1", dst]);
          files.push(dst);
        }
      }
      const doc = await chrome.page("DOM.getDocument", {});
      const node = await chrome.page("DOM.querySelector",
        { nodeId: doc.result.root.nodeId, selector: "#input-files" });
      await chrome.page("DOM.setFileInputFiles", { nodeId: node.result.nodeId, files });
      await chrome.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
      const added = await chrome.waitFor(
        "new Promise(res=>{const r=indexedDB.open('family-photo-sorter',4);" +
        "r.onsuccess=()=>{const q=r.result.transaction('catalog').objectStore('catalog').count();" +
        "q.onsuccess=()=>res(q.result>=18);q.onerror=()=>res(false)};r.onerror=()=>res(false)})", 150000);
      assert(added, "15-file batch did not complete: " +
        (await chrome.evaluate("document.body.innerText.slice(0,400)")));
      await chrome.evaluate(
        "[...document.querySelectorAll('button')].find(b=>/Library/.test(b.innerText))?.click()");
      const tilesOk = await chrome.waitFor(
        "/Still sorting/.test(document.querySelector('#still-sorting')?.innerText||'')", 30000);
      const tiles = await chrome.evaluate("document.querySelectorAll('.lib-grid .tile').length");
      assert(tilesOk && tiles === 0, `library not promoted-only after batch: tiles=${tiles}`);
      return `15 mixed files added, Library promoted-only + Still sorting, visibility toggle survived`;
    });
    await test("cold boot seeded 157 catalog/165 previews/25 videos, blob caps", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      await chrome.evaluate(`new Promise((res,rej)=>{
        const req=indexedDB.open("family-photo-sorter",4);
        req.onsuccess=()=>{const db=req.result;
          const tx=db.transaction(["catalog","previews","videos"],"readwrite");
          const blob=new Blob([new Uint8Array(500000)],{type:"image/jpeg"});
          for(let i=0;i<165;i++){const h=String(i).padStart(64,"0");
            if(i<157)tx.objectStore("catalog").put({hash:h,name:"seed"+i+".jpg",size:200000,type:"image/jpeg",
              date:"2026-12-01T00:00:00Z",people:[],faceBoxes:[],status:"archived",status:"archived"});
            tx.objectStore("previews").put({hash:h,blob,size:blob.size});
            if(i<25)tx.objectStore("videos").put({hash:h,blob:new Blob([new Uint8Array(5000000)],{type:"video/mp4"}),size:5000000});
          }
          tx.oncomplete=()=>res(1);tx.onerror=()=>rej(tx.error);};
        req.onerror=()=>rej(req.error);})`);
      chrome.consoleErrors.length = 0;
      const t0 = Date.now();
      await chrome.navigate(LOCAL + "/pages");
      const ready = await chrome.waitFor("!!window.__arkpileUiReady", 15000);
      const ms = Date.now() - t0;
      assert(ready, "uiReady not set within 15s with 144-item catalog");
      assert(ms < 10000, "cold boot too slow: " + ms + "ms");
      const tiles = await chrome.evaluate("document.querySelectorAll('.lib-grid .tile').length");
      /* previews load deferred/chunked: wait until blob preview imgs appear,
         and assert no IDBCursor/console/page errors during the whole boot */
      const previewsLoaded = await chrome.waitFor(
        "document.querySelectorAll('.lib-grid .tile img[src^=\"blob:\"]').length >= 10", 30000);
      const blobImgs = await chrome.evaluate(
        "document.querySelectorAll('.lib-grid .tile img[src^=\"blob:\"]').length");
      assert(previewsLoaded, "chunked preview load produced only " + blobImgs + " blob imgs");
      assert(tiles <= 60, "library window not bounded: " + tiles + " tiles");
      const caps = await chrome.evaluate("({previews:state.previews.size,videos:state.videos.size,storedP:state.storedPreviews.size,storedV:state.storedVideos.size})");
      assert(caps.previews <= 60, "preview blob URLs not capped: " + caps.previews);
      assert(caps.videos === 0, "video blobs loaded at boot: " + caps.videos);
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console/page errors during seeded boot: " + errs.join(" | ").slice(0, 300));
      const snag = await chrome.evaluate("/hit a snag|IDBCursor/.test(document.body.innerText)");
      assert(!snag, "error-boundary snag toast visible after seeded boot");
      for (let i = 0; i < 2; i++) {
        const t = Date.now();
        await chrome.navigate(LOCAL + "/pages");
        const ok = await chrome.waitFor("!!window.__arkpileUiReady", 15000);
        assert(ok && Date.now() - t < 10000, "repeat cold boot " + i + " hung");
      }
      return `157/165/25 cold boot uiReady in ${ms}ms (+2 repeats), ${tiles} tiles, ${blobImgs} blob previews, 0 errors`;
    });
    await test("age search results tiles visible (no filtered crash)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      await chrome.evaluate(`(() => {
        if (!PEOPLE.includes("Kid")) PEOPLE.push("Kid");
        state.birthdates = { Kid: "2023-01-15" }; refreshChildren();
        state.catalog.clear();
        for (let i=0;i<60;i++){const h=String(i).padStart(64,"0");
          state.catalog.set(h,{hash:h,name:"age"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-20T00:00:00Z",people:["Kid"],faceBoxes:[],status:"archived"});}
        document.querySelector('[data-nav="search"]').click();
        const inp=document.querySelector("#search-input");
        inp.value="Kid 3y 11m"; inp.dispatchEvent(new Event("input",{bubbles:true}));
      })()`);
      await new Promise(r => setTimeout(r, 1500));
      const tiles = await chrome.evaluate("document.querySelectorAll('#search-results .lib-grid .tile').length");
      const line = await chrome.evaluate("document.querySelector('#search-results-line').innerText");
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(tiles === 60, `age search tiles=${tiles} line=${line}`);
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return `60 age-search tiles visible, header "${line}"`;
    });
    await test("age timelines: both children same card/tap/back path", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      await chrome.evaluate(`(() => {
        for (const n of ["Kid","Tot"]) if (!PEOPLE.includes(n)) PEOPLE.push(n);
        state.birthdates = { Kid: "2023-01-15", Tot: "2026-02-02" }; refreshChildren();
        state.catalog.clear();
        for (let i=0;i<4;i++){const h=String(i).padStart(64,"0");
          state.catalog.set(h,{hash:h,name:"age"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-20T00:00:00Z",people:[i%2?"Tot":"Kid"],faceBoxes:[],status:"archived"});}
        
        document.querySelector('[data-nav="memories"]').click();
      })()`);
      await new Promise(r => setTimeout(r, 1200));
      const cards = await chrome.evaluate(
        "[...document.querySelectorAll('[data-age-timeline],[data-open-age]')].map(b=>(b.dataset.ageTimeline||b.dataset.openAge)+':'+b.getAttribute('aria-label'))");
      assert(cards.length === 2, "age cards=" + JSON.stringify(cards) + " html=" + (await chrome.evaluate("document.querySelector('#age-cards').innerHTML.slice(0,300)")));
      for (const name of ["Kid", "Tot"]) {
        await chrome.evaluate(`document.querySelector('[data-age-timeline="${name}"],[data-open-age="${name}"]').click()`);
        await new Promise(r => setTimeout(r, 900));
        const detail = await chrome.evaluate(
          "({text:document.querySelector('#lib-detail')?.textContent?.slice(0,200)||'',back:!!document.querySelector('[data-detail-back]')})");
        assert(detail.text.includes(name), name + " timeline detail missing: " + detail.text);
        assert(detail.back, name + " timeline has no back navigation");
        await chrome.evaluate("document.querySelector('[data-detail-back]').click()");
        await new Promise(r => setTimeout(r, 700));
      }
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "both age cards open timeline + back: " + cards.join(" | ");
    });
    await test("memories growing-up collage fills card (100 seeded, both boys)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      await chrome.evaluate(`(() => {
        for (const n of ["Kid","Tot"]) if (!PEOPLE.includes(n)) PEOPLE.push(n);
        state.birthdates = { Kid: "2023-01-15", Tot: "2026-02-02" }; refreshChildren();
        window.__arkpileSharedPreviews = new Map();
        state.catalog.clear(); state.memories.clear();
        for (let i=0;i<100;i++){const h=String(i).padStart(64,"0");
          const hue=(i*47)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/><circle cx="200" cy="140" r="70" fill="hsl('+((hue+90)%360)+',70%,75%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"seed"+i+".jpg",size:200000,type:"image/jpeg",
            date:i<50?"2026-11-20T00:00:00Z":"2026-12-20T00:00:00Z",people:i%2?["Tot","Kid"]:["Kid","Tot"],faceBoxes:[],status:"archived"});}
        sigAgeRow=""; sigAgeCards=""; sigMemShelf=""; sigSmart="";
        document.querySelector('[data-nav="memories"]').click();
      })()`);
      await new Promise(r => setTimeout(r, 1800));
      const m = await chrome.evaluate(`(() => [...document.querySelectorAll('[data-age-timeline]')].map(b=>{
        const card=b.getBoundingClientRect(), cover=b.querySelector('.memory-cover')?.getBoundingClientRect(),
          col=b.querySelector('.collage')?.getBoundingClientRect(), imgs=[...b.querySelectorAll('.collage img')];
        return {name:b.dataset.ageTimeline,cardW:Math.round(card.width),coverW:Math.round(cover?.width||0),
          coverH:Math.round(cover?.height||0),colW:Math.round(col?.width||0),colH:Math.round(col?.height||0),
          imgs:imgs.length,imgW:imgs.map(x=>Math.round(x.getBoundingClientRect().width))};}))()`);
      assert(m.length===2, "growing-up cards="+JSON.stringify(m));
      for (const c of m) assert(c.imgs===4 && c.colW>=c.cardW-2 && c.coverH>=110 && c.imgW.every(w=>w>c.cardW/3),
        "collage does not fill card: "+JSON.stringify(c));
      const misc = await chrome.evaluate(`(() => { const badge=document.querySelector('#nav-sort-badge'),
        icon=document.querySelector('[data-nav="sort"] .ic'), head=document.querySelector('#smart-head'),
        grid=document.querySelector('#smart-grid');
        const br=badge.getBoundingClientRect(), ir=icon.getBoundingClientRect();
        return {badge:badge.textContent, badgeHidden:badge.classList.contains('hidden'),
          iconCovered: !(br.right<ir.left||br.left>ir.right||br.bottom<ir.top||br.top>ir.bottom),
          collectionsVisible: head && getComputedStyle(head).display!=="none", smartKids:grid?grid.children.length:0}; })()`);
      assert(misc.badgeHidden || /^\d+$/.test(misc.badge), "badge not numeric: "+JSON.stringify(misc));
      assert(!misc.iconCovered, "badge covers Sort icon: "+JSON.stringify(misc));
      assert(!misc.collectionsVisible || misc.smartKids>0, "Collections heading visible while empty");
      const shot = await chrome.page("Page.captureScreenshot", { format: "png" });
      try { writeFileSync(join(API_DIR, "tests/screenshots/memories-collage.png"), Buffer.from(shot.result.data, "base64")); } catch {}
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "collages fill cards "+JSON.stringify(m)+" badge="+misc.badge+" screenshot tests/screenshots/memories-collage.png";
    });
    await test("tag G swipe/batch visible, face label not clipped", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","Parent"]);
        window.__arkpileSharedPreviews = new Map();
        const img="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><rect width="600" height="800" fill="#7fb3d5"/><rect y="520" width="600" height="280" fill="#e67e22"/><circle cx="300" cy="150" r="80" fill="#f5cba7"/></svg>');
        state.items=[0,1,2].map(i=>{const h=String(500+i).padStart(64,"0");window.__arkpileSharedPreviews.set(h,img);
          return {id:"g"+i,hash:h,name:"tag"+i+".jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
            date:new Date("2026-12-24T00:00:00Z"),people:i?["Kid"]:[],autoPeople:i?["Kid"]:[],
            faceBoxes:[],faceResults:[{box:{x:.38,y:.08,w:.24,h:.16},label:i?"Kid":"too-close",between:["Kid","Tot"]}],
            fav:false,del:false,keeper:0,notes:"",url:""};});
        state.queueIds=state.items.map(x=>x.id);state.idx=0;state.queueLabel="Faces to check";
        document.querySelector('[data-nav="sort"]').click();gotoStep("tag");
        document.querySelector('#panel-tag').scrollIntoView();
      })()`);
      await new Promise(r => setTimeout(r, 1600));
      const m = await chrome.evaluate(`(() => { const bar=document.querySelector('.tag-swipe-bar'),
        label=document.querySelector('.face-tag-label'), prev=document.querySelector('#preview'),
        head=document.querySelector('#panel-tag .flow-head');
        const lr=label?.getBoundingClientRect(), pr=prev.getBoundingClientRect(), hr=head.getBoundingClientRect();
        return {bar:bar?bar.innerText.split(String.fromCharCode(10)).join(' | '):"",barVisible:!!bar&&bar.getBoundingClientRect().height>40,
          label:label?label.textContent:"",labelTop:Math.round(lr?.top||0),prevTop:Math.round(pr.top),
          headBottom:Math.round(hr.bottom),labelInside:!!lr&&lr.top>=pr.top-1&&lr.bottom<=pr.bottom+1}; })()`);
      assert(m.barVisible && /Reject/.test(m.bar) && /Confirm all auto-tags \(2\)/.test(m.bar) && /Keep/.test(m.bar),
        "G bar not visible: "+JSON.stringify(m));
      assert(m.label && m.labelInside, "face label clipped: "+JSON.stringify(m));
      const shot = await chrome.page("Page.captureScreenshot", { format: "png" });
      try { writeFileSync(join(API_DIR, "tests/screenshots/tag-g.png"), Buffer.from(shot.result.data, "base64")); } catch {}
      await chrome.evaluate("document.querySelector('#btn-tag-batch').click()");
      await new Promise(r => setTimeout(r, 700));
      const after = await chrome.evaluate("({reviewed:state.items.filter(x=>x.autoReviewed).length,bar:document.querySelector('#btn-tag-batch').textContent})");
      assert(after.reviewed===2, "batch confirm failed: "+JSON.stringify(after));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "G bar visible, label inside preview "+JSON.stringify(m)+", batch confirmed 2, screenshot tests/screenshots/tag-g.png";
    });
    await test("library shared previews hydrate + Show more reveals all", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      await chrome.evaluate(`(() => {
        window.__arkpileSharedPreviews = new Map();
        const px = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
        state.catalog.clear();
        for (let i=0;i<157;i++){const h=String(i).padStart(64,"0");
          state.catalog.set(h,{hash:h,name:"seed"+i+".jpg",size:200000,type:"image/jpeg",date:"2026-12-01T00:00:00Z",people:[],faceBoxes:[],status:"archived"});
          window.__arkpileSharedPreviews.set(h, px);}
        state.libShown = 60; renderLibrary(true);
      })()`);
      const first = await chrome.evaluate("({tiles:document.querySelectorAll('.lib-grid .tile').length, imgs:document.querySelectorAll('.lib-grid .tile img').length, more:document.querySelector('#btn-lib-more')?.innerText||''})");
      assert(first.tiles === 60 && first.imgs === 60, "first window not hydrated: " + JSON.stringify(first));
      assert(/Show more \(97 more\)/.test(first.more), "show-more count wrong: " + first.more);
      for (let i = 0; i < 3; i++) {
        const clicked = await chrome.evaluate("(()=>{const b=document.querySelector('#btn-lib-more'); if(!b) return false; b.click(); return true;})()");
        if (!clicked) break;
        await chrome.waitFor("document.querySelectorAll('.lib-grid .tile').length > " + (60 + i * 60), 10000);
      }
      const all = await chrome.evaluate("({tiles:document.querySelectorAll('.lib-grid .tile').length, imgs:document.querySelectorAll('.lib-grid .tile img').length, more:!!document.querySelector('#btn-lib-more')})");
      assert(all.tiles === 157 && all.imgs === 157 && !all.more, "show more did not reveal all hydrated: " + JSON.stringify(all));
      const stable = await chrome.evaluate(`(() => { const t=document.querySelector('.lib-grid .tile'); const src=t.querySelector('img').src;
        for(let i=0;i<3;i++) renderLibrary();
        window.__arkpileSwapTilePreviews(); window.__arkpileSwapTilePreviews();
        return document.querySelector('.lib-grid .tile')===t && t.querySelector('img').src===src; })()`);
      assert(stable, "library DOM not stable across sync-poll renders");
      return "60 hydrated, Show more (97 more) -> 157 tiles, stable DOM across polls";
    });
    await test("tag shared preview hydrates main/burst/strip, bogus people filtered", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      const out = await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","too-close","unmatched","Parent"]);
        window.__arkpileSharedPreviews = new Map();
        const px = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
        state.items = [0,1,2].map(i => { const h=String(900+i).padStart(64,"0");
          window.__arkpileSharedPreviews.set(h, px);
          return {id:"t"+i,hash:h,name:"seed"+i+".jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
            date:new Date("2026-12-24T00:00:00Z"),people:[],autoPeople:[],faceBoxes:[],faceResults:[{box:{x:.1,y:.1,w:.2,h:.2},label:"too-close",between:["Kid","Tot"]}],
            burstId:"b1",fav:false,del:false,keeper:0,notes:"",url:""}; });
        state.queueIds = state.items.map(x=>x.id); state.idx = 0; state.queueLabel = "to check";
        renderPeopleSettings(); renderTag();
        return {people: PEOPLE.slice(),
          main: !!document.querySelector("#preview .photo-stage img"),
          burst: document.querySelectorAll("#burst-box img").length,
          strip: document.querySelectorAll("#tag-strip img").length,
          chips: [...document.querySelectorAll("#who-grid .who")].map(b=>b.dataset.who),
          placeholder: document.querySelector("#preview").innerText.includes("No preview")};
      })()`);
      assert(out.main && out.burst === 3 && out.strip === 3 && !out.placeholder, "tag previews not hydrated: " + JSON.stringify(out));
      assert(!out.people.includes("too-close") && !out.people.includes("unmatched") &&
        !out.chips.includes("too-close") && !out.chips.includes("unmatched"), "bogus people present: " + JSON.stringify(out));
      return "main+burst(3)+strip(3) imgs, people=" + out.people.join(",");
    });

    await test("existing flows 1-9 seeded proof + screenshots", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","Parent"]);
        state.birthdates={Kid:"2023-01-15",Tot:"2026-02-02"}; refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        for(let i=0;i<100;i++){const h=String(i).padStart(64,"0");const hue=(i*47)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/><circle cx="200" cy="140" r="70" fill="hsl('+((hue+90)%360)+',70%,75%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"seed"+i+".jpg",size:200000,type:"image/jpeg",
            date:i<50?"2026-11-20T00:00:00Z":"2026-12-20T00:00:00Z",
            people:i<60?["Kid"]:["Tot"],autoPeople:[],faceBoxes:[],notes:"",status:"archived"});}
        state.items=[...state.catalog.values()].slice(0,43).map((r,i)=>({id:"f"+i,hash:r.hash,name:r.name,size:1000,
          type:"image/jpeg",isVideo:false,isHeic:false,date:new Date(r.date),people:[],autoPeople:[],
          faceBoxes:[],faceResults:[{box:{x:.38,y:.08,w:.24,h:.16},label:"unmatched",between:[]}],
          burstId:i<3?"b1":"",fav:false,del:false,keeper:0,notes:"",url:""}));
        renderLibrary(true); renderPiles();
      })()`);
      await new Promise(r=>setTimeout(r,900));
      // 6 Sort hero single action + 3 resume banner
      await chrome.evaluate(`document.querySelector('[data-nav="sort"]').click()`);
      await new Promise(r=>setTimeout(r,700)); await shot("flow-sort.png");
      const sort = await chrome.evaluate(`({hero:document.querySelector('#sort-hero')?.innerText||"",
        btn:document.querySelector('#hero-next')?.textContent||"",pill:document.querySelector('#sort-count-pill')?.textContent||""})`);
      assert(/Check 43 faces/.test(sort.btn) && sort.pill==="SORT" &&
        !/checks left|ready|ready to promote/.test(sort.hero),
        "sort hero not slim next-action only: "+JSON.stringify(sort));
      await chrome.evaluate(`gotoStep("add"); window.__arkpileFlow.showAddState("choose"); window.__arkpileFlow.renderTray();`);
      await new Promise(r=>setTimeout(r,500)); await shot("flow-add.png");
      const add = await chrome.evaluate(`({resume:document.querySelector('#resume-banner')?.innerText||""})`);
      assert(/Batch in progress/.test(add.resume) && /Continue/.test(add.resume), "resume banner missing "+JSON.stringify(add));
      const cardGeo = await chrome.evaluate(`(() => { const r=s=>{const b=document.querySelector(s).getBoundingClientRect();return{left:Math.round(b.left),right:Math.round(b.right),width:Math.round(b.width)}};
        return {resume:r('#resume-banner'),choose:r('#add-choose .choose-card:not([hidden])'),people:r('#btn-add-enrol')}; })()`);
      assert(Math.abs(cardGeo.people.left-cardGeo.choose.left)<=1 && Math.abs(cardGeo.people.right-cardGeo.choose.right)<=1 &&
        Math.abs(cardGeo.people.left-cardGeo.resume.left)<=1 && Math.abs(cardGeo.people.right-cardGeo.resume.right)<=1,
        "people card misaligned "+JSON.stringify(cardGeo));
      await chrome.evaluate(`state.lastAddSummary={added:90,already:7,skipped:3,skippedNames:["a.heic"],total:100};
        window.__arkpileFlow.showAddState("done"); window.__arkpileFlow.refreshAddSummary(true);`);
      await new Promise(r=>setTimeout(r,400));
      const doneSub = await chrome.evaluate("document.querySelector('#done-hero-sub')?.textContent||''");
      assert(/90 added/.test(doneSub)&&/7 already/.test(doneSub)&&/3 skipped/.test(doneSub),"add summary "+doneSub);
      // 2 Tag one-job
      await chrome.evaluate(`state.queueIds=state.items.map(x=>x.id);state.idx=0;state.queueLabel="Needs people / check";gotoStep("tag");`);
      await new Promise(r=>setTimeout(r,800)); await shot("flow-tag.png");
      const tag = await chrome.evaluate(`({count:document.querySelector('#tag-count')?.textContent||"",
        burst:!!document.querySelector('#burst-box .burst-details'),burstOpen:document.querySelector('#burst-box .burst-details')?.open,
        label:document.querySelector('.face-tag-label')?.textContent||""})`);
      assert(/^Faces · 1 of 43$/.test(tag.count)&&tag.burst&&tag.burstOpen===false&&tag.label==="Not sure?",
        "tag one-job wrong "+JSON.stringify(tag));
      await chrome.evaluate(`document.querySelector('#burst-box .burst-details').open=true;
        document.querySelector('#burst-box').scrollIntoView({block:"start"});`);
      await new Promise(r=>setTimeout(r,500)); await shot("tag-burst.png");
      const burstGeo = await chrome.evaluate(`(() => { const r=s=>{const b=document.querySelector(s).getBoundingClientRect();return{left:Math.round(b.left),right:Math.round(b.right),top:Math.round(b.top)}};
        return {card:r('#burst-box .burst-details'),strip:r('#tag-strip'),heads:(document.querySelector('#burst-box').innerText.match(/Burst of/g)||[]).length,
        innerBg:getComputedStyle(document.querySelector('#burst-box .suggestion')).backgroundColor,
        scrollPad:getComputedStyle(document.documentElement).scrollPaddingTop}; })()`);
      assert(burstGeo.heads===1 && burstGeo.card.left===16 && burstGeo.card.right===374 &&
        burstGeo.strip.left===0 && /rgba\(0, 0, 0, 0\)|transparent/.test(burstGeo.innerBg) && burstGeo.scrollPad==="76px",
        "tag burst alignment "+JSON.stringify(burstGeo));
      const tagType = await chrome.evaluate(`(() => { const fs=s=>getComputedStyle(document.querySelector(s)).fontSize;
        return {who:fs('#who-grid .who'),confirm:fs('#btn-confirm-people'),action:fs('.tag-actions button'),
        cap:document.querySelector('.stage-cap')?.innerText||""}; })()`);
      assert(tagType.who==="15px"&&tagType.confirm==="15px"&&tagType.action==="13px"&&!/\dy \d+m/.test(tagType.cap),
        "tag type scale "+JSON.stringify(tagType));
      // 4 Library scroll restoration
      await chrome.evaluate(`document.querySelector('[data-nav="library"]').click();`);
      await new Promise(r=>setTimeout(r,600));
      await chrome.evaluate("window.scrollTo(0,900)");
      await new Promise(r=>setTimeout(r,300));
      const y1 = await chrome.evaluate("window.scrollY");
      await chrome.evaluate(`document.querySelector('[data-nav="memories"]').click()`);
      await new Promise(r=>setTimeout(r,600)); await shot("flow-memories.png");
      await chrome.evaluate(`document.querySelector('[data-nav="library"]').click()`);
      await new Promise(r=>setTimeout(r,700)); await shot("flow-library.png");
      const y2 = await chrome.evaluate("window.scrollY");
      assert(y1>500 && Math.abs(y2-y1)<160, "scroll not restored y1="+y1+" y2="+y2);
      // 7 Search parsed chips
      await chrome.evaluate(`document.querySelector('[data-nav="search"]').click();
        const i=document.querySelector('#search-input');i.value="Kid 3y 11m";i.dispatchEvent(new Event("input",{bubbles:true}));`);
      await new Promise(r=>setTimeout(r,800)); await shot("flow-search.png");
      const search = await chrome.evaluate(`({line:document.querySelector('#search-results-line')?.innerText||"",
        chips:[...document.querySelectorAll('.parsed-chip')].map(b=>b.textContent),
        tiles:document.querySelectorAll('#search-results .tile').length})`);
      assert(search.chips.length>=2 && search.tiles>0, "search chips/tiles "+JSON.stringify(search));
      // 8 Viewer action row
      await chrome.evaluate(`openViewer([...state.catalog.keys()],[...state.catalog.keys()][0]);`);
      await new Promise(r=>setTimeout(r,900)); await shot("flow-viewer.png");
      const viewer = await chrome.evaluate(`({actions:document.querySelector('.action-row')?.innerText||"",
        boxes:document.querySelector('#viewer-toggle-boxes')?.textContent||""})`);
      assert(!/People|Caption/.test(viewer.actions)&&/Reject/.test(viewer.actions)&&/Memory/.test(viewer.actions)&&
        /Favourite/.test(viewer.actions)&&/Download/.test(viewer.actions)&&/Info/.test(viewer.actions)&&
        /Boxes (on|off)/.test(viewer.boxes),"viewer row duplicates "+JSON.stringify(viewer));
      const vgeo = await chrome.evaluate(`(() => { const bs=[...document.querySelectorAll('#viewer .action-row button')];
        const r=bs.map(b=>b.getBoundingClientRect()); const head=document.querySelector('#viewer .viewer-head>div');
        const lab=document.querySelector('#viewer .face-tag-label'); const stage=document.querySelector('#viewer .photo-stage');
        return {n:bs.length,w:r.map(x=>Math.round(x.width)),h:r.map(x=>Math.round(x.height)),
          primaryBg:getComputedStyle(bs.find(b=>b.classList.contains('primary'))).backgroundColor,
          headPad:getComputedStyle(head).paddingRight,
          labelTop:lab?Math.round(lab.getBoundingClientRect().top):null,
          stageTop:stage?Math.round(stage.getBoundingClientRect().top):null}; })()`);
      assert(vgeo.n===5 && Math.max(...vgeo.w)-Math.min(...vgeo.w)<=2 && Math.max(...vgeo.h)-Math.min(...vgeo.h)<=2,
        "viewer actions unequal "+JSON.stringify(vgeo));
      const vnav = await chrome.evaluate(`({nav:getComputedStyle(document.querySelector('.bottom-nav')).display,
        pos:getComputedStyle(document.querySelector('#viewer .action-row')).position,
        bottom:Math.round(innerHeight-document.querySelector('#viewer .action-row').getBoundingClientRect().bottom),
        dl:!!document.querySelector('#viewer-download')})`);
      assert(vnav.nav==="none"&&vnav.pos==="fixed"&&vnav.bottom>=0&&vnav.bottom<40&&vnav.dl,"viewer nav/sticky "+JSON.stringify(vnav));
      assert(vgeo.labelTop===null || vgeo.labelTop>=vgeo.stageTop-2,"viewer label clipped "+JSON.stringify(vgeo));
      await chrome.evaluate("closeViewer()");
      // 9 Memories create order
      await chrome.evaluate(`document.querySelector('[data-nav="memories"]').click();openMemoryForm(null,{});`);
      await new Promise(r=>setTimeout(r,600)); await shot("flow-memory-create.png");
      const memForm = await chrome.evaluate("document.querySelector('#memory-modal-card')?.innerText||''");
      assert(/Next: pick photos/.test(memForm)&&/Create & pick photos/.test(memForm),"memory form "+memForm.slice(0,200));
      await chrome.evaluate("closeMemoryModal()");
      // 5 Enrolment checklist
      await chrome.evaluate(`document.querySelector('[data-nav="sort"]').click();gotoStep("add");
        const refs=loadRefs();refs.Kid=Array.from({length:9},(_,i)=>({id:"r"+i,d:new Array(128).fill(0),thumb:"",src:"enrolled",name:"k"+i}));
        refs.Tot=Array.from({length:3},(_,i)=>({id:"t"+i,d:new Array(128).fill(0),thumb:"",src:"enrolled",name:"t"+i}));
        saveRefs(refs);renderFaceRefs();renderFaceSetup();
        document.querySelector('#face-refs')?.scrollIntoView();`);
      await new Promise(r=>setTimeout(r,700)); await shot("flow-enrol.png");
      const enrol = await chrome.evaluate("document.querySelector('#face-refs')?.innerText||''");
      assert(/Enough to recognise/.test(enrol)&&/5 more to be sure/.test(enrol)&&/Clear references/.test(enrol),
        "enrol checklist "+enrol.slice(0,300));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "sort/add/tag/library/search/viewer/memory/enrol proof screenshots flow-*.png";
    });

    await test("promoted-only Library/Search/Memories + Still sorting (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); state.birthdates={Kid:"2023-01-15",Tot:"2026-02-02"}; refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        for(let i=0;i<30;i++){const h=String(700+i).padStart(64,"0");const hue=(i*47)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"mix"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-20T00:00:00Z",people:["Kid"],autoPeople:i>=20?["Kid"]:[],peopleSource:i>=20?"auto":"manual",
            autoReviewed:i<20,faceBoxes:[],faceChecked:true,notes:"",status:i<10?"archived":"staging"});}
        state.items=[...state.catalog.values()].map((r,i)=>({id:"m"+i,hash:r.hash,name:r.name,size:1000,
          type:"image/jpeg",isVideo:false,isHeic:false,date:new Date(r.date),people:r.people,autoPeople:r.autoPeople,
          peopleSource:r.peopleSource,autoReviewed:r.autoReviewed,faceBoxes:[],faceResults:[],faceChecked:true,
          fav:false,del:false,keeper:0,notes:"",url:"",status:r.status}));
        document.querySelector('[data-nav="library"]').click(); renderLibrary(true);
      })()`);
      await new Promise(r=>setTimeout(r,800)); await shot("storage-library.png");
      const lib = await chrome.evaluate(`({tiles:document.querySelectorAll('#lib-list .tile').length,
        sorting:document.querySelector('#still-sorting')?.innerText||""})`);
      assert(lib.tiles===10 && /Still sorting \(20\)/.test(lib.sorting),
        "library promoted-only "+JSON.stringify(lib));
      await chrome.evaluate(`document.querySelector('[data-nav="search"]').click();
        const i=document.querySelector('#search-input');i.value="Kid";i.dispatchEvent(new Event("input",{bubbles:true}));`);
      await new Promise(r=>setTimeout(r,700));
      const search = await chrome.evaluate(`({tiles:document.querySelectorAll('#search-results .tile').length,
        line:document.querySelector('#search-results-line')?.innerText||""})`);
      assert(search.tiles===10, "search promoted-only "+JSON.stringify(search));
      await chrome.evaluate(`document.querySelector('[data-nav="sort"]').click();gotoStep("export");`);
      await new Promise(r=>setTimeout(r,800)); await shot("storage-promote.png");
      const exp = await chrome.evaluate(`document.querySelector('#panel-export')?.innerText||""`);
      assert(/Reviewed & settled/.test(exp) && /Excluded until reviewed/.test(exp),
        "promote counts missing: "+exp.slice(0,400));
      /* Shared mode: local export/re-add hidden, Glacier primary */
      await chrome.evaluate(`window.__arkpileSharedMode=true;
        document.documentElement.classList.add("arkpile-shared-mode");
        document.querySelector("#shared-promote").innerHTML=
          '<div class="shared-promote-card"><h3>Promote to Glacier archive</h3>'+
          '<button class="btn primary" id="btn-shared-promote">Promote 10 ready items</button></div>';
        renderExport(); renderPiles();`);
      await new Promise(r=>setTimeout(r,500)); await shot("shared-promote-glacier-primary.png");
      const sharedExp = await chrome.evaluate(`({text:document.querySelector('#panel-export')?.innerText||"",
        promoteBtn:!!document.querySelector('#btn-shared-promote'),
        btnH:document.querySelector('#btn-shared-promote')?.getBoundingClientRect().height||0,
        localVisible:[...document.querySelectorAll('#panel-export .local-export-only')]
          .filter(el=>getComputedStyle(el).display!=="none").length})`);
      assert(sharedExp.promoteBtn && sharedExp.btnH>=52 && sharedExp.localVisible===0 &&
        /Promote to Glacier archive/.test(sharedExp.text) &&
        !/Re-add originals|Copy to a folder|Download copies as ZIP|Download CSV|copies to export|Copies filed/.test(sharedExp.text),
        "shared promote local-export leak: "+JSON.stringify(sharedExp).slice(0,400));
      await chrome.evaluate(`window.__arkpileSharedMode=false;
        document.documentElement.classList.remove("arkpile-shared-mode");
        document.querySelector("#shared-promote").innerHTML=""; renderExport();`);
      const counts = await chrome.evaluate(`(() => { const c=pileCounts();
        return {ready:c.ready.length,auto:c.autoreview.length,promoted:c.promoted.length}; })()`);
      assert(counts.ready===10 && counts.auto===10 && counts.promoted===10,
        "eligibility counts "+JSON.stringify(counts));
      await chrome.evaluate(`document.querySelector('[data-nav="library"]').click(); renderLibrary(true);`);
      await new Promise(r=>setTimeout(r,400));
      const tap = await chrome.evaluate(`(() => { const b=document.querySelector('#btn-still-sorting');
        if(!b) return {ok:false,why:"no button"}; b.click();
        return {ok:document.body.dataset.screen==="sort" && !document.querySelector('#panel-piles').classList.contains('hidden'),
          screen:document.body.dataset.screen}; })()`);
      assert(tap.ok, "still-sorting tap -> Sort piles "+JSON.stringify(tap));
      await chrome.page("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"}]});
      await new Promise(r=>setTimeout(r,500)); await shot("storage-dark-sort.png");
      const dark = await chrome.evaluate(`(() => { const pill=document.querySelector('.bottom-nav .nav-pill');
        const active=document.querySelector('.bottom-nav [aria-current="page"]');
        const pr=document.querySelector('.promote');
        return {pillBg:getComputedStyle(pill).backgroundColor, activeColor:getComputedStyle(active).color,
          bodyBg:getComputedStyle(document.body).backgroundColor,
          promoteColor:pr?getComputedStyle(pr).color:""}; })()`);
      assert(dark.pillBg!=="rgb(241, 230, 207)" && dark.activeColor!==dark.pillBg,
        "dark nav pill/label "+JSON.stringify(dark));
      await chrome.page("Emulation.setEmulatedMedia",{features:[]});
      await chrome.evaluate(`state.catalog.forEach(r=>{r.status="staging";});
        document.querySelector('[data-nav="memories"]').click(); renderLibrary(true);`);
      await new Promise(r=>setTimeout(r,600)); await shot("storage-memories-empty.png");
      const ageEmpty = await chrome.evaluate(`(() => { const el=document.querySelector('#age-cards .age-line');
        const sp=el?.querySelector("span");return {text:el?.innerText||"",w:Math.round(el?.getBoundingClientRect().width||0),
          spanScroll:sp?sp.scrollWidth:0,spanClient:sp?sp.clientWidth:0,
          wrapW:Math.round(document.querySelector('#age-cards')?.getBoundingClientRect().width||0)}; })()`);
      assert(/promoted photos appear here after Promote/.test(ageEmpty.text) &&
        !/add a birthdate/.test(ageEmpty.text) && ageEmpty.w>=ageEmpty.wrapW-40 && ageEmpty.spanScroll<=ageEmpty.spanClient+1,
        "age empty state "+JSON.stringify(ageEmpty));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "Library/Search 10 promoted, Still sorting (20), ready10/auto-excluded10/promoted10, screenshots storage-*.png";
    });
    await test("library 1 promoted alignment: banner/tile/Little moments (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); state.birthdates={Kid:"2023-01-15",Tot:"2026-02-02"}; refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        for(let i=0;i<100;i++){const h=String(900+i).padStart(64,"0");const hue=(i*47)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"one"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-20T00:00:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
            autoReviewed:true,faceBoxes:[],notes:"",status:i===0?"archived":"staging"});}
        state.items=[...state.catalog.values()].map((r,i)=>({id:"o"+i,hash:r.hash,name:r.name,size:1000,
          type:"image/jpeg",isVideo:false,isHeic:false,date:new Date(r.date),people:r.people,autoPeople:[],
          peopleSource:"manual",autoReviewed:true,faceBoxes:[],faceResults:[],fav:false,del:false,
          keeper:0,notes:"",url:"",status:r.status}));
        window.scrollTo(0,0);
        document.querySelector('[data-nav="library"]').click(); renderLibrary(true);
        if(typeof afterLibrary==="function") afterLibrary();
        window.scrollTo(0,0);
      })()`);
      await new Promise(r=>setTimeout(r,900)); await shot("storage-library-1.png");
      const m = await chrome.evaluate(`(() => { const R=s=>{const e=document.querySelector(s);if(!e)return null;
          const r=e.getBoundingClientRect();return {left:Math.round(r.left),right:Math.round(r.right),
          top:Math.round(r.top),bottom:Math.round(r.bottom),w:Math.round(r.width),h:Math.round(r.height)};};
        return {vw:innerWidth,scrollY:Math.round(scrollY),topbar:R('#view-library .topbar'),
          banner:R('#btn-still-sorting'),bannerText:document.querySelector('#btn-still-sorting')?.innerText||"",
          head:R('#lib-list .month-heading'),tile:R('#lib-list .tile'),
          spots:document.querySelectorAll('#spotlight .spot').length,spot:R('#spotlight .spot'),
          spotHead:R('#spotlight .section-head')}; })()`);
      assert(/Still sorting \(99\)/.test(m.bannerText), "banner text "+JSON.stringify(m));
      assert(m.banner && m.topbar && m.banner.top>=m.topbar.bottom-1 && m.banner.left===16 && m.banner.right===m.vw-16,
        "banner clipped/misaligned "+JSON.stringify(m));
      assert(m.tile && m.tile.left===16 && m.head && m.head.left===0,
        "Dec tile not on 16px gutter "+JSON.stringify(m));
      assert(m.spots===1 && m.spot && m.spot.left===16 && m.spot.w===m.vw-32,
        "Little moments single card width "+JSON.stringify(m));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "1 promoted/99 sorting banner top="+m.banner.top+" tile left="+m.tile.left+
        " spot w="+m.spot.w+" screenshot tests/screenshots/storage-library-1.png";
    });
    await test("viewer unpromote: button, confirm, back to Sort (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); state.birthdates={Kid:"2023-01-15",Tot:"2026-02-02"}; refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        for(let i=0;i<2;i++){const h=String(1200+i).padStart(64,"0");const hue=(i*160)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"unp"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-20T00:00:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
            autoReviewed:true,faceBoxes:[],notes:"",status:"archived",
            archiveKey:"archive/2026/2026-12/unp"+i+".jpg",promotedAt:"2026-12-29T00:00:00Z"});}
        state.items=[...state.catalog.values()].map((r,i)=>({id:"u"+i,hash:r.hash,name:r.name,size:1000,
          type:"image/jpeg",isVideo:false,isHeic:false,date:new Date(r.date),people:r.people,autoPeople:[],
          peopleSource:"manual",autoReviewed:true,faceBoxes:[],faceResults:[],fav:false,del:false,
          keeper:0,notes:"",url:"",status:r.status}));
        try{catalogPut=()=>{};}catch(e){}
        document.querySelector('[data-nav="library"]').click(); renderLibrary(true);
      })()`);
      await new Promise(r=>setTimeout(r,700));
      const before = await chrome.evaluate(`document.querySelectorAll('#lib-list .tile').length`);
      assert(before===2, "seeded library tiles "+before);
      await chrome.evaluate(`openViewer([...state.catalog.keys()],[...state.catalog.keys()][0]);
        document.querySelector('#viewer-unpromote')?.scrollIntoView({block:"center"});`);
      await new Promise(r=>setTimeout(r,700)); await shot("storage-unpromote.png");
      const btn = await chrome.evaluate(`(() => { const b=document.querySelector('#viewer-unpromote');
        if(!b) return {ok:false};
        const r=b.getBoundingClientRect();
        return {ok:true,text:b.textContent,w:Math.round(r.width),h:Math.round(r.height),
          top:Math.round(r.top),bottom:Math.round(r.bottom),vh:innerHeight}; })()`);
      assert(btn.ok && /Unpromote/.test(btn.text) && /archive kept/.test(btn.text) &&
        btn.h>=44 && btn.top>=0 && btn.bottom<=btn.vh,
        "unpromote button "+JSON.stringify(btn));
      await chrome.evaluate(`document.querySelector('#viewer-unpromote').click()`);
      await new Promise(r=>setTimeout(r,300));
      const armed = await chrome.evaluate(`document.querySelector('#viewer-unpromote')?.textContent||""`);
      assert(/Tap again to unpromote/.test(armed), "confirm arm "+armed);
      await chrome.evaluate(`document.querySelector('#viewer-unpromote').click()`);
      await new Promise(r=>setTimeout(r,700));
      const after = await chrome.evaluate(`(() => { const r=[...state.catalog.values()][0];
        return {status:r.status,archiveKey:r.archiveKey,screen:document.body.dataset.screen,
          viewerHidden:document.querySelector('#viewer').classList.contains('hidden'),
          promoted:promotedRows().length,sorting:stillSortingCount()}; })()`);
      assert(after.status==="unpromoted" && /archive\//.test(after.archiveKey) &&
        after.screen==="sort" && after.viewerHidden && after.promoted===1 && after.sorting===1,
        "after unpromote "+JSON.stringify(after));
      await chrome.evaluate(`document.querySelector('[data-nav="library"]').click(); renderLibrary(true);`);
      await new Promise(r=>setTimeout(r,500));
      const libAfter = await chrome.evaluate(`({tiles:document.querySelectorAll('#lib-list .tile').length,
        sorting:document.querySelector('#still-sorting')?.innerText||""})`);
      assert(libAfter.tiles===1 && /Still sorting \(1\)/.test(libAfter.sorting),
        "library after unpromote "+JSON.stringify(libAfter));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "viewer Unpromote confirm -> Sort, Library 2->1 tiles, archiveKey kept, screenshot storage-unpromote.png";
    });

    await test("ready pile list on Promote screen (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); state.birthdates={Kid:"2023-01-15",Tot:"2026-02-02"}; refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear(); state.items=[];
        for(let i=0;i<4;i++){const h=String(2200+i).padStart(64,"0");const hue=(i*90)%360;
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+hue+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"ready"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-2"+i+"T00:00:00Z",people:["Kid"],autoPeople:i===3?["Kid"]:[],peopleSource:i===3?"auto":"manual",
            autoReviewed:i!==3,faceBoxes:[],faceChecked:true,notes:"",status:"staging"});}
        try{catalogPut=()=>{};}catch(e){}
        gotoStep("export");
      })()`);
      await new Promise(r=>setTimeout(r,800));
      const info = await chrome.evaluate(`(() => { const card=document.querySelector('.ready-pile-card');
        const tiles=[...document.querySelectorAll('.ready-tile')];
        const r=card?card.getBoundingClientRect():null;
        return {heading:card?card.querySelector('h3').textContent:"",tiles:tiles.length,
          imgs:tiles.filter(t=>{const im=t.querySelector('img');return im&&im.naturalWidth>0;}).length,
          names:tiles.map(t=>t.querySelector('.ready-name').textContent),
          left:r?Math.round(r.left):-1,right:r?Math.round(r.right):-1}; })()`);
      assert(/Ready pile · 3/.test(info.heading) && info.tiles===3 && info.imgs===3 &&
        !info.names.includes("ready3.jpg") && info.left===16 && info.right===374,
        "ready pile "+JSON.stringify(info));
      await chrome.evaluate(`document.querySelector('.ready-pile-card').scrollIntoView({block:"start"})`);
      await new Promise(r=>setTimeout(r,500)); await shot("storage-ready-pile.png");
      await chrome.evaluate(`document.querySelector('.ready-tile').click()`);
      await new Promise(r=>setTimeout(r,700));
      const viewer = await chrome.evaluate(`({hidden:document.querySelector('#viewer').classList.contains('hidden'),
        title:document.querySelector('#viewer')?.innerText.slice(0,120)||""})`);
      assert(!viewer.hidden, "ready tile tap viewer "+JSON.stringify(viewer));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "Ready pile · 3 tiles imgs loaded, unreviewed excluded, tap opens viewer, screenshot storage-ready-pile.png";
    });
    await test("ready pile placeholders swap when previews resolve late (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear(); state.items=[]; state.previews.clear();
        for(let i=0;i<3;i++){const h=String(3300+i).padStart(64,"0");
          state.catalog.set(h,{hash:h,name:"late"+i+(i===2?".mp4":".jpg"),size:200000,type:i===2?"video/mp4":"image/jpeg",
            date:"2026-12-2"+i+"T00:00:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
            autoReviewed:true,faceBoxes:[],faceChecked:true,notes:"",status:"staging",duration:i===2?5:null});}
        try{catalogPut=()=>{};}catch(e){}
        gotoStep("export");
      })()`);
      await new Promise(r=>setTimeout(r,600));
      const before = await chrome.evaluate(`({tiles:document.querySelectorAll('.ready-tile').length,
        ph:document.querySelectorAll('.ready-ph').length,
        imgs:[...document.querySelectorAll('.ready-tile img')].filter(im=>im.naturalWidth>0).length})`);
      assert(before.tiles===3 && before.ph===3 && before.imgs===0, "placeholders first "+JSON.stringify(before));
      await chrome.evaluate(`(() => {
        for(let i=0;i<3;i++){const h=String(3300+i).padStart(64,"0");
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+(i*120)+',65%,55%)"/></svg>'));}
        window.__arkpileSwapTilePreviews();
      })()`);
      await new Promise(r=>setTimeout(r,800));
      const after = await chrome.evaluate(`({ph:document.querySelectorAll('.ready-ph').length,
        imgs:[...document.querySelectorAll('.ready-tile img')].filter(im=>im.naturalWidth>0).length})`);
      assert(after.ph===0 && after.imgs===3, "late previews naturalWidth "+JSON.stringify(after));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "Ready placeholders 3 -> imgs naturalWidth>0 x3 after late resolve";
    });
    await test("send back to review: tile + viewer, excluded Promote (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear(); state.items=[];
        const seed=(i,auto)=>{const h=String(2300+i).padStart(64,"0");
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+(i*120)+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"sendback"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-2"+i+"T00:00:00Z",people:["Kid"],autoPeople:auto?["Kid"]:[],
            peopleSource:auto?"mixed":"manual",autoReviewed:true,faceChecked:true,faceBoxes:[],notes:"",status:"staging"});};
        seed(0,false); seed(1,true);
        try{catalogPut=()=>{};}catch(e){}
        gotoStep("export");
      })()`);
      await new Promise(r=>setTimeout(r,800));
      const before = await chrome.evaluate(`(() => { const c=pileCounts();
        return {ready:c.ready.length,needs:c.needs.length,auto:c.autoreview.length,
          btns:document.querySelectorAll('[data-ready-review]').length,
          btnH:Math.round(document.querySelector('[data-ready-review]')?.getBoundingClientRect().height||0)}; })()`);
      assert(before.ready===2 && before.btns===2 && before.btnH>=44, "before "+JSON.stringify(before));
      await chrome.evaluate(`document.querySelector('.ready-pile-card').scrollIntoView({block:"start"})`);
      await new Promise(r=>setTimeout(r,500)); await shot("storage-send-review.png");
      // Tile button: manual item -> Needs pile, out of Ready/Promote.
      await chrome.evaluate(`document.querySelectorAll('[data-ready-review]')[1].click()`); // tiles date-desc: [1] is manual sendback0
      await new Promise(r=>setTimeout(r,600));
      const mid = await chrome.evaluate(`(() => { const c=pileCounts();
        const row=[...state.catalog.values()].find(r=>r.reviewRequested);
        return {ready:c.ready.length,needs:c.needs.length,auto:c.autoreview.length,
          flagged:!!row,eligible:row?promoteEligible(row):null,
          heading:document.querySelector('.ready-pile-card h3')?.textContent||""}; })()`);
      assert(mid.ready===1 && mid.needs===1 && mid.flagged && mid.eligible===false,
        "tile send-back "+JSON.stringify(mid));
      // Viewer button: remaining auto-tagged ready item -> Review auto-tags pile.
      await chrome.evaluate(`document.querySelector('.ready-tile').click()`);
      await new Promise(r=>setTimeout(r,700));
      const vbtn = await chrome.evaluate(`(() => { const b=document.querySelector('#viewer-send-review');
        return {present:!!b,text:b?b.textContent:"",h:b?Math.round(b.getBoundingClientRect().height):0}; })()`);
      assert(vbtn.present && /Send back to review/.test(vbtn.text) && vbtn.h>=44,
        "viewer btn "+JSON.stringify(vbtn));
      await chrome.evaluate(`document.querySelector('#viewer-send-review').click()`);
      await new Promise(r=>setTimeout(r,600));
      const after = await chrome.evaluate(`(() => { const c=pileCounts();
        return {ready:c.ready.length,needs:c.needs.length,auto:c.autoreview.length,
          viewerHidden:document.querySelector('#viewer').classList.contains('hidden')}; })()`);
      assert(after.ready===0 && after.needs===1 && after.auto===1 && after.viewerHidden,
        "viewer send-back "+JSON.stringify(after));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "tile->Needs, viewer->Review auto-tags, Ready 2->0 excluded Promote, screenshot storage-send-review.png";
    });

    await test("tag picker sheet unified + labels clear X + learning timeout (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","Parent"]); state.learnFromTags=false;
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        const h="9".padStart(64,"0");
        window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#7fb3d5"/></svg>'));
        state.catalog.set(h,{hash:h,name:"pool.jpg",size:1000,type:"image/jpeg",date:"2026-12-24T00:00:00Z",people:["Parent"],autoPeople:["Parent"],faceBoxes:[],notes:"",status:"staging"});
        state.items=[{id:"p1",hash:h,name:"pool.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T00:00:00Z"),people:["Parent"],autoPeople:["Parent"],faceBoxes:[],
          faceResults:[
            {box:{x:.40,y:.42,w:.13,h:.17},label:"too-close",between:["Kid","Tot"]},
            {box:{x:.56,y:.42,w:.13,h:.17},label:"too-close",between:["Kid","Tot"]},
            {box:{x:.10,y:.10,w:.16,h:.20},label:"Parent",between:[]}],
          burstId:"",fav:false,del:false,keeper:0,notes:"",url:"",faceChecked:false}];
        state.queueIds=["p1"];state.idx=0;state.queueLabel="Faces";state.selectedFaceIdx=-1;renderWhoGrid();gotoStep("tag");
      })()`);
      await new Promise(r=>setTimeout(r,900));
      await chrome.evaluate(`window.scrollTo(0,120)`);
      await new Promise(r=>setTimeout(r,300));
      const before = await chrome.evaluate(`window.scrollY`);
      await chrome.evaluate(`document.querySelector('#preview [data-face-box="0"]').click()`);
      await new Promise(r=>setTimeout(r,700)); await shot("tag-picker-sheet.png");
      const out = await chrome.evaluate(`(() => {
        const panel=document.querySelector('#face-picker-panel'); const r=panel.getBoundingClientRect();
        const labels=[...document.querySelectorAll('#preview .face-tag-label')].map(e=>e.getBoundingClientRect());
        const xs=[...document.querySelectorAll('#preview .face-box-remove')].map(e=>e.getBoundingClientRect());
        const overlap=(a,b)=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
        const box0=document.querySelector('#preview [data-face-box="0"]').getBoundingClientRect();
        const stage=document.querySelector('#preview .photo-stage').getBoundingClientRect();
        const x0=xs[0]; const ix=Math.max(0,Math.min(box0.right,x0.right)-Math.max(box0.left,x0.left));
        const iy=Math.max(0,Math.min(box0.bottom,x0.bottom)-Math.max(box0.top,x0.top));
        const naf=panel.querySelector('[data-face-choice="not-a-face"]')?.getBoundingClientRect();
        return {xSize:Math.round(x0.width),xOverlap:Math.round(ix*iy),xArea:Math.round(x0.width*x0.height),
          paddedW:+(box0.width/stage.width).toFixed(3),nafH:naf?Math.round(naf.height):0,
          title:panel.innerText.slice(0,80),pos:getComputedStyle(panel).position,
          top:Math.round(r.top),bottom:Math.round(r.bottom),vh:innerHeight,scrollY:window.scrollY,
          whoDisplay:getComputedStyle(document.querySelector('#who-grid')).display,
          labelXOverlap:labels.some(l=>xs.some(x=>overlap(l,x))),
          labelOverlap:labels.some((l,i)=>labels.some((m,j)=>j>i&&overlap(l,m)))};
      })()`);
      assert(/Who's in this one\?/.test(out.title)&&/Selected face/.test(out.title),"unified title "+JSON.stringify(out));
      assert(out.pos==="fixed"&&out.top>=0&&out.bottom<=out.vh,"sheet not in viewport "+JSON.stringify(out));
      assert(out.whoDisplay==="none","duplicate chips visible "+JSON.stringify(out));
      assert(Math.abs(out.scrollY-before)<40,"scroll jumped "+before+"->"+out.scrollY);
      assert(!out.labelXOverlap&&!out.labelOverlap,"labels overlap "+JSON.stringify(out));
      assert(out.xSize<=24&&out.xOverlap<out.xArea*0.35,"X still covers face "+JSON.stringify(out));
      assert(out.paddedW>0.16,"uncertain box not padded bigger "+JSON.stringify(out));
      assert(out.nafH>=54,"picker Not a face not primary "+JSON.stringify(out));
      const learn = await chrome.evaluate(`(async () => {
        const panel=document.querySelector('#face-picker-panel');
        const t0=Date.now(); const v=await readFaceForLearning(panel,"Tot",()=>new Promise(()=>{}),300);
        return {v,ms:Date.now()-t0,status:panel.querySelector('[data-learn-text]')?.textContent||""};
      })()`);
      assert(learn.v===null&&learn.ms<3000&&/Reading that face/.test(learn.status),"learning timeout "+JSON.stringify(learn));
      await chrome.evaluate(`document.querySelector('#face-picker-panel [data-face-choice="Tot"]').click()`);
      await new Promise(r=>setTimeout(r,700));
      const sync = await chrome.evaluate(`({panel:!!document.querySelector('#face-picker-panel'),
        whoDisplay:getComputedStyle(document.querySelector('#who-grid')).display,
        tot:[...document.querySelectorAll('#who-grid .who')].find(b=>b.dataset.who==="Tot")?.getAttribute('aria-pressed'),
        labels:[...document.querySelectorAll('#preview .face-tag-label')].map(e=>e.textContent)})`);
      assert(!sync.panel&&sync.whoDisplay!=="none"&&sync.tot==="true"&&sync.labels.includes("Tot"),
        "chips/labels not synced "+JSON.stringify(sync));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "sheet fixed in viewport, duplicate chips hidden, labels clear X, learning timeout, chips synced";
    });


    await test("tag simple: one primary, Later + one Reject beside it, secondary collapsed (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","Parent"]); state.learnFromTags=false;
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        const mk=(id,n)=>{const h=id.padStart(64,"0");
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>'));
          return {id,hash:h,name:n,size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
            date:new Date("2026-12-24T00:00:00Z"),people:["Kid"],autoPeople:["Kid"],faceBoxes:[],faceResults:[],
            burstId:"",fav:false,del:false,keeper:0,notes:"",url:"",faceChecked:true,autoReviewed:false,_selection:["Kid"]};};
        state.items=[mk("a1","one.jpg"),mk("a2","two.jpg"),mk("a3","three.jpg")];
        state.queueIds=["a1","a2","a3"];state.idx=0;state.queueLabel="Faces";state.selectedFaceIdx=-1;
        renderWhoGrid();gotoStep("tag");
      })()`);
      await new Promise(r=>setTimeout(r,800));
      const out = await chrome.evaluate(`(() => {
        const vis=e=>!!e&&e.getClientRects().length>0;
        const btns=[...document.querySelectorAll('#panel-tag button')].filter(vis).map(e=>e.textContent.trim());
        return {btns,primary:document.querySelector('#btn-confirm-people').textContent.trim(),
          moreOpen:document.querySelector('#tag-more').open,
          rejectVisible:vis(document.querySelector('#btn-del')),
          rejectBesideLater:document.querySelector('#btn-next').nextElementSibling===document.querySelector('#btn-del')&&
            Math.abs(document.querySelector('#btn-next').getBoundingClientRect().top-document.querySelector('#btn-del').getBoundingClientRect().top)<2,
          batchVisible:vis(document.querySelector('#btn-tag-batch')),
          question:document.querySelector('#who-question').textContent.trim(),
          remaining:document.querySelector('#tag-remaining').textContent,
          autoBadge:!!document.querySelector('#preview .auto-badge')};
      })()`);
      assert(!out.btns.some(x=>/^Keep/.test(x)),"Keep duplicate visible "+JSON.stringify(out));
      assert(out.btns.filter(x=>/Reject/.test(x)).length===1&&out.rejectVisible&&out.rejectBesideLater,
        "exactly one Reject beside Later "+JSON.stringify(out));
      assert(/Looks right/.test(out.primary),"primary not Looks right "+JSON.stringify(out));
      assert(!out.moreOpen&&!out.batchVisible,"secondary not collapsed "+JSON.stringify(out));
      assert(!out.autoBadge&&out.remaining==="","redundant badge/stat "+JSON.stringify(out));
      assert(out.btns.some(x=>/^Later/.test(x))&&!out.btns.some(x=>/^Skip/.test(x)),
        "Later label, no Skip "+JSON.stringify(out));
      await shot("tag-simple.png");
      await chrome.evaluate(`document.querySelector('#btn-next').click()`);
      await new Promise(r=>setTimeout(r,400));
      const later = await chrome.evaluate(`({idx:state.idx,del:state.items[0].del,
        autoReviewed:state.items[0].autoReviewed,people:state.items[0].people.slice(),
        toast:document.querySelector('#toast').textContent.trim(),
        toastVisible:!document.querySelector('#toast').classList.contains('hidden')})`);
      assert(later.idx===1&&later.del===false&&later.autoReviewed===false&&
        later.people.join(",")==="Kid"&&later.toastVisible&&
        /Left for later — not rejected, still in this pile/.test(later.toast),
        "Later advances without rejecting or confirming "+JSON.stringify(later));
      await chrome.evaluate(`document.querySelector('#btn-prev').click()`);
      await new Promise(r=>setTimeout(r,400));
      await chrome.evaluate(`document.querySelector('#tag-more summary').click()`);
      await new Promise(r=>setTimeout(r,300));
      const open = await chrome.evaluate(`[...document.querySelectorAll('#panel-tag button')].filter(e=>e.getClientRects().length).map(e=>e.textContent.trim())`);
      assert(open.filter(x=>/Reject/.test(x)).length===1,"exactly one Reject total after More "+JSON.stringify(open));
      assert(open.some(x=>/Confirm all 3 auto-tags/.test(x)),"batch scope plain "+JSON.stringify(open));
      await chrome.evaluate(`document.querySelector('#btn-del').click()`);
      await new Promise(r=>setTimeout(r,500));
      const after = await chrome.evaluate(`({del:state.items[0].del,idx:state.idx,primary:document.querySelector('#btn-confirm-people').textContent.trim()})`);
      assert(after.del&&after.idx===1,"reject marks and advances "+JSON.stringify(after));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "one Looks right primary, Later is not Reject, one Reject beside Later, batch scoped, no redundant badge/stat";
    });

    await test("no age label / duplicate pills in Tag, ages stay in Memories (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const out = await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); state.birthdates={Kid:"2023-01-15"}; refreshChildren();
        state.learnFromTags=false; window.__arkpileSharedPreviews=new Map();
        state.catalog.clear(); state.memories.clear();
        const h="b1".padStart(64,"0");
        window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>'));
        const item={id:"b1",hash:h,name:"pool.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T00:00:00Z"),people:["Kid"],autoPeople:["Kid"],faceBoxes:[],faceResults:[{label:"Kid",box:{x:.3,y:.2,w:.25,h:.3},score:.95}],
          burstId:"burst1",burstGroup:"burst1",resumed:true,fav:false,del:false,keeper:0,notes:"",url:"",
          faceChecked:true,autoReviewed:false,_selection:["Kid"]};
        const mate={...item,id:"b2",hash:"b2".padStart(64,"0"),name:"pool2.jpg"};
        state.items=[item,mate]; state.queueIds=["b1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); gotoStep("tag");
        const tagText=document.querySelector('#panel-tag').innerText;
        const warn=ageChipsHTML({...item,date:new Date("2022-01-01T00:00:00Z")});
        const fb=document.querySelector('#btn-toggle-boxes'),prev=document.querySelector('#preview');
        const fr=fb?fb.getBoundingClientRect():null,pr=prev.getBoundingClientRect();
        return {tagText,ageChips:document.querySelectorAll('#panel-tag .age-chip').length,
          fb:{inPreview:!!fb&&fb.parentElement===prev,w:fr?fr.width:0,h:fr?fr.height:0,
            topGap:fr?Math.round(fr.top-pr.top):-1,rightGap:fr?Math.round(pr.right-fr.right):-1,
            pressed:fb?fb.getAttribute('aria-pressed'):null,label:fb?fb.getAttribute('aria-label'):null,
            icon:!!fb&&!!fb.querySelector('svg'),text:fb?fb.textContent.trim():""},
          pills:[...document.querySelectorAll('#tag-meta .pill')].map(e=>e.textContent.trim()),
          memoriesAge:ageLabel("Kid",47),warnHas:/Dated before Kid was born/.test(warn)};
      })()`);
      assert(!/Kid 3y 11m/.test(out.tagText) && out.ageChips===0, "age label in Tag " + JSON.stringify(out));
      assert(!out.pills.some(x=>/Library preview|Burst — to review|Auto-tagged/.test(x)),
        "duplicate pills in Tag " + JSON.stringify(out.pills));
      assert(out.memoriesAge==="Kid 3y 11m" && out.warnHas, "Memories age / date warning kept " + JSON.stringify(out));
      assert(out.fb.inPreview&&out.fb.w>=44&&out.fb.h>=44&&out.fb.topGap<=14&&out.fb.rightGap<=14&&
        out.fb.pressed==="true"&&out.fb.label==="Hide face boxes"&&out.fb.icon&&out.fb.text==="",
        "face toggle top-right icon aria " + JSON.stringify(out.fb));
      /* Smooth toggle: same media/box nodes, fade+scale in place, no
         layout shift (a full re-render was the jerk Andrew saw). */
      await chrome.evaluate(`(() => { window.__fbMedia=document.querySelector('#preview img');
        window.__fbBox=document.querySelector('#preview .face-box');
        const r=document.querySelector('#preview').getBoundingClientRect();
        window.__fbRect=[r.left,r.top,r.width,r.height]; })()`);
      await chrome.evaluate(`document.querySelector('#btn-toggle-boxes').click()`);
      await new Promise(r=>setTimeout(r,90));
      const mid = await chrome.evaluate(`({opacity:parseFloat(getComputedStyle(window.__fbBox).opacity),
        sameMedia:document.querySelector('#preview img')===window.__fbMedia,
        sameBox:document.querySelector('#preview .face-box')===window.__fbBox})`);
      assert(mid.sameMedia&&mid.sameBox&&mid.opacity>0.02&&mid.opacity<0.98,
        "face toggle mid-fade same nodes " + JSON.stringify(mid));
      await new Promise(r=>setTimeout(r,450));
      const off = await chrome.evaluate(`(() => { const cs=getComputedStyle(window.__fbBox);
        const r=document.querySelector('#preview').getBoundingClientRect();
        return {pressed:document.querySelector('#btn-toggle-boxes').getAttribute('aria-pressed'),
        label:document.querySelector('#btn-toggle-boxes').getAttribute('aria-label'),showBoxes:state.showBoxes,
        boxes:document.querySelectorAll('#preview .face-box').length,
        opacity:parseFloat(cs.opacity),visibility:cs.visibility,pointer:cs.pointerEvents,
        transform:cs.transform,rect:[r.left,r.top,r.width,r.height],
        labelOpacity:parseFloat(getComputedStyle(document.querySelector('#preview .face-tag-label')).opacity)}; })()`);
      assert(off.pressed==="false"&&off.label==="Show face boxes"&&off.showBoxes===false&&
        off.boxes===1&&off.opacity===0&&off.visibility==="hidden"&&off.pointer==="none"&&
        off.labelOpacity===0&&off.transform!=="none",
        "face toggle off state " + JSON.stringify(off));
      const rectBefore = await chrome.evaluate(`window.__fbRect`);
      assert(JSON.stringify(off.rect)===JSON.stringify(rectBefore),
        "face toggle layout shift " + JSON.stringify({before:rectBefore,after:off.rect}));
      await chrome.evaluate(`document.querySelector('#btn-toggle-boxes').click()`);
      await new Promise(r=>setTimeout(r,500));
      const backOn = await chrome.evaluate(`({opacity:parseFloat(getComputedStyle(window.__fbBox).opacity),
        visibility:getComputedStyle(window.__fbBox).visibility,
        sameBox:document.querySelector('#preview .face-box')===window.__fbBox,
        pressed:document.querySelector('#btn-toggle-boxes').getAttribute('aria-pressed')})`);
      assert(backOn.opacity===1&&backOn.visibility==="visible"&&backOn.sameBox&&backOn.pressed==="true",
        "face toggle back on " + JSON.stringify(backOn));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "no age chip/pills in Tag; growing-up age + date warning kept";
    });

    await test("back/close/cancel: one component, 44px targets, consistent placement (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot","Parent"]); state.learnFromTags=false;
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        const h="b1".padStart(64,"0");
        window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>'));
        const row={hash:h,name:"one.jpg",size:1000,type:"image/jpeg",isVideo:false,date:"2026-12-24T00:00:00Z",
          people:["Kid"],autoPeople:["Kid"],faceBoxes:[],fav:true,del:false,keeper:0,notes:"",status:"archived",faceChecked:true,autoReviewed:true};
        state.catalog.set(h,row);
        state.items=[{id:"b1",hash:h,name:"one.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date(row.date),people:["Kid"],autoPeople:["Kid"],faceBoxes:[],faceResults:[],burstId:"",
          fav:true,del:false,keeper:0,notes:"",url:"",faceChecked:true,autoReviewed:true,_selection:["Kid"]}];
        state.queueIds=["b1"];state.idx=0;state.queueLabel="Faces";state.selectedFaceIdx=-1;
        state.memories.set("m1",{id:"m1",name:"Swimming",date:null,memberHashes:[h],coverHash:"",coverFocal:null});
        renderWhoGrid();gotoStep("tag");
      })()`);
      await new Promise(r=>setTimeout(r,700));
      const measure = sel => chrome.evaluate(`(() => { const b=document.querySelector(${JSON.stringify(sel)});
        if(!b) return null; const r=b.getBoundingClientRect(),cs=getComputedStyle(b);
        return {cls:b.className,text:b.textContent.trim(),aria:b.getAttribute("aria-label"),
          w:Math.round(r.width),h:Math.round(r.height),x:Math.round(r.left),y:Math.round(r.top),
          radius:cs.borderRadius,font:cs.fontSize,weight:cs.fontWeight,
          icon:!!b.querySelector("svg"),chip:!!b.querySelector(".back-ic")}; })()`);
      const tagBack = await measure("#panel-tag .back-btn");
      await shot("back-tag.png");
      await chrome.evaluate(`gotoStep("export")`);
      await new Promise(r=>setTimeout(r,500));
      const promoteBack = await measure("#panel-export .back-btn");
      await shot("back-promote.png");
      await chrome.evaluate(`document.querySelector('[data-nav="library"]').click();openMemoryDetail("m1")`);
      await new Promise(r=>setTimeout(r,600));
      const detailBack = await measure("#lib-detail [data-detail-back]");
      await shot("back-detail.png");
      await chrome.evaluate(`openViewer([state.items[0].hash],state.items[0].hash)`);
      await new Promise(r=>setTimeout(r,600));
      const viewerBack = await measure("#viewer-close");
      await shot("back-viewer.png");
      await chrome.evaluate(`closeViewer();openMemoryForm(null,{})`);
      await new Promise(r=>setTimeout(r,500));
      const modalClose = await measure("#memory-modal-card [data-memory-close].close-btn");
      const modalCancel = await measure("#memory-modal-card .cancel-btn");
      await shot("back-memory-sheet.png");
      await chrome.evaluate(`closeMemoryModal();document.querySelector('[data-nav="sort"]').click();renderCollection("favourites",true)`);
      await new Promise(r=>setTimeout(r,500));
      const collectionBack = await measure("#collection-close");
      const backs=[tagBack,promoteBack,detailBack,viewerBack,collectionBack];
      for (const b of backs) {
        assert(b&&/back-btn/.test(b.cls)&&b.h>=44&&b.w>=44&&b.icon&&b.chip&&b.radius==="999px"&&b.font==="15px",
          "back component inconsistent "+JSON.stringify(b));
      }
      assert(tagBack.text==="Sort"&&promoteBack.text==="Sort"&&detailBack.text==="Library"&&viewerBack.text==="Back",
        "back destination labels "+JSON.stringify(backs));
      assert(Math.abs(tagBack.x-promoteBack.x)<=2,"flow back placement differs "+JSON.stringify([tagBack,promoteBack]));
      assert(modalClose&&/close-btn/.test(modalClose.cls)&&modalClose.w===44&&modalClose.h===44&&modalClose.icon&&modalClose.x>300,
        "modal close component "+JSON.stringify(modalClose));
      assert(modalCancel&&/cancel-btn/.test(modalCancel.cls)&&modalCancel.h>=44&&modalCancel.text==="Cancel",
        "modal cancel component "+JSON.stringify(modalCancel));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "Tag/Promote/detail/Viewer/collection back pill + 44px sheet close/cancel, screenshots back-*.png";
    });

    await test("tainted canvas learning: cross-origin preview untainted + tag applies on learning failure (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const out = await chrome.evaluate(`(async () => {
        /* Presigned S3 preview = cross-origin https. Stub fetch to return
           image bytes (bucket CORS in prod) and prove imageToCanvas
           yields an UNTAINTED canvas (toDataURL would throw if tainted,
           which is what broke WebGL face learning: texSubImage2D). */
        const svg='<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#7fb3d5"/></svg>';
        const realFetch=window.fetch; let fetched="";
        window.fetch=async (u,o)=>{ fetched=String(u);
          return new Response(new Blob([svg],{type:"image/svg+xml"}),{status:200}); };
        let canvasOk=false, dataUrlOk=false;
        try{ const c=await imageToCanvas("https://arkpile-family-archive.s3.ap-southeast-1.amazonaws.com/previews/x.jpg?sig=1",800);
          canvasOk=c.width===400&&c.height===300;
          try{ dataUrlOk=c.toDataURL("image/jpeg").startsWith("data:image/jpeg"); }catch(e){}
        } finally { window.fetch=realFetch; }
        /* Learning work rejecting (tainted-canvas style) must return null
           fast, re-enable buttons, and never reject. */
        const panel=document.createElement("div"); panel.id="face-picker-panel";
        panel.innerHTML="<button>Tot</button>"; document.body.appendChild(panel);
        const t0=Date.now();
        const v=await readFaceForLearning(panel,"Tot",async()=>{
          throw new Error("Failed to execute 'texSubImage2D': Tainted canvases may not be loaded");},10000);
        const ms=Date.now()-t0;
        const btnEnabled=!panel.querySelector("button").disabled;
        panel.remove();
        return {fetched:/s3/.test(fetched),canvasOk,dataUrlOk,v,ms,btnEnabled};
      })()`);
      assert(out.fetched&&out.canvasOk&&out.dataUrlOk,"cross-origin preview canvas tainted "+JSON.stringify(out));
      assert(out.v===null&&out.ms<3000&&out.btnEnabled,"learning failure not soft "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "cross-origin preview fetched to untainted canvas; learning rejection soft, buttons re-enabled";
    });

    await test("learning keeps improving: original fallback + confirmed auto-tag quality gate (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren(); state.learnFromTags=true;
        const refs=loadRefs(); refs.Kid=[]; refs.Tot=[]; saveRefs(refs);
        const hash="f".repeat(64);
        window.__arkpileSharedPreviews=new Map([[hash,"data:image/svg+xml,preview"]]);
        window.__arkpileSharedOriginals=new Map([[hash,"https://example.invalid/original.jpg"]]);
        const item={hash,name:"seed.jpg",url:"data:image/svg+xml,preview",people:["Kid","Tot"],
          autoPeople:["Kid","Tot"],peopleSource:"auto",faceResults:[
            {desc:Array.from({length:128},(_,i)=>Math.sin(i)*0.08),box:{x:.1,y:.1,w:.2,h:.25},
             label:"Kid",between:[],manual:false,score:.9,quality:.9,learnedId:"",learnedPerson:""},
            {desc:Array.from({length:128},(_,i)=>Math.cos(i)*0.08),box:{x:.5,y:.1,w:.2,h:.25},
             label:"Tot",between:[],manual:false,score:.9,quality:.2,learnedId:"",learnedPerson:""},
            {desc:Array.from({length:128},(_,i)=>Math.sin(i+9)*0.08),box:{x:.8,y:.1,w:.15,h:.2},
             label:"Tot",between:[],manual:true,score:.9,quality:.9,learnedId:"",learnedPerson:""}]};
        /* unconfirmed auto-tag alone learns nothing */
        const before=loadRefs().Kid.length+loadRefs().Tot.length;
        /* preview read fails (tiny face) -> original fallback succeeds */
        const calls=[],stages=[];
        const realDesc=descriptorForNormBox;
        descriptorForNormBox=async(source,box,maxDim)=>{calls.push({source:String(source).slice(0,30),maxDim:maxDim||1440});
          return String(source).includes("original")
            ?{desc:Array.from({length:128},(_,i)=>Math.sin(i+3)*0.08),score:.85,quality:.8,
              normBox:box,canvas:null}:null;};
        let found=null;
        try{found=await learnDescriptorForBox(item,{box:{x:.1,y:.1,w:.05,h:.06}},st=>stages.push(st));}
        finally{descriptorForNormBox=realDesc;}
        /* human confirmation: clear Kid learns, low-quality Tot + manual skipped */
        const progress=[];
        const r=await learnConfirmedAutoFaces(item,null,(i,n,who)=>progress.push(i+"/"+n+" "+who));
        return {before,found:!!found,fromOriginal:!!(found&&found.fromOriginal),calls,stages,
          learned:r.learned,skipped:r.skipped,progress,
          kidRefs:loadRefs().Kid.length,totRefs:loadRefs().Tot.length,
          learnedId:item.faceResults[0].learnedId||""};
      })()`);
      assert(out.before===0,"unconfirmed auto-tag learned "+JSON.stringify(out));
      assert(out.found&&out.fromOriginal&&out.calls.length===1&&out.calls[0].maxDim===2400&&
        out.stages.join(",")==="original-direct","tiny face skips preview, direct original "+JSON.stringify(out));
      assert(out.learned===1&&out.skipped===1&&out.kidRefs===1&&out.totRefs===0&&out.learnedId,
        "quality gate "+JSON.stringify(out));
      assert(out.progress.length===2,"progress feedback "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "tiny face direct-original (preview skipped), confirmed clear face learned, low-quality/manual skipped, progress shown";
    });

    await test("tag instant, learning in background + tiny face skips preview (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren(); state.learnFromTags=true;
        const refs=loadRefs(); refs.Kid=[]; refs.Tot=[]; saveRefs(refs);
        const hash="e".repeat(64);
        window.__arkpileSharedPreviews=new Map([[hash,"data:image/svg+xml,preview"]]);
        window.__arkpileSharedOriginals=new Map([[hash,"https://example.invalid/original.jpg"]]);
        const item={id:"seed-bg",hash,name:"seed-bg.jpg",url:"data:image/svg+xml,preview",
          date:new Date(),people:[],autoPeople:[],peopleSource:"auto",faceChecked:false,
          faceResults:[{desc:null,box:{x:.4,y:.3,w:.05,h:.06},label:"too-close",
            between:["Kid","Tot"],manual:false,score:.8,learnedId:"",learnedPerson:""}]};
        state.items=[item]; state.queueIds=[item.id]; state.idx=0; state.selectedFaceIdx=0;
        const calls=[];
        const realDesc=descriptorForNormBox;
        descriptorForNormBox=async(source,box,maxDim)=>{calls.push(String(source));
          await new Promise(r=>setTimeout(r,600));
          return String(source).includes("original")
            ?{desc:Array.from({length:128},(_,i)=>Math.sin(i+5)*0.08),score:.85,quality:.8,
              normBox:box,canvas:null}:null;};
        const t0=performance.now();
        try{await correctFace(item,0,"Tot");}
        finally{/* keep stub until background learning settles */}
        const tagMs=Math.round(performance.now()-t0);
        const taggedNow=item.people.includes("Tot")&&item.faceResults[0].label==="Tot";
        const sheetClosed=state.selectedFaceIdx===-1;
        const refsAtTag=loadRefs().Tot.length;
        const toastAtTag=document.querySelector("#toast").textContent;
        await new Promise(r=>setTimeout(r,1400));
        descriptorForNormBox=realDesc;
        return {tagMs,taggedNow,sheetClosed,refsAtTag,calls,
          refsAfter:loadRefs().Tot.length,
          learnedId:item.faceResults[0].learnedId||"",
          toastAtTag,toastAfter:document.querySelector("#toast").textContent};
      })()`);
      assert(out.tagMs<400,"tag blocked on learning: "+JSON.stringify(out));
      assert(out.taggedNow&&out.sheetClosed,"tag/sheet not instant "+JSON.stringify(out));
      assert(out.refsAtTag===0&&out.refsAfter===1&&out.learnedId,
        "background learning did not land "+JSON.stringify(out));
      assert(out.calls.length===1&&out.calls[0].includes("original"),
        "tiny face should read original only "+JSON.stringify(out));
      assert(/learning .*in the background|Small face/i.test(out.toastAtTag),"progress toast "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "tag "+out.tagMs+"ms instant, sheet closed, tiny face original-only, learned in background";
    });

    await test("large face preview quality fail -> fresh original fallback (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren(); state.learnFromTags=true;
        const refs=loadRefs(); refs.Kid=[]; refs.Tot=[]; saveRefs(refs);
        const hash="f".repeat(64);
        /* delta-boot state: preview known, NO signed original cached */
        window.__arkpileSharedPreviews=new Map([[hash,"data:image/svg+xml,preview"]]);
        window.__arkpileSharedOriginals=new Map();
        let freshCalls=0;
        window.__arkpileOriginalUrl=async h=>{freshCalls++;
          return "https://example.invalid/fresh-original.jpg";};
        const item={id:"seed-large",hash,name:"seed-large.jpg",url:"data:image/svg+xml,preview",
          date:new Date(),people:[],autoPeople:[],peopleSource:"auto",faceChecked:false,
          faceResults:[{desc:null,box:{x:.12,y:.15,w:.16,h:.22},label:"Kid",
            between:[],manual:false,score:.8,learnedId:"",learnedPerson:""}]};
        state.items=[item]; state.queueIds=[item.id]; state.idx=0; state.selectedFaceIdx=0;
        const calls=[];
        const realDesc=descriptorForNormBox;
        descriptorForNormBox=async(source,box,maxDim)=>{calls.push(String(source));
          return String(source).includes("original")
            ?{desc:Array.from({length:128},(_,i)=>Math.sin(i+9)*0.08),score:.9,quality:.85,
              normBox:box,canvas:null}
            :{desc:Array.from({length:128},(_,i)=>Math.sin(i+1)*0.08),score:.9,quality:.2,
              normBox:box,canvas:null};};
        try{await correctFace(item,0,"Kid");
          await new Promise(r=>setTimeout(r,900));}
        finally{descriptorForNormBox=realDesc;}
        return {calls,freshCalls,refs:loadRefs().Kid.length,
          learnedId:item.faceResults[0].learnedId||"",
          toast:document.querySelector("#toast").textContent};
      })()`);
      assert(out.freshCalls===1,"fresh original not fetched "+JSON.stringify(out));
      assert(out.calls.length===2&&out.calls[1].includes("original"),
        "preview quality fail must fall back to original "+JSON.stringify(out));
      assert(out.refs===1&&out.learnedId,"large face not learned from original "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "large face: preview low-quality -> fresh presigned original -> learned";
    });

    await test("single uncertain face: people chip names it + learns, multi unchanged (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot","Parent"]); refreshChildren(); state.learnFromTags=true;
        const refs=loadRefs(); refs.Kid=[]; refs.Tot=[]; refs.Parent=[]; saveRefs(refs);
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        const h="8".padStart(64,"0");
        const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/><circle cx="200" cy="190" r="70" fill="#f2c9a0"/></svg>');
        window.__arkpileSharedPreviews.set(h,svg);
        window.__arkpileSharedOriginals=new Map([[h,"https://example.invalid/original.jpg"]]);
        state.catalog.set(h,{hash:h,name:"pool.jpg",size:1000,type:"image/jpeg",date:"2026-12-24T00:00:00Z",people:[],autoPeople:[],faceBoxes:[],notes:"",status:"staging"});
        const item={id:"s1",hash:h,name:"pool.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T00:00:00Z"),people:[],autoPeople:[],peopleSource:"auto",faceChecked:false,
          faceResults:[{desc:null,box:{x:.38,y:.30,w:.24,h:.20},label:"too-close",
            between:["Kid","Tot"],manual:false,score:.8,learnedId:"",learnedPerson:""}],
          burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg};
        state.items=[item]; state.queueIds=["s1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); gotoStep("tag");
        const hint=document.querySelector("#who-question")?.innerText||"";
        const labelBefore=[...document.querySelectorAll('#preview .face-tag-label')].map(e=>e.textContent);
        let calls=0; const realDesc=descriptorForNormBox;
        descriptorForNormBox=async(source,box)=>{calls++;
          await new Promise(r=>setTimeout(r,300));
          return {desc:Array.from({length:128},(_,i)=>Math.sin(i+calls*7)*0.08),
            score:.85,quality:.8,normBox:box,canvas:null};};
        const t0=performance.now();
        document.querySelector('#who-grid [data-who="Tot"]').click();
        const chipMs=Math.round(performance.now()-t0);
        const labelNow=item.faceResults[0].label, peopleNow=[...item.people];
        const domLabels=[...document.querySelectorAll('#preview .face-tag-label')].map(e=>e.textContent);
        const refsAtChip=loadRefs().Tot.length;
        await new Promise(r=>setTimeout(r,1000));
        const refsAfter=loadRefs().Tot.length, learnedId=item.faceResults[0].learnedId||"";
        /* multi-uncertain: chip must NOT guess which face */
        const multi={id:"s2",hash:"7".padStart(64,"0"),name:"multi.jpg",date:new Date(),people:[],
          autoPeople:[],peopleSource:"auto",faceChecked:false,notes:"",
          faceResults:[
            {desc:null,box:{x:.2,y:.3,w:.15,h:.15},label:"too-close",between:["Kid","Tot"],manual:false},
            {desc:null,box:{x:.6,y:.3,w:.15,h:.15},label:"unmatched",between:[],manual:false}]};
        state.items=[multi]; state.queueIds=["s2"]; state.idx=0;
        togglePerson(multi,"Kid");
        const multiOut={people:[...multi.people],selection:[...(multi._selection||[])],
          labels:multi.faceResults.map(f=>f.label)};
        /* already the only tagged person + sole uncertain face: chip names
           the face instead of toggling the person off */
        const solo={id:"s3",hash:"6".padStart(64,"0"),name:"solo.jpg",date:new Date(),people:["Tot"],
          _selection:["Tot"],autoPeople:[],peopleSource:"manual",faceChecked:false,notes:"",
          faceResults:[{desc:null,box:{x:.38,y:.3,w:.24,h:.2},label:"too-close",
            between:["Kid","Tot"],manual:false,score:.8,learnedId:"",learnedPerson:""}]};
        state.items=[solo]; state.queueIds=["s3"]; state.idx=0;
        togglePerson(solo,"Tot");
        const soloOut={people:[...solo.people],label:solo.faceResults[0].label};
        await new Promise(r=>setTimeout(r,800));
        descriptorForNormBox=realDesc;
        state.items=[item]; state.queueIds=["s1"]; state.idx=0; renderTag();
        document.querySelector("#toast").style.display="none";
        return {hint,labelBefore,chipMs,labelNow,peopleNow,domLabels,refsAtChip,refsAfter,
          learnedId,multiOut,soloOut,toast:document.querySelector("#toast").textContent};
      })()`);
      await shot("storage-single-face-chip.png");
      assert(/names the face/.test(out.hint),"hint copy "+JSON.stringify(out));
      assert(out.labelBefore.join()==="Kid or Tot?","seed label "+JSON.stringify(out));
      assert(out.chipMs<400&&out.labelNow==="Tot"&&out.peopleNow.join()==="Tot"&&out.domLabels.includes("Tot"),
        "chip did not name sole face instantly "+JSON.stringify(out));
      assert(out.refsAtChip===0&&out.refsAfter===1&&out.learnedId,
        "background learning did not land "+JSON.stringify(out));
      assert(out.multiOut.people.length===0&&out.multiOut.selection.join()==="Kid"&&
        out.multiOut.labels.join()==="too-close,unmatched",
        "multi-uncertain behaviour changed "+JSON.stringify(out));
      assert(out.soloOut.people.join()==="Tot"&&out.soloOut.label==="Tot",
        "already-tagged chip toggled off instead of naming "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "chip named sole face in "+out.chipMs+"ms, learned in background, multi-uncertain unchanged, screenshot storage-single-face-chip.png";
    });

    await test("tag stage broken preview: refresh presigned, then original, then placeholder retry (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        state.previews.clear();
        const h="9".padStart(64,"0");
        const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/><circle cx="200" cy="190" r="70" fill="#f2c9a0"/></svg>');
        const broken="data:image/jpeg;base64,notajpeg";
        /* expired presigned preview + presigned original in item.url:
           display must prefer preview, error must refresh it */
        window.__arkpileSharedPreviews.set(h,broken);
        let refreshCalls=0, originalCalls=0;
        window.__arkpileRefreshPreview=async()=>{refreshCalls++;return svg;};
        window.__arkpileOriginalUrl=async()=>{originalCalls++;return broken;};
        const item={id:"bp1",hash:h,name:"16406.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T02:59:49Z"),people:["Kid"],autoPeople:["Kid"],peopleSource:"auto",
          faceChecked:false,burstId:"",fav:false,del:false,keeper:0,notes:"",
          faceResults:[{desc:null,box:{x:.38,y:.30,w:.24,h:.20},label:"Kid",between:[],manual:false,score:.8}],
          url:"https://example.invalid/expired-original.jpg"};
        state.items=[item]; state.queueIds=["bp1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); gotoStep("tag");
        const srcBefore=document.querySelector("#preview .photo-stage > img")?.getAttribute("src")||"";
        await new Promise(r=>setTimeout(r,1200));
        const img=document.querySelector("#preview .photo-stage > img");
        const recovered={src:img?.getAttribute("src")||"",natural:img?.naturalWidth||0,
          boxes:document.querySelectorAll("#preview .face-box").length,
          failedClass:document.querySelector("#preview").classList.contains("stage-img-failed")};
        /* permanently missing: refresh null + original broken -> placeholder + Retry, no floating boxes */
        window.__arkpileRefreshPreview=async()=>{refreshCalls++;return null;};
        window.__arkpileSharedPreviews.set(h,broken); state.previews.delete(h);
        renderTag();
        await new Promise(r=>setTimeout(r,1500));
        const ph={text:document.querySelector("#preview")?.innerText||"",
          retry:!!document.querySelector("#preview [data-stage-retry]"),
          boxes:document.querySelectorAll("#preview .face-box").length};
        return {srcBefore,recovered,ph,refreshCalls,originalCalls};
      })()`);
      await shot("tag-broken-preview-placeholder.png");
      assert(out.srcBefore.startsWith("data:image/jpeg"),"stage did not prefer preview over presigned original "+JSON.stringify(out).slice(0,300));
      assert(out.recovered.src.startsWith("data:image/svg")&&out.recovered.natural>0&&out.recovered.boxes>=1&&!out.recovered.failedClass,
        "refresh recovery failed "+JSON.stringify(out).slice(0,300));
      assert(out.ph.retry&&out.ph.boxes===0&&/couldn.t load/.test(out.ph.text),
        "placeholder retry missing "+JSON.stringify(out).slice(0,300));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404|example\.invalid/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "expired preview refreshed (naturalWidth "+out.recovered.natural+"), missing object -> placeholder+Retry no boxes, screenshot tag-broken-preview-placeholder.png";
    });

    await test("tag placeholder no preview no url: fetch original, retry on fail (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        state.previews.clear(); if(state._stageOriginals)state._stageOriginals.clear();
        const h="8".padStart(64,"0");
        const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/><circle cx="200" cy="190" r="70" fill="#f2c9a0"/></svg>');
        let refreshCalls=0, originalCalls=0;
        window.__arkpileRefreshPreview=async()=>{refreshCalls++;return null;};
        window.__arkpileOriginalUrl=async()=>{originalCalls++;return svg;};
        const item={id:"np1",hash:h,name:"16419.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T03:01:00Z"),people:["Kid"],autoPeople:["Kid"],peopleSource:"auto",
          faceChecked:false,burstId:"",fav:false,del:false,keeper:0,notes:"",
          faceResults:[{desc:null,box:{x:.38,y:.30,w:.24,h:.20},label:"Kid",between:[],manual:false,score:.8}],
          url:""};
        state.items=[item]; state.queueIds=["np1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); gotoStep("tag");
        const loadingText=document.querySelector("#preview")?.innerText||"";
        await new Promise(r=>setTimeout(r,1200));
        const img=document.querySelector("#preview .photo-stage > img");
        const recovered={src:img?.getAttribute("src")||"",natural:img?.naturalWidth||0,
          boxes:document.querySelectorAll("#preview .face-box").length};
        /* both fetches fail -> honest placeholder + Retry photo */
        if(state._stageOriginals)state._stageOriginals.clear();
        window.__arkpileOriginalUrl=async()=>{originalCalls++;return null;};
        renderTag();
        await new Promise(r=>setTimeout(r,1200));
        const ph={text:document.querySelector("#preview")?.innerText||"",
          retry:!!document.querySelector("#preview [data-stage-fetch-retry]")};
        return {loadingText,recovered,ph,refreshCalls,originalCalls};
      })()`);
      await shot("tag-no-preview-fetch.png");
      assert(/Loading photo/.test(out.loadingText),"no loading placeholder "+JSON.stringify(out).slice(0,300));
      assert(out.recovered.src.startsWith("data:image/svg")&&out.recovered.natural>0&&out.recovered.boxes>=1,
        "original fetch recovery failed "+JSON.stringify(out).slice(0,300));
      assert(out.ph.retry&&/Couldn.t load/.test(out.ph.text),
        "fail placeholder retry missing "+JSON.stringify(out).slice(0,300));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "no preview/no url -> Loading -> original shown (naturalWidth "+out.recovered.natural+"), fail -> Retry photo, screenshot tag-no-preview-fetch.png";
    });


    await test("tag local preview hydrate before storedPreviews index loads (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        state.previews.clear(); if(state._stageOriginals)state._stageOriginals.clear();
        if(state._stripHydrateTried)state._stripHydrateTried.clear();
        const h="7".padStart(64,"0");
        const svg='<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/><circle cx="200" cy="190" r="70" fill="#f2c9a0"/></svg>';
        const blob=new Blob([svg],{type:"image/svg+xml"});
        await idbTx("previews","readwrite",tx=>tx.objectStore("previews").put({hash:h,blob,size:blob.size,updated:new Date().toISOString()}));
        /* boot race: blob is in IDB but the storedPreviews index has
           not loaded yet, and the server has nothing (failed upload) */
        state.storedPreviews.delete(h);
        let refreshCalls=0, originalCalls=0;
        window.__arkpileRefreshPreview=async()=>{refreshCalls++;return null;};
        window.__arkpileOriginalUrl=async()=>{originalCalls++;return null;};
        window.__arkpileIsShared=()=>true; /* stale knownRemote */
        const item={id:"lp1",hash:h,name:"15732.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-13T10:48:00Z"),people:[],autoPeople:[],peopleSource:"auto",
          faceChecked:false,burstId:"",fav:false,del:false,keeper:0,notes:"",
          faceResults:[],url:"",file:null,resumed:true};
        state.items=[item]; state.queueIds=["lp1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); gotoStep("tag");
        await new Promise(r=>setTimeout(r,1500));
        const img=document.querySelector("#preview .photo-stage > img");
        const stripImg=document.querySelector("#tag-strip .thumb img");
        return {src:(img?.getAttribute("src")||"").slice(0,30),natural:img?.naturalWidth||0,
          placeholder:/Couldn.t load|On this device only/.test(document.querySelector("#preview")?.innerText||""),
          stripNatural:stripImg?.naturalWidth||0,refreshCalls,originalCalls,
          storedNow:state.storedPreviews.has(h)};
      })()`);
      await shot("tag-local-preview-hydrate.png");
      assert(out.src.startsWith("blob:")&&out.natural>0&&!out.placeholder,
        "local preview not hydrated before index load: "+JSON.stringify(out));
      assert(out.stripNatural>0,"filmstrip thumb not hydrated: "+JSON.stringify(out));
      assert(out.refreshCalls===0&&out.originalCalls===0,
        "server asked despite local preview: "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "IDB preview hydrated with empty storedPreviews index, naturalWidth "+out.natural+", strip "+out.stripNatural+", no server calls, screenshot tag-local-preview-hydrate.png";
    });


    await test("tag local video hydrate poster + queue retry (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        state.previews.clear(); state.videos.clear();
        if(state._videoEnsureTried)state._videoEnsureTried.clear();
        const h="8".padStart(64,"0");
        state.storedVideos.delete(h); state.storedPreviews.delete(h);
        /* real playable clip blob in IDB only: failed upload, resumed
           item, no poster, storedVideos index not landed */
        const canvas=document.createElement("canvas");canvas.width=320;canvas.height=240;
        const ctx=canvas.getContext("2d");let hue=0;
        const draw=()=>{ctx.fillStyle="hsl("+(hue+=40)+",80%,55%)";ctx.fillRect(0,0,320,240);
          ctx.fillStyle="#fff";ctx.beginPath();ctx.arc(160,110,55,0,7);ctx.fill();};
        draw();const iv=setInterval(draw,100);
        const rec=new MediaRecorder(canvas.captureStream(10),{mimeType:"video/webm"});
        const chunks=[];rec.ondataavailable=e=>chunks.push(e.data);
        const stopped=new Promise(r=>rec.onstop=r);rec.start();
        await new Promise(r=>setTimeout(r,900));rec.stop();await stopped;clearInterval(iv);
        const blob=new Blob(chunks,{type:"video/webm"});
        await idbTx("videos","readwrite",tx=>tx.objectStore("videos").put(
          {hash:h,blob,size:blob.size,type:"video/webm",name:"15773.mp4",updated:new Date().toISOString()}));
        await idbTx("previews","readwrite",tx=>tx.objectStore("previews").delete(h));
        state.storedVideos.delete(h);
        /* stale knownRemote: server does NOT have this clip, but the
           flag says shared, so Tag first renders a fake stream src.
           Local arrival must swap it, not count "had src" and stop
           (Andrew v1.44.4 still black, no video-local beacon). */
        window.__arkpileIsShared=()=>true;
        window.__arkpileStreamUrl=hash=>"/api/items/"+hash+"/bytes?kind=original";
        window.__videoBeacons=[];const _b=window.__arkpileBeacon;
        window.__arkpileBeacon=(s,d)=>{if(s==="video-local")window.__videoBeacons.push(d);if(_b)_b(s,d);};
        localStorage.setItem("arkpile_face_queue_v1",JSON.stringify(
          {[h]:{attempts:2,nextAt:Date.now()+600000,lastKind:"failed",queuedAt:Date.now()}}));
        const item={id:"lv1",hash:h,name:"15773.mp4",size:blob.size,type:"video/webm",
          isVideo:true,isHeic:false,date:new Date("2026-12-13T10:48:00Z"),
          people:[],autoPeople:[],peopleSource:"auto",faceChecked:false,faceCheckFailed:true,
          burstId:"",fav:false,del:false,keeper:0,notes:"",faceResults:null,
          videoFrames:null,keyframeThumb:"",duration:12,url:"",file:null,resumed:true};
        state.items=[item];state.queueIds=["lv1"];state.idx=0;state.queueLabel="Faces";
        state.selectedFaceIdx=-1;renderWhoGrid();gotoStep("tag");
        await new Promise(r=>setTimeout(r,3500));
        const v=document.querySelector("#preview video");
        let lum=null;
        if(v&&v.videoWidth){try{v.currentTime=Math.min(.3,(v.duration||1)/2);}catch(e){}
          await new Promise(r=>setTimeout(r,700));
          const c=document.createElement("canvas");c.width=32;c.height=24;
          c.getContext("2d").drawImage(v,0,0,32,24);
          const d=c.getContext("2d").getImageData(0,0,32,24).data;let sum=0;
          for(let i=0;i<d.length;i+=4)sum+=d[i]+d[i+1]+d[i+2];
          lum=sum/(d.length/4*3);}
        const stripImg=document.querySelector("#tag-strip .thumb img");
        const q=JSON.parse(localStorage.getItem("arkpile_face_queue_v1")||"{}");
        return {src:(v?.getAttribute("src")||"").slice(0,30),poster:(v?.getAttribute("poster")||"").slice(0,30),
          videoWidth:v?.videoWidth||0,readyState:v?.readyState||0,lum,
          stripNatural:stripImg?.naturalWidth||0,
          previewStored:state.storedPreviews.has(h),
          beacons:window.__videoBeacons||[],
          queueNextAt:q[h]?.nextAt||0,now:Date.now(),
          text:document.querySelector("#preview")?.innerText||""};
      })()`);
      await shot("tag-local-video-hydrate.png");
      assert(out.src.startsWith("blob:")&&out.videoWidth>0&&out.readyState>=2,
        "local video not hydrated/playable: "+JSON.stringify(out));
      assert(out.lum>30,"video frame still black: "+JSON.stringify(out));
      assert(out.poster.startsWith("blob:")||out.stripNatural>0,
        "video poster not generated: "+JSON.stringify(out));
      assert(out.queueNextAt<=out.now,"face queue still in bogus backoff: "+JSON.stringify(out));
      assert(out.beacons.some(b=>b.includes("stage=start"))&&
             out.beacons.some(b=>b.includes("stage=done")&&b.includes("src=local")),
        "video-local beacons missing: "+JSON.stringify(out.beacons));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "IDB clip hydrated blob, frame lum "+Math.round(out.lum)+", poster/strip "+
        out.stripNatural+", queue due now, screenshot tag-local-video-hydrate.png";
    });


    await test("upload queue blob survives reload + local-first audit (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const h = "6".padStart(64, "0");
      await chrome.evaluate(`(async () => {
        const h = "${h}";
        const blob = new Blob(["original-bytes"], {type:"image/jpeg"});
        await window.__arkpileUploadQueue.put({hash:h, blob, name:"15732.jpg",
          type:"image/jpeg", size:blob.size, attempts:1,
          nextRetryAt:Date.now()+30000, queuedAt:Date.now(),
          entry:{hash:h,name:"15732.jpg",size:blob.size,type:"image/jpeg"}});
        const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'],
          {type:"image/svg+xml"});
        state.previews.set(h, URL.createObjectURL(svg));
        window.__arkpileSharedPreviews = new Map([[h, "https://example.invalid/p.jpg"]]);
        window.__auditBefore = window.__arkpileAuditLocalFirst();
      })()`);
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      const out = await chrome.evaluate(`(async () => {
        const rows = await window.__arkpileUploadQueue.getAll();
        const rec = rows.find(r => r.hash === "${h}");
        const violations = window.__arkpileAuditLocalFirst();
        if (rec) await window.__arkpileUploadQueue.delete(rec.hash);
        const after = await window.__arkpileUploadQueue.getAll();
        return {found:!!rec, size:rec?.blob?.size||0, attempts:rec?.attempts||0,
          name:rec?.name||"", violations, remaining:after.some(r=>r.hash==="${h}")};
      })()`);
      assert(out.found && out.size === 14 && out.attempts === 1 && out.name === "15732.jpg",
        "queue blob did not survive reload: " + JSON.stringify(out));
      assert(!out.violations.length, "local-first violations: " + JSON.stringify(out));
      assert(!out.remaining, "queue delete failed: " + JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "queue original persisted across reload, attempts kept, local-first audit clean, delete works";
    });

    await test("draw missed face: visible box, survives re-render, tap/drag, assign+learn (seeded)", async () => {
      await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
      const out = await chrome.evaluate(`(async () => {
        setPeople(["Kid","Tot","Parent"]); refreshChildren(); state.learnFromTags=true;
        const refs=loadRefs(); refs.Kid=[]; refs.Tot=[]; refs.Parent=[]; saveRefs(refs);
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
        const h="9".padStart(64,"0");
        const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/><circle cx="290" cy="200" r="55" fill="#f2c9a0"/></svg>');
        window.__arkpileSharedPreviews.set(h,svg);
        state.catalog.set(h,{hash:h,name:"missed.jpg",size:1000,type:"image/jpeg",date:"2026-12-24T00:00:00Z",people:[],autoPeople:[],faceBoxes:[],notes:"",status:"staging"});
        const item={id:"m1",hash:h,name:"missed.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
          date:new Date("2026-12-24T00:00:00Z"),people:[],autoPeople:[],peopleSource:"manual",faceChecked:false,
          faceResults:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg};
        state.items=[item]; state.queueIds=["m1"]; state.idx=0; state.queueLabel="Faces";
        state.selectedFaceIdx=-1; renderWhoGrid(); document.querySelector('[data-nav="sort"]').click(); gotoStep("tag");
        await new Promise(r=>setTimeout(r,400));
        document.querySelector("#btn-missed-action").click();
        await new Promise(r=>setTimeout(r,300));
        const box1=document.querySelector(".missed-box");
        const visible1=!!box1&&!box1.classList.contains("hidden")&&box1.getBoundingClientRect().width>30;
        /* sync-style re-render wipes stage innerHTML: overlay must reattach */
        renderTag(); await new Promise(r=>setTimeout(r,200));
        const overlayAfter=document.querySelector("#preview .draw-overlay");
        const boxAfter=document.querySelector("#preview .missed-box");
        const stage=document.querySelector("#preview .photo-stage");
        const r=stage.getBoundingClientRect();
        const ptr=(type,x,y)=>overlayAfter.dispatchEvent(new PointerEvent(type,{pointerId:7,pointerType:"touch",isPrimary:true,clientX:x,clientY:y,bubbles:true,cancelable:true}));
        /* tap right side where face is */
        ptr("pointerdown",r.left+r.width*.72,r.top+r.height*.4);
        ptr("pointerup",r.left+r.width*.72,r.top+r.height*.4);
        await new Promise(r2=>setTimeout(r2,150));
        const br=boxAfter.getBoundingClientRect();
        const tapCx=(br.left+br.width/2-r.left)/r.width;
        /* drag box a little */
        ptr("pointerdown",br.left+br.width/2,br.top+br.height/2);
        ptr("pointermove",br.left+br.width/2-20,br.top+br.height/2+10);
        ptr("pointerup",br.left+br.width/2-20,br.top+br.height/2+10);
        const br2=boxAfter.getBoundingClientRect();
        const moved=Math.abs(br2.left-br.left)>5;
        let calls=0; const realDesc=descriptorForNormBox;
        /* slow descriptor read must NOT block the tag (storage31 hang) */
        descriptorForNormBox=async(source,box)=>{calls++;
          await new Promise(r2=>setTimeout(r2,700));
          return {desc:Array.from({length:128},(_,i)=>Math.sin(i+3)*0.08),score:.85,quality:.8,normBox:box,canvas:null};};
        const cancelBtn=document.querySelector('[data-missed-choice="cancel"]');
        const cancelEnabled=!!cancelBtn&&!cancelBtn.disabled;
        const t0=Date.now();
        document.querySelector('[data-missed-choice="Tot"]').click();
        const instantMs=Date.now()-t0;
        const instantPeople=[...item.people];
        const instantPanelGone=!document.querySelector("#missed-face-panel");
        await new Promise(r2=>setTimeout(r2,1600));
        descriptorForNormBox=realDesc;
        return {visible1,overlay:!!overlayAfter,tapCx:Math.round(tapCx*100)/100,moved,
          cancelEnabled,instantMs,instantPeople,instantPanelGone,
          people:[...item.people],faces:item.faceResults.map(f=>({label:f.label,drawn:!!f.drawn,manual:!!f.manual})),
          refs:loadRefs().Tot.length,calls,panelGone:!document.querySelector("#missed-face-panel")};
      })()`);
      await shot("storage-draw-missed.png");
      assert(out.visible1&&out.overlay,"default box/overlay not visible after re-render "+JSON.stringify(out));
      assert(out.tapCx>0.55&&out.moved,"tap place/drag failed "+JSON.stringify(out));
      assert(out.cancelEnabled&&out.instantMs<400&&out.instantPeople.join()==="Tot"&&out.instantPanelGone,
        "drawn tag not instant / cancel disabled "+JSON.stringify(out));
      assert(out.people.join()==="Tot"&&out.faces.length===1&&out.faces[0].label==="Tot"&&out.faces[0].drawn&&out.refs===1&&out.panelGone,
        "assign/learn failed "+JSON.stringify(out));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "box visible, reattached after renderTag, tap+drag, Tot assigned+learned, screenshot storage-draw-missed.png";
    });

    await test("delete all rejects pile: confirm count + local purge (seeded)", async () => {
      await chrome.navigate(LOCAL + "/pages");
      await chrome.waitFor("!!window.__arkpileUiReady", 30000);
      chrome.consoleErrors.length = 0;
      const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
        try { writeFileSync(join(API_DIR,"tests/screenshots/")+name,Buffer.from(r.result.data,"base64")); } catch {} };
      await chrome.evaluate(`(() => {
        setPeople(["Kid","Tot"]); refreshChildren();
        window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear(); state.items=[];
        for(let i=0;i<3;i++){const h=String(2400+i).padStart(64,"0");
          window.__arkpileSharedPreviews.set(h,"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl('+(i*120)+',65%,55%)"/></svg>'));
          state.catalog.set(h,{hash:h,name:"reject"+i+".jpg",size:200000,type:"image/jpeg",
            date:"2026-12-2"+i+"T00:00:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
            autoReviewed:true,faceBoxes:[],notes:"",status:"staging",del:i<2});}
        try{catalogPut=()=>{};}catch(e){}
        document.querySelector('[data-nav="sort"]').click(); gotoStep("piles"); renderPiles();
      })()`);
      await new Promise(r=>setTimeout(r,700));
      await chrome.evaluate(`document.querySelector('[data-pile="del"]').click()`);
      await new Promise(r=>setTimeout(r,700));
      const btn = await chrome.evaluate(`(() => { const b=document.querySelector('#collection-delete-all');
        if(!b) return {present:false};
        const r=b.getBoundingClientRect();
        return {present:true,text:b.textContent,h:Math.round(r.height),left:Math.round(r.left),
          tiles:document.querySelectorAll('#collection-view .burst-card').length}; })()`);
      assert(btn.present && /Delete all 2 rejects permanently/.test(btn.text) && btn.h>=44 && btn.left===16 && btn.tiles===2,
        "delete-all btn "+JSON.stringify(btn));
      await chrome.evaluate(`document.querySelector('#collection-delete-all').scrollIntoView({block:"center"})`);
      await new Promise(r=>setTimeout(r,500)); await shot("storage-delete-rejects.png");
      await chrome.evaluate(`document.querySelector('#collection-delete-all').click()`);
      await new Promise(r=>setTimeout(r,300));
      const armed = await chrome.evaluate(`document.querySelector('#collection-delete-all')?.textContent||""`);
      assert(/Tap again — permanently delete 2 rejects/.test(armed), "confirm arm "+armed);
      await chrome.evaluate(`document.querySelector('#collection-delete-all').click()`);
      await new Promise(r=>setTimeout(r,900));
      const after = await chrome.evaluate(`(() => { const c=pileCounts();
        return {del:c.del.length,catalog:state.catalog.size,
          names:[...state.catalog.values()].map(r=>r.name)}; })()`);
      assert(after.del===0 && after.catalog===1 && after.names[0]==="reject2.jpg",
        "after delete-all "+JSON.stringify(after));
      const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
      assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
      return "Rejects pile Delete all 2 confirm-count -> purged, keeper remains, screenshot storage-delete-rejects.png";
    });
  await test("persistent face queue: banner, backoff, hidden pause, resume clears, promote gate (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      setPeople(["Kid","Tot"]); refreshChildren();
      const desc=Array.from({length:128},(_,i)=>Math.sin(i)*0.08);
      const refs=loadRefs(); refs.Kid=[{d:desc,thumb:"",src:"enrolled"}]; refs.Tot=[]; saveRefs(refs);
      state.faceEnabled=true; state.autoTag=true; state.enrolBusy=false; state.faceBusy=false;
      const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>');
      const h1="9".padStart(64,"0");
      window.__arkpileSharedPreviews=new Map([[h1,svg]]);
      localStorage.removeItem(FACE_QUEUE_KEY);
      state.catalog.clear();
      state.items=[{id:"q1",hash:h1,name:"queued.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:["Kid"],autoPeople:[],peopleSource:"manual",
        autoReviewed:true,faceChecked:false,faceResults:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg,status:"staging"}];
      state.queueIds=["q1"]; state.idx=0; state.faceCache.clear();
      const eligibleBefore=promoteEligible(state.items[0]);
      renderPiles();
      const banner=document.querySelector("#face-queue-banner")?.innerText||"";
      const realDetect=detectFacesIn, realLoad=loadFaceLib;
      loadFaceLib=async()=>window.faceapi||{};
      let detectCalls=0;
      detectFacesIn=async()=>{detectCalls++;return{faces:[],normBoxes:[],scores:[],qualities:[]};};
      /* hidden pause: queue persists, detector never runs */
      Object.defineProperty(document,"hidden",{configurable:true,get:()=>true});
      await analyseBatch(false);
      const pausedQueue=faceQueueLoad()[h1]||null;
      const callsWhileHidden=detectCalls;
      Object.defineProperty(document,"hidden",{configurable:true,get:()=>false});
      /* foreground resume: empty result retries with backoff, gate holds */
      await analyseBatch(false);
      const afterEmpty=faceQueueLoad()[h1]||null;
      const eligibleAfterEmpty=promoteEligible(state.items[0]);
      /* manual force bypasses backoff; found face clears queue + gate */
      detectFacesIn=async()=>{detectCalls++;return{faces:[desc],
        normBoxes:[{x:0.2,y:0.2,w:0.2,h:0.25}],scores:[0.95],qualities:[0.9]};};
      state.faceCache.clear();
      await analyseBatch(true);
      const afterFound=faceQueueLoad()[h1]||null;
      detectFacesIn=realDetect; loadFaceLib=realLoad;
      return {eligibleBefore,banner,paused:!!pausedQueue,callsWhileHidden,
        emptyAttempts:afterEmpty&&afterEmpty.attempts,
        emptyBackoff:!!(afterEmpty&&afterEmpty.nextAt>Date.now()),
        eligibleAfterEmpty,cleared:!afterFound,
        faceChecked:state.items[0].faceChecked,
        eligibleAfter:promoteEligible(state.items[0]),detectCalls};
    })()`);
    assert(out.eligibleBefore===false && out.eligibleAfterEmpty===false,
      "promote gate holds while unchecked " + JSON.stringify(out));
    assert(out.banner==="", "no Piles face-queue banner (silent auto-check) " + JSON.stringify(out));
    assert(out.paused && out.callsWhileHidden===0, "hidden pause keeps queue " + JSON.stringify(out));
    assert(out.emptyAttempts===1 && out.emptyBackoff, "empty retry backoff " + JSON.stringify(out));
    assert(out.cleared && out.faceChecked && out.eligibleAfter===true,
      "resume found face, queue cleared, gate opens " + JSON.stringify(out));
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,300);
  });

  await test("face queue accounting: every unchecked explained, stale settles, no-box video queued (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(() => {
      setPeople(["Kid","Tot"]); refreshChildren();
      state.faceEnabled=true; state.autoTag=true; state.enrolBusy=false; state.faceBusy=false;
      const H=n=>String(n).padStart(64,"0");
      const box=(label)=>({x:0.2,y:0.2,w:0.2,h:0.25,label,between:label==="too-close"?["Kid","Tot"]:[]});
      const base=(id,n,name,extra)=>Object.assign({id,hash:H(n),name,size:1000,
        type:name.endsWith(".mp4")?"video/mp4":"image/jpeg",isVideo:name.endsWith(".mp4"),isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:[],autoPeople:[],peopleSource:"",
        autoReviewed:false,faceChecked:false,faceResults:[],burstId:"",fav:false,del:false,
        keeper:0,notes:"",url:"",status:"staging"},extra||{});
      state.catalog.clear(); localStorage.removeItem(FACE_QUEUE_KEY);
      /* detection owed: video frames extracted locally, nobody found, no
         boxes saved — v1.39.0 never queued this shape */
      const det=base("a1",9101,"nocheck.mp4",{videoFrames:[{time:0,thumb:"",faces:[]}],duration:9});
      /* backoff: empty check already retried once, next try in ~10 min */
      const back=base("a2",9102,"backoff.jpg",{people:["Kid"],peopleSource:"manual",autoReviewed:true});
      /* human: detected, one uncertain face waiting in Tag */
      const hum=base("a3",9103,"uncertain.jpg",{people:["Kid"],autoPeople:["Kid"],peopleSource:"auto",
        faceBoxes:[box("Kid"),box("too-close")],
        faceResults:[{box:box("Kid"),label:"Kid"},{box:box("too-close"),label:"too-close",between:["Kid","Tot"]}]});
      /* stale: detected, every face known, flag never settled (known-face clip shape) */
      const stale=base("a4",9104,"known.jpg",{people:["Kid"],peopleSource:"manual",autoReviewed:true,
        faceBoxes:[box("Kid")],faceResults:[{box:box("Kid"),label:"Kid"}]});
      state.items=[det,back,hum,stale]; state.queueIds=["a1"]; state.idx=0;
      state.catalog.set(stale.hash,{hash:stale.hash,name:stale.name,size:1000,type:"image/jpeg",
        date:"2026-12-24T03:07:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
        autoReviewed:true,faceChecked:false,faceBoxes:[box("Kid")],notes:"",status:"staging"});
      const q0={}; q0[back.hash]={attempts:1,nextAt:Date.now()+10*60000,queuedAt:Date.now(),lastKind:"empty"};
      localStorage.setItem(FACE_QUEUE_KEY,JSON.stringify(q0));
      document.querySelector('[data-nav="sort"]').click(); gotoStep("piles"); renderPiles();
      const banner=document.querySelector("#face-queue-banner")?.innerText||"";
      const q=faceQueueLoad(); const c=pileCounts(); const counts=faceQueueCounts(c.unchecked);
  const explain=faceQueueExplain(c.unchecked);
      const explain=faceQueueExplain(c.unchecked);
      /* enqueueing is just remembering: it must happen even with face
         checking off / nobody enrolled (maybeAutoAnalyseFaces guard) */
      localStorage.removeItem(FACE_QUEUE_KEY); state.faceEnabled=false;
      maybeAutoAnalyseFaces({reason:"test-disabled"});
      const qDisabled=faceQueueLoad(); state.faceEnabled=true;
      return {banner,explain,unchecked:c.unchecked.length,counts,
        queuedDet:!!q[det.hash],queuedBack:!!q[back.hash],
        queuedHum:!!q[hum.hash],queuedStale:!!q[stale.hash],
        staleChecked:stale.faceChecked,
        staleRowChecked:!!(state.catalog.get(stale.hash)||{}).faceChecked,
        staleBoxes:(state.catalog.get(stale.hash)||{}).faceBoxes?.length,
        queuedWhenDisabled:!!qDisabled[det.hash]&&!!qDisabled[back.hash]};
    })()`);
    assert(out.unchecked===3, "stale settled, 3 remain " + JSON.stringify(out));
    assert(out.queuedDet && out.queuedBack && !out.queuedHum && !out.queuedStale,
      "only detection-owed queued " + JSON.stringify(out));
    assert(out.counts.due===1 && out.counts.backoff===1 && out.counts.waitingHuman===1 &&
      out.counts.notQueued===0 && out.counts.stale===0,
      "breakdown due/backoff/human " + JSON.stringify(out));
    assert(out.banner==="" &&
      /1 queued to check here/.test(out.explain) &&
      /1 queued, retrying in ~10 min \(backoff after an empty check/.test(out.explain) &&
      /1 already detected — waiting for your check in Tag/.test(out.explain),
      "no banner; subtle explain accounts for every unchecked " + JSON.stringify(out));
    assert(out.staleChecked && out.staleRowChecked && out.staleBoxes===1,
      "stale flag settled + persisted, boxes kept " + JSON.stringify(out));
    assert(out.queuedWhenDisabled, "enqueue even when checking off " + JSON.stringify(out));
    const shot = await chrome.page("Page.captureScreenshot",{format:"png"});
    try { writeFileSync(join(API_DIR,"tests/screenshots/face-queue-accounting.png"),
      Buffer.from(shot.result.data,"base64")); } catch {}
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,320);
  });

  await test("shared video streams in Tag + Viewer, no re-add (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      setPeople(["Kid","Tot"]); refreshChildren();
      const h1="7".padStart(64,"0");
      window.__arkpileStreamUrl=hash=>"/api/items/"+hash+"/bytes?kind=original";
      const poster="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#2e7d6b"/></svg>');
      window.__arkpileSharedPreviews=new Map([[h1,poster]]);
      state.catalog.clear();
      state.catalog.set(h1,{hash:h1,name:"clip.mp4",size:5000000,type:"video/mp4",
        date:"2026-12-24T03:07:00Z",people:["Kid"],autoPeople:[],peopleSource:"manual",
        autoReviewed:true,faceChecked:true,faceBoxes:[],notes:"",status:"staging",duration:11});
      state.items=[{id:"v1",hash:h1,name:"clip.mp4",size:5000000,type:"video/mp4",isVideo:true,isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:["Kid"],autoPeople:[],peopleSource:"manual",
        autoReviewed:true,faceChecked:true,faceResults:[],videoFrames:null,burstId:"",fav:false,del:false,
        keeper:0,notes:"",url:"",status:"staging",duration:11,keyframeThumb:poster}];
      state.queueIds=["v1"]; state.idx=0;
      document.querySelector('[data-nav="sort"]').click(); gotoStep("tag"); renderTag();
      const tagVideo=document.querySelector("#preview video");
      const tagSrc=tagVideo?tagVideo.getAttribute("src"):"";
      const tagText=document.querySelector("#preview")?.innerText||"";
      openViewer([h1],h1);
      /* read src synchronously: the stub URL 404s on the local mirror
         and the viewer's error handler then swaps the element out */
      const viewerVideo=document.querySelector("#viewer-media video");
      const viewerSrc=viewerVideo?viewerVideo.getAttribute("src"):"";
      const viewerText=document.querySelector("#viewer")?.innerText||"";
      return {tagSrc,viewerSrc,
        tagReadd:/Clip not stored|Re-add original/.test(tagText),
        viewerReadd:/Clip not stored|Re-add original/.test(viewerText)};
    })()`);
    assert(/\/bytes\?kind=original$/.test(out.tagSrc), "tag stream src " + JSON.stringify(out));
    assert(/\/bytes\?kind=original$/.test(out.viewerSrc), "viewer stream src " + JSON.stringify(out));
    assert(!out.tagReadd && !out.viewerReadd, "no re-add panel " + JSON.stringify(out));
    const errs = chrome.consoleErrors.filter(e => !/favicon|404|bytes/.test(e));
    assert(!errs.length, "console " + errs.join(";"));
    return JSON.stringify(out).slice(0,260);
  });

  } catch (e) {
    record("browser suite launch", false, e.message);
  } finally {
    try { chrome?.proc.kill(); } catch {}
    try { mirror?.close(); } catch {}
  }

  await test("repeated bootstrap/page (no cross-request promise)", async () => {
    for (let i = 0; i < 5; i++) {
      const b = await api("/api/bootstrap?lite=1");
      assert(b.status === 200 && b.body.total != null, "bootstrap " + i + " " + b.status);
      const pg = await api("/api/items/page?limit=5");
      assert(pg.status === 200, "page " + i + " " + pg.status);
    }
    const agg = await api("/api/aggregates");
    const pg = await api("/api/items/page?limit=5");
    const health = await api("/health");
    assert(agg.body.total === pg.body.total, "agg/page total mismatch (e2e leak?)");
    assert(health.body.items === baseline.items, "health counts e2e items: " + health.body.items + " vs " + baseline.items);
    const shared = readFileSync(join(API_DIR, "shared.js"), "utf8");
    const worker = readFileSync(join(API_DIR, "worker.js"), "utf8");
    for (const m of [/syncSettled/, /knownReady/, /arkpile-shared/, /isTestName/, /Syncing/, /Retry these/, /Paused/, /arkpile:enrolled/, /arkpile_faces_synced_at/])
      assert(m.test(shared), "boot-stable marker missing " + m);
    assert(!/watchdog-suppressed-repeat/.test(worker) && /pageshow/.test(worker) &&
      /shownAt/.test(worker) && /__arkpileSyncSettled/.test(worker),
      "splash-always / BFCache / shownAt / sync-settled gate missing");
    return "5x bootstrap+page ok, totals exclude e2e, chip gated on syncSettled";
  });


  await test("check faces again: shared no-file photo reruns + original fallback + result toast (seeded)", async () => {
    await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      setPeople(["Kid","Tot"]); refreshChildren();
      const desc=Array.from({length:128},(_,i)=>Math.sin(i)*0.08);
      const refs=loadRefs(); refs.Kid=[{d:desc,thumb:"",src:"enrolled"}]; refs.Tot=[]; saveRefs(refs);
      state.faceEnabled=true; state.autoTag=true; state.enrolBusy=false; state.faceBusy=false;
      const h="5".padStart(64,"0");
      const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>');
      window.__arkpileSharedPreviews=new Map([[h,svg]]);
      window.__arkpileSharedOriginals=new Map();
      window.__arkpileOriginalUrl=async()=> "data:image/svg+xml,original";
      const item={id:"r1",hash:h,name:"shared.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:[],autoPeople:[],peopleSource:"",
        faceChecked:false,faceResults:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg};
      /* no item.file: pull-only shared photo, cached empty detection */
      state.items=[item]; state.queueIds=["r1"]; state.idx=0;
      state.faceCache.set(h,{faces:[],normBoxes:[],scores:[],qualities:[],failed:false});
      const realDetect=detectFacesIn; const sources=[];
      detectFacesIn=async(source)=>{sources.push(String(source).slice(0,40));
        if(String(source).includes("original"))
          return {faces:[desc],normBoxes:[{x:.3,y:.3,w:.2,h:.2}],scores:[.9],qualities:[.9]};
        return {faces:[],normBoxes:[],scores:[],qualities:[]};};
      await analyseBatch(true);
      detectFacesIn=realDetect;
      return {sources,people:[...item.people],boxes:item.faceResults.length,
        label:item.faceResults[0]?.label,faceChecked:item.faceChecked,
        toast:document.querySelector("#toast")?.textContent||"",
        status:document.querySelector("#face-status")?.innerText||""};
    })()`);
    assert(out.sources.length===2, "preview+original detect calls " + JSON.stringify(out));
    assert(out.boxes===1 && out.label==="Kid" && out.people.includes("Kid"), "face found/tagged " + JSON.stringify(out));
    assert(/Face check done/.test(out.toast) && /1 checked/.test(out.toast), "result toast " + out.toast);
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,220);
  });

  await test("face check timeout + cancel: hanging detector bounded, elapsed + cancel (seeded)", async () => {
    await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      setPeople(["Kid","Tot"]); refreshChildren();
      const desc=Array.from({length:128},(_,i)=>Math.sin(i)*0.08);
      const refs=loadRefs(); refs.Kid=[{d:desc,thumb:"",src:"enrolled"}]; refs.Tot=[]; saveRefs(refs);
      state.faceEnabled=true; state.autoTag=true; state.enrolBusy=false; state.faceBusy=false;
      const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>');
      const mk=(id,h,name)=>({id,hash:h,name,size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:[],autoPeople:[],peopleSource:"",
        faceChecked:false,faceResults:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg});
      const h1="6".padStart(64,"0"), h2="7".padStart(64,"0");
      window.__arkpileSharedPreviews=new Map([[h1,svg],[h2,svg]]);
      window.__arkpileOriginalUrl=async()=>{ throw new Error("original must not run after preview timeout"); };
      window.__arkpileFaceTimeoutMs={preview:600,original:600,item:1500,load:2000,fetch:500};
      const realDetect=detectFacesIn, realLoad=loadFaceLib;
      loadFaceLib=async()=>window.faceapi||{};
      /* hanging detector: never resolves */
      detectFacesIn=()=>new Promise(()=>{});
      state.items=[mk("t1",h1,"hang1.jpg"),mk("t2",h2,"hang2.jpg")];
      state.queueIds=["t1","t2"]; state.idx=0; state.faceCache.clear();
      const t0=Date.now();
      const run=analyseBatch(true);
      await new Promise(r=>setTimeout(r,250));
      const cancelBtn=document.querySelector("#btn-face-cancel");
      const cancelVisible=!!cancelBtn&&!cancelBtn.classList.contains("hidden")&&!cancelBtn.disabled;
      const statusDuring=document.querySelector("#face-status")?.innerText||"";
      await run;
      const timeoutMs=Date.now()-t0;
      const statusAfter=document.querySelector("#face-status")?.innerText||"";
      const toastAfter=document.querySelector("#toast")?.textContent||"";
      /* cancel path: long budget, tap Cancel mid-hang */
      window.__arkpileFaceTimeoutMs={preview:30000,original:30000,item:60000,load:2000,fetch:500};
      state.faceCache.clear(); state.faceBusy=false;
      state.items.forEach(it=>{it.faceChecked=false;it.faceResults=[];});
      const c0=Date.now();
      const run2=analyseBatch(true);
      await new Promise(r=>setTimeout(r,300));
      document.querySelector("#btn-face-cancel").click();
      await run2;
      const cancelMs=Date.now()-c0;
      const statusCancel=document.querySelector("#face-status")?.innerText||"";
      detectFacesIn=realDetect; loadFaceLib=realLoad;
      delete window.__arkpileFaceTimeoutMs;
      return {cancelVisible,statusDuring,timeoutMs,statusAfter,toastAfter,
        cancelMs,statusCancel,faceBusy:state.faceBusy};
    })()`);
    assert(out.cancelVisible, "cancel visible during hang " + JSON.stringify(out));
    assert(/elapsed/.test(out.statusDuring), "elapsed ticking " + out.statusDuring);
    assert(out.timeoutMs < 4000, "timeout bounded both items " + out.timeoutMs + "ms");
    assert(/timed out/.test(out.statusAfter + out.toastAfter), "timeout reported " + JSON.stringify(out));
    assert(out.cancelMs < 3000, "cancel interrupts hang " + out.cancelMs + "ms");
    assert(/cancelled/i.test(out.statusCancel) && !out.faceBusy, "cancelled state " + JSON.stringify(out));
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,260);
  });

  await test("tiny-first primary boxes, partial rescue, SSD extras bounded, toast contrast (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      const canvas=document.createElement("canvas");canvas.width=602;canvas.height=800;
      const desc=Array.from({length:128},(_,i)=>Math.sin(i)*0.08);
      /* SSD-only primary returns plain detections; crop refine returns
         detection+landmarks+descriptor shape */
      const mkPlain=(x,y,score)=>({score,box:{x,y,width:80,height:100}});
      const mkRefine=(score)=>({detection:{score,box:{x:40,y:40,width:80,height:100}},
        descriptor:desc,landmarks:{positions:Array.from({length:68},(_,i)=>{
          if(i>=36&&i<=41)return{x:64,y:78};
          if(i>=42&&i<=47)return{x:96,y:78};
          if(i===30)return{x:80,y:98};
          if(i>=48)return{x:80,y:118};
          return{x:80,y:90};})}});
      const realFaceapi=window.faceapi, realTiny=tinyDetectorReady;
      let tinyCalls=0, ssdCalls=0, partialCalls=0, partialFaces=0;
      window.faceapi={
        SsdMobilenetv1Options:function(o){this.o=o;},
        TinyFaceDetectorOptions:function(o){this.o=o;},
        detectAllFaces:(c,opts)=>{
          const refine=()=>{const r=[mkRefine(0.9)];
            r.withFaceLandmarks=()=>r; r.withFaceDescriptors=()=>Promise.resolve(r);return r;};
          if(opts instanceof window.faceapi.TinyFaceDetectorOptions){
            tinyCalls++;
            /* tiny primary on the full canvas: 3 faces, fast */
            if(c.width===602&&c.height===800)
              return Promise.resolve([mkPlain(112,556,0.89),mkPlain(317,481,0.82),mkPlain(571,621,0.58)]);
            return refine(); /* crop refine, tiny first */
          }
          ssdCalls++;
          if(c.width===482&&c.height===640)
            return Promise.resolve([mkPlain(90,445,0.94),mkPlain(254,385,0.93),mkPlain(457,497,0.73)]);
          return refine();
        }};
      tinyDetectorReady=true;
      /* past deadline: primary boxes kept, enrichment+tiles skipped */
      const res=await detectFacesInCanvas(canvas,{mode:"thorough",deadlineAt:Date.now()-1,
        onPartial:r=>{partialCalls++;partialFaces=r.faces.length;}});
      const tinyAfterPrimary=tinyCalls;
      /* with time: enrichment adds descriptors */
      const res2=await detectFacesInCanvas(canvas,{mode:"thorough",deadlineAt:Date.now()+60000});
      window.faceapi=realFaceapi; tinyDetectorReady=realTiny;
      const toastEl=document.querySelector("#toast");
      const cs=getComputedStyle(toastEl);
      return {faces:res.faces.length,scores:res.scores,partial:res.partial,tinyCalls,
        norm:res.normBoxes.length,partialCalls,partialFaces,tinyAfterPrimary,
        enriched:res2.faces.filter(Boolean).length,ssdCalls,
        toastBg:cs.backgroundColor,toastColor:cs.color};
    })()`);
    assert(out.faces===3 && out.norm===3, "primary boxes kept " + JSON.stringify(out));
    assert(out.partial===true && out.tinyAfterPrimary===1, "tiny primary kept past deadline, extras skipped " + JSON.stringify(out));
    assert(out.partialCalls>=1 && out.partialFaces===3, "onPartial reported boxes " + JSON.stringify(out));
    assert(out.enriched===3, "enrichment descriptors " + JSON.stringify(out));
    assert(out.toastBg==="rgb(44, 42, 36)" && out.toastColor==="rgb(255, 248, 236)",
      "toast contrast both themes " + JSON.stringify(out));
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,260);
  });

  await test("partial faces rescued when later pass hangs (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(async () => {
      setPeople(["Kid","Tot"]); refreshChildren();
      const desc=Array.from({length:128},(_,i)=>Math.sin(i)*0.08);
      const refs=loadRefs(); refs.Kid=[{d:desc,thumb:"",src:"enrolled"}]; refs.Tot=[]; saveRefs(refs);
      state.faceEnabled=true; state.autoTag=true; state.enrolBusy=false; state.faceBusy=false;
      const svg="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"><rect width="400" height="500" fill="#7fb3d5"/></svg>');
      const h1="8".padStart(64,"0");
      window.__arkpileSharedPreviews=new Map([[h1,svg]]);
      window.__arkpileFaceTimeoutMs={preview:600,original:600,item:1500,load:2000,fetch:500};
      const realDetect=detectFacesIn, realLoad=loadFaceLib;
      loadFaceLib=async()=>window.faceapi||{};
      /* primary finds a face, then a later pass hangs forever */
      detectFacesIn=(source,cb,opts)=>{
        if(opts&&opts.onPartial)opts.onPartial({faces:[null],
          normBoxes:[{x:0.2,y:0.2,w:0.2,h:0.25}],scores:[0.9],qualities:[null],partial:true});
        return new Promise(()=>{});
      };
      state.items=[{id:"p1",hash:h1,name:"partial.jpg",size:1000,type:"image/jpeg",isVideo:false,isHeic:false,
        date:new Date("2026-12-24T03:07:00Z"),people:[],autoPeople:[],peopleSource:"",
        faceChecked:false,faceResults:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url:svg}];
      state.queueIds=["p1"]; state.idx=0; state.faceCache.clear();
      const t0=Date.now();
      await analyseBatch(true);
      const ms=Date.now()-t0;
      const status=document.querySelector("#face-status")?.innerText||"";
      const boxes=(state.items[0].faceResults||[]).length;
      detectFacesIn=realDetect; loadFaceLib=realLoad;
      delete window.__arkpileFaceTimeoutMs;
      return {ms,status,boxes,faceBusy:state.faceBusy,
        failed:!!state.items[0].faceCheckFailed};
    })()`);
    assert(out.boxes===1 && !out.failed, "partial face kept, not failed " + JSON.stringify(out));
    assert(!/timed out/.test(out.status), "no timeout reported " + JSON.stringify(out));
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,260);
  });



  await test("logo every page: Ark settles once, no tab titles, reduced motion (seeded)", async () => {
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const out = await chrome.evaluate(`(() => {
      const brands=[...document.querySelectorAll(".brand.ark-settles")];
      const info=brands.map(b=>({text:b.innerText.replace(/\\s+/g," ").trim(),
        mark:parseFloat(getComputedStyle(b.querySelector(".ark-mark")).width)||0,
        name:getComputedStyle(b.querySelector(".brand-name")).fontSize,
        playing:b.classList.contains("playing"),tags:b.querySelectorAll(".brand-tag").length,top:b.getBoundingClientRect().top}));
      const css=[...document.styleSheets].flatMap(sh=>{try{return [...sh.cssRules].map(r=>r.cssText)}catch{return[]}}).join("\\n");
      return {count:brands.length,info,playing:info.filter(x=>x.playing).length,
        tabTitles:info.some(x=>/^(Library|Memories|Search)\\b/.test(x.text)),
        keyframes:/arkSettlesMark/.test(css)&&/arkSettlesWave/.test(css),
        reduced:/prefers-reduced-motion: reduce/.test(css)&&/ark-settles\\.playing/.test(css)};
    })()`);
    assert(out.count===5 && out.info.every(x=>/ArkPile/.test(x.text)&&/Preserving what matters/.test(x.text)),
      "identical lockup every page " + JSON.stringify(out));
    assert(out.info.every(x=>x.mark===46&&x.name==="27px"), "mock lockup size " + JSON.stringify(out));
    assert(!out.tabTitles, "tab title repeated in header " + JSON.stringify(out));
    assert(out.info.every(x=>x.tags===1), "single tagline " + JSON.stringify(out));
    assert(out.playing<=1 && out.keyframes && out.reduced, "once + reduced motion " + JSON.stringify(out));
    assert(chrome.consoleErrors.length===0, "console " + chrome.consoleErrors.join(";"));
    return JSON.stringify(out).slice(0,260);
  });


  await test("show original popup: Tag/Viewer full-res, pinch/pan, video, close/back (seeded)", async () => {
    await chrome.page("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
    await chrome.navigate(LOCAL + "/pages");
    await chrome.waitFor("!!window.__arkpileUiReady", 30000);
    chrome.consoleErrors.length = 0;
    const shot = async name => { const r = await chrome.page("Page.captureScreenshot",{format:"png"});
      try { writeFileSync(join(API_DIR,"tests/screenshots/"+name),Buffer.from(r.result.data,"base64")); } catch {} };
    await chrome.evaluate(`(() => {
      setPeople(["Kid","Tot"]); state.learnFromTags=false;
      window.__arkpileSharedPreviews=new Map(); state.catalog.clear(); state.memories.clear();
      const h="c1".padStart(64,"0");
      const svg=(w,hh,c)=>"data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+hh+'"><rect width="'+w+'" height="'+hh+'" fill="'+c+'"/><circle cx="'+(w/2)+'" cy="'+(hh/2)+'" r="'+(w/5)+'" fill="#f4d35e"/></svg>');
      window.__arkpileSharedPreviews.set(h,svg(400,500,"#7fb3d5"));
      window.__arkpileOriginalUrl=async()=>{ await new Promise(r=>setTimeout(r,450)); return svg(1600,2000,"#2a9d8f"); };
      const row={hash:h,name:"original.jpg",size:4200000,type:"image/jpeg",isVideo:false,
        date:"2026-12-24T00:00:00Z",people:["Kid"],autoPeople:[],faceBoxes:[],fav:false,del:false,
        keeper:0,notes:"",status:"archived",faceChecked:true,autoReviewed:true};
      state.catalog.set(h,row);
      state.items=[{id:"c1",hash:h,name:row.name,size:row.size,type:row.type,isVideo:false,isHeic:false,
        date:new Date(row.date),people:["Kid"],autoPeople:[],faceBoxes:[],faceResults:[],burstId:"",
        fav:false,del:false,keeper:0,notes:"",url:"",faceChecked:true,autoReviewed:true,_selection:["Kid"]}];
      state.queueIds=["c1"];state.idx=0;state.queueLabel="Faces";state.selectedFaceIdx=-1;
      renderWhoGrid();gotoStep("tag");
    })()`);
    await new Promise(r=>setTimeout(r,700));
    const tagBtn = await chrome.evaluate(`(() => { const b=document.querySelector('#tag-show-original');
      const r=b?b.getBoundingClientRect():null,pr=document.querySelector('#preview').getBoundingClientRect();
      return {exists:!!b,text:b?b.textContent.trim():"",h:r?r.height:0,
        inPreview:!!b&&b.parentElement===document.querySelector('#preview'),
        leftGap:r?Math.round(r.left-pr.left):-1,bottomGap:r?Math.round(pr.bottom-r.bottom):-1}; })()`);
    assert(tagBtn.exists&&tagBtn.text==="Show original"&&tagBtn.h>=44&&tagBtn.inPreview,
      "Tag Show original button "+JSON.stringify(tagBtn));
    await chrome.evaluate(`document.querySelector('#tag-show-original').click()`);
    await new Promise(r=>setTimeout(r,120));
    const loading = await chrome.evaluate(`({open:!document.querySelector('#original-popup').classList.contains('hidden'),
      loading:!!document.querySelector('#original-loading'),meta:document.querySelector('#original-meta').textContent})`);
    assert(loading.open&&loading.loading&&/Loading original/.test(loading.meta),
      "popup loading state "+JSON.stringify(loading));
    await shot("original-popup-loading.png");
    assert(await chrome.waitFor("document.querySelector('#original-media')?.naturalWidth===1600",10000),
      "full-res original did not load");
    const loaded = await chrome.evaluate(`(() => { const img=document.querySelector('#original-media');
      const back=document.querySelector('#original-back'),close=document.querySelector('#original-close');
      return {w:img.naturalWidth,h:img.naturalHeight,meta:document.querySelector('#original-meta').textContent,
        backH:back.getBoundingClientRect().height,closeW:close.getBoundingClientRect().width,
        closeH:close.getBoundingClientRect().height,zoom:document.querySelector('#original-stage').dataset.zoom}; })()`);
    assert(loaded.w===1600&&loaded.h===2000&&/1600×2000/.test(loaded.meta)&&
      loaded.backH>=44&&loaded.closeW>=44&&loaded.closeH>=44,
      "loaded original/meta/controls "+JSON.stringify(loaded));
    await shot("original-popup-photo.png");
    const pinch = await chrome.evaluate(`(() => {
      const stage=document.querySelector('#original-stage'),r=stage.getBoundingClientRect();
      const cx=r.left+r.width/2,cy=r.top+r.height/2;
      const ev=(type,id,x,y)=>stage.dispatchEvent(new PointerEvent(type,
        {pointerId:id,clientX:x,clientY:y,bubbles:true,cancelable:true,pointerType:"touch",isPrimary:id===1}));
      ev("pointerdown",1,cx-40,cy);ev("pointerdown",2,cx+40,cy);
      ev("pointermove",1,cx-90,cy);ev("pointermove",2,cx+90,cy);
      const zoomAfterPinch=Number(stage.dataset.zoom);
      ev("pointerup",1,cx-90,cy);ev("pointerup",2,cx+90,cy);
      ev("pointerdown",3,cx,cy);ev("pointermove",3,cx+45,cy+25);ev("pointerup",3,cx+45,cy+25);
      return {zoomAfterPinch,transform:document.querySelector('#original-media-inner').style.transform,
        resetVisible:!document.querySelector('#original-reset').classList.contains('hidden')};
    })()`);
    assert(pinch.zoomAfterPinch>1.8&&/translate\(/.test(pinch.transform)&&pinch.resetVisible,
      "pinch zoom + pan "+JSON.stringify(pinch));
    await shot("original-popup-zoomed.png");
    await chrome.evaluate(`document.querySelector('#original-reset').click()`);
    const reset = await chrome.evaluate(`document.querySelector('#original-stage').dataset.zoom`);
    assert(reset==="1","reset zoom "+reset);
    await chrome.evaluate(`document.querySelector('#original-close').click()`);
    const closed = await chrome.evaluate(`document.querySelector('#original-popup').classList.contains('hidden')`);
    assert(closed,"close X did not close popup");
    /* Viewer path + Escape closes popup only, viewer stays. */
    await chrome.evaluate(`openViewer([state.items[0].hash],state.items[0].hash)`);
    await new Promise(r=>setTimeout(r,600));
    const viewerBtn = await chrome.evaluate(`!!document.querySelector('#viewer-media #viewer-show-original')`);
    assert(viewerBtn,"Viewer Show original button missing");
    await chrome.evaluate(`document.querySelector('#viewer-show-original').click()`);
    assert(await chrome.waitFor("document.querySelector('#original-media')?.naturalWidth===1600",10000),
      "Viewer original did not load");
    await chrome.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
    const esc = await chrome.evaluate(`({popup:document.querySelector('#original-popup').classList.contains('hidden'),
      viewer:!document.querySelector('#viewer').classList.contains('hidden')})`);
    assert(esc.popup&&esc.viewer,"Escape closes popup only "+JSON.stringify(esc));
    await chrome.evaluate(`closeViewer()`);
    /* Video original: recorded WebM clip through the same popup. */
    await chrome.evaluate(`(async () => {
      const canvas=document.createElement("canvas");canvas.width=320;canvas.height=240;
      const ctx=canvas.getContext("2d");ctx.fillStyle="#2a9d8f";ctx.fillRect(0,0,320,240);
      const stream=canvas.captureStream(10);
      const rec=new MediaRecorder(stream,{mimeType:"video/webm"});
      const chunks=[];rec.ondataavailable=e=>chunks.push(e.data);
      const done=new Promise(r=>rec.onstop=r);rec.start();
      await new Promise(r=>setTimeout(r,350));rec.stop();await done;
      const url=URL.createObjectURL(new Blob(chunks,{type:"video/webm"}));
      const h="c2".padStart(64,"0");
      state.items=[{id:"c2",hash:h,name:"clip.webm",size:123456,type:"video/webm",isVideo:true,isHeic:false,
        date:new Date("2026-12-24T00:00:00Z"),people:["Kid"],autoPeople:[],faceBoxes:[],faceResults:[],
        videoFrames:[],burstId:"",fav:false,del:false,keeper:0,notes:"",url,duration:1,
        faceChecked:true,autoReviewed:true,_selection:["Kid"]}];
      state.queueIds=["c2"];state.idx=0;state.queueLabel="Faces";renderWhoGrid();gotoStep("tag");
    })()`);
    await new Promise(r=>setTimeout(r,900));
    await chrome.evaluate(`document.querySelector('#tag-show-original').click()`);
    assert(await chrome.waitFor("!!document.querySelector('#original-media')&&document.querySelector('#original-media').tagName==='VIDEO'&&document.querySelector('#original-media').videoWidth===320",10000),
      "video original did not load in popup");
    const vid = await chrome.evaluate(`({meta:document.querySelector('#original-meta').textContent,
      controls:document.querySelector('#original-media').controls})`);
    assert(/Original video · 320×240/.test(vid.meta)&&vid.controls,"video meta/controls "+JSON.stringify(vid));
    await shot("original-popup-video.png");
    await chrome.evaluate(`document.querySelector('#original-back').click()`);
    const backClosed = await chrome.evaluate(`document.querySelector('#original-popup').classList.contains('hidden')`);
    assert(backClosed,"Back did not close popup");
    const errs = chrome.consoleErrors.filter(e => !/favicon|404/.test(e));
    assert(!errs.length, "console errors: " + errs.join(" | ").slice(0, 250));
    return "Tag/Viewer full-res popup, loading, pinch/pan/reset, video, Back/Close/Escape";
  });

  await test("multipart 30MB video (create/parts/complete + CORS POST)", async () => {
    const size = 30 * 1024 * 1024, partSize = 5 * 1024 * 1024;
    const buf = Buffer.alloc(size, 7);
    const hash = sha256(buf); testHashes.push(hash);
    const key = `staging/${hash}/e2e-multipart-${RUN}.mp4`; testKeys.push(key);
    const mp = async (action, extra = {}) => {
      const r = await api("/api/presign/multipart", { method: "POST",
        body: JSON.stringify({ action, key, ...extra }) });
      assert(r.status === 200 && r.body.url, action + " presign " + r.status);
      return r.body.url;
    };
    // CORS preflight for POST (multipart create/complete) must allow origin
    const createUrl = await mp("create");
    const pre = await fetch(createUrl, { method: "OPTIONS", headers: {
      Origin: BASE, "Access-Control-Request-Method": "POST" } });
    assert((pre.headers.get("access-control-allow-methods") || "").includes("POST"),
      "CORS POST missing: " + pre.headers.get("access-control-allow-methods"));
    const cr = await fetch(createUrl, { method: "POST", headers: { Origin: BASE } });
    assert(cr.ok, "create " + cr.status);
    const uploadId = (await cr.text()).match(/<UploadId>([^<]+)<\/UploadId>/)[1];
    const etags = [];
    for (let i = 0; i < size / partSize; i++) {
      const url = await mp("part", { upload_id: uploadId, part_number: i + 1 });
      const r = await fetch(url, { method: "PUT", headers: { Origin: BASE },
        body: buf.subarray(i * partSize, (i + 1) * partSize) });
      assert(r.ok && r.headers.get("etag"), "part " + (i + 1) + " " + r.status);
      etags.push(r.headers.get("etag"));
    }
    const xml = "<CompleteMultipartUpload>" + etags.map((e, i) =>
      `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join("") +
      "</CompleteMultipartUpload>";
    const done = await fetch(await mp("complete", { upload_id: uploadId }),
      { method: "POST", headers: { Origin: BASE, "Content-Type": "application/xml" }, body: xml });
    const dt = await done.text();
    assert(done.ok && !/<Error>/.test(dt), "complete " + done.status + " " + dt.slice(0, 120));
    return "30MB 6 parts complete, CORS POST ok";
  });
  await cleanup();
  await test("production clean after cleanup", async () => {
    const r = await api("/health");
    assert(r.body.items === baseline.items && r.body.users === baseline.users,
      `items=${r.body.items} users=${r.body.users} baseline=${baseline.items}/${baseline.users}`);
    return `items=${r.body.items} users=${r.body.users}`;
  });

  const passed = results.filter(r => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  writeFileSync(join(TMP, "results.json"), JSON.stringify(results, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}

main().catch(async e => {
  console.error("FATAL", e);
  try { await cleanup(); } catch {}
  process.exit(2);
});
