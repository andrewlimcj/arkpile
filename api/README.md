# ArkPile API + shared app (Phase 1)

Live: https://arkpile-api.ndrewlcj.workers.dev/ — app + API same origin.
Local-only app stays at https://andrewlimcj.github.io/arkpile/ untouched.

- `worker.js` — API, passkey auth, presign, serves app (proxied from
  GitHub Pages build; CSP widened only for S3 bucket + github.io models)
- `shared.js` — injected shared-mode client (auth overlay, sync, upload,
  reference sync). Bundled into worker.js by `deploy.py`.
- `schema.sql` / `schema-phase1.sql` — D1 arkpile-catalog schema
- Deploy: `python3 deploy.py` (Cloudflare API via custom.cloudflare)
- Bootstrap invites: POST /api/admin/invites with x-arkpile-test header
  (TEST_TOKEN secret) or signed-in admin session. Codes hashed, 7-day,
  single-use. Add-device: signed-in user re-registers via invite for
  existing name or register/options with session.
- Face descriptors never sync; server strips desc fields defensively.

## Versioning

ArkPile uses [semantic versioning](https://semver.org/): `MAJOR.MINOR.PATCH`,
displayed with a `v` prefix (e.g. `v1.41.0` in the shared chip).

- **PATCH** (`1.41.1`) — bug fixes, polish, copy, performance.
- **MINOR** (`1.42.0`) — user-visible features or behaviour changes; reset PATCH to 0.
- **MAJOR** (`2.0.0`) — breaking changes to data format, auth, storage
  layout, or sync protocol; reset MINOR and PATCH to 0.

Every deploy bumps the version. Build metadata (`1.41.0+20261230.storage41`)
is kept for diagnostics/cache-busting only and does not affect precedence.
`v1.41.0` maps the former `2026-12-30-storage41` build; earlier `storageN`
builds map to `v1.N.0`. The version lives in `APP_VERSION` in `worker.js`
and surfaces in the chip, `/health` (`version`, `version_label`, `build`,
`full_version`), response headers, and diagnostic beacons.

## End-to-end trace diagnostics (v1.46.1)

Every page load has a session id (`s-…`, minted in the boot script);
every upload batch, face run, Promote, auth attempt, sync and labelled
test has an activity id (`upload-…`, `face-…`, `promote-…`, `auth-…`,
`test-…`). Client beacons (`/api/diag`, `/api/boot-diag`) carry both
ids + a per-session sequence number; `api()` sends both as
`X-ArkPile-Session` / `X-ArkPile-Activity` headers on every request,
and server routes log their side (auth, presign/multipart, item
create/update events, preview attach, Promote/Unpromote, manifest,
rejects, face refs, bootstrap, server errors) under the same ids in
D1 `upload_log` (structured `session_id`/`activity_id`/`stage`/`source`
columns) merged with family `events`.

Admin timeline (admin session or test token):

- `GET /api/admin/timeline?activity=<id>` — one activity, client+server, ordered
- `GET /api/admin/timeline?session=<id>` — whole page-load session
- `GET /api/admin/timeline/recent-test` — latest labelled test
- `GET /api/admin/timeline/recent-test?label=<label>` — test by label
- Filters: `stage`, `kind`, `hash` (prefix), `since`, `until`,
  `limit` (≤1000), `order=asc|desc`. Response includes a per-activity
  `summary` (label, first/last, count, errors, stages).
  `/api/admin/upload-log` is the same handler (back-compat).

Mark a test from the Activity panel ("Mark test start", label prompt)
or `window.__arkpileMarkTest("upload-5-photos")`; then do the test and
ask for the recent-test timeline. `window.__arkpileTrace()` shows the
current ids.

Privacy/retention: diag detail is redacted server-side (filenames and
emails stripped, hash prefixes only), diag auth is `diag:u-<id-prefix>`
not a name, boot-diag stages are allowlisted and rate-capped per
IP-hash (IP never stored), authenticated diag is rate-capped per user.
Nightly cron prunes diag rows after 30 days, other upload_log after
90 days, invariant/error/fail stages after 180 days
(`POST /api/admin/diag/prune` runs it manually). Family activity
events are kept as pile history.

## Deploy gate (golden tests)

`python3 deploy.py` first runs `tests/golden.mjs` (HEIC decode,
HEIC enrolment with a dying picker handle, enrolment-picker and
Tag face-box geometry — rect identical through selection
animation, enrolment beacons, test activity through ref sync,
bounded-lane ref upload, immediate enrolment preparing feedback,
Add waves with 100 dying picker handles, clear-this-device at
0 shared with stranded/stored media)
plus `scrub_gate.py`, and refuses to deploy on failure.
`--skip-gate` bypasses in an emergency only.
Full suite: `node tests/e2e.mjs`.

Reference sync uploads crops in 4 bounded lanes (presign → PUT →
POST overlapped; global PUT semaphore still caps S3), with
`face-refs-up-start` / `face-refs-done … lanes= upMs=` beacons.
Enrolment shows spinner + "Preparing N photos … done of N (MB)"
immediately on selection, counts advancing while picker bytes
materialize (`enrol-preparing` beacon).

Add persist-first streams every picker File directly into IDB
(3 lanes, no JS `arrayBuffer()` materialize read — Google Photos
provider files failed 78/100 under 8-lane reads in upload4), with
transient failures retrying strictly one-by-one and backoff
between rounds (`add-persist-retry … lanes=1 delayMs=`, failure
beacons carry `idx=`). Preparing copy distinguishes saved /
checked / waiting to retry / couldn't be saved. Hash/preview then
runs in waves (≤8 files / ≤64MB) from IDB-backed blobs:
hash → preview → queue-persist → release, with
`add-wave wave=i/n … queued= released=` beacons.

Clear library ("Clear this device") enables on any local data —
catalog, Sort batch, upload queue/stranded, stored previews/video
copies — not only promoted rows or the in-memory preview LRU. It
clears IDB catalog/previews/videos/memories/uploads plus shared-mode
queue/pending/known-remote state; originals, face enrolments,
people, sign-in and the server pile are kept (shared items sync
back, on-phone-only items do not upload).

Restore guard (v1.46.14): upload-queue restore defers while an Add
batch is processing (pendingAdd temps are Add's, not restore's) and
single-flights overlapping triggers. items/check is chunked at 50
hashes client- and server-side; upload jobs dedupe by hash.

Face auto-enable (v1.46.15): unset fps_face_enabled (site-data wipe)
+ enrolment refs present auto-enables face checking (explicit off
respected), beacon face-auto-enabled / face-queue-blocked reason=,
Preparing hero explains the block. previews/urls chunked at 50.

Face due / preview release (v1.46.16): face-queue due counts use
the full pile universe (uncheckedFull), not gated piles — gated
preparing items are the unchecked work. handleLocalOnly and
upload-queue restore defer while an upload is running and
single-flight overlapping triggers. Originals done releases face
checking first; preview attach then drains in <=4 lanes.
Preview backfill triggers merge candidates by hash into one
single-flight drain (queued candidates survive upload/preview
drains and resume after them).

Checks / preparing progress (v1.46.17): "checks to go" counts
unique items needing you across overlapping piles (never > items;
100 photos showed 121). Preparing card + Sort hero show progress
bar, stage, checked/total, ETA from drain rate, recently-checked
thumbnails, and the persistent 4-step stage panel through upload
-> face checking -> piles (leaves only at Preparing 0). A finished
upload clears its "Checking N items to upload" pill. Count
animations are transform-free with reserved digit width (no
overlap/reflow).

D1 diag diet (v1.46.18): 30 Dec ArkPile wrote 86,902 D1 rows
(CanLinkMeh 1,067 same day) — diag inserts x4 indexes, per-file
server rows, wipe/prune deletes. Routine diag (poll/boot/per-file)
now logs only inside labelled tests; errors/invariants always log.
Client beacons batch (2s/25, coalesced repeats) into one D1 batch
insert. idx_upload_log_ts/stage dropped (insert 5->3 row writes).

Stage counts (v1.46.19): processing stages are per-stage truth
with counts + mini bars (shared / checked / auto-tagged+to-check /
burst groups), done only when its own count completes; grouping
is never "doing" while Preparing > 0. paintProcessing title + %
derive from the same stageStates/stageCounts (earliest doing
stage, that stage's %) — no "Finding faces 75%" with Finding
checked. Duplicate Preparing pill removed from batch summary;
floating upload pill hides while Add processing screen visible.
Hero amber/green (v1.46.19): Batch hero is amber processing
while preparing>0 or checks remain ("Preparing batch…" /
"Batch shared — checks to go"), green ✓ only when complete.
ETA: stable-span + 15s buckets, no ETA for last 10 (video
thorough frames + empty-face retry backoff collapse drain rate;
label reads "finishing last N…").

Test inheritance / preview retry / faceChecked sync / safe speed
(v1.46.20): a labelled test owns every child activity
(upload/face/preview/promote/sync/auth) in shared.js and the boot
watchdog minter, so debug-my-test is one timeline (upload6 split
44 test rows vs 440 window rows). Preview attach returns a reason
(no-blob/put/post), hydrates stored IDB previews, and requeues
no-blob twice with delay before backfill (13/100 first-flush
failures). faceChecked means detection ran + no uncertain face
remains, counting all video frames; stale flags reconcile and
pending pushes flush (4 lanes) at face-run end so server matches
local. Speed, staged safe: face model warms idle when refs ready,
SSD extras grace 5s->3s when tiny found faces, video frame detect
deadline 7s and thorough best-frame 12s (was unbounded).

Preparing thumbnails removed (v1.46.21): the Preparing hero/card
shows progress bar, stage counts and ETA only — no preview
thumbnail strip (lagging/broken thumbs, no decision value).

One progress surface + slim header + bottom clearance (v1.46.22):
upload processing is one card (head/guidance/4 stages/footer) in
six states — waves, uploading, finding faces, slow tail, paused,
your turn — with truthful denominators (added/shared/checked),
ticks only on finished stages, "checks waiting" settled-only
labelled "so far", heartbeat instead of unreliable tail ETA, and
no floating pill/toast/duplicate Preparing card/file cards while
the surface is visible. Header is slim sticky on every tab: 30px
mark (26px compact), tagline collapses on scroll, shared pill
aligned in the header row. Bottom clearance is one 96px+safe-area
nav allowance (body 170px + wrap 128px stacking removed).

Slim header always + no blank bottom (v1.46.23): tab headers are
slim at rest, not only on scroll — 26px mark, tagline hidden in
every topbar (full lockup splash-only), shared pill in the row.
Bottom clearance 84px+safe. Resume banner copy is
"checks waiting", never "checks left" (golden-asserted).

Flat background + no duplicate shared line (v1.46.24): html/body/
.wrap share one flat var(--bg) — the old body radial gradients
showed below the solid wrap on short tabs as a colour-mismatched
band. .wrap fills the viewport (min-height:100dvh, border-box,
nav clearance inside) so short tabs end flush without scrolling
into blank. The duplicate "100 shared" line under the Library
header is removed; the header pill is the one shared count.

Push dedupe + taint + lean Promote + keeper≠favourite (v1.46.25):
queuePush remembers the last server-acked/merged entry signature
(excluding updated/_version churn) and skips identical re-pushes
(pile1: 110 update pushes for 20 items, ~80% redundant D1 writes).
imageToCanvas fetches presigned bytes with one retry and fails
clean — never a plain cross-origin <img> fallback, which tainted
the canvas and threw texSubImage2D in background face paths
(pile1 post-sync-heavy). Promote card is one lean counts line
("9 ready · 73 unreviewed · 15 need check · 0 promoted ✓") with
storage detail behind a "How Promote works" disclosure. Burst
keeper is its own persisted burstKeeper flag: marking a keeper
finishes the burst but never favourites; favouriting never
finishes a burst. Legacy reviewed bursts migrate starred items
to burstKeeper (fav kept as-is).

Increment 1 integrity (v1.46.26): export path allocator reserves
generated suffixes and destination names (IMG.jpg/IMG.jpg/IMG-2.jpg
yield three distinct paths; repeat folder exports never overwrite).
Folder export journals created files + prior catalog state; Undo
removes only unedited files it created and restores prior status.
ZIP says "download started" and no longer marks items archived
unverified. Restore validates format/version, previews
new/newer/unchanged/conflicts, keeps current edits by default
(backup wins only on explicit choice), and birthdates are not
overwritten by default. Backup copy is honest: names, birthdays,
captions and face locations may be included; no originals or
enrolment images; "download requested, check saved" before clear.
Worker Promote eligibility uses explicit burstKeeper (legacy
starred fallback only when the flag is absent) and pages past
ineligible rows so a ready item beyond 500 older ineligible ones
is reachable, matching preview.

Increment 2 sync/Memories (v1.46.27): item edits send changed
fields + base values; Worker merges non-overlapping edits (people
as add/remove operations), reports same-field conflicts keeping the
server value, and the version check is part of the UPDATE. Delta
sync cursors on a server change_seq with a snapshot upper bound
(tied timestamps can no longer skip a row; legacy timestamp
watermarks force one full pull). The client checkpoint is saved
only after the merged page commits to IndexedDB. Memories schema
is migrated on fresh and existing databases (member_hashes,
cover_focal, created/updated/updated_by, version); oversize
membership (>5000) is rejected, not sliced; deletions write
tombstones and reconcile on other devices; shared Memory writes
go through a durable local outbox with visible pending/conflict
states. Preview attach no longer rewrites an identical key.

Increment 3 performance (v1.46.28): face library split out of
initial HTML into lazy same-origin assets/face/face-api.js
(SRI-checked; Worker proxies /assets/face/face-api.js like HEIC;
initial HTML gzip ~978KB -> ~449KB). Status/stranded counts use a
file-hash Set (was quadratic state.items.some per local-only hash);
Memory membership is a hash->Memories index; search haystacks cache
per row; Library month counts are one pass and tile clicks are
delegated. Idle 30s poll fetches one indexed /api/sync-token
(MAX(change_seq) + people/memories/refs/tombstone fingerprints);
unchanged token skips bootstrap, page-total aggregate,
preview-missing scan and heavy work, with a full sweep every
10 min and on visibility return. Delta pages return total=null
(full pull/bootstrap only); previews/missing exact count only on
count=1. ZIP preflights count/size/offset before reading media and
retains Blob parts, releasing entry bytes after CRC.

Favourite tile refresh (v1.46.29): Library render signature now
includes a favourite-state fingerprint (count + checksum over
favourited hashes, so same-count swaps invalidate too), plus sort
and select-mode state the guard also ignored. Memories shelf,
age cards/row and Search home cover signatures carry the same
fingerprint (covers prefer favourites), and viewer/Tag/collection
favourite toggles re-render Search results (and Smart count on
Memories) instead of leaving a stale star behind the viewer.
Keeper remains a separate flag, untouched by favourite toggles.
Golden G29 covers unfavourite/re-favourite tile state in Library,
Search and Memory detail without reload.

Learned-reference sync (v1.46.30): human-tag learning now
auto-syncs once its crop exists (previously learned refs sat
local-only until a manual Faces sync — 10 uploaded at once on
31 Dec after the pile wipe). Sync first repairs missing crops via
the exact catalog learnedId + preview, and the filename fallback
strips "(tagged by you)"-style suffixes it could never match.
Face cards split enrolled vs learned counts; a crop-less learned
reference is honestly labelled phone-only and non-blocking
(ignore it or add another photo for a shareable replacement —
re-enrolling does not share that descriptor). Sync is
reentrancy-guarded with one queued rerun. Golden G30.

Upload8 TDZ fix (v1.46.31): updateBatchUploadState named its
local result `state`, shadowing the app-global state; the loop
reading state.items for the checked count hit the temporal dead
zone and aborted Add after wave 1 (100 selected, 58 persisted,
42 InvalidBlob-refused, wave 1 added 3, summary stuck 0/100).
Renamed to batchState; wave/final summary calls are guarded so
summary state can never abort Add. Persist-first direct-put
InvalidBlob now falls back to one sequential capped materialize
read before refusing. Golden G31.

Upload9 partial persist + face count (v1.46.32): 100 Camera files,
46 persisted (273MB, 41 JPG + 5 MP4), 54 InvalidBlob-refused
(idx 0-54 except 27; tail 55-99 all saved), waves/upload/previews
46/46, auto-tagged 39 + 7 need check, faceChecked 36/46 server-side
(10 unchecked: uncertain/backoff, queued 3). Two bugs: (1) persist
materialize fallback failed silently — now sequentialized, every
outcome beaconed with idx/sizeMB/type (capped >64MB named);
refused copy guides re-adding in batches of 25 (46 shared dedupe).
(persist audit v1.46.20->v1.46.31: persistPickerFilesFirst was
byte-identical until v31 added final-round materialize — same
3 lanes, direct put, retry delays; head-of-selection files failed
on first attempt seconds after the picker returned while the tail
saved, the opposite of in-Add expiry, so provider backing state,
not a code regression, explains 100/100 -> 58 -> 46 across
upload7/8/9. Attempt order is now reverse so the head gets the
most provider warm-up; JS reads stay final-round only, G16.)
(2) Finding faces stuck at 16/46 while auto-tagging rose to 39+7:
batch checked was only recomputed during upload/waves, and the
model stayed in waves phase because added(46)<selected(100).
Model now refreshes batch state before reading it (reentrancy-
guarded updater, poll also refreshes), stranded phase triggers on
shared+refused=selected, face denominators are added not selected.
Golden G32.

Upload10 live surface (v1.46.33): reverse-order persist of one
100 selection saved 98 (588MB, 11.9s); only idx 0-1 refused,
both MP4 (14.3MB + 21.6MB, InvalidBlob + materialize read
permission error) — head-of-selection videos still unreadable.
98/98 uploaded+previews, face auto 87 tagged + 11 need check at
screenshot, 93/98 checked shown. Screenshot bug: stranded phase
suppressed the live pulse while face-checking ran, every stage
showed static ellipsis, stage bars were inline spans (invisible),
upload stage never ticked (shared 98 < selected 100). Now:
stranded+checking is live (pulse, Working heartbeat, keep-open
guidance), active stages show animated dots + shimmer bars,
upload ticks at shared=added, scroll-margin clears sticky header.
Golden G33.

Upload11 picker cliff + guided re-selection (v1.46.34): reverse-order
persist saved only idx 99-69 (31/100, 174MB); idx 68-0 all
InvalidBlob through 3 sequential retry rounds (207 attempts, 0
recovered) and final materialize (permission read error). Same
100: upload5-7 forward 100/100, upload8 forward 58, upload9
forward 46, upload10 reverse 98, upload11 reverse 31 — readable
subset is picker-grant state, not order/lanes (persist byte-
identical v1.46.20->v1.46.30; only reverse + materialize added
since, sync poll was idle-token only, heap 54MB, catalog 0).
Forward order restored exactly as v1.46.13/20 (3 lanes, direct
put, 400/1200/3000 sequential retries). Recovery is guided
re-selection rounds: refused metadata remembered, selecting the
same photos again keeps only still-missing files, merges batch
hashes/totals, repeats until complete (fresh picker grant is
the only proven recovery; no web API re-acquires dead handles).
Sync poll and face-model warm-up defer during Add. Beacon flush
chunks at 25 (server slices 50; upload11 tail rows incl.
add-persist-first were lost). Golden G34.

Whole-app alignment audit (v1.46.35): seeded upload12 state
(100 shared, 0 ready, 88 unreviewed, 12 need check, 21 bursts)
measured at 390px across Sort/Add/Tag/Promote/Library/Memories/
Search/viewer/empty states. Token layer (gutter/card-pad/button
heights) fixes nested disclosure double-inset + flush body text
(Promote screenshot), [hidden] overridden by component display
(duplicate People card), flow-head top-pad drift, shared Promote
counts repeated in summary/stats/ready-0 (now stated once),
Show-original covering the re-add panel, Archive/Promote naming,
bottom clearance 84->96px. Golden G35. Screenshots:
tests/screenshots/audit-2027-01-01/.


Push serialization (v1.46.36): Andrew's 1 Jan review session logged
23 push-conflicts, mostly faceBoxes/peopleSource/autoReviewed — the
client conflicting with its own overlapping pushes for the same item
(two runs diffed against one base; the second kept the first's older
value and could revert the newer edit). queuePush now chains runs
per hash (pushInFlight), so each diff is computed after the previous
ack; flush also awaits in-flight pushes. Golden G36.

Face push outbox (v1.46.37): the 27MB video added 1 Jan 19:38
detected 4 faces (one auto-tag, uncertain remainder, so
faceChecked=false by design) but a pre-v36 self-conflict kept the
server's faceBoxes=[] and the un-acked push was memory-only, so
reload/pull silently reverted local boxes/flags (local
unchecked=0, server unchecked with 0 boxes, nothing to resolve in
Tag; manual check only targeted in-tab items). Fixes: durable
push outbox (entry+diff-base snapshot, clear on ack, replay after
first pull), pull-merge never overwrites outbox hashes, conflict
adoption is field-only, worker unions faceBoxes (manual wins) and
checked-with-boxes beats stale false, manual Check faces again
materialises every unchecked/needs-check catalog row and
re-detects unchecked videos (cache cleared). Golden G37.

Server unchecked reconcile (v1.46.38): Andrew's manual Check faces
again on v1.46.37 targeted 0 (local unchecked=0) while the server
still held 4 unchecked incl. the added video with 0 boxes — delta
sync never re-pulls an unchanged row, so pre-outbox divergence was
invisible. GET /api/items/unchecked returns server unchecked rows;
manual check merges them authoritatively first (pending/outbox
hashes still protected), then materialises/detects them. Golden G38.

Unchecked materialise + cache marker (v1.46.39): Andrew's 22:05
Check faces again on chip v1.46.38 still targeted 0 with "add
photos first" (101 shared, server unchecked=4, no reconcile beacon,
face-check seq had no gap). Worker had deployed before the Pages
bundle push, so the first request cached the pre-push index under
the v1.46.38 cache key for 24h — chip new, hook absent. Index now
embeds an arkpile-source-build marker; Worker only caches source
whose marker matches APP_BUILD (mismatch served uncached). Manual
check also force-materialises every server-unchecked hash and
clears its in-memory checked flag, so merge-skip (pending/outbox)
cannot strand targets; copy never says add photos when catalog
non-empty. Phone-only learned-ref note is now one muted line.
Golden G39 behavioural: local unchecked=0/catalog=101, server=4,
targets/detect=4, screenshot proof.

Lean phone-only reference note (v1.46.41): A successful
22:17 face check still surfaced the old works-only/crop-gone
wording from the face-sync banner, although the person card had
been fixed in v1.46.39. Card and banner now both use the muted
"1 learned reference stays on this phone." Golden G39/G40 asserts
the alarming phrases are absent from index + shared.js.
Face-box union now keys by geometry+time only: a manual/named
box supersedes the uncertain duplicate at the same spot, and
item payloads normalize legacy duplicates on read.

Remove phone-only learned reference (v1.46.42): a crop-less learned
reference (descriptor on this phone, no crop to sync) can be removed
from its dashed initial tile or the Remove button beside the muted
stays-on-this-phone note. Tap-again confirmation, local descriptor
only — no server/shared reference is deleted. A local tombstone
(id + descriptor hash, never the descriptor) prevents sync
resurrection/adoption and exact-descriptor relearning; explicit
enrolment of that face still wins. Golden G41 behavioural:
31 -> 30 references, persisted, note/tile gone, screenshot proof.

Video face-retry (v1.46.43): iPhone batch 2 Jan shared
2/2 but sat at Finding faces 1/2 — the video's first frame
extraction failed, the failed result was cached, and every
persistent-queue retry (30s/2m/10m) replayed that cached failure
in ~20ms without touching the clip. Cached failures are now
cleared before any due retry so extraction genuinely reruns.
Frame extraction also keeps the video element in the DOM
(iOS Safari stalls seeks on detached elements), captures the
decoded frame when a seek times out at readyState>=2, falls back
to the other source (local copy <-> shared stream) on decode
failure, and beacons face-check-video (ext/type/size/duration/
frames/faces/failed/src/ms) so a stuck clip is diagnosable.
Golden G42 behavioural: cached-failed video + due queue entry
re-extracts, auto-tags, queue clears.


iOS Home Screen refresh (v1.46.44): standalone ArkPile resumes the
suspended page and has no browser refresh button, so the shared-pill
menu now has Refresh app. It clears only Cache Storage and stale
service-worker registrations, then cache-bust navigates; localStorage,
IndexedDB (catalog/refs/queues) and the session cookie are preserved.
Foreground/pageshow/focus checks compare /health build with the loaded
build and auto-reload once per new build only when idle (no upload,
face/enrol/promote work or modal); otherwise the menu button becomes
Update to vX and a banner explains.

Counts reconcile + video visibility (v1.46.45): conditional
edits never advanced entry.updated and mergeItems keyed
persist/changed on updated alone, so the other phone's 15 reviewed items
merged in memory, never persisted, and the delta watermark moved
past them — the first phone kept seeing 82 auto-tags vs server 67 (badge 94
was coincidentally right: the 15 are all in burst groups already
counted in the unique-checks union). Merge now diffs by content
signature, worker stamps entry.updated server-side, and a one-time
full pull (arkpile_counts_reconcile_v1) heals stranded watermarks.
Outbox replay bypasses applyingRemote (it was a no-op every boot,
merge-skipping its hashes forever) and applies only changed fields
onto the merged entry. Burst-ready parity: server rejects only
when the whole burst group is reviewed, matching the client (lone
burstReviewed item: server ready 34 vs client 35). Auto-tag
provenance follows an accepted people change: a video auto-tagged a person but autoPeople/peopleSource
conflict-lost to empty, so it skipped Review and sat silently
Ready (photo visible, video not; Library/Search promoted-only).
Live row provenance repaired to auto. Sort labels now state the
overlap (68 review, 53 also in Bursts; 95 unique checks).

Outbox merge-skip (v1.46.46): 09:45 screenshot mid-sync on
v1.46.45 showed Review 69 / overlap 54 / badge 95 vs server
68 / 53 / 95. The counts-reconcile full pull changed 15 = 14 of
the other phone's 15 reviews + the repaired video; the 15th review (a burst
item, hence badge unchanged) was merge-skipped by one of 5 stale
push-outbox entries replayed every boot, and no-op pushes
(sig already acked / empty diff) returned without clearing the
outbox, so the skip was permanent. Merge is now field-level for
outbox hashes (server wins fields this device did not change,
pending local fields stay on top), stale entries with no diff vs
base are dropped, no-op pushes clear their outbox entry, replay
pushes the merged catalog entry diffed against the server copy,
conflict adoption writes into catalog + in-tab item (not just the
replayed snapshot), and counts-reconcile v2 forces one more full
pull to heal watermarks already past the skipped row. Golden G45.

Animation polish (v1.46.47): approved ArkPile Animation Mockups
implemented presentation-only — Sort cold-start stagger once,
upload heartbeat/linear bars/newly-done check pop, Tag 120ms
advance, correction-sheet drawer rise, Bursts keeper settle,
Promote ready-tile gather with green only after archive confirm,
Library-to-Viewer tile origin (video fade-only), shared-pill menu
grow + busy heartbeat, toast rise/retarget, bottom-nav indicator
only, Faces four-row stagger. Counts swap instantly, no hover
lift, reduced-motion variants throughout. No functional, data,
sync, upload, tagging, Promote, navigation or copy changes;
drag/swipe dismiss gestures were not added. Golden G46.
